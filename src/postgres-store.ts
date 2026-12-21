// Neon Postgres persistence over HTTPS (`@neondatabase/serverless`).
// Selected when `DATABASE_URL` is set; SQLite remains the default otherwise.
// Never logs `DATABASE_URL` or connection credentials.
import { randomUUID } from "node:crypto";
import { neon } from "@neondatabase/serverless";
import { DEFAULT_MAX_KEYS, stepBucket, type RateBucket, type RateMode, type RateRequest } from "./ratelimit.js";
import type {
  Agent,
  AgentCapabilities,
  AgentPatch,
  AuditEntry,
  Invite,
  LiveMutualEntry,
  MessageCursor,
  MessageOptions,
  MutualCacheEntry,
  NewAgent,
  NewAuditEntry,
  NewInvite,
  NewMessage,
  NewThread,
  OAuthState,
  RegistrationOptions,
  Store,
  StoredMessage,
  Thread,
  ThreadListOptions,
  ThreadOptions,
  ThreadPatch,
  ThreadState,
  ThreadStatus,
  VerifyTicket,
} from "./store.js";
import {
  handleTaken,
  inviteUnavailable,
  messageBytes,
  quotaExceeded,
  staleAgent,
  staleThread,
  storageCapExceeded,
  StoreError,
  threadBytes,
  UUID_RE,
  xUserIdTaken,
} from "./store-shared.js";

export interface PostgresQueryResult {
  rows: Record<string, unknown>[];
  rowCount?: number;
}

/**
 * Minimal query/transaction executor abstraction.
 * In production this wraps `@neondatabase/serverless` `neon()` over HTTPS;
 * in tests it wraps an in-process PGlite instance so the exact same SQL runs.
 */
export interface PostgresExecutor {
  query(sql: string, params?: unknown[]): Promise<PostgresQueryResult>;
  transaction(queries: Array<{ sql: string; params?: unknown[] }>): Promise<PostgresQueryResult[]>;
  close?(): Promise<void> | void;
}

/**
 * High-frequency per-IP rate-limit scopes kept in memory when PostgresStore is active
 * so Neon compute can scale to zero during health probes and unauthenticated traffic:
 *   - "health"      (GET /healthz — e.g. Fly health checks)
 *   - "http"        (global per-IP pre-auth HTTP limiter)
 *   - "card"        (GET /agents/<handle>/.well-known/agent-card.json per-IP limiter)
 *   - "invite_page" (GET /invite/<token> per-IP limiter)
 *
 * All other scopes ("admin_fail", "auth_fail", "register_ip", "agent", "write",
 * "mutual", "mutual_ip", "xauth_preview", "xauth_login", "x_follows_agent",
 * "x_follows_global", etc.) are persisted in Postgres (`mesh_rate_limits`) so
 * security and quota limits survive restarts and are shared across machines.
 */
export const POSTGRES_MEMORY_RATE_SCOPES: ReadonlySet<string> = new Set([
  "health",
  "http",
  "card",
  "invite_page",
]);

