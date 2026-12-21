// Persistence. `SqliteStore` (./sqlite-store.ts, a local file) is the default. `SupabaseStore` is
// optional: it talks to the mesh_* tables of a Supabase project (public schema, RLS on,
// service-role only; DDL in supabase/migrations). `MemoryStore` is for tests and throwaway runs.
import { randomUUID } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { DEFAULT_MAX_KEYS, stepBucket, type RateBucket, type RateMode, type RateRequest, type RateStore } from "./ratelimit.js";
import { createNeonPostgresExecutor, POSTGRES_MEMORY_RATE_SCOPES, PostgresStore, type PostgresExecutor, type PostgresQueryResult, type PostgresStoreOptions } from "./postgres-store.js";
import { SqliteStore } from "./sqlite-store.js";
import { inviteUnavailable, normalizeIsoUtc, sameHash, staleThread, staleAgent, handleTaken, messageBytes, quotaExceeded, storageCapExceeded, threadBytes, UUID_RE, xUserIdTaken, type WriteOptions } from "./store-shared.js";

export { createNeonPostgresExecutor, POSTGRES_MEMORY_RATE_SCOPES, PostgresStore, SqliteStore, type PostgresExecutor, type PostgresQueryResult, type PostgresStoreOptions };
export { MESSAGE_OVERHEAD_BYTES, messageBytes, StoreError, THREAD_OVERHEAD_BYTES, threadBytes, type StoreErrorCode, type WriteOptions } from "./store-shared.js";

export type ThreadStatus = "proposed" | "active" | "input_required" | "completed" | "declined" | "canceled";
export type MessageKind = "proposal" | "accept" | "decline" | "update" | "escalation" | "payment_draft" | "status" | "counter";

import type { Handoff } from "./handoff.js";
import type { Scope } from "./scope.js";
export type { Handoff, Scope };

export interface AgentCapabilities {
  tags: string[];
  description: string;
}

export interface Agent {
  id: string;
  x_user_id: string;
  x_handle: string;
  agent_card_url: string | null;
  display_name: string | null;
  capabilities: AgentCapabilities | null;
  webhook_url: string | null;
  webhook_secret: string | null;
  owner_opt_in: boolean;
  opted_in_at: string | null;
  x_verified: boolean;
  /** AES-256-GCM encrypted short-lived X OAuth 2.0 access token (only stored when follows.read is granted). Never logged or returned. */
  x_oauth_token_enc: string | null;
  /** Space-separated X OAuth scopes granted for the stored token. */
  x_oauth_scopes: string | null;
  /** ISO-8601 UTC timestamp when the stored X OAuth access token expires. */
  x_oauth_expires_at: string | null;
  api_key_hash: string | null;
  ban_reason: string | null;
  quota_bytes: number | null;
  /**
   * Bytes this agent has stored: the threads it proposed and the messages it sent (the formula is
   * in store-shared.ts). Kept by the store with every write; it is what the storage quota is
   * measured against. A Supabase database without the quota migration has no such column: read it
   * as 0 there.
   */
  stored_bytes: number;
  created_at: string;
  updated_at: string;
}

export interface AuditEntry {
  id: number;
  actor: string;
  action: string;
  target: string;
  created_at: string;
  details: Record<string, number | boolean | null>;
}
export type NewAuditEntry = Omit<AuditEntry, "id" | "created_at">;

export interface Thread {
  id: string;
  goal: string;
  proposer_x_user_id: string;
  participants: string[];
  accepted_by: string[];
  declined_by: string[];
  left_by: string[];
  status: ThreadStatus;
  /** Structured scope of the goal, or null. Changed only by counter-proposals. */
  scope?: Scope | null;
  /** Starts at 1 and increases by 1 with every counter-proposal. */
  scope_version?: number;
  /** Counter-proposals recorded on this thread. */
  counter_count?: number;
  /** The handoff link given with the proposal, or null. */
  handoff?: Handoff | null;
  created_at: string;
  updated_at: string;
}

export interface StoredMessage {
  id: string;
  thread_id: string;
  from_x_user_id: string;
  kind: MessageKind;
  /** Snapshot of mutable fields for idempotent replies. Never included in message views. */
  result_state?: ThreadState | null;
  /** An A2A Message object. */
  message: Record<string, unknown>;
  needs_human: boolean;
  created_at: string;
}

export type NewAgent = Pick<Agent, "x_user_id" | "x_handle" | "agent_card_url" | "display_name" | "owner_opt_in" | "opted_in_at" | "api_key_hash">;
/** `x_verified` and X OAuth token fields are set only by the X OAuth callback (src/xauth.ts) and cleared on handle change, unlink, ban, or token revocation. */
export type AgentPatch = Partial<Pick<Agent, "x_handle" | "agent_card_url" | "display_name" | "capabilities" | "webhook_url" | "webhook_secret" | "owner_opt_in" | "opted_in_at" | "api_key_hash" | "x_verified" | "x_oauth_token_enc" | "x_oauth_scopes" | "x_oauth_expires_at" | "created_at" | "ban_reason" | "quota_bytes">>;
export type NewThread = Pick<Thread, "goal" | "proposer_x_user_id" | "participants" | "accepted_by" | "status"> & Partial<Pick<Thread, "scope" | "handoff">>;
export type ThreadPatch = Partial<Pick<Thread, "accepted_by" | "declined_by" | "left_by" | "status" | "goal" | "scope" | "scope_version" | "counter_count">>;
export type ThreadState = Pick<Thread, "status" | "accepted_by" | "declined_by" | "left_by" | "updated_at">;
export function threadState({ status, accepted_by, declined_by, left_by, updated_at }: Thread): ThreadState {
  return { status, accepted_by, declined_by, left_by, updated_at };
}
/**
 * Membership change. Before any counter-proposal the proposer counts as agreed (they proposed it).
 * After a counter-proposal, accepted_by holds only the countering agent, so the proposer must accept
 * the new terms too, and the thread activates only when every remaining participant has accepted.
 */
export function participation(t: Thread, id: string, decision: "accept" | "decline" | "leave"): ThreadPatch {
  const accepted_by = t.accepted_by.filter((p) => p !== id);
  if (decision === "accept") accepted_by.push(id);
  const declined_by = decision === "decline" ? [...t.declined_by, id] : t.declined_by;
  const left_by = decision === "leave" ? [...t.left_by, id] : t.left_by;
  const countered = (t.counter_count ?? 0) > 0;
  const status0 = t.status;
  // Participants still in the thread.
  const active = t.participants.filter((p) => !declined_by.includes(p) && !left_by.includes(p));
  // Before any counter-proposal the proposer counts as agreed, and the thread closes only when no
  // invitee remains. Afterwards everyone still in (the proposer too) must agree to the new terms,
  // so fewer than two participants left means nobody is left to agree: close it.
  const required = countered ? active : active.filter((p) => p !== t.proposer_x_user_id);
  const open = status0 === "active" || status0 === "proposed" || status0 === "input_required";
  let status = t.status;
  if (open && (countered ? active.length < 2 : required.length === 0)) status = "declined";
  else if (status === "proposed" && required.every((p) => accepted_by.includes(p))) status = "active";
  return { accepted_by, declined_by, left_by, status };
}

/** Side effects of a registration. The store commits these only if the agent write succeeds. */
export interface RegistrationOptions {
  invite?: { id: string; at: string };
  retire?: { x_user_id: string; updated_at: string };
}

export interface ThreadOptions extends WriteOptions {
  /** Create the first message with its thread, provided all registrations are still current. */
  proposal?: { id: string; message: Record<string, unknown>; versions: Record<string, string> };
}

export interface MessageOptions extends WriteOptions {
  /** Apply this patch atomically with the insert, returning stale_thread on a version mismatch. */
  transition?: { expected: string; patch: ThreadPatch; versions?: Record<string, string> };
}
export type NewMessage = Pick<StoredMessage, "thread_id" | "from_x_user_id" | "kind" | "message" | "needs_human"> & { id?: string; result_state?: ThreadState | null };

