#!/usr/bin/env node
// SQLite -> Neon Postgres cutover and verification script.
//
// Modes:
//   (default)  Dry-run: reads SQLite, prints per-table row counts and deterministic checksums. Makes NO writes.
//   --apply    Copies all tables from SQLite into Postgres in a single transaction in FK-safe order.
//              Refuses to write into a non-empty target unless --force is also passed.
//   --force    With --apply, atomically truncates target mesh_* tables before copying.
//   --verify   Compares per-table row counts, total stored_bytes, and deterministic checksums between SQLite and Postgres.
//
// Reads DATABASE_URL from the environment for --apply and --verify, and NEVER logs it.
//
// Usage:
//   node scripts/cutover-sqlite-to-neon.mjs [--sqlite ./data/mesh.db]
//   DATABASE_URL="postgresql://..." node scripts/cutover-sqlite-to-neon.mjs --sqlite ./data/mesh.db --apply [--force]
//   DATABASE_URL="postgresql://..." node scripts/cutover-sqlite-to-neon.mjs --sqlite ./data/mesh.db --verify
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createNeonExecutor, redactDatabaseSecrets } from "./migrate-neon.mjs";

/** Tables copied in strict FK-safe order. */
export const CUTOVER_TABLES = [
  "mesh_agents",
  "mesh_threads",
  "mesh_messages",
  "mesh_invites",
  "mesh_admin_audit",
  "mesh_verify_tickets",
  "mesh_oauth_states",
  "mesh_mutual_cache",
  "mesh_live_mutuals",
  "mesh_rate_limits",
];

const THREAD_OVERHEAD_BYTES = 256;
const MESSAGE_OVERHEAD_BYTES = 128;

function computeThreadBytes(goal, participants) {
  return Buffer.byteLength(goal) + Buffer.byteLength(JSON.stringify(participants)) + THREAD_OVERHEAD_BYTES;
}

function computeMessageBytes(message) {
  return Buffer.byteLength(JSON.stringify(message)) + MESSAGE_OVERHEAD_BYTES;
}

function loadSqlite() {
  const original = process.emitWarning;
  process.emitWarning = (warning, ...rest) => {
    const text = typeof warning === "string" ? warning : warning.message;
    const first = rest[0];
    const type = typeof first === "string" ? first : (first?.type ?? warning?.name);
    if (type === "ExperimentalWarning" && /sqlite/i.test(text)) return;
    original.call(process, warning, ...rest);
  };
  try {
    const mod = typeof process.getBuiltinModule === "function" ? process.getBuiltinModule("node:sqlite") : undefined;
    if (!mod?.DatabaseSync) {
      throw new Error(`Node >= 22.5 (built-in node:sqlite) is required; this is ${process.version}.`);
    }
    return mod;
  } finally {
    process.emitWarning = original;
  }
}

/** Recursively sorts object keys so SQLite JSON text and Postgres jsonb hash identically. */
export function canonicalizeValue(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "bigint") return Number.isSafeInteger(Number(v)) ? Number(v) : v.toString();
  if (v instanceof Uint8Array) return Buffer.from(v).toString("base64");
  if (Array.isArray(v)) return v.map(canonicalizeValue);
  if (typeof v === "object") {
    const out = {};
    for (const k of Object.keys(v).sort()) {
      const val = v[k];
      if (val !== undefined) out[k] = canonicalizeValue(val);
    }
    return out;
  }
  return v;
}

function asText(v) {
  if (v === null || v === undefined) return null;
  if (v instanceof Uint8Array) return Buffer.from(v).toString("utf8");
  return String(v);
}

function toBool(v) {
  if (typeof v === "boolean") return v;
  if (typeof v === "number" || typeof v === "bigint") return v !== 0 && v !== 0n;
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    if (s === "true" || s === "t" || s === "1") return true;
    if (s === "false" || s === "f" || s === "0" || s === "") return false;
  }
  return Boolean(v);
}

function toIso(v) {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString();
  const s = asText(v);
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : s;
}