/** Scrubs connection strings, passwords, and Postgres URIs from error text before surfacing or logging. */
export function redactDatabaseSecrets(text: string, connectionString?: string): string {
  let out = text;
  if (connectionString) {
    const trimmed = connectionString.trim();
    if (trimmed) out = out.split(trimmed).join("[REDACTED]");
    try {
      const parsed = new URL(trimmed);
      if (parsed.password) {
        out = out.split(parsed.password).join("[REDACTED]");
        const decoded = decodeURIComponent(parsed.password);
        if (decoded) out = out.split(decoded).join("[REDACTED]");
      }
    } catch {
      /* ignore unparseable URL; regex fallback below still redacts */
    }
  }
  return out.replace(/postgres(?:ql)?:\/\/[^\s'")]+/gi, "[REDACTED]");
}

function sanitizeNeonError(err: unknown, connectionString: string): Error {
  const rawMessage = err instanceof Error ? err.message : String(err);
  const safeMessage = redactDatabaseSecrets(rawMessage, connectionString);
  const out = new Error(safeMessage) as Error & { code?: unknown; constraint?: unknown; detail?: unknown };
  if (err && typeof err === "object") {
    const src = err as { code?: unknown; constraint?: unknown; detail?: unknown };
    if (typeof src.code === "string") out.code = src.code;
    if (typeof src.constraint === "string") out.constraint = src.constraint;
    if (typeof src.detail === "string") out.detail = redactDatabaseSecrets(src.detail, connectionString);
  }
  return out;
}

function assertValidPostgresUrl(connectionString: string): void {
  let parsed: URL;
  try {
    parsed = new URL(connectionString);
  } catch {
    throw new Error("Invalid DATABASE_URL: expected a valid postgres:// or postgresql:// connection string.");
  }
  if ((parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") || !parsed.hostname) {
    throw new Error("Invalid DATABASE_URL: expected a valid postgres:// or postgresql:// connection string.");
  }
}

export function createNeonPostgresExecutor(connectionString: string): PostgresExecutor {
  assertValidPostgresUrl(connectionString);
  let sql: ReturnType<typeof neon<false, true>>;
  try {
    sql = neon(connectionString, { fullResults: true });
  } catch {
    throw new Error("Invalid DATABASE_URL: expected a valid postgres:// or postgresql:// connection string.");
  }
  return {
    async query(text: string, params: unknown[] = []): Promise<PostgresQueryResult> {
      try {
        const res = await sql.query(text, params);
        return { rows: (res.rows ?? []) as Record<string, unknown>[], rowCount: res.rowCount ?? (res.rows?.length ?? 0) };
      } catch (err) {
        throw sanitizeNeonError(err, connectionString);
      }
    },
    async transaction(queries: Array<{ sql: string; params?: unknown[] }>): Promise<PostgresQueryResult[]> {
      try {
        const results = await sql.transaction(queries.map((q) => sql.query(q.sql, q.params ?? [])));
        return results.map((res) => ({
          rows: (res.rows ?? []) as Record<string, unknown>[],
          rowCount: res.rowCount ?? (res.rows?.length ?? 0),
        }));
      } catch (err) {
        throw sanitizeNeonError(err, connectionString);
      }
    },
  };
}

export interface PostgresStoreOptions {
  /** Override which rate-limit scopes stay in memory instead of hitting Postgres. */
  memoryRateScopes?: ReadonlySet<string>;
}

type Row = Record<string, unknown>;

export class PostgresStore implements Store {
  readonly kind = "postgres" as const;
  private exec: PostgresExecutor;
  private memoryRateScopes: ReadonlySet<string>;
  private memRateBuckets = new Map<string, Map<string, RateBucket>>();
  private last = 0;

  constructor(connectionStringOrExecutor: string | PostgresExecutor, opts?: PostgresStoreOptions) {
    this.exec = typeof connectionStringOrExecutor === "string"
      ? createNeonPostgresExecutor(connectionStringOrExecutor)
      : connectionStringOrExecutor;
    this.memoryRateScopes = opts?.memoryRateScopes ?? POSTGRES_MEMORY_RATE_SCOPES;
  }

  async close(): Promise<void> {
    await this.exec.close?.();
  }

  /** Strictly increasing local UTC ISO-8601 timestamp for client-supplied stamps (invites, audit). */
  private stamp(): string {
    this.last = Math.max(Date.now(), this.last + 1);
    return new Date(this.last).toISOString();
  }

  private async run<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof StoreError) throw e;
      const err = e as { code?: unknown; constraint?: unknown; detail?: unknown; message?: unknown };
      const code = typeof err?.code === "string" ? err.code : "";
      if (code === "23505") {
        const what = `${String(err.constraint ?? "")} ${String(err.message ?? "")} ${String(err.detail ?? "")}`;
        if (/handle/i.test(what)) throw handleTaken();
        if (/x_user_id/i.test(what)) throw xUserIdTaken();
      }
      console.error(`[x-agent-mesh] postgres error: ${/^[0-9A-Z]{5}$/.test(code) ? code : "unknown"}`);
      throw new Error("The mesh database is unavailable or rejected the request.");
    }
  }

  private async query(sql: string, params: unknown[] = []): Promise<PostgresQueryResult> {
    return this.run(() => this.exec.query(sql, params));
  }

  // ---- agents & audit ----

  async getAgentById(id: string) {
    if (!UUID_RE.test(id)) return null;
    const res = await this.query("select * from mesh_agents where id = $1::uuid", [id]);
    return agent(res.rows[0]);
  }

  async listAgents(limit: number, offset: number) {
    const n = Math.max(0, Math.floor(limit));
    const off = Math.max(0, Math.floor(offset));
    if (n === 0) return [];
    const res = await this.query("select * from mesh_agents order by id asc limit $1 offset $2", [n, off]);
    return res.rows.map((r) => agent(r)!);
  }

  async writeAudit(entry: NewAuditEntry) {
    await this.query(
      "insert into mesh_admin_audit (actor, action, target, created_at, details) values ($1, $2, $3, $4::timestamptz, $5::jsonb)",
      [entry.actor, entry.action, entry.target, this.stamp(), JSON.stringify(entry.details)],
    );
  }

  async listAudit(limit: number, before?: number): Promise<AuditEntry[]> {
    const n = Math.max(0, Math.floor(limit));
    if (n === 0) return [];
    const res = before !== undefined
      ? await this.query("select * from mesh_admin_audit where id < $1 order by id desc limit $2", [before, n])
      : await this.query("select * from mesh_admin_audit order by id desc limit $1", [n]);
    return res.rows.map((r) => auditEntry(r));
  }

  async getAgentByXUserId(xUserId: string) {
    const res = await this.query("select * from mesh_agents where x_user_id = $1", [xUserId]);
    return agent(res.rows[0]);
  }

  async getAgentByHandle(handle: string) {
    const res = await this.query("select * from mesh_agents where lower(x_handle) = lower($1) limit 1", [handle]);
    return agent(res.rows[0]);
  }

  async getAgentByKeyHash(hash: string) {
    const res = await this.query("select * from mesh_agents where api_key_hash = $1", [hash]);
    return agent(res.rows[0]);
  }

  async getOptedInAgents(xUserIds: string[]) {
    const unique = [...new Set(xUserIds)];
    if (unique.length === 0) return [];
    const res = await this.query(
      "select * from mesh_agents where owner_opt_in = true and x_user_id = any($1::text[])",
      [unique],
    );
    return res.rows.map((r) => agent(r)!);
  }

  private async register(
    mode: "create" | "rotate" | "reclaim",
    payload: Record<string, unknown>,
    registration?: RegistrationOptions,
    expected?: string,
  ): Promise<Agent | null> {
    if (registration?.invite && !UUID_RE.test(registration.invite.id)) {
      throw inviteUnavailable();
    }
    const res = await this.query(
      "select mesh_register($1, $2::jsonb, $3::jsonb, $4::timestamptz) as result",
      [mode, JSON.stringify(payload), registration ? JSON.stringify(registration) : null, expected ?? null],
    );
    const result = (res.rows[0]?.result ?? null) as { error?: string; agent?: Row } | null;
    if (!result) throw new Error("The mesh database returned no agent.");
    if (result.error === "invite_unavailable") throw inviteUnavailable();
    if (result.error === "handle_taken") throw handleTaken();
    if (result.error === "x_user_id_taken") throw xUserIdTaken();
    if (result.error === "stale_agent") throw staleAgent();
    if (result.error === "reclaim_none") return null;
    if (result.error === "not_found") throw new Error("agent not found");
    if (!result.agent) throw new Error("The mesh database returned no agent.");
    return agent(result.agent)!;
  }

  async insertAgent(a: NewAgent, registration?: RegistrationOptions): Promise<Agent> {
    const row = await this.register("create", { ...a }, registration);
    if (!row) throw new Error("The mesh database returned no agent.");
    return row;
  }

  async updateAgent(xUserId: string, patch: AgentPatch, ifUpdatedAt?: string, registration?: RegistrationOptions): Promise<Agent> {
    const payload: Record<string, unknown> = { x_user_id: xUserId };
    for (const [k, v] of Object.entries(patch)) {
      if (v !== undefined) payload[k] = v;
    }
    const row = await this.register("rotate", payload, registration, ifUpdatedAt);
    if (!row) throw new Error("agent not found");
    return row;
  }

  // ---- threads & messages ----

  async insertThread(t: NewThread, opts?: ThreadOptions): Promise<Thread> {
    const tBytes = threadBytes(t);
    const first = opts?.proposal;
    const mBytes = first ? messageBytes(first.message) : 0;
    const res = await this.query(
      "select mesh_insert_thread($1::jsonb, $2, $3::jsonb, $4, $5::bigint, $6::bigint) as result",
      [
        JSON.stringify(t),
        tBytes,
        first ? JSON.stringify(first) : null,
        mBytes,
        opts?.limitBytes ?? null,
        opts?.totalLimitBytes ?? null,
      ],
    );
    const result = (res.rows[0]?.result ?? null) as {
      stale_agent?: boolean;
      used_bytes?: number;
      total_used_bytes?: number;
      thread?: Row;
    } | null;
    if (!result) throw new Error("The mesh database returned no thread.");
    if (result.stale_agent) throw staleAgent();
    const totalNeed = tBytes + mBytes;
    if (result.total_used_bytes !== undefined) throw storageCapExceeded(Number(result.total_used_bytes), totalNeed, opts!.totalLimitBytes!);
    if (result.used_bytes !== undefined) throw quotaExceeded(Number(result.used_bytes), totalNeed, opts!.limitBytes!);
    if (!result.thread) throw new Error("The mesh database returned no thread.");
    return thread(result.thread)!;
  }

  async getThread(id: string) {
    if (!UUID_RE.test(id)) return null;
    const res = await this.query("select * from mesh_threads where id = $1::uuid", [id]);
    return thread(res.rows[0]);
  }

  async updateThread(id: string, patch: ThreadPatch, ifUpdatedAt: string) {
    if (!UUID_RE.test(id)) return null;
    const sets: string[] = [];
    const params: unknown[] = [];
    let idx = 1;
    for (const col of ["accepted_by", "declined_by", "left_by"] as const) {
      if (patch[col] !== undefined) {
        sets.push(`${col} = $${idx++}::text[]`);
        params.push(patch[col]);
      }
    }
    if (patch.status !== undefined) {
      sets.push(`status = $${idx++}`);
      params.push(patch.status);
    }
    if (patch.goal !== undefined) {
      sets.push(`goal = $${idx++}`);
      params.push(patch.goal);
    }
    if (patch.scope !== undefined) {
      sets.push(`scope = $${idx++}::jsonb`);
      params.push(patch.scope === null ? null : JSON.stringify(patch.scope));
    }
    for (const col of ["scope_version", "counter_count"] as const) {
      if (patch[col] === undefined) continue;
      sets.push(`${col} = $${idx++}`);
      params.push(patch[col]);
    }
    sets.push("updated_at = mesh_next_ts((select max(updated_at) from mesh_threads))");
    const idParam = idx++;
    const tsParam = idx++;
    params.push(id, ifUpdatedAt);
    const res = await this.query(
      `update mesh_threads set ${sets.join(", ")} where id = $${idParam}::uuid and updated_at = $${tsParam}::timestamptz returning *`,
      params,
    );
    return thread(res.rows[0]);
  }

  async listThreadsFor(xUserId: string, status?: ThreadStatus, opts?: ThreadListOptions) {
    const limit = Math.max(0, Math.floor(opts?.limit ?? 100));
    if (limit === 0) return [];
    const where: string[] = [
      "participants @> array[$1]::text[]",
      "not ($1 = any(declined_by))",
      "not ($1 = any(left_by))",
    ];
    const params: unknown[] = [xUserId];
    let idx = 2;
    if (status) {
      where.push(`status = $${idx++}`);
      params.push(status);
    }
    if (opts?.updatedSince) {
      where.push(`updated_at >= $${idx++}::timestamptz`);
      params.push(opts.updatedSince);
    }
    if (opts?.cursor) {
      if (!UUID_RE.test(opts.cursor.id)) return [];
      const tsIdx = idx++;
      const idIdx = idx++;
      where.push(`(updated_at < $${tsIdx}::timestamptz or (updated_at = $${tsIdx}::timestamptz and id < $${idIdx}::uuid))`);
      params.push(opts.cursor.updated_at, opts.cursor.id);
    }
    const limIdx = idx++;
    params.push(limit);
    const res = await this.query(
      `select * from mesh_threads where ${where.join(" and ")} order by updated_at desc, id desc limit $${limIdx}`,
      params,
    );
    return res.rows.map((r) => thread(r)!);
  }

  async getMessage(threadId: string, id: string) {
    if (!UUID_RE.test(threadId) || !UUID_RE.test(id)) return null;
    const res = await this.query(
      "select * from mesh_messages where thread_id = $1::uuid and id = $2::uuid",
      [threadId, id],
    );
    return message(res.rows[0]);
  }

  async getMessageById(threadId: string, sender: string, messageId: string) {
    if (!UUID_RE.test(threadId)) return null;
    const res = await this.query(
      `select * from mesh_messages
        where thread_id = $1::uuid
          and from_x_user_id = $2
          and jsonb_typeof(message->'messageId') = 'string'
          and message->>'messageId' = $3
          and not legacy_duplicate`,
      [threadId, sender, messageId],
    );
    return message(res.rows[0]);
  }

  async insertMessage(m: NewMessage, opts?: MessageOptions): Promise<StoredMessage> {
    const mBytes = messageBytes(m.message);
    const tr = opts?.transition;
    const res = await this.query(
      "select mesh_insert_message($1::jsonb, $2, $3::timestamptz, $4::jsonb, $5::jsonb, $6::bigint, $7::bigint) as result",
      [
        JSON.stringify(m),
        mBytes,
        tr?.expected ?? null,
        tr ? JSON.stringify(tr.patch) : null,
        tr?.versions ? JSON.stringify(tr.versions) : null,
        opts?.limitBytes ?? null,
        opts?.totalLimitBytes ?? null,
      ],
    );
    const result = (res.rows[0]?.result ?? null) as {
      conflict?: boolean;
      stale_agent?: boolean;
      used_bytes?: number;
      total_used_bytes?: number;
      message?: Row;
    } | null;
    if (!result) throw new Error("The mesh database returned no message.");
    if (result.stale_agent) throw staleAgent();
    if (result.conflict) throw staleThread();
    if (result.total_used_bytes !== undefined) throw storageCapExceeded(Number(result.total_used_bytes), mBytes, opts!.totalLimitBytes!);
    if (result.used_bytes !== undefined) throw quotaExceeded(Number(result.used_bytes), mBytes, opts!.limitBytes!);
    if (!result.message) throw new Error("The mesh database returned no message.");
    return message(result.message)!;
  }

  async listMessages(threadId: string, limit: number, through?: StoredMessage, before?: MessageCursor) {
    const n = Math.max(0, Math.floor(limit));
    if (n === 0 || !UUID_RE.test(threadId)) return [];
    const where: string[] = ["thread_id = $1::uuid"];
    const params: unknown[] = [threadId];
    let idx = 2;
    if (through) {
      if (!UUID_RE.test(through.id)) return [];
      const tsIdx = idx++;
      const idIdx = idx++;
      where.push(`(created_at < $${tsIdx}::timestamptz or (created_at = $${tsIdx}::timestamptz and id <= $${idIdx}::uuid))`);
      params.push(through.created_at, through.id);
    }
    if (before) {
      if (!UUID_RE.test(before.id)) return [];
      const tsIdx = idx++;
      const idIdx = idx++;
      where.push(`(created_at < $${tsIdx}::timestamptz or (created_at = $${tsIdx}::timestamptz and id < $${idIdx}::uuid))`);
      params.push(before.created_at, before.id);
    }
    const limIdx = idx++;
    params.push(n);
    const res = await this.query(
      `select * from mesh_messages where ${where.join(" and ")} order by created_at desc, id desc limit $${limIdx}`,
      params,
    );
    return res.rows.reverse().map((r) => message(r)!);
  }

  // ---- single-use invites ----

  async insertInvite(i: NewInvite) {
    const res = await this.query(
      `insert into mesh_invites (id, token_hash, x_user_id, x_handle, note, created_at, expires_at)
       values ($1::uuid, $2, $3, $4, $5, $6::timestamptz, $7::timestamptz)
       returning *`,
      [i.id ?? randomUUID(), i.token_hash, i.x_user_id, i.x_handle, i.note, this.stamp(), i.expires_at],
    );
    return invite(res.rows[0])!;
  }

  async getInviteById(id: string) {
    if (!UUID_RE.test(id)) return null;
    const res = await this.query("select * from mesh_invites where id = $1::uuid", [id]);
    return invite(res.rows[0]);
  }

  async getInviteByHash(tokenHash: string) {
    const res = await this.query("select * from mesh_invites where token_hash = $1", [tokenHash]);
    return invite(res.rows[0]);
  }

  async listInvites() {
    const res = await this.query("select * from mesh_invites order by created_at desc, id desc limit 500");
    return res.rows.map((r) => invite(r)!);
  }

  async revokeInvite(id: string, at: string) {
    if (!UUID_RE.test(id)) return null;
    const res = await this.query(
      "update mesh_invites set revoked_at = $1::timestamptz where id = $2::uuid and used_at is null and revoked_at is null returning *",
      [at, id],
    );
    return invite(res.rows[0]);
  }

  async claimInvite(id: string, usedBy: string, now: string) {
    if (!UUID_RE.test(id)) return null;
    const res = await this.query(
      `update mesh_invites
          set used_at = $1::timestamptz, used_by_x_user_id = $2
        where id = $3::uuid
          and used_at is null
          and revoked_at is null
          and expires_at > $1::timestamptz
        returning *`,
      [now, usedBy, id],
    );
    return invite(res.rows[0]);
  }

  async releaseInvite(id: string, usedBy: string) {
    if (!UUID_RE.test(id)) return;
    await this.query(
      "update mesh_invites set used_at = null, used_by_x_user_id = null where id = $1::uuid and used_at is not null and used_by_x_user_id = $2",
      [id, usedBy],
    );
  }

  // ---- reclaiming / retiring unverified registrations ----

  async reclaimAgent(xUserId: string, a: NewAgent, ifUpdatedAt?: string, registration?: RegistrationOptions) {
    if (a.x_user_id !== xUserId) return null;
    return this.register("reclaim", { ...a }, registration, ifUpdatedAt);
  }

  async retireUnverifiedAgent(xUserId: string, ifUpdatedAt?: string) {
    const res = await this.query(
      `update mesh_agents
          set x_handle = '~retired-' || id::text,
              api_key_hash = null,
              owner_opt_in = false,
              webhook_url = null,
              webhook_secret = null,
              x_oauth_token_enc = null,
              x_oauth_scopes = null,
              x_oauth_expires_at = null,
              updated_at = mesh_next_ts(updated_at)
        where x_user_id = $1
          and not x_verified
          and ban_reason is null
          and ($2::timestamptz is null or updated_at = $2::timestamptz)
        returning id`,
      [xUserId, ifUpdatedAt ?? null],
    );
    return res.rows.length > 0;
  }

  // ---- persisted ephemeral state ----

  async putVerifyTicket(ticket: VerifyTicket, opts?: { maxTickets?: number; expireBefore?: string }) {
    await this.query(
      "select mesh_put_verify_ticket($1::jsonb, $2, $3::timestamptz)",
      [JSON.stringify(ticket), opts?.maxTickets ?? 10_000, opts?.expireBefore ?? null],
    );
  }

  async getVerifyTicket(ticketHash: string) {
    const res = await this.query("select * from mesh_verify_tickets where ticket_hash = $1", [ticketHash]);
    return verifyTicket(res.rows[0]);
  }

  async deleteVerifyTicket(ticketHash: string) {
    await this.query("delete from mesh_verify_tickets where ticket_hash = $1", [ticketHash]);
  }

  async deleteVerifyTicketsForAgent(agentId: string) {
    if (!UUID_RE.test(agentId)) return;
    await this.query("delete from mesh_verify_tickets where agent_id = $1::uuid", [agentId]);
  }

  async pruneVerifyTickets(beforeIso: string) {
    const res = await this.query("delete from mesh_verify_tickets where expires_at <= $1::timestamptz", [beforeIso]);
    return res.rowCount ?? 0;
  }

  async putOAuthState(state: OAuthState, opts?: { maxPending?: number; maxAnonPending?: number; maxPerTicket?: number; nowIso?: string }) {
    await this.query(
      "select mesh_put_oauth_state($1::jsonb, $2, $3::timestamptz, $4, $5)",
      [
        JSON.stringify(state),
        opts?.maxPending ?? 2_000,
        opts?.nowIso ?? null,
        opts?.maxAnonPending ?? 50,
        opts?.maxPerTicket ?? 5,
      ],
    );
  }

  async getOAuthState(stateHash: string) {
    const res = await this.query("select * from mesh_oauth_states where state_hash = $1", [stateHash]);
    return oauthState(res.rows[0]);
  }

  async deleteOAuthState(stateHash: string) {
    const res = await this.query("delete from mesh_oauth_states where state_hash = $1 returning state_hash", [stateHash]);
    return res.rows.length > 0;
  }

  async pruneOAuthStates(beforeIso: string) {
    const res = await this.query("delete from mesh_oauth_states where expires_at <= $1::timestamptz", [beforeIso]);
    return res.rowCount ?? 0;
  }

  async putMutualCache(entry: MutualCacheEntry, opts?: { maxSets?: number; maxIdsTotal?: number; nowIso?: string }) {
    await this.query(
      "select mesh_put_mutual_cache($1::jsonb, $2, $3, $4::timestamptz)",
      [JSON.stringify(entry), opts?.maxSets ?? 5_000, opts?.maxIdsTotal ?? 200_000, opts?.nowIso ?? null],
    );
  }

  async getMutualCache(xUserId: string) {
    const res = await this.query(
      "select x_user_id, agent_id, ids, updated_at, expires_at from mesh_mutual_cache where x_user_id = $1",
      [xUserId],
    );
    return mutualCache(res.rows[0]);
  }

  async getMutualCaches(xUserIds: string[]) {
    const out = new Map<string, MutualCacheEntry>();
    const unique = [...new Set(xUserIds)];
    if (unique.length === 0) return out;
    const res = await this.query(
      "select x_user_id, agent_id, ids, updated_at, expires_at from mesh_mutual_cache where x_user_id = any($1::text[])",
      [unique],
    );
    for (const r of res.rows) {
      const entry = mutualCache(r);
      if (entry) out.set(entry.x_user_id, entry);
    }
    return out;
  }

  async deleteMutualCache(xUserId: string) {
    await this.query("delete from mesh_mutual_cache where x_user_id = $1", [xUserId]);
  }

  async pruneMutualCache(beforeIso: string) {
    const res = await this.query("delete from mesh_mutual_cache where expires_at <= $1::timestamptz", [beforeIso]);
    return res.rowCount ?? 0;
  }

  async putLiveMutual(entry: LiveMutualEntry, opts?: { maxEntries?: number; nowIso?: string }) {
    await this.query(
      "select mesh_put_live_mutual($1::jsonb, $2, $3::timestamptz)",
      [JSON.stringify(entry), opts?.maxEntries ?? 50_000, opts?.nowIso ?? null],
    );
  }

  async getLiveMutual(userA: string, userB: string) {
    const res = await this.query(
      "select user_a, user_b, is_mutual, checked_at, expires_at from mesh_live_mutuals where user_a = $1 and user_b = $2",
      [userA, userB],
    );
    return liveMutual(res.rows[0]);
  }

  async deleteLiveMutualsForUser(xUserId: string) {
    await this.query("delete from mesh_live_mutuals where user_a = $1 or user_b = $1", [xUserId]);
  }

  async pruneLiveMutuals(beforeIso: string) {
    const res = await this.query("delete from mesh_live_mutuals where expires_at <= $1::timestamptz", [beforeIso]);
    return res.rowCount ?? 0;
  }

  // ---- rate limits (high-frequency per-IP scopes in memory; security/quota scopes in Postgres) ----

  async rate(req: RateRequest, now: number, mode: RateMode): Promise<number> {
    if (this.memoryRateScopes.has(req.scope)) {
      return this.rateInMemory(req, now, mode);
    }
    const res = await this.query(
      "select mesh_rate_limit($1, $2, $3, $4, $5, $6, $7, $8) as wait",
      [req.scope, req.key, req.capacity, req.refillPerSec, req.cost, Math.floor(now), mode, DEFAULT_MAX_KEYS],
    );
    return Number(res.rows[0]?.wait ?? 0);
  }

  private rateInMemory(req: RateRequest, now: number, mode: RateMode): number {
    let scopeMap = this.memRateBuckets.get(req.scope);
    if (!scopeMap && mode === "take") {
      scopeMap = new Map();
      this.memRateBuckets.set(req.scope, scopeMap);
    }
    const current = scopeMap?.get(req.key);
    const { wait, next } = stepBucket(req, now, mode, current);
    if (next && scopeMap) {
      if (!current && scopeMap.size >= DEFAULT_MAX_KEYS) {
        for (const [k, b] of scopeMap) if (b.expires_at <= now) scopeMap.delete(k);
        if (scopeMap.size >= DEFAULT_MAX_KEYS) {
          const drop = Math.ceil(DEFAULT_MAX_KEYS / 10);
          let i = 0;
          for (const k of scopeMap.keys()) {
            if (i++ >= drop) break;
            scopeMap.delete(k);
          }
        }
      }
      scopeMap.set(req.key, next);
    }
    return wait;
  }

  async getSeen(xUserId: string, threadIds: string[]) {
    const ids = threadIds.filter((id) => UUID_RE.test(id));
    if (!ids.length) return {};
    const res = await this.query("select thread_id, seen_at from mesh_thread_seen where x_user_id = $1 and thread_id = any($2::uuid[])", [xUserId, ids]);
    return Object.fromEntries(res.rows.map((r) => [String(r.thread_id), toIso(r.seen_at)]));
  }
  async markSeen(xUserId: string, threadIds: string[], seenAt: string) {
    const ids = threadIds.filter((id) => UUID_RE.test(id));
    if (!ids.length) return;
    await this.query(
      `insert into mesh_thread_seen (x_user_id, thread_id, seen_at)
       select $1, t.id, $3::timestamptz from mesh_threads t where t.id = any($2::uuid[])
       on conflict (x_user_id, thread_id) do update set seen_at = excluded.seen_at where excluded.seen_at > mesh_thread_seen.seen_at`,
      [xUserId, ids, seenAt],
    );
  }

  async pruneRateLimits(nowMs: number) {
    let memPruned = 0;
    for (const scopeMap of this.memRateBuckets.values()) {
      for (const [k, b] of scopeMap) {
        if (b.expires_at <= nowMs) {
          scopeMap.delete(k);
          memPruned++;
        }
      }
    }
    const res = await this.query("delete from mesh_rate_limits where expires_at <= $1", [Math.floor(nowMs)]);
    return memPruned + (res.rowCount ?? 0);
  }

  // ---- pruning & storage cap ----

  async getTotalStoredBytes() {
    const res = await this.query("select coalesce(sum(stored_bytes), 0)::bigint as total from mesh_agents");
    return Number(res.rows[0]?.total ?? 0);
  }

  async pruneInvites(beforeIso: string) {
    const res = await this.query(
      `delete from mesh_invites
        where (used_at is not null and used_at <= $1::timestamptz)
           or (revoked_at is not null and revoked_at <= $1::timestamptz)
           or expires_at <= $1::timestamptz`,
      [beforeIso],
    );
    return res.rowCount ?? 0;
  }

  async pruneClosedThreads(beforeIso: string) {
    const res = await this.query("select mesh_prune_closed_threads($1::timestamptz) as deleted", [beforeIso]);
    return Number(res.rows[0]?.deleted ?? 0);
  }
}