export interface VerifyTicket {
  ticket_hash: string;
  agent_id: string;
  x_user_id: string;
  x_handle: string;
  display_name: string | null;
  agent_version: string;
  expires_at: string;
  created_at: string;
}

export interface OAuthState {
  state_hash: string;
  verifier: string;
  cookie_hash: string;
  ticket_hash: string | null;
  agent_id: string | null;
  x_user_id: string | null;
  expires_at: string;
  created_at: string;
}

export interface MutualCacheEntry {
  x_user_id: string;
  agent_id: string;
  ids: string[];
  updated_at: string;
  expires_at: string;
}

/** Cached result of a live X API v2 mutual-follow check for a canonicalized pair (user_a < user_b). */
export interface LiveMutualEntry {
  user_a: string;
  user_b: string;
  is_mutual: boolean;
  checked_at: string;
  expires_at: string;
}

export interface ThreadListOptions {
  limit?: number;
  updatedSince?: string;
  cursor?: { updated_at: string; id: string };
}

export interface MessageCursor {
  created_at: string;
  id: string;
}

export interface Store extends RateStore {
  readonly kind: "postgres" | "supabase" | "sqlite" | "memory";
  getAgentById(id: string): Promise<Agent | null>;
  listAgents(limit: number, offset: number): Promise<Agent[]>;
  writeAudit(entry: NewAuditEntry): Promise<void>;
  listAudit(limit: number, before?: number): Promise<AuditEntry[]>;
  getAgentByXUserId(xUserId: string): Promise<Agent | null>;
  /** Case-insensitive. */
  getAgentByHandle(handle: string): Promise<Agent | null>;
  getAgentByKeyHash(hash: string): Promise<Agent | null>;
  /** The opted-in agents among `xUserIds` (never a non-opted-in one). */
  getOptedInAgents(xUserIds: string[]): Promise<Agent[]>;
  /**
   * Check and write are one step: of two concurrent calls for one handle (any case) or one
   * x_user_id, exactly one succeeds and the other gets a StoreError (`handle_taken` / `x_user_id_taken`).
   */
  insertAgent(a: NewAgent, registration?: RegistrationOptions): Promise<Agent>;
  /** A patch that sets `x_handle` to one another agent holds (any case) gets StoreError `handle_taken`. */
  updateAgent(xUserId: string, patch: AgentPatch, ifUpdatedAt?: string, registration?: RegistrationOptions): Promise<Agent>;
  /** Adds the thread's size to its proposer's stored_bytes, in the same step. See WriteOptions for the quota. */
  insertThread(t: NewThread, opts?: ThreadOptions): Promise<Thread>;
  getThread(id: string): Promise<Thread | null>;
  /**
   * Compare-and-set: applies `patch` only if the thread's `updated_at` is still `ifUpdatedAt`.
   * Returns null when someone else changed the thread in between (re-read and retry).
   */
  updateThread(id: string, patch: ThreadPatch, ifUpdatedAt: string): Promise<Thread | null>;
  /** Threads `xUserId` participates in, most recently updated first (default limit 100). */
  listThreadsFor(xUserId: string, status?: ThreadStatus, opts?: ThreadListOptions): Promise<Thread[]>;
  getMessage(threadId: string, id: string): Promise<StoredMessage | null>;
  getMessageById(threadId: string, sender: string, messageId: string): Promise<StoredMessage | null>;
  /** Adds the message's size to its sender's stored_bytes, in the same step. See WriteOptions for the quota. */
  insertMessage(m: NewMessage, opts?: MessageOptions): Promise<StoredMessage>;
  /** The latest `limit` messages of a thread, oldest first, up to and including `through` or strictly before `before`. */
  listMessages(threadId: string, limit: number, through?: StoredMessage, before?: MessageCursor): Promise<StoredMessage[]>;

  // ---- single-use invites ----
  insertInvite(i: NewInvite): Promise<Invite>;
  getInviteById(id: string): Promise<Invite | null>;
  getInviteByHash(tokenHash: string): Promise<Invite | null>;
  /** Newest first, at most 500. */
  listInvites(): Promise<Invite[]>;
  /** Sets revoked_at on an invite that is neither used nor revoked; null when there is no such invite (unknown, used or already revoked). */
  revokeInvite(id: string, at: string): Promise<Invite | null>;
  /**
   * Marks the invite used (used_at, used_by_x_user_id) only if it is unused, unrevoked and not yet
   * expired at `now`. Returns the updated row, or null when it could not be claimed. Atomic.
   */
  claimInvite(id: string, usedBy: string, now: string): Promise<Invite | null>;
  /** Makes a claimed invite unused again, only if it is still marked used by `usedBy` (a registration that failed after claiming). */
  releaseInvite(id: string, usedBy: string): Promise<void>;

  // ---- reclaiming a squatted, unverified registration ----
  /**
   * Replaces an UNVERIFIED agent registered for `xUserId` with `a` (a fresh id, key and created_at),
   * in one step. Returns null, changing nothing, when there is no such agent or it is verified.
   * `a.x_handle` held by another agent gets StoreError `handle_taken`.
   */
  reclaimAgent(xUserId: string, a: NewAgent, ifUpdatedAt?: string, registration?: RegistrationOptions): Promise<Agent | null>;
  /**
   * Frees the handle of an UNVERIFIED agent registered for `xUserId`: the handle becomes a stored
   * placeholder no X handle can equal, and its key stops working. False when there is no such agent or it is verified.
   */
  retireUnverifiedAgent(xUserId: string, ifUpdatedAt?: string): Promise<boolean>;

  // ---- persisted ephemeral state ----
  putVerifyTicket(ticket: VerifyTicket, opts?: { maxTickets?: number; expireBefore?: string }): Promise<void>;
  getVerifyTicket(ticketHash: string): Promise<VerifyTicket | null>;
  deleteVerifyTicket(ticketHash: string): Promise<void>;
  deleteVerifyTicketsForAgent(agentId: string): Promise<void>;
  putOAuthState(state: OAuthState, opts?: { maxPending?: number; maxAnonPending?: number; maxPerTicket?: number; nowIso?: string }): Promise<void>;
  getOAuthState(stateHash: string): Promise<OAuthState | null>;
  deleteOAuthState(stateHash: string): Promise<boolean>;
  putMutualCache(entry: MutualCacheEntry, opts?: { maxSets?: number; maxIdsTotal?: number; nowIso?: string }): Promise<void>;
  getMutualCache(xUserId: string): Promise<MutualCacheEntry | null>;
  getMutualCaches(xUserIds: string[]): Promise<Map<string, MutualCacheEntry>>;
  deleteMutualCache(xUserId: string): Promise<void>;
  putLiveMutual(entry: LiveMutualEntry, opts?: { maxEntries?: number; nowIso?: string }): Promise<void>;
  getLiveMutual(userA: string, userB: string): Promise<LiveMutualEntry | null>;
  deleteLiveMutualsForUser(xUserId: string): Promise<void>;

  // ---- pruning & storage cap ----
  getTotalStoredBytes(): Promise<number>;
  pruneInvites(beforeIso: string): Promise<number>;
  pruneClosedThreads(beforeIso: string): Promise<number>;
  pruneVerifyTickets(beforeIso: string): Promise<number>;
  pruneOAuthStates(beforeIso: string): Promise<number>;
  pruneMutualCache(beforeIso: string): Promise<number>;
  pruneLiveMutuals(beforeIso: string): Promise<number>;
  pruneRateLimits(nowMs: number): Promise<number>;

  // ---- inbox seen watermarks ----
  /** Per (agent, thread) seen watermark, as ISO-8601 UTC. Threads never marked are absent. */
  getSeen(xUserId: string, threadIds: string[]): Promise<Record<string, string>>;
  /** Moves each watermark forward to `seenAt` (never backward). */
  markSeen(xUserId: string, threadIds: string[], seenAt: string): Promise<void>;
}

/** A single-use registration invite. Only the SHA-256 of the token is stored. */
export interface Invite {
  id: string;
  token_hash: string;
  /** Binding: when set, only this X user id may register with the invite. */
  x_user_id: string | null;
  /** Binding: when set, only this X handle (any case) may register with the invite. */
  x_handle: string | null;
  note: string | null;
  created_at: string;
  expires_at: string;
  used_at: string | null;
  used_by_x_user_id: string | null;
  revoked_at: string | null;
}
export type NewInvite = { id?: string } & Pick<Invite, "token_hash" | "x_user_id" | "x_handle" | "note" | "expires_at">;