function parseJsonMaybe(v) {
  if (v === null || v === undefined) return null;
  if (v instanceof Uint8Array) return JSON.parse(Buffer.from(v).toString("utf8"));
  return typeof v === "string" ? JSON.parse(v) : v;
}

function toStrArray(v) {
  if (Array.isArray(v)) return v.map((x) => asText(x) ?? "");
  if (v instanceof Uint8Array) return JSON.parse(Buffer.from(v).toString("utf8")).map(String);
  if (typeof v === "string") return JSON.parse(v).map(String);
  return [];
}

function normalizeResultState(raw) {
  const parsed = parseJsonMaybe(raw);
  if (!parsed) return null;
  return canonicalizeValue({
    status: String(parsed.status),
    accepted_by: toStrArray(parsed.accepted_by),
    declined_by: toStrArray(parsed.declined_by),
    left_by: toStrArray(parsed.left_by),
    updated_at: toIso(parsed.updated_at),
  });
}

function normalizeRow(table, r) {
  switch (table) {
    case "mesh_agents":
      return {
        id: asText(r.id),
        x_user_id: asText(r.x_user_id),
        x_handle: asText(r.x_handle),
        agent_card_url: asText(r.agent_card_url),
        display_name: asText(r.display_name),
        capabilities: canonicalizeValue(parseJsonMaybe(r.capabilities)),
        webhook_url: asText(r.webhook_url),
        webhook_secret: asText(r.webhook_secret),
        owner_opt_in: toBool(r.owner_opt_in),
        opted_in_at: toIso(r.opted_in_at),
        x_verified: toBool(r.x_verified),
        x_oauth_token_enc: asText(r.x_oauth_token_enc),
        x_oauth_scopes: asText(r.x_oauth_scopes),
        x_oauth_expires_at: toIso(r.x_oauth_expires_at),
        api_key_hash: asText(r.api_key_hash),
        ban_reason: asText(r.ban_reason),
        quota_bytes: r.quota_bytes == null ? null : Number(r.quota_bytes),
        stored_bytes: Number(r.stored_bytes ?? 0),
        created_at: toIso(r.created_at),
        updated_at: toIso(r.updated_at),
      };
    case "mesh_threads":
      return {
        id: asText(r.id),
        goal: asText(r.goal),
        proposer_x_user_id: asText(r.proposer_x_user_id),
        participants: toStrArray(r.participants),
        accepted_by: toStrArray(r.accepted_by),
        declined_by: toStrArray(r.declined_by),
        left_by: toStrArray(r.left_by),
        status: asText(r.status),
        created_at: toIso(r.created_at),
        updated_at: toIso(r.updated_at),
      };
    case "mesh_messages":
      return {
        id: asText(r.id),
        thread_id: asText(r.thread_id),
        from_x_user_id: asText(r.from_x_user_id),
        kind: asText(r.kind),
        message: canonicalizeValue(parseJsonMaybe(r.message)),
        needs_human: toBool(r.needs_human),
        legacy_duplicate: toBool(r.legacy_duplicate),
        result_state: normalizeResultState(r.result_state),
        created_at: toIso(r.created_at),
      };
    case "mesh_invites":
      return {
        id: asText(r.id),
        token_hash: asText(r.token_hash),
        x_user_id: asText(r.x_user_id),
        x_handle: asText(r.x_handle),
        note: asText(r.note),
        created_at: toIso(r.created_at),
        expires_at: toIso(r.expires_at),
        used_at: toIso(r.used_at),
        used_by_x_user_id: asText(r.used_by_x_user_id),
        revoked_at: toIso(r.revoked_at),
      };
    case "mesh_admin_audit":
      return {
        id: Number(r.id),
        actor: asText(r.actor),
        action: asText(r.action),
        target: asText(r.target),
        created_at: toIso(r.created_at),
        details: canonicalizeValue(parseJsonMaybe(r.details) ?? {}),
      };
    case "mesh_verify_tickets":
      return {
        ticket_hash: asText(r.ticket_hash),
        agent_id: asText(r.agent_id),
        x_user_id: asText(r.x_user_id),
        x_handle: asText(r.x_handle),
        display_name: asText(r.display_name),
        agent_version: toIso(r.agent_version),
        expires_at: toIso(r.expires_at),
        created_at: toIso(r.created_at),
      };
    case "mesh_oauth_states":
      return {
        state_hash: asText(r.state_hash),
        verifier: asText(r.verifier),
        cookie_hash: asText(r.cookie_hash),
        ticket_hash: asText(r.ticket_hash),
        agent_id: asText(r.agent_id),
        x_user_id: asText(r.x_user_id),
        expires_at: toIso(r.expires_at),
        created_at: toIso(r.created_at),
      };
    case "mesh_mutual_cache": {
      const ids = toStrArray(r.ids);
      return {
        x_user_id: asText(r.x_user_id),
        agent_id: asText(r.agent_id),
        ids,
        id_count: Number(r.id_count ?? ids.length),
        updated_at: toIso(r.updated_at),
        expires_at: toIso(r.expires_at),
      };
    }
    case "mesh_live_mutuals":
      return {
        user_a: asText(r.user_a),
        user_b: asText(r.user_b),
        is_mutual: toBool(r.is_mutual),
        checked_at: toIso(r.checked_at),
        expires_at: toIso(r.expires_at),
      };
    case "mesh_rate_limits":
      return {
        scope: asText(r.scope),
        key: asText(r.key),
        // Round float noise beyond 9 decimal places so SQLite REAL and Postgres DOUBLE PRECISION match.
        tokens: Number(Number(r.tokens).toFixed(9)),
        updated_at: Number(r.updated_at),
        expires_at: Number(r.expires_at),
      };
    default:
      throw new Error(`Unknown table: ${table}`);
  }
}