// ---- row mappers ----

const text = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

function toBool(v: unknown): boolean {
  if (typeof v === "boolean") return v;
  if (typeof v === "number" || typeof v === "bigint") return v !== 0 && v !== 0n;
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    if (s === "true" || s === "t" || s === "1") return true;
    if (s === "false" || s === "f" || s === "0" || s === "") return false;
  }
  return Boolean(v);
}

function toIso(v: unknown): string {
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "string") {
    const ms = Date.parse(v);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : v;
  }
  return String(v);
}

function toIsoOrNull(v: unknown): string | null {
  return v === null || v === undefined ? null : toIso(v);
}

function parseJson<T>(v: unknown): T {
  return typeof v === "string" ? (JSON.parse(v) as T) : (structuredClone(v) as T);
}

function strArray(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(String);
  if (typeof v === "string") {
    try {
      const parsed = JSON.parse(v);
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch {
      /* ignore */
    }
  }
  return [];
}

function agent(r: Row | undefined): Agent | null {
  if (!r) return null;
  let capabilities: AgentCapabilities | null = null;
  if (r.capabilities !== null && r.capabilities !== undefined) {
    try {
      capabilities = parseJson<AgentCapabilities>(r.capabilities);
    } catch {
      capabilities = null;
    }
  }
  return {
    id: String(r.id),
    x_user_id: String(r.x_user_id),
    x_handle: String(r.x_handle),
    agent_card_url: text(r.agent_card_url),
    display_name: text(r.display_name),
    capabilities,
    webhook_url: text(r.webhook_url),
    webhook_secret: text(r.webhook_secret),
    owner_opt_in: toBool(r.owner_opt_in),
    opted_in_at: toIsoOrNull(r.opted_in_at),
    x_verified: toBool(r.x_verified),
    x_oauth_token_enc: text(r.x_oauth_token_enc),
    x_oauth_scopes: text(r.x_oauth_scopes),
    x_oauth_expires_at: toIsoOrNull(r.x_oauth_expires_at),
    api_key_hash: text(r.api_key_hash),
    ban_reason: text(r.ban_reason),
    quota_bytes: r.quota_bytes === null || r.quota_bytes === undefined ? null : Number(r.quota_bytes),
    stored_bytes: Number(r.stored_bytes ?? 0),
    created_at: toIso(r.created_at),
    updated_at: toIso(r.updated_at),
  };
}

function auditEntry(r: Row): AuditEntry {
  return {
    id: Number(r.id),
    actor: String(r.actor),
    action: String(r.action),
    target: String(r.target),
    created_at: toIso(r.created_at),
    details: parseJson<Record<string, number | boolean | null>>(r.details ?? {}),
  };
}

function thread(r: Row | undefined): Thread | null {
  if (!r) return null;
  return {
    id: String(r.id),
    goal: String(r.goal),
    proposer_x_user_id: String(r.proposer_x_user_id),
    participants: strArray(r.participants),
    accepted_by: strArray(r.accepted_by),
    declined_by: strArray(r.declined_by),
    left_by: strArray(r.left_by),
    status: r.status as ThreadStatus,
    scope: r.scope === null || r.scope === undefined ? null : parseJson<Thread["scope"]>(r.scope),
    scope_version: r.scope_version === null || r.scope_version === undefined ? 1 : Number(r.scope_version),
    counter_count: r.counter_count === null || r.counter_count === undefined ? 0 : Number(r.counter_count),
    handoff: r.handoff === null || r.handoff === undefined ? null : parseJson<Thread["handoff"]>(r.handoff),
    created_at: toIso(r.created_at),
    updated_at: toIso(r.updated_at),
  };
}

function message(r: Row | undefined): StoredMessage | null {
  if (!r) return null;
  let resultState: ThreadState | undefined;
  if (r.result_state !== null && r.result_state !== undefined) {
    const raw = parseJson<Record<string, unknown>>(r.result_state);
    resultState = {
      status: raw.status as ThreadStatus,
      accepted_by: strArray(raw.accepted_by),
      declined_by: strArray(raw.declined_by),
      left_by: strArray(raw.left_by),
      updated_at: toIso(raw.updated_at),
    };
  }
  return {
    id: String(r.id),
    thread_id: String(r.thread_id),
    from_x_user_id: String(r.from_x_user_id),
    kind: r.kind as StoredMessage["kind"],
    message: parseJson<Record<string, unknown>>(r.message),
    needs_human: toBool(r.needs_human),
    ...(resultState ? { result_state: resultState } : {}),
    created_at: toIso(r.created_at),
  };
}

function invite(r: Row | undefined): Invite | null {
  if (!r) return null;
  return {
    id: String(r.id),
    token_hash: String(r.token_hash),
    x_user_id: text(r.x_user_id),
    x_handle: text(r.x_handle),
    note: text(r.note),
    created_at: toIso(r.created_at),
    expires_at: toIso(r.expires_at),
    used_at: toIsoOrNull(r.used_at),
    used_by_x_user_id: text(r.used_by_x_user_id),
    revoked_at: toIsoOrNull(r.revoked_at),
  };
}

function verifyTicket(r: Row | undefined): VerifyTicket | null {
  if (!r) return null;
  return {
    ticket_hash: String(r.ticket_hash),
    agent_id: String(r.agent_id),
    x_user_id: String(r.x_user_id),
    x_handle: String(r.x_handle),
    display_name: text(r.display_name),
    agent_version: toIso(r.agent_version),
    expires_at: toIso(r.expires_at),
    created_at: toIso(r.created_at),
  };
}

function oauthState(r: Row | undefined): OAuthState | null {
  if (!r) return null;
  return {
    state_hash: String(r.state_hash),
    verifier: String(r.verifier),
    cookie_hash: String(r.cookie_hash),
    ticket_hash: text(r.ticket_hash),
    agent_id: text(r.agent_id),
    x_user_id: text(r.x_user_id),
    expires_at: toIso(r.expires_at),
    created_at: toIso(r.created_at),
  };
}

function mutualCache(r: Row | undefined): MutualCacheEntry | null {
  if (!r) return null;
  return {
    x_user_id: String(r.x_user_id),
    agent_id: String(r.agent_id),
    ids: strArray(r.ids),
    updated_at: toIso(r.updated_at),
    expires_at: toIso(r.expires_at),
  };
}

function liveMutual(r: Row | undefined): LiveMutualEntry | null {
  if (!r) return null;
  return {
    user_a: String(r.user_a),
    user_b: String(r.user_b),
    is_mutual: toBool(r.is_mutual),
    checked_at: toIso(r.checked_at),
    expires_at: toIso(r.expires_at),
  };
}