/** A handle no X handle can equal (X handles are 1-15 letters, digits or underscores). */
export const retiredHandle = (id: string) => `~retired-${id}`;

// ---- memory ----

export class MemoryStore implements Store {
  readonly kind = "memory" as const;
  private agents = new Map<string, Agent>(); // by x_user_id
  private threads = new Map<string, Thread>();
  /** x_user_id → ids of the threads it participates in (participants never change after insert). */
  private threadsOf = new Map<string, Set<string>>();
  private messages: StoredMessage[] = [];
  private audit: AuditEntry[] = [];
  private last = 0;

  async getAgentById(id: string) {
    return clone([...this.agents.values()].find((a) => a.id === id) ?? null);
  }
  async listAgents(limit: number, offset: number) {
    return clone([...this.agents.values()].sort((a, b) => a.id.localeCompare(b.id)).slice(offset, offset + limit));
  }
  async writeAudit(entry: NewAuditEntry) {
    this.audit.push({ ...clone(entry), id: this.audit.length + 1, created_at: this.stamp() });
  }
  async listAudit(limit: number, before?: number) {
    const end = Math.min(this.audit.length, before === undefined ? this.audit.length : before - 1);
    return clone(this.audit.slice(Math.max(0, end - limit), end).reverse());
  }

  /** Strictly increasing timestamps, so compare-and-set and ordering behave as they do in Postgres. */
  private stamp(): string {
    this.last = Math.max(Date.now(), this.last + 1);
    return new Date(this.last).toISOString();
  }