function sortKey(table, row) {
  switch (table) {
    case "mesh_agents":
    case "mesh_threads":
    case "mesh_messages":
    case "mesh_invites":
      return row.id;
    case "mesh_admin_audit":
      return String(row.id).padStart(20, "0");
    case "mesh_verify_tickets":
      return row.ticket_hash;
    case "mesh_oauth_states":
      return row.state_hash;
    case "mesh_mutual_cache":
      return row.x_user_id;
    case "mesh_live_mutuals":
      return `${row.user_a}\u0000${row.user_b}`;
    case "mesh_rate_limits":
      return `${row.scope}\u0000${row.key}`;
    default:
      return "";
  }
}

export function checksumTable(table, rows) {
  // Deterministic UTF-16 code-unit order (locale-independent across hosts and engines).
  const sorted = [...rows].sort((a, b) => {
    const ka = sortKey(table, a);
    const kb = sortKey(table, b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  const h = createHash("sha256");
  for (const row of sorted) {
    h.update(JSON.stringify(row));
    h.update("\n");
  }
  return { count: sorted.length, checksum: h.digest("hex") };
}

function readSqliteSnapshot(sqlitePath) {
  const { DatabaseSync } = loadSqlite();
  const db = new DatabaseSync(resolve(sqlitePath), { readOnly: true });
  try {
    const existingTables = new Set(
      db.prepare("select name from sqlite_master where type = 'table'").all().map((r) => String(r.name)),
    );
    const data = {};
    for (const table of CUTOVER_TABLES) {
      if (!existingTables.has(table)) {
        data[table] = [];
        continue;
      }
      const rawRows = db.prepare(`select * from ${table}`).all();
      data[table] = rawRows.map((r) => normalizeRow(table, r));
    }
    return data;
  } finally {
    db.close();
  }
}

async function readPostgresSnapshot(executor) {
  const data = {};
  for (const table of CUTOVER_TABLES) {
    const res = await executor.query(`select * from ${table}`);
    data[table] = res.rows.map((r) => normalizeRow(table, r));
  }
  return data;
}

function summarizeSnapshot(data) {
  const tables = {};
  for (const table of CUTOVER_TABLES) {
    tables[table] = checksumTable(table, data[table]);
  }
  const totalStoredBytes = data.mesh_agents.reduce((sum, a) => sum + Number(a.stored_bytes ?? 0), 0);
  return { tables, totalStoredBytes };
}

/** Dry-run: reads SQLite, prints/returns per-table row counts and checksums, makes NO writes. */
export function dryRunCutover(sqlitePath) {
  const data = readSqliteSnapshot(sqlitePath);
  const { tables, totalStoredBytes } = summarizeSnapshot(data);
  return { mode: "dry-run", sqlitePath: resolve(sqlitePath), totalStoredBytes, tables };
}

async function getTargetTableCounts(executor) {
  const sql = CUTOVER_TABLES.map((t) => `select '${t}' as table_name, count(*)::bigint as n from ${t}`).join(" union all ");
  const res = await executor.query(sql);
  const nonEmpty = [];
  for (const r of res.rows) {
    const n = Number(r.n ?? 0);
    if (n > 0) nonEmpty.push({ table: String(r.table_name), count: n });
  }
  return nonEmpty;
}

const NON_EMPTY_GUARD_SQL = `do $$
begin
  if ${CUTOVER_TABLES.map((t) => `exists (select 1 from ${t})`).join(" or ")} then
    raise exception 'Target Postgres database is not empty; pass --force to overwrite.';
  end if;
end $$;`;

const TRUNCATE_ALL_SQL = `truncate table ${[...CUTOVER_TABLES].reverse().join(", ")} restart identity cascade`;

/**
 * Copies all SQLite rows into Postgres inside a single transaction in FK-safe order.
 * Refuses to write into a non-empty target unless `{ force: true }` is explicitly passed.
 * With `{ force: true }`, atomically truncates all mesh_* tables in the same transaction before loading.
 */
export async function applyCutover(sqlitePath, executor, opts = {}) {
  const force = Boolean(opts?.force);
  if (!force) {
    const nonEmpty = await getTargetTableCounts(executor);
    if (nonEmpty.length > 0) {
      const detail = nonEmpty.map((e) => `${e.table}=${e.count}`).join(", ");
      throw new Error(`Refusing to apply cutover to non-empty Postgres target (${detail}). Pass --force to replace existing data.`);
    }
  }

  const data = readSqliteSnapshot(sqlitePath);
  const { tables, totalStoredBytes } = summarizeSnapshot(data);
  const queries = [];

  if (force) {
    queries.push({ sql: TRUNCATE_ALL_SQL, params: [] });
  } else {
    queries.push({ sql: NON_EMPTY_GUARD_SQL, params: [] });
  }

  for (const a of data.mesh_agents) {
    queries.push({
      sql: `insert into mesh_agents (
              id, x_user_id, x_handle, agent_card_url, display_name, capabilities,
              webhook_url, webhook_secret, owner_opt_in, opted_in_at, x_verified,
              x_oauth_token_enc, x_oauth_scopes, x_oauth_expires_at,
              api_key_hash, ban_reason, quota_bytes, stored_bytes, created_at, updated_at
            ) values (
              $1::uuid, $2, $3, $4, $5, $6::jsonb,
              $7, $8, $9, $10::timestamptz, $11,
              $12, $13, $14::timestamptz,
              $15, $16, $17::bigint, $18::bigint, $19::timestamptz, $20::timestamptz
            )
            on conflict (id) do update set
              x_user_id = excluded.x_user_id,
              x_handle = excluded.x_handle,
              agent_card_url = excluded.agent_card_url,
              display_name = excluded.display_name,
              capabilities = excluded.capabilities,
              webhook_url = excluded.webhook_url,
              webhook_secret = excluded.webhook_secret,
              owner_opt_in = excluded.owner_opt_in,
              opted_in_at = excluded.opted_in_at,
              x_verified = excluded.x_verified,
              x_oauth_token_enc = excluded.x_oauth_token_enc,
              x_oauth_scopes = excluded.x_oauth_scopes,
              x_oauth_expires_at = excluded.x_oauth_expires_at,
              api_key_hash = excluded.api_key_hash,
              ban_reason = excluded.ban_reason,
              quota_bytes = excluded.quota_bytes,
              stored_bytes = excluded.stored_bytes,
              created_at = excluded.created_at,
              updated_at = excluded.updated_at`,
      params: [
        a.id, a.x_user_id, a.x_handle, a.agent_card_url, a.display_name,
        a.capabilities === null ? null : JSON.stringify(a.capabilities),
        a.webhook_url, a.webhook_secret, a.owner_opt_in, a.opted_in_at, a.x_verified,
        a.x_oauth_token_enc, a.x_oauth_scopes, a.x_oauth_expires_at,
        a.api_key_hash, a.ban_reason, a.quota_bytes, a.stored_bytes, a.created_at, a.updated_at,
      ],
    });
  }

  for (const t of data.mesh_threads) {
    queries.push({
      sql: `insert into mesh_threads (
              id, goal, proposer_x_user_id, participants, accepted_by, declined_by, left_by,
              status, byte_size, created_at, updated_at
            ) values (
              $1::uuid, $2, $3, $4::text[], $5::text[], $6::text[], $7::text[],
              $8, $9, $10::timestamptz, $11::timestamptz
            )
            on conflict (id) do update set
              goal = excluded.goal,
              proposer_x_user_id = excluded.proposer_x_user_id,
              participants = excluded.participants,
              accepted_by = excluded.accepted_by,
              declined_by = excluded.declined_by,
              left_by = excluded.left_by,
              status = excluded.status,
              byte_size = excluded.byte_size,
              created_at = excluded.created_at,
              updated_at = excluded.updated_at`,
      params: [
        t.id, t.goal, t.proposer_x_user_id, t.participants, t.accepted_by, t.declined_by, t.left_by,
        t.status, computeThreadBytes(t.goal, t.participants), t.created_at, t.updated_at,
      ],
    });
  }

  for (const m of data.mesh_messages) {
    queries.push({
      sql: `insert into mesh_messages (
              id, thread_id, from_x_user_id, kind, message, needs_human,
              legacy_duplicate, result_state, byte_size, created_at
            ) values (
              $1::uuid, $2::uuid, $3, $4, $5::jsonb, $6,
              $7, $8::jsonb, $9, $10::timestamptz
            )
            on conflict (id) do update set
              thread_id = excluded.thread_id,
              from_x_user_id = excluded.from_x_user_id,
              kind = excluded.kind,
              message = excluded.message,
              needs_human = excluded.needs_human,
              legacy_duplicate = excluded.legacy_duplicate,
              result_state = excluded.result_state,
              byte_size = excluded.byte_size,
              created_at = excluded.created_at`,
      params: [
        m.id, m.thread_id, m.from_x_user_id, m.kind, JSON.stringify(m.message), m.needs_human,
        m.legacy_duplicate, m.result_state === null ? null : JSON.stringify(m.result_state),
        computeMessageBytes(m.message), m.created_at,
      ],
    });
  }

  for (const inv of data.mesh_invites) {
    queries.push({
      sql: `insert into mesh_invites (
              id, token_hash, x_user_id, x_handle, note, created_at, expires_at,
              used_at, used_by_x_user_id, revoked_at
            ) values (
              $1::uuid, $2, $3, $4, $5, $6::timestamptz, $7::timestamptz,
              $8::timestamptz, $9, $10::timestamptz
            )
            on conflict (id) do update set
              token_hash = excluded.token_hash,
              x_user_id = excluded.x_user_id,
              x_handle = excluded.x_handle,
              note = excluded.note,
              created_at = excluded.created_at,
              expires_at = excluded.expires_at,
              used_at = excluded.used_at,
              used_by_x_user_id = excluded.used_by_x_user_id,
              revoked_at = excluded.revoked_at`,
      params: [
        inv.id, inv.token_hash, inv.x_user_id, inv.x_handle, inv.note, inv.created_at, inv.expires_at,
        inv.used_at, inv.used_by_x_user_id, inv.revoked_at,
      ],
    });
  }

  for (const aud of data.mesh_admin_audit) {
    queries.push({
      sql: `insert into mesh_admin_audit (id, actor, action, target, created_at, details)
            values ($1::bigint, $2, $3, $4, $5::timestamptz, $6::jsonb)
            on conflict (id) do update set
              actor = excluded.actor,
              action = excluded.action,
              target = excluded.target,
              created_at = excluded.created_at,
              details = excluded.details`,
      params: [aud.id, aud.actor, aud.action, aud.target, aud.created_at, JSON.stringify(aud.details)],
    });
  }
  if (data.mesh_admin_audit.length > 0) {
    queries.push({
      sql: `select setval(
              pg_get_serial_sequence('mesh_admin_audit', 'id'),
              greatest(coalesce((select max(id) from mesh_admin_audit), 1), 1),
              true
            )`,
      params: [],
    });
  }

  for (const tk of data.mesh_verify_tickets) {
    queries.push({
      sql: `insert into mesh_verify_tickets (
              ticket_hash, agent_id, x_user_id, x_handle, display_name, agent_version, expires_at, created_at
            ) values (
              $1, $2::uuid, $3, $4, $5, $6::timestamptz, $7::timestamptz, $8::timestamptz
            )
            on conflict (ticket_hash) do update set
              agent_id = excluded.agent_id,
              x_user_id = excluded.x_user_id,
              x_handle = excluded.x_handle,
              display_name = excluded.display_name,
              agent_version = excluded.agent_version,
              expires_at = excluded.expires_at,
              created_at = excluded.created_at`,
      params: [tk.ticket_hash, tk.agent_id, tk.x_user_id, tk.x_handle, tk.display_name, tk.agent_version, tk.expires_at, tk.created_at],
    });
  }

  for (const st of data.mesh_oauth_states) {
    queries.push({
      sql: `insert into mesh_oauth_states (
              state_hash, verifier, cookie_hash, ticket_hash, agent_id, x_user_id, expires_at, created_at
            ) values (
              $1, $2, $3, $4, $5::uuid, $6, $7::timestamptz, $8::timestamptz
            )
            on conflict (state_hash) do update set
              verifier = excluded.verifier,
              cookie_hash = excluded.cookie_hash,
              ticket_hash = excluded.ticket_hash,
              agent_id = excluded.agent_id,
              x_user_id = excluded.x_user_id,
              expires_at = excluded.expires_at,
              created_at = excluded.created_at`,
      params: [st.state_hash, st.verifier, st.cookie_hash, st.ticket_hash, st.agent_id, st.x_user_id, st.expires_at, st.created_at],
    });
  }

  for (const mc of data.mesh_mutual_cache) {
    queries.push({
      sql: `insert into mesh_mutual_cache (
              x_user_id, agent_id, ids, id_count, updated_at, expires_at
            ) values (
              $1, $2::uuid, $3::text[], $4, $5::timestamptz, $6::timestamptz
            )
            on conflict (x_user_id) do update set
              agent_id = excluded.agent_id,
              ids = excluded.ids,
              id_count = excluded.id_count,
              updated_at = excluded.updated_at,
              expires_at = excluded.expires_at`,
      params: [mc.x_user_id, mc.agent_id, mc.ids, mc.id_count, mc.updated_at, mc.expires_at],
    });
  }

  for (const lm of data.mesh_live_mutuals) {
    queries.push({
      sql: `insert into mesh_live_mutuals (user_a, user_b, is_mutual, checked_at, expires_at)
            values ($1, $2, $3, $4::timestamptz, $5::timestamptz)
            on conflict (user_a, user_b) do update set
              is_mutual = excluded.is_mutual,
              checked_at = excluded.checked_at,
              expires_at = excluded.expires_at`,
      params: [lm.user_a, lm.user_b, lm.is_mutual, lm.checked_at, lm.expires_at],
    });
  }

  for (const rl of data.mesh_rate_limits) {
    queries.push({
      sql: `insert into mesh_rate_limits (scope, key, tokens, updated_at, expires_at)
            values ($1, $2, $3, $4::bigint, $5::bigint)
            on conflict (scope, key) do update set
              tokens = excluded.tokens,
              updated_at = excluded.updated_at,
              expires_at = excluded.expires_at`,
      params: [rl.scope, rl.key, rl.tokens, rl.updated_at, rl.expires_at],
    });
  }

  if (queries.length > 0) {
    await executor.transaction(queries);
  }

  return { mode: "apply", sqlitePath: resolve(sqlitePath), totalStoredBytes, tables };
}

/** Compares per-table row counts, total stored_bytes, and deterministic checksums between SQLite and Postgres. */
export async function verifyCutover(sqlitePath, executor) {
  const sqliteData = readSqliteSnapshot(sqlitePath);
  const pgData = await readPostgresSnapshot(executor);
  const sqliteSummary = summarizeSnapshot(sqliteData);
  const pgSummary = summarizeSnapshot(pgData);

  const tables = {};
  let ok = sqliteSummary.totalStoredBytes === pgSummary.totalStoredBytes;
  for (const table of CUTOVER_TABLES) {
    const s = sqliteSummary.tables[table];
    const p = pgSummary.tables[table];
    const match = s.count === p.count && s.checksum === p.checksum;
    if (!match) ok = false;
    tables[table] = {
      sqliteCount: s.count,
      postgresCount: p.count,
      sqliteChecksum: s.checksum,
      postgresChecksum: p.checksum,
      match,
    };
  }

  return {
    mode: "verify",
    ok,
    sqlitePath: resolve(sqlitePath),
    sqliteTotalStoredBytes: sqliteSummary.totalStoredBytes,
    postgresTotalStoredBytes: pgSummary.totalStoredBytes,
    tables,
  };
}

function printReport(report, asJson) {
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  if (report.mode === "verify") {
    console.log(`Cutover verification (${report.ok ? "PASS" : "FAIL"}):`);
    console.log(`  stored_bytes total: sqlite=${report.sqliteTotalStoredBytes}, postgres=${report.postgresTotalStoredBytes}`);
    for (const [table, info] of Object.entries(report.tables)) {
      const status = info.match ? "OK" : "MISMATCH";
      console.log(
        `  [${status}] ${table}: sqlite=${info.sqliteCount} (${info.sqliteChecksum.slice(0, 12)}) | postgres=${info.postgresCount} (${info.postgresChecksum.slice(0, 12)})`,
      );
    }
    return;
  }
  console.log(`Cutover ${report.mode} (${report.sqlitePath}):`);
  console.log(`  stored_bytes total: ${report.totalStoredBytes}`);
  for (const [table, info] of Object.entries(report.tables)) {
    console.log(`  ${table}: ${info.count} rows (sha256=${info.checksum.slice(0, 12)})`);
  }
  if (report.mode === "dry-run") {
    console.log("Dry-run only: no data was written. Pass --apply with DATABASE_URL to copy, then --verify to confirm.");
  }
}

async function main() {
  const args = process.argv.slice(2);
  let sqlitePath = process.env.MESH_SQLITE_PATH?.trim() || "./data/mesh.db";
  let mode = "dry-run";
  let force = false;
  let asJson = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--sqlite" && args[i + 1]) {
      sqlitePath = args[++i];
    } else if (arg === "--apply") {
      mode = "apply";
    } else if (arg === "--force") {
      force = true;
    } else if (arg === "--verify") {
      mode = "verify";
    } else if (arg === "--json") {
      asJson = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node scripts/cutover-sqlite-to-neon.mjs [--sqlite path/to/mesh.db] [--apply [--force] | --verify] [--json]",
      );
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(1);
    }
  }

  if (force && mode !== "apply") {
    console.error("Error: --force is only valid together with --apply.");
    process.exit(1);
  }

  if (mode === "dry-run") {
    const report = dryRunCutover(sqlitePath);
    printReport(report, asJson);
    return;
  }

  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    console.error(`Error: DATABASE_URL environment variable is required for --${mode}.`);
    process.exit(1);
  }

  const executor = createNeonExecutor(databaseUrl);
  if (mode === "apply") {
    const report = await applyCutover(sqlitePath, executor, { force });
    printReport(report, asJson);
  } else {
    const report = await verifyCutover(sqlitePath, executor);
    printReport(report, asJson);
    if (!report.ok) process.exit(1);
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  main().catch((err) => {
    // Never print DATABASE_URL in error output.
    const msg = redactDatabaseSecrets(err instanceof Error ? err.message : String(err), process.env.DATABASE_URL);
    console.error(`Cutover failed: ${msg}`);
    process.exit(1);
  });
}