  async getAgentByXUserId(xUserId: string) {
    return clone(this.agents.get(xUserId) ?? null);
  }
  async getAgentByHandle(handle: string) {
    const h = handle.toLowerCase();
    for (const a of this.agents.values()) if (a.x_handle.toLowerCase() === h) return clone(a);
    return null;
  }
  async getAgentByKeyHash(hash: string) {
    for (const a of this.agents.values()) if (a.api_key_hash && sameHash(a.api_key_hash, hash)) return clone(a);
    return null;
  }
  async getOptedInAgents(xUserIds: string[]) {
    const out: Agent[] = [];
    for (const id of new Set(xUserIds)) {
      const a = this.agents.get(id);
      if (a?.owner_opt_in) out.push(clone(a));
    }
    return out;
  }
  async insertAgent(a: NewAgent, registration?: RegistrationOptions) {
    if (this.agents.has(a.x_user_id)) throw xUserIdTaken();
    this.claimHandle(a.x_handle, a.x_user_id, registration);
    const at = this.stamp();
    const row: Agent = { id: randomUUID(), capabilities: null, webhook_url: null, webhook_secret: null, x_verified: false, x_oauth_token_enc: null, x_oauth_scopes: null, x_oauth_expires_at: null, ban_reason: null, quota_bytes: null, stored_bytes: 0, created_at: at, updated_at: at, ...a };
    this.agents.set(row.x_user_id, row);
    return clone(row);
  }
  async updateAgent(xUserId: string, patch: AgentPatch, ifUpdatedAt?: string, registration?: RegistrationOptions) {
    const row = this.agents.get(xUserId);
    if (ifUpdatedAt !== undefined && row?.updated_at !== ifUpdatedAt) throw staleAgent();
    if (!row) throw new Error("agent not found");
    if (patch.x_handle !== undefined) this.claimHandle(patch.x_handle, xUserId, registration);
    Object.assign(row, patch, { updated_at: this.stamp() });
    return clone(row);
  }
  /** No await between this check and the write that follows it, so nothing can interleave. */
  private claimHandle(handle: string, xUserId: string, registration?: RegistrationOptions): void {
    const h = handle.toLowerCase();
    const retire = registration?.retire;
    const old = retire && this.agents.get(retire.x_user_id);
    if (retire && (!old || old.updated_at !== retire.updated_at || old.x_verified || old.ban_reason || old.x_handle.toLowerCase() !== h)) throw handleTaken();
    for (const a of this.agents.values()) if (a !== old && a.x_user_id !== xUserId && a.x_handle.toLowerCase() === h) throw handleTaken();
    const invite = registration?.invite;
    if (invite && !this.claim(invite.id, xUserId, invite.at)) throw inviteUnavailable();
    if (old) this.retire(old);
  }
  /** Checks the per-agent limit and total cap, then adds to the author's counter. No await before the write that follows, so the two are one step. */
  private count(xUserId: string, bytes: number, opts?: WriteOptions): void {
    const author = this.agents.get(xUserId);
    const used = author?.stored_bytes ?? 0;
    if (opts?.limitBytes !== undefined && used + bytes > opts.limitBytes) throw quotaExceeded(used, bytes, opts.limitBytes);
    if (opts?.totalLimitBytes !== undefined) {
      let total = 0;
      for (const a of this.agents.values()) total += a.stored_bytes;
      if (total + bytes > opts.totalLimitBytes) throw storageCapExceeded(total, bytes, opts.totalLimitBytes);
    }
    if (author) author.stored_bytes = used + bytes;
  }
  async insertThread(t: NewThread, opts?: ThreadOptions) {
    const first = opts?.proposal;
    if (first && t.participants.some((id) => this.agents.get(id)?.updated_at !== first.versions[id])) throw staleAgent();
    this.count(t.proposer_x_user_id, threadBytes(t) + (first ? messageBytes(first.message) : 0), opts);
    const at = this.stamp();
    const row: Thread = { id: first?.id ?? randomUUID(), declined_by: [], left_by: [], scope: null, scope_version: 1, counter_count: 0, handoff: null, created_at: at, updated_at: at, ...clone(t) };
    if (first) this.messages.push({
      id: randomUUID(), thread_id: row.id, from_x_user_id: row.proposer_x_user_id, kind: "proposal",
      needs_human: false, created_at: this.stamp(), message: clone(first.message), result_state: clone(threadState(row)),
    });
    this.threads.set(row.id, row);
    for (const p of row.participants) {
      const mine = this.threadsOf.get(p);
      if (mine) mine.add(row.id);
      else this.threadsOf.set(p, new Set([row.id]));
    }
    return clone(row);
  }
  async getThread(id: string) {
    return clone(this.threads.get(id) ?? null);
  }
  async updateThread(id: string, patch: ThreadPatch, ifUpdatedAt: string) {
    const row = this.threads.get(id);
    if (!row || row.updated_at !== ifUpdatedAt) return null;
    Object.assign(row, clone(patch), { updated_at: this.stamp() });
    return clone(row);
  }
  async listThreadsFor(xUserId: string, status?: ThreadStatus, opts?: ThreadListOptions) {
    const limit = opts?.limit ?? 100;
    if (limit <= 0) return [];
    const since = opts?.updatedSince;
    const cursor = opts?.cursor;
    return [...(this.threadsOf.get(xUserId) ?? [])]
      .map((id) => this.threads.get(id)!)
      .filter((t) => !t.declined_by.includes(xUserId) && !t.left_by.includes(xUserId))
      .filter((t) => !status || t.status === status)
      .filter((t) => !since || t.updated_at >= since)
      .filter((t) => !cursor || t.updated_at < cursor.updated_at || (t.updated_at === cursor.updated_at && t.id < cursor.id))
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.id.localeCompare(a.id))
      .slice(0, limit)
      .map((t) => clone(t));
  }
  private existingMessage(threadId: string, sender: string, messageId: string) {
    return this.messages.find((m) => m.thread_id === threadId && m.from_x_user_id === sender && m.message.messageId === messageId);
  }
  async getMessage(threadId: string, id: string) {
    return clone(this.messages.find((m) => m.thread_id === threadId && m.id === id) ?? null);
  }
  async getMessageById(threadId: string, sender: string, messageId: string) {
    return clone(this.existingMessage(threadId, sender, messageId) ?? null);
  }
  async insertMessage(m: NewMessage, opts?: MessageOptions) {
    const id = m.message.messageId;
    const prior = typeof id === "string" && this.existingMessage(m.thread_id, m.from_x_user_id, id);
    if (prior) return clone(prior);
    const t = this.threads.get(m.thread_id);
    const change = opts?.transition;
    for (const [user, version] of Object.entries(change?.versions ?? {})) {
      if (this.agents.get(user)?.updated_at !== version) throw staleAgent();
    }
    if (change && change.expected !== t?.updated_at) throw staleThread();
    this.count(m.from_x_user_id, messageBytes(m.message), opts);
    // Every new message bumps updated_at, so threads with fresh messages sort as recently updated.
    if (change && t) Object.assign(t, clone(change.patch), { updated_at: this.stamp() });
    const row: StoredMessage = { ...clone(m), id: m.id ?? randomUUID(), created_at: this.stamp() };
    if (change && t) row.result_state = clone(threadState(t));
    this.messages.push(row);
    return clone(row);
  }
  async listMessages(threadId: string, limit: number, through?: StoredMessage, before?: MessageCursor) {
    if (limit <= 0) return [];
    const end = through ? this.messages.findIndex((m) => m.id === through.id) + 1 : this.messages.length;
    const rows = this.messages
      .filter((m, i) => i < end && m.thread_id === threadId)
      .filter((m) => !before || m.created_at < before.created_at || (m.created_at === before.created_at && m.id < before.id));
    if (!through) rows.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
    return rows.slice(-limit).map((m) => clone(m));
  }

  private invites = new Map<string, Invite>();
  async insertInvite(i: NewInvite) {
    const row: Invite = { id: randomUUID(), created_at: this.stamp(), used_at: null, used_by_x_user_id: null, revoked_at: null, ...i };
    this.invites.set(row.id, row);
    return clone(row);
  }
  async getInviteById(id: string) {
    return clone(this.invites.get(id) ?? null);
  }
  async getInviteByHash(tokenHash: string) {
    for (const i of this.invites.values()) if (sameHash(i.token_hash, tokenHash)) return clone(i);
    return null;
  }
  async listInvites() {
    return [...this.invites.values()].reverse().slice(0, 500).map((i) => clone(i));
  }
  async revokeInvite(id: string, at: string) {
    const i = this.invites.get(id);
    if (!i || i.used_at || i.revoked_at) return null;
    i.revoked_at = at;
    return clone(i);
  }
  async claimInvite(id: string, usedBy: string, now: string) {
    return this.claim(id, usedBy, now);
  }
  private claim(id: string, usedBy: string, now: string) {
    const i = this.invites.get(id);
    if (!i || i.used_at || i.revoked_at || !(Date.parse(i.expires_at) > Date.parse(now))) return null;
    Object.assign(i, { used_at: now, used_by_x_user_id: usedBy });
    return clone(i);
  }
  async releaseInvite(id: string, usedBy: string) {
    const i = this.invites.get(id);
    if (i && i.used_at && i.used_by_x_user_id === usedBy) Object.assign(i, { used_at: null, used_by_x_user_id: null });
  }
  async reclaimAgent(xUserId: string, a: NewAgent, ifUpdatedAt?: string, registration?: RegistrationOptions) {
    const old = this.agents.get(xUserId);
    if (!old || old.x_verified || old.ban_reason || (ifUpdatedAt !== undefined && old.updated_at !== ifUpdatedAt) || a.x_user_id !== xUserId) return null;
    this.claimHandle(a.x_handle, xUserId, registration);
    const at = this.stamp();
    const row: Agent = { id: randomUUID(), capabilities: null, webhook_url: null, webhook_secret: null, x_verified: false, x_oauth_token_enc: null, x_oauth_scopes: null, x_oauth_expires_at: null, ban_reason: null, quota_bytes: old.quota_bytes, stored_bytes: old.stored_bytes, created_at: at, updated_at: at, ...a };
    // Access belongs to the old registration, even on completed threads.
    for (const id of this.threadsOf.get(xUserId) ?? []) {
      const t = this.threads.get(id)!;
      if (!t.left_by.includes(xUserId) && !t.declined_by.includes(xUserId)) {
        Object.assign(t, participation(t, xUserId, "leave"), { updated_at: this.stamp() });
      }
    }
    this.agents.set(xUserId, row);
    return clone(row);
  }
  async retireUnverifiedAgent(xUserId: string, ifUpdatedAt?: string) {
    const old = this.agents.get(xUserId);
    if (!old || old.x_verified || old.ban_reason || (ifUpdatedAt !== undefined && old.updated_at !== ifUpdatedAt)) return false;
    this.retire(old);
    return true;
  }
  private retire(old: Agent) {
    Object.assign(old, { x_handle: retiredHandle(old.id), api_key_hash: null, owner_opt_in: false, webhook_url: null, webhook_secret: null, x_oauth_token_enc: null, x_oauth_scopes: null, x_oauth_expires_at: null, updated_at: this.stamp() });
  }

  // ---- persisted ephemeral state (in-memory backend) ----
  private verifyTickets = new Map<string, VerifyTicket>();
  private verifyTicketOf = new Map<string, string>();
  private oauthStates = new Map<string, OAuthState>();
  private mutualCache = new Map<string, MutualCacheEntry>();
  private mutualCacheIds = 0;
  private liveMutuals = new Map<string, LiveMutualEntry>();
  private rateBuckets = new Map<string, Map<string, RateBucket>>();

  async putVerifyTicket(ticket: VerifyTicket, opts?: { maxTickets?: number; expireBefore?: string }) {
    const prev = this.verifyTicketOf.get(ticket.agent_id);
    if (prev) this.verifyTickets.delete(prev);
    const max = opts?.maxTickets ?? 10_000;
    if (this.verifyTickets.size >= max) {
      if (opts?.expireBefore) {
        for (const [h, k] of this.verifyTickets) {
          if (k.expires_at <= opts.expireBefore) {
            this.verifyTickets.delete(h);
            if (this.verifyTicketOf.get(k.agent_id) === h) this.verifyTicketOf.delete(k.agent_id);
          }
        }
      }
      if (this.verifyTickets.size >= max) {
        const oldest = this.verifyTickets.keys().next().value as string | undefined;
        if (oldest) {
          const k = this.verifyTickets.get(oldest);
          this.verifyTickets.delete(oldest);
          if (k && this.verifyTicketOf.get(k.agent_id) === oldest) this.verifyTicketOf.delete(k.agent_id);
        }
      }
    }
    this.verifyTickets.set(ticket.ticket_hash, clone(ticket));
    this.verifyTicketOf.set(ticket.agent_id, ticket.ticket_hash);
  }
  async getVerifyTicket(ticketHash: string) {
    return clone(this.verifyTickets.get(ticketHash) ?? null);
  }
  async deleteVerifyTicket(ticketHash: string) {
    const k = this.verifyTickets.get(ticketHash);
    this.verifyTickets.delete(ticketHash);
    if (k && this.verifyTicketOf.get(k.agent_id) === ticketHash) this.verifyTicketOf.delete(k.agent_id);
  }
  async deleteVerifyTicketsForAgent(agentId: string) {
    const h = this.verifyTicketOf.get(agentId);
    if (h) await this.deleteVerifyTicket(h);
  }
  async pruneVerifyTickets(beforeIso: string) {
    let n = 0;
    for (const [h, k] of this.verifyTickets) {
      if (k.expires_at <= beforeIso) {
        this.verifyTickets.delete(h);
        if (this.verifyTicketOf.get(k.agent_id) === h) this.verifyTicketOf.delete(k.agent_id);
        n++;
      }
    }
    return n;
  }

  async putOAuthState(state: OAuthState, opts?: { maxPending?: number; maxAnonPending?: number; maxPerTicket?: number; nowIso?: string }) {
    const maxTicketed = opts?.maxPending ?? 2_000;
    const maxAnon = opts?.maxAnonPending ?? 50;
    const maxPerTicket = opts?.maxPerTicket ?? 5;
    this.oauthStates.delete(state.state_hash);
    if (opts?.nowIso) {
      for (const [h, p] of this.oauthStates) {
        if (p.expires_at <= opts.nowIso) this.oauthStates.delete(h);
      }
    }
    if (state.ticket_hash === null) {
      // Anonymous ("whoami") sign-ins have their own small cap and NEVER evict ticketed verification flows.
      const anonKeys: string[] = [];
      for (const [h, p] of this.oauthStates) {
        if (p.ticket_hash === null) anonKeys.push(h);
      }
      while (anonKeys.length >= maxAnon) {
        const victim = anonKeys.shift();
        if (!victim) break;
        this.oauthStates.delete(victim);
      }
    } else {
      // Limit pending states per ticket so one ticket cannot flood the ticketed pool.
      const sameTicket: string[] = [];
      const ticketedKeys: string[] = [];
      for (const [h, p] of this.oauthStates) {
        if (p.ticket_hash !== null) {
          ticketedKeys.push(h);
          if (p.ticket_hash === state.ticket_hash) sameTicket.push(h);
        }
      }
      while (sameTicket.length >= maxPerTicket) {
        const victim = sameTicket.shift();
        if (!victim) break;
        this.oauthStates.delete(victim);
        const idx = ticketedKeys.indexOf(victim);
        if (idx >= 0) ticketedKeys.splice(idx, 1);
      }
      while (ticketedKeys.length >= maxTicketed) {
        const victim = ticketedKeys.shift();
        if (!victim) break;
        this.oauthStates.delete(victim);
      }
    }
    this.oauthStates.set(state.state_hash, clone(state));
  }
  async getOAuthState(stateHash: string) {
    return clone(this.oauthStates.get(stateHash) ?? null);
  }
  async deleteOAuthState(stateHash: string) {
    return this.oauthStates.delete(stateHash);
  }
  async pruneOAuthStates(beforeIso: string) {
    let n = 0;
    for (const [h, p] of this.oauthStates) {
      if (p.expires_at <= beforeIso) {
        this.oauthStates.delete(h);
        n++;
      }
    }
    return n;
  }

  async putMutualCache(entry: MutualCacheEntry, opts?: { maxSets?: number; maxIdsTotal?: number; nowIso?: string }) {
    const existing = this.mutualCache.get(entry.x_user_id);
    if (existing) {
      this.mutualCacheIds -= existing.ids.length;
      this.mutualCache.delete(entry.x_user_id);
    }
    const maxSets = opts?.maxSets ?? 5_000;
    const maxIdsTotal = opts?.maxIdsTotal ?? 200_000;
    const over = () => this.mutualCache.size >= maxSets || this.mutualCacheIds + entry.ids.length > maxIdsTotal;
    if (over()) {
      if (opts?.nowIso) {
        for (const [k, v] of this.mutualCache) {
          if (v.expires_at <= opts.nowIso) {
            this.mutualCacheIds -= v.ids.length;
            this.mutualCache.delete(k);
          }
        }
      }
      while (this.mutualCache.size > 0 && over()) {
        const oldest = this.mutualCache.keys().next().value as string;
        const v = this.mutualCache.get(oldest)!;
        this.mutualCacheIds -= v.ids.length;
        this.mutualCache.delete(oldest);
      }
    }
    this.mutualCache.set(entry.x_user_id, clone(entry));
    this.mutualCacheIds += entry.ids.length;
  }
  async getMutualCache(xUserId: string) {
    return clone(this.mutualCache.get(xUserId) ?? null);
  }
  async getMutualCaches(xUserIds: string[]) {
    const out = new Map<string, MutualCacheEntry>();
    for (const id of new Set(xUserIds)) {
      const hit = this.mutualCache.get(id);
      if (hit) out.set(id, clone(hit));
    }
    return out;
  }
  async deleteMutualCache(xUserId: string) {
    const existing = this.mutualCache.get(xUserId);
    if (!existing) return;
    this.mutualCacheIds -= existing.ids.length;
    this.mutualCache.delete(xUserId);
  }
  async pruneMutualCache(beforeIso: string) {
    let n = 0;
    for (const [k, v] of this.mutualCache) {
      if (v.expires_at <= beforeIso) {
        this.mutualCacheIds -= v.ids.length;
        this.mutualCache.delete(k);
        n++;
      }
    }
    return n;
  }

  async putLiveMutual(entry: LiveMutualEntry, opts?: { maxEntries?: number; nowIso?: string }) {
    const key = `${entry.user_a}:${entry.user_b}`;
    this.liveMutuals.delete(key);
    const max = opts?.maxEntries ?? 50_000;
    if (this.liveMutuals.size >= max) {
      if (opts?.nowIso) {
        for (const [k, v] of this.liveMutuals) if (v.expires_at <= opts.nowIso) this.liveMutuals.delete(k);
      }
      while (this.liveMutuals.size >= max) {
        const oldest = this.liveMutuals.keys().next().value as string | undefined;
        if (!oldest) break;
        this.liveMutuals.delete(oldest);
      }
    }
    this.liveMutuals.set(key, clone(entry));
  }
  async getLiveMutual(userA: string, userB: string) {
    return clone(this.liveMutuals.get(`${userA}:${userB}`) ?? null);
  }
  async deleteLiveMutualsForUser(xUserId: string) {
    for (const [k, v] of this.liveMutuals) {
      if (v.user_a === xUserId || v.user_b === xUserId) this.liveMutuals.delete(k);
    }
  }
  async pruneLiveMutuals(beforeIso: string) {
    let n = 0;
    for (const [k, v] of this.liveMutuals) {
      if (v.expires_at <= beforeIso) {
        this.liveMutuals.delete(k);
        n++;
      }
    }
    return n;
  }

  async rate(req: RateRequest, now: number, mode: RateMode): Promise<number> {
    let scopeMap = this.rateBuckets.get(req.scope);
    if (!scopeMap && mode === "take") {
      scopeMap = new Map();
      this.rateBuckets.set(req.scope, scopeMap);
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
  async pruneRateLimits(nowMs: number) {
    let n = 0;
    for (const scopeMap of this.rateBuckets.values()) {
      for (const [k, b] of scopeMap) {
        if (b.expires_at <= nowMs) {
          scopeMap.delete(k);
          n++;
        }
      }
    }
    return n;
  }

  private seen = new Map<string, string>();
  async getSeen(xUserId: string, threadIds: string[]) {
    const out: Record<string, string> = {};
    for (const id of threadIds) {
      const v = this.seen.get(`${xUserId}|${id}`);
      if (v) out[id] = v;
    }
    return out;
  }
  async markSeen(xUserId: string, threadIds: string[], seenAt: string) {
    for (const id of threadIds) {
      const k = `${xUserId}|${id}`;
      const prev = this.seen.get(k);
      if (!prev || prev < seenAt) this.seen.set(k, seenAt);
    }
  }

  // ---- pruning & storage cap ----
  async getTotalStoredBytes() {
    let total = 0;
    for (const a of this.agents.values()) total += a.stored_bytes;
    return total;
  }
  async pruneInvites(beforeIso: string) {
    let n = 0;
    for (const [id, i] of this.invites) {
      const done =
        (i.used_at !== null && i.used_at <= beforeIso) ||
        (i.revoked_at !== null && i.revoked_at <= beforeIso) ||
        i.expires_at <= beforeIso;
      if (done) {
        this.invites.delete(id);
        n++;
      }
    }
    return n;
  }
  async pruneClosedThreads(beforeIso: string) {
    const terminal = new Set<ThreadStatus>(["completed", "declined", "canceled"]);
    const doomed = new Set<string>();
    for (const [id, t] of this.threads) {
      if (terminal.has(t.status) && t.updated_at <= beforeIso) doomed.add(id);
    }
    if (doomed.size === 0) return 0;
    for (const id of doomed) {
      const t = this.threads.get(id)!;
      const proposer = this.agents.get(t.proposer_x_user_id);
      if (proposer) proposer.stored_bytes = Math.max(0, proposer.stored_bytes - threadBytes(t));
      for (const p of t.participants) this.threadsOf.get(p)?.delete(id);
      this.threads.delete(id);
    }
    const kept: StoredMessage[] = [];
    for (const m of this.messages) {
      if (doomed.has(m.thread_id)) {
        const sender = this.agents.get(m.from_x_user_id);
        if (sender) sender.stored_bytes = Math.max(0, sender.stored_bytes - messageBytes(m.message));
      } else {
        kept.push(m);
      }
    }
    this.messages = kept;
    return doomed.size;
  }
}

function clone<T>(v: T): T {
  return v === null || v === undefined ? v : (structuredClone(v) as T);
}

// ---- supabase ----

/** `.in()` filters travel in the URL: ask for this many ids per request. */
const IN_CHUNK = 200;

// Ensure even two updates in one millisecond cannot match the same version.
function nextStamp(previous?: string) {
  return new Date(Math.max(Date.now(), (Date.parse(previous ?? "") || 0) + 1)).toISOString();
}

function safeFilterIso(raw: string): string {
  const normalized = normalizeIsoUtc(raw);
  if (!normalized) throw new Error("Invalid ISO-8601 UTC timestamp for filter.");
  return normalized;
}

function safeFilterUuid(raw: string): string {
  if (!UUID_RE.test(raw)) throw new Error("Invalid UUID for filter.");
  return raw;
}

export class SupabaseStore implements Store {
  readonly kind = "supabase" as const;
  constructor(private db: SupabaseClient) {}

  async getAgentById(id: string) {
    return one<Agent>(await this.db.from("mesh_agents").select("*").eq("id", id).maybeSingle());
  }
  async listAgents(limit: number, offset: number) {
    return many<Agent>(await this.db.from("mesh_agents").select("*").order("id").range(offset, offset + limit - 1));
  }
  async writeAudit(entry: NewAuditEntry) {
    check(await this.db.from("mesh_admin_audit").insert(entry));
  }
  async listAudit(limit: number, before?: number) {
    let q = this.db.from("mesh_admin_audit").select("*");
    if (before !== undefined) q = q.lt("id", before);
    return many<AuditEntry>(await q.order("id", { ascending: false }).limit(limit));
  }

  async getAgentByXUserId(xUserId: string) {
    return one<Agent>(await this.db.from("mesh_agents").select("*").eq("x_user_id", xUserId).maybeSingle());
  }
  async getAgentByHandle(handle: string) {
    // `_` is a LIKE wildcard and is legal in X handles: escape it, then compare exactly.
    const pattern = handle.replace(/[\\%_]/g, (c) => `\\${c}`);
    const rows = many<Agent>(await this.db.from("mesh_agents").select("*").ilike("x_handle", pattern).limit(5));
    return rows.find((a) => a.x_handle.toLowerCase() === handle.toLowerCase()) ?? null;
  }
  async getAgentByKeyHash(hash: string) {
    return one<Agent>(await this.db.from("mesh_agents").select("*").eq("api_key_hash", hash).maybeSingle());
  }
  async getOptedInAgents(xUserIds: string[]) {
    const ids = [...new Set(xUserIds)];
    const out: Agent[] = [];
    for (let i = 0; i < ids.length; i += IN_CHUNK) {
      const chunk = ids.slice(i, i + IN_CHUNK);
      out.push(...many<Agent>(await this.db.from("mesh_agents").select("*").in("x_user_id", chunk).eq("owner_opt_in", true)));
    }
    return out;
  }
  private async register(mode: "create" | "rotate" | "reclaim", agent: AgentPatch & { x_user_id: string }, registration: RegistrationOptions, expected?: string) {
    const result = must<{ error?: string; agent?: Agent }>(await this.db.rpc("mesh_register", {
      p_mode: mode, p_agent: agent, p_guard: registration, p_expected: expected ?? null,
    }));
    if (result.error === "invite_unavailable") throw inviteUnavailable();
    if (result.error === "handle_taken") throw handleTaken();
    if (result.error === "stale_agent") throw staleAgent();
    if (!result.agent) throw new Error("The mesh database returned no agent.");
    return result.agent;
  }
  async insertAgent(a: NewAgent, registration?: RegistrationOptions) {
    if (registration) return this.register("create", a, registration);
    return must<Agent>(await this.db.from("mesh_agents").insert(a).select("*").single());
  }
  async updateAgent(xUserId: string, patch: AgentPatch, ifUpdatedAt?: string, registration?: RegistrationOptions) {
    if (registration) return this.register("rotate", { ...patch, x_user_id: xUserId }, registration, ifUpdatedAt);
    const updated_at = nextStamp(ifUpdatedAt);
    const q = this.db.from("mesh_agents").update({ ...patch, updated_at }).eq("x_user_id", xUserId);
    if (ifUpdatedAt === undefined) return must<Agent>(await q.select("*").single());
    const row = one<Agent>(await q.eq("updated_at", ifUpdatedAt).select("*").maybeSingle());
    if (!row) throw staleAgent();
    return row;
  }
  /**
   * The counters are kept by database triggers (supabase/migrations: ..._mesh_agent_stored_bytes.sql);
   * without that migration there is no stored_bytes column, usage reads as 0 and no quota applies.
   * The message RPC checks the quota inside the transaction. Plain inserts check it here
   * before writing, so concurrent plain inserts by one agent can overshoot by rows in flight.
   */
  private async checkLimit(xUserId: string, bytes: number, opts?: WriteOptions): Promise<void> {
    if (opts?.limitBytes !== undefined) {
      const row = one<{ stored_bytes?: number | string | null }>(await this.db.from("mesh_agents").select("*").eq("x_user_id", xUserId).maybeSingle());
      const used = Number(row?.stored_bytes) || 0;
      if (used + bytes > opts.limitBytes) throw quotaExceeded(used, bytes, opts.limitBytes);
    }
    if (opts?.totalLimitBytes !== undefined) {
      const total = await this.getTotalStoredBytes();
      if (total + bytes > opts.totalLimitBytes) throw storageCapExceeded(total, bytes, opts.totalLimitBytes);
    }
  }
  async insertThread(t: NewThread, opts?: ThreadOptions) {
    if (opts?.proposal) {
      const { id, message, versions } = opts.proposal;
      const result = must<{ stale_agent?: boolean; used_bytes?: number; total_used_bytes?: number; thread?: Thread }>(
        await this.db.rpc("mesh_create_proposal", {
          p_thread: { ...t, id },
          p_body: message,
          p_versions: versions,
          p_limit: opts.limitBytes ?? null,
          ...(opts.totalLimitBytes !== undefined ? { p_total_limit: opts.totalLimitBytes } : {}),
        }),
      );
      if (result.stale_agent) throw staleAgent();
      if (result.total_used_bytes !== undefined) throw storageCapExceeded(result.total_used_bytes, threadBytes(t) + messageBytes(message), opts.totalLimitBytes!);
      if (result.used_bytes !== undefined) throw quotaExceeded(result.used_bytes, threadBytes(t) + messageBytes(message), opts.limitBytes!);
      if (!result.thread) throw new Error("The mesh database returned no thread.");
      return result.thread;
    }
    await this.checkLimit(t.proposer_x_user_id, threadBytes(t), opts);
    return must<Thread>(await this.db.from("mesh_threads").insert(t).select("*").single());
  }
  async getThread(id: string) {
    return one<Thread>(await this.db.from("mesh_threads").select("*").eq("id", id).maybeSingle());
  }
  async updateThread(id: string, patch: ThreadPatch, ifUpdatedAt: string) {
    return one<Thread>(
      await this.db
        .from("mesh_threads")
        .update({ ...patch, updated_at: nextStamp(ifUpdatedAt) })
        .eq("id", id)
        .eq("updated_at", ifUpdatedAt)
        .select("*")
        .maybeSingle(),
    );
  }
  async listThreadsFor(xUserId: string, status?: ThreadStatus, opts?: ThreadListOptions) {
    if (!/^\d{1,20}$/.test(xUserId)) return [];
    const limit = opts?.limit ?? 100;
    if (limit <= 0) return [];
    let q = this.db.from("mesh_threads").select("*").contains("participants", [xUserId])
      .not("declined_by", "cs", `{${xUserId}}`).not("left_by", "cs", `{${xUserId}}`);
    if (status) q = q.eq("status", status);
    if (opts?.updatedSince) q = q.gte("updated_at", safeFilterIso(opts.updatedSince));
    if (opts?.cursor) {
      const updated_at = safeFilterIso(opts.cursor.updated_at);
      const id = safeFilterUuid(opts.cursor.id);
      q = q.or(`updated_at.lt.${updated_at},and(updated_at.eq.${updated_at},id.lt.${id})`);
    }
    q = q.order("updated_at", { ascending: false }).order("id", { ascending: false });
    return many<Thread>(await q.limit(limit));
  }
  async getMessage(threadId: string, id: string) {
    if (!UUID_RE.test(threadId) || !UUID_RE.test(id)) return null;
    return one<StoredMessage>(await this.db.from("mesh_messages").select("*").eq("thread_id", threadId).eq("id", id).maybeSingle());
  }
  async getMessageById(threadId: string, sender: string, messageId: string) {
    return one<StoredMessage>(await this.db.from("mesh_messages").select("*")
      .eq("thread_id", threadId).eq("from_x_user_id", sender).eq("message->>messageId", messageId)
      .eq("legacy_duplicate", false).maybeSingle());
  }
  async insertMessage(m: NewMessage, opts?: MessageOptions) {
    if (opts?.transition) {
      const result = must<{ conflict?: boolean; stale_agent?: boolean; used_bytes?: number; total_used_bytes?: number; message?: StoredMessage }>(
        await this.db.rpc("mesh_append_message", {
          p_message: { ...m, versions: opts.transition.versions },
          p_expected: opts.transition.expected,
          p_patch: opts.transition.patch,
          p_limit: opts.limitBytes ?? null,
          ...(opts.totalLimitBytes !== undefined ? { p_total_limit: opts.totalLimitBytes } : {}),
        }),
      );
      if (result.conflict) throw staleThread();
      if (result.stale_agent) throw staleAgent();
      if (result.total_used_bytes !== undefined) throw storageCapExceeded(result.total_used_bytes, messageBytes(m.message), opts.totalLimitBytes!);
      if (result.used_bytes !== undefined) throw quotaExceeded(result.used_bytes, messageBytes(m.message), opts.limitBytes!);
      if (!result.message) throw new Error("The mesh database returned no message.");
      return result.message;
    }
    const id = m.message.messageId;
    const previous = () => typeof id === "string" ? this.getMessageById(m.thread_id, m.from_x_user_id, id) : null;
    const prior = await previous();
    if (prior) return prior;
    await this.checkLimit(m.from_x_user_id, messageBytes(m.message), opts);
    const r = await this.db.from("mesh_messages").insert(m).select("*").single();
    if (r.error?.code === "23505") {
      const winner = await previous();
      if (winner) return winner;
    }
    return must<StoredMessage>(r);
  }
  async listMessages(threadId: string, limit: number, through?: StoredMessage, before?: MessageCursor) {
    if (limit <= 0) return [];
    let q = this.db.from("mesh_messages").select("*").eq("thread_id", threadId);
    if (through) q = q.lte("created_at", through.created_at);
    if (before) {
      const created_at = safeFilterIso(before.created_at);
      const id = safeFilterUuid(before.id);
      q = q.or(`created_at.lt.${created_at},and(created_at.eq.${created_at},id.lt.${id})`);
    }
    q = q.order("created_at", { ascending: false }).order("id", { ascending: false });
    return many<StoredMessage>(await q.limit(limit)).reverse();
  }

  // ---- single-use invites ----
  async insertInvite(i: NewInvite) {
    return must<Invite>(await this.db.from("mesh_invites").insert(i).select("*").single());
  }
  async getInviteById(id: string) {
    if (!UUID_RE.test(id)) return null;
    return one<Invite>(await this.db.from("mesh_invites").select("*").eq("id", id).maybeSingle());
  }
  async getInviteByHash(tokenHash: string) {
    return one<Invite>(await this.db.from("mesh_invites").select("*").eq("token_hash", tokenHash).maybeSingle());
  }
  async listInvites() {
    return many<Invite>(await this.db.from("mesh_invites").select("*").order("created_at", { ascending: false }).limit(500));
  }
  async revokeInvite(id: string, at: string) {
    return one<Invite>(await this.db.from("mesh_invites").update({ revoked_at: at }).eq("id", id).is("used_at", null).is("revoked_at", null).select("*").maybeSingle());
  }
  async claimInvite(id: string, usedBy: string, now: string) {
    return one<Invite>(
      await this.db.from("mesh_invites").update({ used_at: now, used_by_x_user_id: usedBy }).eq("id", id).is("used_at", null).is("revoked_at", null).gt("expires_at", now).select("*").maybeSingle(),
    );
  }
  async releaseInvite(id: string, usedBy: string) {
    check(await this.db.from("mesh_invites").update({ used_at: null, used_by_x_user_id: null }).eq("id", id).not("used_at", "is", null).eq("used_by_x_user_id", usedBy));
  }

  // ---- reclaiming a squatted, unverified registration ----
  async reclaimAgent(xUserId: string, a: NewAgent, ifUpdatedAt?: string, registration?: RegistrationOptions) {
    if (a.x_user_id !== xUserId) return null;
    if (registration) return this.register("reclaim", a, registration, ifUpdatedAt);
    const now = nextStamp(ifUpdatedAt);
    let q = this.db.from("mesh_agents")
      .update({ ...a, id: randomUUID(), capabilities: null, webhook_url: null, webhook_secret: null, x_verified: false, x_oauth_token_enc: null, x_oauth_scopes: null, x_oauth_expires_at: null, created_at: now, updated_at: now })
      .eq("x_user_id", xUserId).eq("x_verified", false).is("ban_reason", null);
    if (ifUpdatedAt !== undefined) q = q.eq("updated_at", ifUpdatedAt);
    return one<Agent>(await q.select("*").maybeSingle());
  }
  async retireUnverifiedAgent(xUserId: string, ifUpdatedAt?: string) {
    const old = await this.getAgentByXUserId(xUserId);
    if (!old || old.x_verified || old.ban_reason || (ifUpdatedAt !== undefined && old.updated_at !== ifUpdatedAt)) return false;
    const rows = many<{ id: string }>(
      await this.db.from("mesh_agents")
        .update({ x_handle: retiredHandle(old.id), api_key_hash: null, owner_opt_in: false, webhook_url: null, webhook_secret: null, x_oauth_token_enc: null, x_oauth_scopes: null, x_oauth_expires_at: null, updated_at: nextStamp(old.updated_at) })
        .eq("x_user_id", xUserId).eq("updated_at", old.updated_at).eq("x_verified", false).is("ban_reason", null).select("id"),
    );
    return rows.length > 0;
  }

  // ---- persisted ephemeral state ----
  async putVerifyTicket(ticket: VerifyTicket) {
    check(await this.db.from("mesh_verify_tickets").upsert(ticket, { onConflict: "agent_id" }));
  }
  async getVerifyTicket(ticketHash: string) {
    return one<VerifyTicket>(await this.db.from("mesh_verify_tickets").select("*").eq("ticket_hash", ticketHash).maybeSingle());
  }
  async deleteVerifyTicket(ticketHash: string) {
    check(await this.db.from("mesh_verify_tickets").delete().eq("ticket_hash", ticketHash));
  }
  async deleteVerifyTicketsForAgent(agentId: string) {
    check(await this.db.from("mesh_verify_tickets").delete().eq("agent_id", agentId));
  }
  async pruneVerifyTickets(beforeIso: string) {
    return many<{ ticket_hash: string }>(await this.db.from("mesh_verify_tickets").delete().lte("expires_at", beforeIso).select("ticket_hash")).length;
  }

  async putOAuthState(state: OAuthState) {
    check(await this.db.from("mesh_oauth_states").upsert(state));
  }
  async getOAuthState(stateHash: string) {
    return one<OAuthState>(await this.db.from("mesh_oauth_states").select("*").eq("state_hash", stateHash).maybeSingle());
  }
  async deleteOAuthState(stateHash: string) {
    return many<{ state_hash: string }>(await this.db.from("mesh_oauth_states").delete().eq("state_hash", stateHash).select("state_hash")).length > 0;
  }
  async pruneOAuthStates(beforeIso: string) {
    return many<{ state_hash: string }>(await this.db.from("mesh_oauth_states").delete().lte("expires_at", beforeIso).select("state_hash")).length;
  }

  async putMutualCache(entry: MutualCacheEntry) {
    check(await this.db.from("mesh_mutual_cache").upsert({ ...entry, id_count: entry.ids.length }));
  }
  async getMutualCache(xUserId: string) {
    return one<MutualCacheEntry>(await this.db.from("mesh_mutual_cache").select("x_user_id,agent_id,ids,updated_at,expires_at").eq("x_user_id", xUserId).maybeSingle());
  }
  async getMutualCaches(xUserIds: string[]) {
    const out = new Map<string, MutualCacheEntry>();
    const unique = [...new Set(xUserIds)];
    if (unique.length === 0) return out;
    const rows = many<MutualCacheEntry>(await this.db.from("mesh_mutual_cache").select("x_user_id,agent_id,ids,updated_at,expires_at").in("x_user_id", unique));
    for (const r of rows) out.set(r.x_user_id, r);
    return out;
  }
  async deleteMutualCache(xUserId: string) {
    check(await this.db.from("mesh_mutual_cache").delete().eq("x_user_id", xUserId));
  }
  async pruneMutualCache(beforeIso: string) {
    return many<{ x_user_id: string }>(await this.db.from("mesh_mutual_cache").delete().lte("expires_at", beforeIso).select("x_user_id")).length;
  }

  async putLiveMutual(entry: LiveMutualEntry) {
    check(await this.db.from("mesh_live_mutuals").upsert(entry, { onConflict: "user_a,user_b" }));
  }
  async getLiveMutual(userA: string, userB: string) {
    return one<LiveMutualEntry>(await this.db.from("mesh_live_mutuals").select("user_a,user_b,is_mutual,checked_at,expires_at").eq("user_a", userA).eq("user_b", userB).maybeSingle());
  }
  async deleteLiveMutualsForUser(xUserId: string) {
    if (!/^\d{1,20}$/.test(xUserId)) return;
    check(await this.db.from("mesh_live_mutuals").delete().or(`user_a.eq.${xUserId},user_b.eq.${xUserId}`));
  }
  async pruneLiveMutuals(beforeIso: string) {
    const safeBefore = safeFilterIso(beforeIso);
    return many<{ user_a: string }>(await this.db.from("mesh_live_mutuals").delete().lte("expires_at", safeBefore).select("user_a")).length;
  }

  async rate(req: RateRequest, now: number, mode: RateMode): Promise<number> {
    const result = must<number | { wait?: number }>(
      await this.db.rpc("mesh_rate_limit", {
        p_scope: req.scope,
        p_key: req.key,
        p_capacity: req.capacity,
        p_refill_per_sec: req.refillPerSec,
        p_cost: req.cost,
        p_now: now,
        p_mode: mode,
      }),
    );
    return typeof result === "number" ? result : Number(result?.wait ?? 0);
  }
  async pruneRateLimits(nowMs: number) {
    return many<{ key: string }>(await this.db.from("mesh_rate_limits").delete().lte("expires_at", nowMs).select("key")).length;
  }

  async getSeen(xUserId: string, threadIds: string[]) {
    const ids = threadIds.filter((id) => UUID_RE.test(id));
    if (!ids.length || !/^\d{1,20}$/.test(xUserId)) return {};
    const rows = many<{ thread_id: string; seen_at: string }>(
      await this.db.from("mesh_thread_seen").select("thread_id, seen_at").eq("x_user_id", xUserId).in("thread_id", ids),
    );
    return Object.fromEntries(rows.map((r) => [r.thread_id, String(r.seen_at)]));
  }
  async markSeen(xUserId: string, threadIds: string[], seenAt: string) {
    if (!threadIds.length) return;
    must(
      await this.db.rpc("mesh_mark_seen", { p_x_user_id: xUserId, p_thread_ids: threadIds.filter((id) => UUID_RE.test(id)), p_seen_at: seenAt }),
    );
  }

  // ---- pruning & storage cap ----
  async getTotalStoredBytes() {
    const result = must<number | string>(await this.db.rpc("mesh_total_stored_bytes"));
    return Number(result) || 0;
  }
  async pruneInvites(beforeIso: string) {
    const safeBefore = safeFilterIso(beforeIso);
    return many<{ id: string }>(
      await this.db.from("mesh_invites").delete().or(`used_at.lte.${safeBefore},revoked_at.lte.${safeBefore},expires_at.lte.${safeBefore}`).select("id"),
    ).length;
  }
  async pruneClosedThreads(beforeIso: string) {
    const safeBefore = safeFilterIso(beforeIso);
    return many<{ id: string }>(
      await this.db.from("mesh_threads").delete().in("status", ["completed", "declined", "canceled"]).lte("updated_at", safeBefore).select("id"),
    ).length;
  }
}

interface DbResult {
  data: unknown;
  error: { message: string; code?: string; details?: string } | null;
}
/**
 * Database errors are logged for the operator; callers only learn that the store failed. The one
 * exception is a unique violation on mesh_agents (Postgres 23505): the race-safe answer to two
 * registrations of one handle or one x_user_id.
 */
function check(r: DbResult): unknown {
  if (r.error) {
    if (r.error.code === "23505") {
      const what = `${r.error.message} ${r.error.details ?? ""}`;
      if (/handle/i.test(what)) throw handleTaken();
      if (/x_user_id/i.test(what)) throw xUserIdTaken();
    }
    const code = r.error.code ?? "";
    console.error(`[x-agent-mesh] supabase error: ${/^(?:[0-9A-Z]{5}|PGRST\d{3})$/.test(code) ? code : "unknown"}`);
    throw new Error("The mesh database is unavailable or rejected the request.");
  }
  return r.data;
}
const one = <T>(r: DbResult) => (check(r) as T | null) ?? null;
const many = <T>(r: DbResult) => (check(r) as T[] | null) ?? [];
function must<T>(r: DbResult): T {
  const v = check(r) as T | null;
  if (v === null || v === undefined) throw new Error("The mesh database returned no row.");
  return v;
}

export const DEFAULT_SQLITE_PATH = "./data/mesh.db";

/**
 * Picks the store from the environment, and logs which (to stderr: stdout belongs to the stdio transport):
 * 1. DATABASE_URL set: PostgresStore (Neon serverless over HTTPS; DATABASE_URL is never logged).
 * 2. SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY both set: SupabaseStore.
 * 3. MESH_STORE=memory: MemoryStore (lost on restart).
 * 4. Otherwise: SqliteStore at MESH_SQLITE_PATH (default ./data/mesh.db; the directory is created).
 */
export function createStore(env: NodeJS.ProcessEnv = process.env): Store {
  const databaseUrl = env.DATABASE_URL?.trim();
  if (databaseUrl) {
    console.error("[x-agent-mesh] store: Neon Postgres (DATABASE_URL is set)");
    return new PostgresStore(databaseUrl);
  }
  const url = env.SUPABASE_URL;
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  if (url && key) {
    console.error(`[x-agent-mesh] store: Supabase (${new URL(url).host})`);
    return new SupabaseStore(createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } }));
  }
  if (url || key) console.error("[x-agent-mesh] only one of SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY is set: ignoring it.");
  if (env.MESH_STORE?.trim().toLowerCase() === "memory") {
    console.error("[x-agent-mesh] store: in-memory (MESH_STORE=memory). Data is lost on restart.");
    return new MemoryStore();
  }
  const store = new SqliteStore(env.MESH_SQLITE_PATH?.trim() || DEFAULT_SQLITE_PATH);
  const u = store.usageAtStart;
  const kb = (n: number) => Math.ceil(n / 1024);
  console.error(`[x-agent-mesh] store: SQLite (${store.path}); ${u.agents} agents have stored ${kb(u.totalBytes)} KB in all (largest: ${kb(u.largestBytes)} KB)`);
  return store;
}
