// SQLite persistence (the default store), on Node's built-in `node:sqlite`: no npm dependency.
// Same tables as the Supabase DDL in supabase/migrations, translated: uuids and timestamps
// are TEXT (ISO 8601, UTC), booleans are 0/1, arrays and the A2A message are JSON text.
import { randomBytes, randomUUID } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { DatabaseSync, SQLInputValue, StatementSync } from "node:sqlite";
import { DEFAULT_MAX_KEYS, stepBucket, type RateBucket, type RateMode, type RateRequest } from "./ratelimit.js";
import { participation, threadState, type AgentCapabilities, type LiveMutualEntry, type MessageCursor, type MutualCacheEntry, type OAuthState, type RegistrationOptions, type MessageOptions, type ThreadListOptions, type ThreadOptions, retiredHandle, type AuditEntry, type NewAuditEntry, type Agent, type AgentPatch, type Invite, type NewAgent, type NewInvite, type NewMessage, type NewThread, type Store, type StoredMessage, type Thread, type ThreadPatch, type ThreadStatus, type VerifyTicket } from "./store.js";
import { inviteUnavailable, staleThread, staleAgent, handleTaken, MESSAGE_OVERHEAD_BYTES, quotaExceeded, storageCapExceeded, StoreError, THREAD_OVERHEAD_BYTES, validateSnapshotDir, xUserIdTaken, type WriteOptions } from "./store-shared.js";

const SCHEMA = `
create table if not exists mesh_agents (
  id text primary key,
  x_user_id text not null unique,
  x_handle text not null,
  agent_card_url text,
  display_name text,
  owner_opt_in integer not null default 0 check (owner_opt_in in (0, 1)),
  opted_in_at text,
  x_verified integer not null default 0 check (x_verified in (0, 1)),
  api_key_hash text,
  created_at text not null,
  updated_at text not null
);
create index if not exists mesh_agents_handle_idx on mesh_agents (lower(x_handle));
create index if not exists mesh_agents_api_key_hash_idx on mesh_agents (api_key_hash);
create table if not exists mesh_threads (
  id text primary key,
  goal text not null check (length(goal) between 1 and 2000),
  proposer_x_user_id text not null references mesh_agents(x_user_id) on delete cascade,
  participants text not null check (json_valid(participants)),
  accepted_by text not null default '[]' check (json_valid(accepted_by)),
  status text not null default 'proposed' check (status in ('proposed','active','input_required','completed','declined','canceled')),
  created_at text not null,
  updated_at text not null
);

create table if not exists mesh_messages (
  id text primary key,
  thread_id text not null references mesh_threads(id) on delete cascade,
  from_x_user_id text not null,
  kind text not null default 'update' check (kind in ('proposal','accept','decline','update','escalation','payment_draft','status','counter')),
  message text not null check (json_valid(message)),
  needs_human integer not null default 0 check (needs_human in (0, 1)),
  created_at text not null
);

`;

/**
 * Added after the first release. Everything here is additive (new tables and indexes, `if not
 * exists`), so a database made by an earlier version gains it on the next start, and an earlier
 * version of the server can still open the file afterwards: it simply ignores what it does not know.
 *
 * mesh_thread_participants: one row per (participant, thread), so "my threads" is an index lookup
 * instead of a scan of every thread's JSON participant list. A thread's participants never change
 * after it is created, so the rows are written once, with the thread.
 *
 * mesh_meta: a few named values the store keeps for itself (see "stored_bytes" below).
 */
const SCHEMA_ADDITIONS = `
create table if not exists mesh_thread_participants (
  x_user_id text not null,
  thread_id text not null references mesh_threads(id) on delete cascade,
  primary key (x_user_id, thread_id)
) without rowid;
create index if not exists mesh_thread_participants_thread_idx on mesh_thread_participants (thread_id);
create table if not exists mesh_admin_audit (
  id integer primary key,
  actor text not null,
  action text not null,
  target text not null,
  created_at text not null,
  details text not null check (json_valid(details))
);
create table if not exists mesh_meta (
  key text primary key,
  value text not null
) without rowid;
-- Single-use registration invites (only the SHA-256 of each token is stored).
create table if not exists mesh_invites (
  id text primary key,
  token_hash text not null unique,
  x_user_id text,
  x_handle text,
  note text,
  created_at text not null,
  expires_at text not null,
  used_at text,
  used_by_x_user_id text,
  revoked_at text
);
-- Persisted ephemeral state: survives restarts / Fly auto_stop_machines.
create table if not exists mesh_verify_tickets (
  ticket_hash text primary key,
  agent_id text not null unique,
  x_user_id text not null,
  x_handle text not null,
  display_name text,
  agent_version text not null,
  expires_at text not null,
  created_at text not null
);
create index if not exists mesh_verify_tickets_expires_idx on mesh_verify_tickets (expires_at);
create table if not exists mesh_oauth_states (
  state_hash text primary key,
  verifier text not null,
  cookie_hash text not null,
  ticket_hash text,
  agent_id text,
  x_user_id text,
  expires_at text not null,
  created_at text not null
);
create index if not exists mesh_oauth_states_expires_idx on mesh_oauth_states (expires_at);
create table if not exists mesh_mutual_cache (
  x_user_id text primary key,
  agent_id text not null,
  ids text not null check (json_valid(ids)),
  id_count integer not null default 0,
  updated_at text not null,
  expires_at text not null
);
create index if not exists mesh_mutual_cache_expires_idx on mesh_mutual_cache (expires_at);
create index if not exists mesh_mutual_cache_updated_idx on mesh_mutual_cache (updated_at, x_user_id);
create table if not exists mesh_live_mutuals (
  user_a text not null,
  user_b text not null,
  is_mutual integer not null check (is_mutual in (0, 1)),
  checked_at text not null,
  expires_at text not null,
  primary key (user_a, user_b)
) without rowid;
create index if not exists mesh_live_mutuals_expires_idx on mesh_live_mutuals (expires_at);
create index if not exists mesh_live_mutuals_user_b_idx on mesh_live_mutuals (user_b);
create index if not exists mesh_live_mutuals_checked_idx on mesh_live_mutuals (checked_at);
create table if not exists mesh_rate_limits (
  scope text not null,
  key text not null,
  tokens real not null,
  updated_at integer not null,
  expires_at integer not null,
  primary key (scope, key)
) without rowid;
create index if not exists mesh_rate_limits_expires_idx on mesh_rate_limits (expires_at);
create index if not exists mesh_rate_limits_scope_expires_idx on mesh_rate_limits (scope, expires_at);
create table if not exists mesh_thread_seen (
  x_user_id text not null,
  thread_id text not null references mesh_threads(id) on delete cascade,
  seen_at text not null,
  primary key (x_user_id, thread_id)
) without rowid;
create index if not exists mesh_rate_limits_scope_updated_idx on mesh_rate_limits (scope, updated_at);
create index if not exists mesh_threads_updated_id_idx on mesh_threads (updated_at desc, id desc);
create index if not exists mesh_threads_status_updated_idx on mesh_threads (status, updated_at);
create index if not exists mesh_messages_thread_created_id_idx on mesh_messages (thread_id, created_at desc, id desc);
create index if not exists mesh_invites_expires_idx on mesh_invites (expires_at);
create index if not exists mesh_invites_used_idx on mesh_invites (used_at) where used_at is not null;
create index if not exists mesh_invites_revoked_idx on mesh_invites (revoked_at) where revoked_at is not null;
drop index if exists mesh_threads_updated_idx;
drop index if exists mesh_messages_thread_idx;
`;

type CountedTable = "mesh_threads" | "mesh_messages";
/** mesh_meta keys: the highest rowid of each table whose rows are included in mesh_agents.stored_bytes. */
const MARK: Record<CountedTable, string> = { mesh_threads: "usage_counted_threads_rowid", mesh_messages: "usage_counted_messages_rowid" };

export interface UsageSummary {
  /** What start-up had to read: nothing, only rows added since the last count, or every row. */
  mode: "none" | "delta" | "full";
  /** Agents whose counter was changed. */
  corrected: number;
  agents: number;
  totalBytes: number;
  largestBytes: number;
}

/** The size of a row as store-shared.ts defines it (threadBytes / messageBytes), computed by SQLite from what it stored. */
const THREAD_BYTES_SQL = `(octet_length(goal) + octet_length(participants) + coalesce(octet_length(scope), 0) + coalesce(octet_length(handoff), 0) + ${THREAD_OVERHEAD_BYTES})`;
const MESSAGE_BYTES_SQL = `(octet_length(message) + ${MESSAGE_OVERHEAD_BYTES})`;

/** One agent per handle, whatever its case. Created at start-up only when the existing rows allow it. */
const HANDLE_UNIQUE_INDEX = "mesh_agents_handle_uniq";

type Row = Record<string, unknown>;

// Never follow a planted symlink or chmod another file through a hard link. Avoid opening
// already-private files again: closing a second descriptor can release SQLite's POSIX locks.
function secureFile(path: string, create: boolean) {
  const current = lstatSync(path, { throwIfNoEntry: false });
  if (current) {
    if (!current.isFile() || current.nlink !== 1) throw new Error("Unsafe SQLite file or sidecar.");
    if ((current.mode & 0o7777) === 0o600) return;
  } else if (!create) return;
  const fd = openSync(path, constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_RDWR | (create ? constants.O_CREAT : 0), 0o600);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.nlink !== 1) throw new Error("Unsafe SQLite file or sidecar.");
    fchmodSync(fd, 0o600);
  } finally {
    closeSync(fd);
  }
}

/** A database failure that was already logged and reworded: passed up as it is. */
class Unavailable extends Error {}

/**
 * Loads `node:sqlite` on first use, so that a server on another store never touches it, and keeps
 * its "SQLite is an experimental feature" warning (Node 22 / 23) off stderr. Other warnings pass.
 */
function loadSqlite(): typeof import("node:sqlite") {
  const original = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    const text = typeof warning === "string" ? warning : warning.message;
    const first = rest[0];
    const type = typeof first === "string" ? first : ((first as { type?: string } | undefined)?.type ?? (warning as Error).name);
    if (type === "ExperimentalWarning" && /sqlite/i.test(text)) return;
    (original as (...a: unknown[]) => void).call(process, warning, ...rest);
  }) as typeof process.emitWarning;
  try {
    const mod = typeof process.getBuiltinModule === "function" ? process.getBuiltinModule("node:sqlite") : undefined;
    if (!mod?.DatabaseSync) {
      throw new Error(`The SQLite store needs Node >= 22.5 (built-in node:sqlite); this is ${process.version}. Upgrade Node, or set MESH_STORE=memory.`);
    }
    return mod;
  } finally {
    process.emitWarning = original;
  }
}

/**
 * High-frequency per-IP rate-limit scopes kept in memory in SqliteStore (matching PostgresStore)
 * so health probes and unauthenticated traffic do not trigger synchronous SQLite disk writes.
 */
export const SQLITE_MEMORY_RATE_SCOPES: ReadonlySet<string> = new Set([
  "health",
  "http",
  "card",
  "invite_page",
]);

const MAX_CACHED_STATEMENTS = 256;

export interface SqliteStoreOptions {
  /** Override which rate-limit scopes stay in memory instead of hitting SQLite. */
  memoryRateScopes?: ReadonlySet<string>;
}

export class SqliteStore implements Store {
  readonly kind = "sqlite" as const;
  /** The resolved file path, or ":memory:". */
  readonly path: string;
  private db: DatabaseSync;
  private stmtCache = new Map<string, StatementSync>();
  private memoryRateScopes: ReadonlySet<string>;
  private memRateBuckets = new Map<string, Map<string, RateBucket>>();
  private last = 0;
  /**
   * Whether the unique index on lower(x_handle) exists. False only when the file already held two
   * agents with one handle: the server still starts, and writes are still checked in a transaction.
   */
  handlesUnique = false;

  /** Opens (creating the file, its directory and the schema as needed) the database at `path`; ":memory:" for a private one. */
  constructor(path: string, opts?: SqliteStoreOptions) {
    this.memoryRateScopes = opts?.memoryRateScopes ?? SQLITE_MEMORY_RATE_SCOPES;
    const { DatabaseSync } = loadSqlite();
    this.path = path === ":memory:" ? path : resolve(path);
    if (this.path !== ":memory:") {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
      // SQLite inherits the database mode for new sidecars. Secure existing files before use.
      secureFile(this.path, true);
      for (const suffix of ["-wal", "-shm", "-journal"]) {
        try {
          secureFile(this.path + suffix, false);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        }
      }
    }
    this.db = new DatabaseSync(this.path);
    this.db.exec("pragma journal_mode = WAL; pragma synchronous = NORMAL; pragma foreign_keys = ON; pragma busy_timeout = 5000;");
    this.db.exec(SCHEMA);
    this.db.exec(SCHEMA_ADDITIONS);
    this.tx(() => {
      const columns = this.all("pragma table_info(mesh_agents)").map((r) => r.name);
      if (!columns.includes("ban_reason")) this.db.exec("alter table mesh_agents add column ban_reason text");
      if (!columns.includes("quota_bytes")) this.db.exec("alter table mesh_agents add column quota_bytes integer check (quota_bytes >= 0)");
      if (!columns.includes("capabilities")) this.db.exec("alter table mesh_agents add column capabilities text check (capabilities is null or json_valid(capabilities))");
      if (!columns.includes("webhook_url")) this.db.exec("alter table mesh_agents add column webhook_url text");
      if (!columns.includes("webhook_secret")) this.db.exec("alter table mesh_agents add column webhook_secret text");
      if (!columns.includes("x_oauth_token_enc")) this.db.exec("alter table mesh_agents add column x_oauth_token_enc text");
      if (!columns.includes("x_oauth_scopes")) this.db.exec("alter table mesh_agents add column x_oauth_scopes text");
      if (!columns.includes("x_oauth_expires_at")) this.db.exec("alter table mesh_agents add column x_oauth_expires_at text");
    });
    this.tx(() => {
      const columns = this.all("pragma table_info(mesh_threads)").map((r) => r.name);
      for (const name of ["declined_by", "left_by"]) {
        if (!columns.includes(name)) this.db.exec(`alter table mesh_threads add column ${name} text not null default '[]' check (json_valid(${name}))`);
      }
      // Structured scope, counter-proposals and the proposal's handoff link (additive).
      if (!columns.includes("scope")) this.db.exec("alter table mesh_threads add column scope text check (scope is null or json_valid(scope))");
      if (!columns.includes("scope_version")) this.db.exec("alter table mesh_threads add column scope_version integer not null default 1");
      if (!columns.includes("counter_count")) this.db.exec("alter table mesh_threads add column counter_count integer not null default 0");
      if (!columns.includes("handoff")) this.db.exec("alter table mesh_threads add column handoff text check (handoff is null or json_valid(handoff))");
    });
    this.ensureMessageIndex();
    this.ensureCounterKind();
    this.ensureHandleIndex();
    this.backfillParticipants();
    const columnAdded = this.ensureUsageColumn();
    this.usageAtStart = this.syncUsage(columnAdded);
  }

  /** Preserve every historical row and its byte count. Only the first delivery of each
   * legacy id participates in the new unique index. New rows default to indexed. */
  private ensureMessageIndex() {
    this.tx(() => {
      const columns = this.all("pragma table_info(mesh_messages)").map((r) => r.name);
      if (!columns.includes("result_state")) this.db.exec("alter table mesh_messages add column result_state text");
      if (!columns.includes("legacy_duplicate")) {
        this.db.exec(`alter table mesh_messages add column legacy_duplicate integer not null default 0;
          with ranked as (
            select rowid as r, row_number() over (
              partition by thread_id, from_x_user_id, json_extract(message, '$.messageId') order by rowid
            ) as n from mesh_messages where json_extract(message, '$.messageId') is not null
          )
          update mesh_messages set legacy_duplicate = 1 where rowid in (select r from ranked where n > 1)`);
      }
      this.db.exec(`create unique index if not exists mesh_messages_id_uniq
        on mesh_messages(thread_id, from_x_user_id, json_extract(message, '$.messageId')) where legacy_duplicate = 0`);
    });
  }

  /**
   * A database made before counter-proposals has a CHECK on mesh_messages.kind without 'counter'.
   * SQLite cannot alter a CHECK, so the table is rebuilt once, copying every row with its rowid
   * (the stored_bytes marks in mesh_meta are rowids), then its indexes are recreated.
   */
  private ensureCounterKind() {
    const sql = String(this.get("select sql from sqlite_master where type = 'table' and name = 'mesh_messages'")?.sql ?? "");
    if (sql.includes("'counter'")) return;
    const cols = this.all("pragma table_info(mesh_messages)").map((r) => String(r.name));
    const has = (c: string) => cols.includes(c);
    this.db.exec("pragma foreign_keys = OFF");
    try {
      this.tx(() => {
        this.db.exec(`create table mesh_messages_new (
          id text primary key,
          thread_id text not null references mesh_threads(id) on delete cascade,
          from_x_user_id text not null,
          kind text not null default 'update' check (kind in ('proposal','accept','decline','update','escalation','payment_draft','status','counter')),
          message text not null check (json_valid(message)),
          needs_human integer not null default 0 check (needs_human in (0, 1)),
          created_at text not null${has("result_state") ? ", result_state text" : ""}${has("legacy_duplicate") ? ", legacy_duplicate integer not null default 0" : ""}
        )`);
        const list = ["rowid", ...cols].join(", ");
        this.db.exec(`insert into mesh_messages_new (${list}) select ${list} from mesh_messages`);
        this.db.exec("drop table mesh_messages");
        this.db.exec("alter table mesh_messages_new rename to mesh_messages");
        this.db.exec("create index if not exists mesh_messages_thread_created_id_idx on mesh_messages (thread_id, created_at desc, id desc)");
        if (has("legacy_duplicate")) {
          this.db.exec(`create unique index if not exists mesh_messages_id_uniq
            on mesh_messages(thread_id, from_x_user_id, json_extract(message, '$.messageId')) where legacy_duplicate = 0`);
        }
        const bad = this.all("pragma foreign_key_check(mesh_messages)");
        if (bad.length) throw new Error("mesh_messages rebuild broke a foreign key.");
      });
    } finally {
      this.db.exec("pragma foreign_keys = ON");
    }
  }

  /** What the usage counters looked like when the store was opened, and what bringing them up to date took (for the start-up log). */
  readonly usageAtStart: UsageSummary;

  /**
   * Adds mesh_agents.stored_bytes to a database made by an earlier version. A plain ADD COLUMN with
   * a default: existing rows are not rewritten, and an earlier version of the server can still use
   * the file (it names its columns when it inserts, and ignores this one when it reads).
   * Returns whether the column had to be added.
   */
  private ensureUsageColumn(): boolean {
    return this.tx(() => {
      if (this.all("pragma table_info(mesh_agents)").some((c) => c.name === "stored_bytes")) return false;
      this.db.exec("alter table mesh_agents add column stored_bytes integer not null default 0");
      return true;
    });
  }

  // ---- stored_bytes: keeping the counters equal to the tables ----
  //
  // Each insert adds the row's size to its author's counter in the same transaction. What remains
  // is rows this version did not insert: everything, on a database from an earlier version, and
  // whatever an earlier version writes if the file is ever rolled back to it. Reading all of a
  // large messages table at every start would cost seconds per gigabyte, so mesh_meta holds two
  // marks: the highest rowid of mesh_threads and of mesh_messages whose rows are in the counters.
  // Rows are never deleted and SQLite hands out rowids in increasing order, so "not counted yet"
  // is exactly "rowid above the mark". At start: no marks → count everything; marks behind → count
  // only the rows above them; marks at the top (the normal case) → nothing to read.

  private maxRowid(table: CountedTable): number {
    return Number(this.must(`select coalesce(max(rowid), 0) as r from ${table}`).r);
  }

  private marks(): Record<CountedTable, number> | null {
    const rows = this.all("select key, value from mesh_meta where key in (?, ?)", MARK.mesh_threads, MARK.mesh_messages);
    const of = (table: CountedTable): number | null => {
      const v = rows.find((r) => r.key === MARK[table])?.value;
      return typeof v === "string" && /^\d{1,15}$/.test(v) ? Number(v) : null;
    };
    const threads = of("mesh_threads");
    const messages = of("mesh_messages");
    return threads === null || messages === null ? null : { mesh_threads: threads, mesh_messages: messages };
  }

  private setMarks(at: Record<CountedTable, number>): void {
    const put = this.db.prepare("insert into mesh_meta (key, value) values (?, ?) on conflict (key) do update set value = excluded.value");
    for (const table of ["mesh_threads", "mesh_messages"] as const) this.run(() => put.run(MARK[table], String(at[table])));
  }

  /** Bytes per author over the rows above the given rowids (0, 0 = every row). */
  private bytesByAuthor(above: Record<CountedTable, number>): Map<string, number> {
    const out = new Map<string, number>();
    const add = (rows: Row[]) => {
      for (const r of rows) out.set(String(r.u), (out.get(String(r.u)) ?? 0) + Number(r.b));
    };
    add(this.all(`select proposer_x_user_id as u, sum(${THREAD_BYTES_SQL}) as b from mesh_threads where rowid > ? group by proposer_x_user_id`, above.mesh_threads));
    add(this.all(`select from_x_user_id as u, sum(${MESSAGE_BYTES_SQL}) as b from mesh_messages where rowid > ? group by from_x_user_id`, above.mesh_messages));
    return out;
  }

  /** Sets every counter to what the tables hold. Only rows whose number is wrong are written. Returns how many were. Inside a transaction. */
  private recount(): number {
    const actual = this.bytesByAuthor({ mesh_threads: 0, mesh_messages: 0 });
    const fix = this.db.prepare("update mesh_agents set stored_bytes = ? where x_user_id = ?");
    let corrected = 0;
    for (const a of this.all("select x_user_id, stored_bytes from mesh_agents")) {
      const want = actual.get(String(a.x_user_id)) ?? 0;
      if (Number(a.stored_bytes) === want) continue;
      this.run(() => fix.run(want, String(a.x_user_id)));
      corrected++;
    }
    return corrected;
  }

  private summary(mode: UsageSummary["mode"], corrected: number): UsageSummary {
    const r = this.must("select count(*) as n, coalesce(sum(stored_bytes), 0) as total, coalesce(max(stored_bytes), 0) as largest from mesh_agents");
    return { mode, corrected, agents: Number(r.n), totalBytes: Number(r.total), largestBytes: Number(r.largest) };
  }

  /** Brings the counters up to date at start-up, reading as little as the marks allow (see above). */
  private syncUsage(forceFull: boolean): UsageSummary {
    const out = this.tx(() => {
      const marks = forceFull ? null : this.marks();
      const top = { mesh_threads: this.maxRowid("mesh_threads"), mesh_messages: this.maxRowid("mesh_messages") };
      let mode: UsageSummary["mode"] = "none";
      let corrected = 0;
      if (!marks || marks.mesh_threads > top.mesh_threads || marks.mesh_messages > top.mesh_messages) {
        // Never counted, or rows the marks speak of are gone (someone edited the file): start over.
        mode = "full";
        corrected = this.recount();
      } else if (marks.mesh_threads < top.mesh_threads || marks.mesh_messages < top.mesh_messages) {
        mode = "delta";
        const add = this.db.prepare("update mesh_agents set stored_bytes = stored_bytes + ? where x_user_id = ?");
        for (const [author, bytes] of this.bytesByAuthor(marks)) corrected += Number(this.run(() => add.run(bytes, author)).changes);
      }
      this.setMarks(top);
      return this.summary(mode, corrected);
    });
    if (out.corrected > 0) {
      console.error(`[x-agent-mesh] sqlite: recomputed stored_bytes for ${out.corrected} of ${out.agents} agents from ${out.mode === "full" ? "the tables" : "the rows added since the last count"}.`);
    }
    return out;
  }

  /**
   * Sets every agent's stored_bytes to what the tables actually hold, reading all of them: for an
   * operator who edited the database by hand (deleting rows does not move the marks, so start-up
   * would not notice). Deleting the rows of mesh_meta and restarting does the same.
   */
  recomputeUsage(): UsageSummary {
    return this.tx(() => {
      const corrected = this.recount();
      this.setMarks({ mesh_threads: this.maxRowid("mesh_threads"), mesh_messages: this.maxRowid("mesh_messages") });
      return this.summary("full", corrected);
    });
  }

  /**
   * Adds the size of the row just inserted (computed by SQLite from what it stored) to its
   * author's counter, refusing first if that would pass the limit, and moves the table's mark up
   * to the row. Call inside the insert's transaction.
   */
  private count(author: string, table: CountedTable, id: string, opts?: WriteOptions): void {
    const row = this.must(`select rowid as r, ${table === "mesh_threads" ? THREAD_BYTES_SQL : MESSAGE_BYTES_SQL} as b from ${table} where id = ?`, id);
    const rowid = Number(row.r);
    const bytes = Number(row.b);
    if (opts?.limitBytes !== undefined) {
      const used = Number(this.get("select stored_bytes from mesh_agents where x_user_id = ?", author)?.stored_bytes ?? 0);
      // Thrown inside the transaction: the row just inserted is rolled back with it.
      if (used + bytes > opts.limitBytes) throw quotaExceeded(used, bytes, opts.limitBytes);
    }
    if (opts?.totalLimitBytes !== undefined) {
      const total = Number(this.must("select coalesce(sum(stored_bytes), 0) as total from mesh_agents").total);
      if (total + bytes > opts.totalLimitBytes) throw storageCapExceeded(total, bytes, opts.totalLimitBytes);
    }
    this.run(() => this.db.prepare("update mesh_agents set stored_bytes = stored_bytes + ? where x_user_id = ?").run(bytes, author));
    // The mark moves only from the row directly below this one: then every row up to here is
    // counted. If it is anywhere else, some row in between was written without being counted (an
    // earlier version of the server using the file at the same time): the marks can no longer be
    // trusted, so they are dropped and the next start counts everything again.
    const below = Number(this.get(`select rowid as r from ${table} where rowid < ? order by rowid desc limit 1`, rowid)?.r ?? 0);
    const moved = this.run(() => this.db.prepare("update mesh_meta set value = ? where key = ? and value = ?").run(String(rowid), MARK[table], String(below)));
    if (Number(moved.changes) === 0) this.run(() => this.db.prepare("delete from mesh_meta where key in (?, ?)").run(MARK.mesh_threads, MARK.mesh_messages));
  }

  /**
   * Gives every thread that has no participant rows its rows, from the thread's own JSON list.
   * Runs at every start: it is a no-op once done (threads that already have rows are skipped by an
   * index probe, and `insert or ignore` cannot duplicate), and it also picks up threads written by
   * an earlier version of the server, should the file ever be opened by one in between.
   * Returns how many rows were added.
   */
  private backfillParticipants(): number {
    const added = this.tx(() => {
      const r = this.db
        .prepare(
          // The list of threads to do is fixed (materialized) before the first row goes in, so a
          // thread's first participant row cannot make the statement skip its other participants.
          `with todo as materialized (
             select t.id, t.participants from mesh_threads t
             where not exists (select 1 from mesh_thread_participants p where p.thread_id = t.id)
           )
           insert or ignore into mesh_thread_participants (x_user_id, thread_id)
           select j.value, todo.id from todo, json_each(todo.participants) j where j.type = 'text'`,
        )
        .run();
      return Number(r.changes);
    });
    if (added > 0) console.error(`[x-agent-mesh] sqlite: indexed ${added} thread participant rows (mesh_thread_participants backfill).`);
    return added;
  }

  /**
   * Adds the unique index on lower(x_handle) to a database made by an earlier version. Never fails
   * start-up and never touches a row: if two agents already share a handle the index is skipped
   * with a warning, and tried again on the next start.
   */
  private ensureHandleIndex(): void {
    try {
      this.tx(() => {
        const dups = this.all("select lower(x_handle) as handle, count(*) as n from mesh_agents group by lower(x_handle) having count(*) > 1 order by 1 limit 5");
        if (dups.length > 0) {
          // Handles are validated when registered, but this is whatever the file holds: keep the log line clean.
          const shown = dups.map((d) => `@${String(d.handle).replace(/[^a-z0-9_]/g, "?").slice(0, 30)} (${Number(d.n)} agents)`).join(", ");
          console.error(
            `[x-agent-mesh] WARNING: handles registered more than once: ${shown}${dups.length === 5 ? ", ..." : ""}. The unique index ${HANDLE_UNIQUE_INDEX} was NOT created and no row was changed. New duplicates are still refused. Resolve these by hand, then restart.`,
          );
          return;
        }
        this.db.exec(`create unique index if not exists ${HANDLE_UNIQUE_INDEX} on mesh_agents (lower(x_handle))`);
        this.handlesUnique = true;
      });
    } catch {
      console.error(`[x-agent-mesh] WARNING: could not create the unique index ${HANDLE_UNIQUE_INDEX}; continuing without it.`);
    }
  }

  close(): void {
    this.stmtCache.clear();
    this.db.close();
  }

  /** Strictly increasing within this process, and always later than `after` (a row's current stamp). */
  private stamp(after?: string): string {
    const floor = after ? Date.parse(after) + 1 : 0;
    this.last = Math.max(Date.now(), this.last + 1, Number.isFinite(floor) ? floor : 0);
    return new Date(this.last).toISOString();
  }

  /** Database errors are logged for the operator; callers only learn that the store failed. */
  private run<T>(fn: () => T): T {
    try {
      return fn();
    } catch (e) {
      if (e instanceof StoreError || e instanceof Unavailable) throw e;
      const text = e instanceof Error ? e.message : String(e);
      // The unique indexes are the last line of defence behind the checks in insertAgent / updateAgent.
      if (/UNIQUE constraint failed/i.test(text)) {
        if (text.includes(HANDLE_UNIQUE_INDEX)) throw handleTaken();
        if (text.includes("mesh_agents.x_user_id")) throw xUserIdTaken();
      }
      const code = (e as { errcode?: unknown })?.errcode;
      console.error(`[x-agent-mesh] sqlite error: ${typeof code === "number" ? code : "unknown"}`);
      throw new Unavailable("The mesh database is unavailable or rejected the request.");
    }
  }
  /**
   * Runs `fn` in one write transaction. BEGIN IMMEDIATE takes the write lock up front, so a check
   * followed by a write cannot interleave with another connection to the same file.
   */
  private tx<T>(fn: () => T): T {
    return this.run(() => {
      this.db.exec("begin immediate");
      try {
        const out = fn();
        this.db.exec("commit");
        return out;
      } catch (e) {
        try {
          this.db.exec("rollback");
        } catch {
          /* the failed statement already ended the transaction */
        }
        throw e;
      }
    });
  }
  /** Throws when another agent holds `handle` (compared without case). */
  private claimHandle(handle: string, xUserId: string, registration?: RegistrationOptions): void {
    const invite = registration?.invite;
    if (invite && !this.claim(invite.id, xUserId, invite.at)) throw inviteUnavailable();
    const retire = registration?.retire;
    if (retire && !this.retire(retire.x_user_id, retire.updated_at)) throw handleTaken();
    if (this.get("select 1 from mesh_agents where lower(x_handle) = lower(?) and x_user_id <> ? limit 1", handle, xUserId)) throw handleTaken();
  }
  private stmt(sql: string): StatementSync {
    let s = this.stmtCache.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      if (this.stmtCache.size >= MAX_CACHED_STATEMENTS) {
        const oldest = this.stmtCache.keys().next().value;
        if (oldest !== undefined) this.stmtCache.delete(oldest);
      }
      this.stmtCache.set(sql, s);
    }
    return s;
  }
  private get(sql: string, ...params: SQLInputValue[]): Row | undefined {
    return this.run(() => this.stmt(sql).get(...params) as Row | undefined);
  }
  private all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.run(() => this.stmt(sql).all(...params) as Row[]);
  }
  private must(sql: string, ...params: SQLInputValue[]): Row {
    const row = this.get(sql, ...params);
    if (!row) throw new Error("The mesh database returned no row.");
    return row;
  }

  async getAgentById(id: string) {
    return agent(this.get("select * from mesh_agents where id = ?", id));
  }
  async listAgents(limit: number, offset: number) {
    return this.all("select * from mesh_agents order by id limit ? offset ?", limit, offset).map((r) => agent(r)!);
  }
  async writeAudit(entry: NewAuditEntry) {
    this.run(() => this.db.prepare("insert into mesh_admin_audit (actor, action, target, created_at, details) values (?, ?, ?, ?, ?)")
      .run(entry.actor, entry.action, entry.target, this.stamp(), JSON.stringify(entry.details)));
  }
  async listAudit(limit: number, before = Number.MAX_SAFE_INTEGER): Promise<AuditEntry[]> {
    return this.all("select * from mesh_admin_audit where id < ? order by id desc limit ?", before, limit).map((r) => ({
      id: Number(r.id), actor: String(r.actor), action: String(r.action), target: String(r.target),
      created_at: String(r.created_at), details: JSON.parse(String(r.details)),
    }));
  }
  async getAgentByXUserId(xUserId: string) {
    return agent(this.get("select * from mesh_agents where x_user_id = ?", xUserId));
  }
  async getAgentByHandle(handle: string) {
    return agent(this.get("select * from mesh_agents where lower(x_handle) = lower(?) order by rowid limit 1", handle));
  }
  async getAgentByKeyHash(hash: string) {
    return agent(this.get("select * from mesh_agents where api_key_hash = ?", hash));
  }
  async getOptedInAgents(xUserIds: string[]) {
    if (xUserIds.length === 0) return [];
    const ids = JSON.stringify([...new Set(xUserIds)]);
    return this.all("select * from mesh_agents where owner_opt_in = 1 and x_user_id in (select value from json_each(?))", ids).map((r) => agent(r)!);
  }
  async insertAgent(a: NewAgent, registration?: RegistrationOptions) {
    return this.tx(() => {
      if (this.get("select 1 from mesh_agents where x_user_id = ?", a.x_user_id)) throw xUserIdTaken();
      this.claimHandle(a.x_handle, a.x_user_id, registration);
      const at = this.stamp();
      return agent(
        this.must(
          `insert into mesh_agents (id, x_user_id, x_handle, agent_card_url, display_name, owner_opt_in, opted_in_at, api_key_hash, created_at, updated_at)
           values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) returning *`,
          randomUUID(), a.x_user_id, a.x_handle, a.agent_card_url, a.display_name, a.owner_opt_in ? 1 : 0, a.opted_in_at, a.api_key_hash, at, at,
        ),
      )!;
    });
  }
  async updateAgent(xUserId: string, patch: AgentPatch, ifUpdatedAt?: string, registration?: RegistrationOptions) {
    const sets: string[] = [];
    const params: SQLInputValue[] = [];
    for (const col of ["x_handle", "agent_card_url", "display_name", "capabilities", "webhook_url", "webhook_secret", "owner_opt_in", "opted_in_at", "api_key_hash", "x_verified", "x_oauth_token_enc", "x_oauth_scopes", "x_oauth_expires_at", "created_at", "ban_reason", "quota_bytes"] as const) {
      const v = patch[col];
      if (v === undefined) continue;
      sets.push(`${col} = ?`);
      if (col === "capabilities") params.push(v === null ? null : JSON.stringify(v));
      else params.push(typeof v === "boolean" ? (v ? 1 : 0) : (v as SQLInputValue));
    }
    return this.tx(() => {
      if (patch.x_handle !== undefined) this.claimHandle(patch.x_handle, xUserId, registration);
      const current = this.get("select updated_at from mesh_agents where x_user_id = ?", xUserId);
      if (ifUpdatedAt !== undefined && current?.updated_at !== ifUpdatedAt) throw staleAgent();
      sets.push("updated_at = ?");
      params.push(this.stamp(current?.updated_at as string | undefined));
      return agent(this.must(`update mesh_agents set ${sets.join(", ")} where x_user_id = ? returning *`, ...params, xUserId))!;
    });
  }
  async insertThread(t: NewThread, opts?: ThreadOptions) {
    return this.tx(() => {
      const first = opts?.proposal;
      if (first) {
        for (const id of t.participants) {
          if (this.get("select updated_at from mesh_agents where x_user_id = ?", id)?.updated_at !== first.versions[id]) throw staleAgent();
        }
      }
      const at = this.stamp();
      const row = thread(
        this.must(
          `insert into mesh_threads (id, goal, proposer_x_user_id, participants, accepted_by, status, created_at, updated_at, scope, handoff)
           values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) returning *`,
          first?.id ?? randomUUID(), t.goal, t.proposer_x_user_id, JSON.stringify(t.participants), JSON.stringify(t.accepted_by), t.status, at, at,
          t.scope ? JSON.stringify(t.scope) : null, t.handoff ? JSON.stringify(t.handoff) : null,
        ),
      )!;
      const add = this.db.prepare("insert or ignore into mesh_thread_participants (x_user_id, thread_id) values (?, ?)");
      for (const p of new Set(row.participants)) if (typeof p === "string") add.run(p, row.id);
      this.count(row.proposer_x_user_id, "mesh_threads", row.id, opts);
      if (first) this.appendMessage({
        thread_id: row.id, from_x_user_id: row.proposer_x_user_id, kind: "proposal",
        needs_human: false, message: first.message, result_state: threadState(row),
      }, opts);
      return row;
    });
  }
  async getThread(id: string) {
    return thread(this.get("select * from mesh_threads where id = ?", id));
  }
  async updateThread(id: string, patch: ThreadPatch, ifUpdatedAt: string) {
    return this.patchThread(id, patch, ifUpdatedAt);
  }
  private patchThread(id: string, patch: ThreadPatch, ifUpdatedAt: string) {
    const sets: string[] = [];
    const params: SQLInputValue[] = [];
    for (const col of ["accepted_by", "declined_by", "left_by"] as const) {
      if (patch[col] === undefined) continue;
      sets.push(`${col} = ?`);
      params.push(JSON.stringify(patch[col]));
    }
    if (patch.status !== undefined) {
      sets.push("status = ?");
      params.push(patch.status);
    }
    if (patch.goal !== undefined) {
      sets.push("goal = ?");
      params.push(patch.goal);
    }
    if (patch.scope !== undefined) {
      sets.push("scope = ?");
      params.push(patch.scope === null ? null : JSON.stringify(patch.scope));
    }
    for (const col of ["scope_version", "counter_count"] as const) {
      if (patch[col] === undefined) continue;
      sets.push(`${col} = ?`);
      params.push(patch[col]!);
    }
    // The new stamp is always later than the one compared against, so a writer holding the old
    // value can never match again, whichever process wrote. The UPDATE itself is atomic.
    sets.push("updated_at = ?");
    params.push(this.stamp(ifUpdatedAt));
    return thread(this.get(`update mesh_threads set ${sets.join(", ")} where id = ? and updated_at = ? returning *`, ...params, id, ifUpdatedAt));
  }
  async listThreadsFor(xUserId: string, status?: ThreadStatus, opts?: ThreadListOptions) {
    const limit = Math.max(0, Math.floor(opts?.limit ?? 100));
    if (limit === 0) return [];
    // CROSS JOIN fixes the join order: this agent's rows first (primary-key prefix), then each
    // thread by id. Left to itself the planner may walk every thread in updated_at order instead.
    const where: string[] = [
      "p.x_user_id = ?",
      "not exists (select 1 from json_each(t.declined_by) where value = p.x_user_id)",
      "not exists (select 1 from json_each(t.left_by) where value = p.x_user_id)",
    ];
    const params: SQLInputValue[] = [xUserId];
    if (status) {
      where.push("t.status = ?");
      params.push(status);
    }
    if (opts?.updatedSince) {
      where.push("t.updated_at >= ?");
      params.push(opts.updatedSince);
    }
    if (opts?.cursor) {
      where.push("(t.updated_at < ? or (t.updated_at = ? and t.id < ?))");
      params.push(opts.cursor.updated_at, opts.cursor.updated_at, opts.cursor.id);
    }
    const orderBy = "t.updated_at desc, t.id desc";
    params.push(limit);
    const rows = this.all(
      `select t.* from mesh_thread_participants p cross join mesh_threads t on t.id = p.thread_id where ${where.join(" and ")} order by ${orderBy} limit ?`,
      ...params,
    );
    return rows.map((r) => thread(r)!);
  }
  private existingMessage(threadId: string, sender: string, messageId: string) {
    return message(this.get(`select * from mesh_messages where thread_id = ? and from_x_user_id = ?
      and json_extract(message, '$.messageId') = ? and legacy_duplicate = 0`, threadId, sender, messageId));
  }
  async getMessage(threadId: string, id: string) {
    return message(this.get("select * from mesh_messages where thread_id = ? and id = ?", threadId, id));
  }
  async getMessageById(threadId: string, sender: string, messageId: string) {
    return this.existingMessage(threadId, sender, messageId);
  }
  async insertMessage(m: NewMessage, opts?: MessageOptions) {
    return this.tx(() => this.appendMessage(m, opts));
  }
  private appendMessage(m: NewMessage, opts?: MessageOptions) {
    const id = m.message.messageId;
    const previous = typeof id === "string" && this.existingMessage(m.thread_id, m.from_x_user_id, id);
    if (previous) return previous;
    const change = opts?.transition;
    let state = m.result_state ? JSON.stringify(m.result_state) : null;
    if (change) {
      for (const [user, version] of Object.entries(change.versions ?? {})) {
        if (this.get("select updated_at from mesh_agents where x_user_id = ?", user)?.updated_at !== version) throw staleAgent();
      }
      // Every new message bumps updated_at, so threads with fresh messages sort as recently updated.
      const t = this.patchThread(m.thread_id, change.patch, change.expected);
      if (!t) throw staleThread();
      state = JSON.stringify(threadState(t));
    }
    const row = message(
      this.must(
        "insert into mesh_messages (id, thread_id, from_x_user_id, kind, message, needs_human, created_at, result_state) values (?, ?, ?, ?, ?, ?, ?, ?) returning *",
        m.id ?? randomUUID(), m.thread_id, m.from_x_user_id, m.kind, JSON.stringify(m.message), m.needs_human ? 1 : 0, this.stamp(), state,
      ),
    )!;
    this.count(row.from_x_user_id, "mesh_messages", row.id, opts);
    return row;
  }
  async listMessages(threadId: string, limit: number, through?: StoredMessage, before?: MessageCursor) {
    const n = Math.max(0, Math.floor(limit));
    if (n === 0) return [];
    const where: string[] = ["thread_id = ?"];
    const params: SQLInputValue[] = [threadId];
    if (through) {
      where.push("rowid <= (select rowid from mesh_messages where id = ?)");
      params.push(through.id);
    }
    if (before) {
      where.push("(created_at < ? or (created_at = ? and id < ?))");
      params.push(before.created_at, before.created_at, before.id);
    }
    const orderBy = through ? "rowid desc" : "created_at desc, id desc";
    params.push(n);
    const rows = this.all(`select * from mesh_messages where ${where.join(" and ")} order by ${orderBy} limit ?`, ...params);
    return rows.reverse().map((r) => message(r)!);
  }

  // ---- single-use invites ----
  async insertInvite(i: NewInvite) {
    return invite(this.must(
      "insert into mesh_invites (id, token_hash, x_user_id, x_handle, note, created_at, expires_at) values (?, ?, ?, ?, ?, ?, ?) returning *",
      i.id ?? randomUUID(), i.token_hash, i.x_user_id, i.x_handle, i.note, this.stamp(), i.expires_at,
    ))!;
  }
  async getInviteById(id: string) {
    return invite(this.get("select * from mesh_invites where id = ?", id));
  }
  async getInviteByHash(tokenHash: string) {
    return invite(this.get("select * from mesh_invites where token_hash = ?", tokenHash));
  }
  async listInvites() {
    return this.all("select * from mesh_invites order by rowid desc limit 500").map((r) => invite(r)!);
  }
  async revokeInvite(id: string, at: string) {
    return invite(this.get("update mesh_invites set revoked_at = ? where id = ? and used_at is null and revoked_at is null returning *", at, id));
  }
  async claimInvite(id: string, usedBy: string, now: string) {
    return this.claim(id, usedBy, now);
  }
  private claim(id: string, usedBy: string, now: string) {
    // One conditional UPDATE: of concurrent claims of one invite, exactly one changes the row.
    return invite(this.get(
      "update mesh_invites set used_at = ?, used_by_x_user_id = ? where id = ? and used_at is null and revoked_at is null and expires_at > ? returning *",
      now, usedBy, id, now,
    ));
  }
  async releaseInvite(id: string, usedBy: string) {
    this.run(() => this.db.prepare("update mesh_invites set used_at = null, used_by_x_user_id = null where id = ? and used_at is not null and used_by_x_user_id = ?").run(id, usedBy));
  }

  // ---- reclaiming a squatted, unverified registration ----
  async reclaimAgent(xUserId: string, a: NewAgent, ifUpdatedAt?: string, registration?: RegistrationOptions) {
    return this.tx(() => {
      const old = this.get("select id, updated_at from mesh_agents where x_user_id = ? and x_verified = 0 and ban_reason is null", xUserId);
      if (!old || (ifUpdatedAt !== undefined && old.updated_at !== ifUpdatedAt) || a.x_user_id !== xUserId) return null;
      this.claimHandle(a.x_handle, xUserId, registration);
      // Reclaim and departure commit together, including closed threads and rows beyond
      // the regular 100-thread listing limit.
      let after = "";
      for (;;) {
        const rows = this.all(`select t.* from mesh_thread_participants p cross join mesh_threads t on t.id = p.thread_id
          where p.x_user_id = ? and p.thread_id > ? order by p.thread_id limit 100`, xUserId, after);
        for (const row of rows) {
          const t = thread(row)!;
          after = t.id;
          if (!t.left_by.includes(xUserId) && !t.declined_by.includes(xUserId)) {
            this.patchThread(t.id, participation(t, xUserId, "leave"), t.updated_at);
          }
        }
        if (rows.length < 100) break;
      }
      const at = this.stamp(String(old.updated_at));
      // A new id: verification links issued for the old registration no longer match it.
      return agent(this.must(
        "update mesh_agents set id = ?, x_handle = ?, agent_card_url = ?, display_name = ?, capabilities = null, webhook_url = null, webhook_secret = null, x_oauth_token_enc = null, x_oauth_scopes = null, x_oauth_expires_at = null, owner_opt_in = ?, opted_in_at = ?, api_key_hash = ?, created_at = ?, updated_at = ? where x_user_id = ? returning *",
        randomUUID(), a.x_handle, a.agent_card_url, a.display_name, a.owner_opt_in ? 1 : 0, a.opted_in_at, a.api_key_hash, at, at, xUserId,
      ))!;
    });
  }
  async retireUnverifiedAgent(xUserId: string, ifUpdatedAt?: string) {
    return this.tx(() => this.retire(xUserId, ifUpdatedAt));
  }
  private retire(xUserId: string, ifUpdatedAt?: string) {
    const old = this.get("select id, updated_at from mesh_agents where x_user_id = ? and x_verified = 0 and ban_reason is null", xUserId);
    if (!old || (ifUpdatedAt !== undefined && old.updated_at !== ifUpdatedAt)) return false;
    this.db.prepare("update mesh_agents set x_handle = ?, api_key_hash = null, owner_opt_in = 0, webhook_url = null, webhook_secret = null, x_oauth_token_enc = null, x_oauth_scopes = null, x_oauth_expires_at = null, updated_at = ? where x_user_id = ?").run(retiredHandle(String(old.id)), this.stamp(String(old.updated_at)), xUserId);
    return true;
  }

  // ---- persisted ephemeral state ----
  async putVerifyTicket(ticket: VerifyTicket, opts?: { maxTickets?: number; expireBefore?: string }) {
    this.tx(() => {
      this.db.prepare("delete from mesh_verify_tickets where agent_id = ?").run(ticket.agent_id);
      const max = opts?.maxTickets ?? 10_000;
      let count = Number(this.must("select count(*) as n from mesh_verify_tickets").n);
      if (count >= max) {
        if (opts?.expireBefore) {
          this.db.prepare("delete from mesh_verify_tickets where expires_at <= ?").run(opts.expireBefore);
          count = Number(this.must("select count(*) as n from mesh_verify_tickets").n);
        }
        if (count >= max) {
          this.db.prepare("delete from mesh_verify_tickets where rowid in (select rowid from mesh_verify_tickets order by rowid asc limit ?)").run(count - max + 1);
        }
      }
      this.db.prepare(
        `insert into mesh_verify_tickets (ticket_hash, agent_id, x_user_id, x_handle, display_name, agent_version, expires_at, created_at)
         values (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(ticket.ticket_hash, ticket.agent_id, ticket.x_user_id, ticket.x_handle, ticket.display_name, ticket.agent_version, ticket.expires_at, ticket.created_at);
    });
  }
  async getVerifyTicket(ticketHash: string) {
    return verifyTicket(this.get("select * from mesh_verify_tickets where ticket_hash = ?", ticketHash));
  }
  async deleteVerifyTicket(ticketHash: string) {
    this.run(() => this.db.prepare("delete from mesh_verify_tickets where ticket_hash = ?").run(ticketHash));
  }
  async deleteVerifyTicketsForAgent(agentId: string) {
    this.run(() => this.db.prepare("delete from mesh_verify_tickets where agent_id = ?").run(agentId));
  }
  async pruneVerifyTickets(beforeIso: string) {
    return Number(this.run(() => this.db.prepare("delete from mesh_verify_tickets where expires_at <= ?").run(beforeIso)).changes);
  }

  async putOAuthState(state: OAuthState, opts?: { maxPending?: number; maxAnonPending?: number; maxPerTicket?: number; nowIso?: string }) {
    this.tx(() => {
      const maxTicketed = opts?.maxPending ?? 2_000;
      const maxAnon = opts?.maxAnonPending ?? 50;
      const maxPerTicket = opts?.maxPerTicket ?? 5;
      this.db.prepare("delete from mesh_oauth_states where state_hash = ?").run(state.state_hash);
      if (opts?.nowIso) {
        this.db.prepare("delete from mesh_oauth_states where expires_at <= ?").run(opts.nowIso);
      }
      if (state.ticket_hash === null) {
        // Anonymous sign-ins have a small separate cap and NEVER evict ticketed verification flows.
        const anonCount = Number(this.must("select count(*) as n from mesh_oauth_states where ticket_hash is null").n);
        if (anonCount >= maxAnon) {
          this.db.prepare(
            `delete from mesh_oauth_states where rowid in (
               select rowid from mesh_oauth_states where ticket_hash is null order by rowid asc limit ?
             )`,
          ).run(anonCount - maxAnon + 1);
        }
      } else {
        // Cap pending states per ticket so one ticket cannot flood the ticketed pool.
        const perTicketCount = Number(this.must("select count(*) as n from mesh_oauth_states where ticket_hash = ?", state.ticket_hash).n);
        if (perTicketCount >= maxPerTicket) {
          this.db.prepare(
            `delete from mesh_oauth_states where rowid in (
               select rowid from mesh_oauth_states where ticket_hash = ? order by rowid asc limit ?
             )`,
          ).run(state.ticket_hash, perTicketCount - maxPerTicket + 1);
        }
        const ticketedCount = Number(this.must("select count(*) as n from mesh_oauth_states where ticket_hash is not null").n);
        if (ticketedCount >= maxTicketed) {
          this.db.prepare(
            `delete from mesh_oauth_states where rowid in (
               select rowid from mesh_oauth_states where ticket_hash is not null order by rowid asc limit ?
             )`,
          ).run(ticketedCount - maxTicketed + 1);
        }
      }
      this.db.prepare(
        `insert or replace into mesh_oauth_states (state_hash, verifier, cookie_hash, ticket_hash, agent_id, x_user_id, expires_at, created_at)
         values (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(state.state_hash, state.verifier, state.cookie_hash, state.ticket_hash, state.agent_id, state.x_user_id, state.expires_at, state.created_at);
    });
  }
  async getOAuthState(stateHash: string) {
    return oauthState(this.get("select * from mesh_oauth_states where state_hash = ?", stateHash));
  }
  async deleteOAuthState(stateHash: string) {
    return Number(this.run(() => this.db.prepare("delete from mesh_oauth_states where state_hash = ?").run(stateHash)).changes) > 0;
  }
  async pruneOAuthStates(beforeIso: string) {
    return Number(this.run(() => this.db.prepare("delete from mesh_oauth_states where expires_at <= ?").run(beforeIso)).changes);
  }

  async putMutualCache(entry: MutualCacheEntry, opts?: { maxSets?: number; maxIdsTotal?: number; nowIso?: string }) {
    this.tx(() => {
      this.db.prepare("delete from mesh_mutual_cache where x_user_id = ?").run(entry.x_user_id);
      const maxSets = opts?.maxSets ?? 5_000;
      const maxIdsTotal = opts?.maxIdsTotal ?? 200_000;
      const stats = () => {
        const r = this.must("select count(*) as n, coalesce(sum(id_count), 0) as total from mesh_mutual_cache");
        return { n: Number(r.n), total: Number(r.total) };
      };
      let s = stats();
      if (s.n >= maxSets || s.total + entry.ids.length > maxIdsTotal) {
        if (opts?.nowIso) {
          this.db.prepare("delete from mesh_mutual_cache where expires_at <= ?").run(opts.nowIso);
          s = stats();
        }
        while (s.n > 0 && (s.n >= maxSets || s.total + entry.ids.length > maxIdsTotal)) {
          const oldest = this.get("select x_user_id, id_count from mesh_mutual_cache order by rowid asc limit 1");
          if (!oldest) break;
          this.db.prepare("delete from mesh_mutual_cache where x_user_id = ?").run(String(oldest.x_user_id));
          s.n -= 1;
          s.total -= Number(oldest.id_count);
        }
      }
      this.db.prepare(
        `insert into mesh_mutual_cache (x_user_id, agent_id, ids, id_count, updated_at, expires_at)
         values (?, ?, ?, ?, ?, ?)`,
      ).run(entry.x_user_id, entry.agent_id, JSON.stringify(entry.ids), entry.ids.length, entry.updated_at, entry.expires_at);
    });
  }
  async getMutualCache(xUserId: string) {
    return mutualCache(this.get("select * from mesh_mutual_cache where x_user_id = ?", xUserId));
  }
  async getMutualCaches(xUserIds: string[]) {
    const out = new Map<string, MutualCacheEntry>();
    const unique = [...new Set(xUserIds)];
    if (unique.length === 0) return out;
    const placeholders = unique.map(() => "?").join(", ");
    const rows = this.all(`select * from mesh_mutual_cache where x_user_id in (${placeholders})`, ...unique);
    for (const r of rows) {
      const entry = mutualCache(r);
      if (entry) out.set(entry.x_user_id, entry);
    }
    return out;
  }
  async deleteMutualCache(xUserId: string) {
    this.run(() => this.db.prepare("delete from mesh_mutual_cache where x_user_id = ?").run(xUserId));
  }
  async pruneMutualCache(beforeIso: string) {
    return Number(this.run(() => this.db.prepare("delete from mesh_mutual_cache where expires_at <= ?").run(beforeIso)).changes);
  }

  async putLiveMutual(entry: LiveMutualEntry, opts?: { maxEntries?: number; nowIso?: string }) {
    this.tx(() => {
      const max = opts?.maxEntries ?? 50_000;
      const exists = this.get("select 1 from mesh_live_mutuals where user_a = ? and user_b = ?", entry.user_a, entry.user_b);
      if (!exists) {
        let count = Number(this.must("select count(*) as n from mesh_live_mutuals").n);
        if (count >= max) {
          if (opts?.nowIso) {
            this.db.prepare("delete from mesh_live_mutuals where expires_at <= ?").run(opts.nowIso);
            count = Number(this.must("select count(*) as n from mesh_live_mutuals").n);
          }
          if (count >= max) {
            this.db.prepare(
              `delete from mesh_live_mutuals where (user_a, user_b) in (
                 select user_a, user_b from mesh_live_mutuals order by checked_at asc limit ?
               )`,
            ).run(count - max + 1);
          }
        }
      }
      this.db.prepare(
        `insert into mesh_live_mutuals (user_a, user_b, is_mutual, checked_at, expires_at)
         values (?, ?, ?, ?, ?)
         on conflict (user_a, user_b) do update set is_mutual = excluded.is_mutual, checked_at = excluded.checked_at, expires_at = excluded.expires_at`,
      ).run(entry.user_a, entry.user_b, entry.is_mutual ? 1 : 0, entry.checked_at, entry.expires_at);
    });
  }
  async getLiveMutual(userA: string, userB: string) {
    return liveMutual(this.get("select * from mesh_live_mutuals where user_a = ? and user_b = ?", userA, userB));
  }
  async deleteLiveMutualsForUser(xUserId: string) {
    this.run(() => this.db.prepare("delete from mesh_live_mutuals where user_a = ? or user_b = ?").run(xUserId, xUserId));
  }
  async pruneLiveMutuals(beforeIso: string) {
    return Number(this.run(() => this.db.prepare("delete from mesh_live_mutuals where expires_at <= ?").run(beforeIso)).changes);
  }

  async rate(req: RateRequest, now: number, mode: RateMode): Promise<number> {
    if (this.memoryRateScopes.has(req.scope)) {
      return this.rateInMemory(req, now, mode);
    }
    if (mode === "peek") {
      const row = this.get("select tokens, updated_at from mesh_rate_limits where scope = ? and key = ?", req.scope, req.key);
      const current = row ? { tokens: Number(row.tokens), updated_at: Number(row.updated_at) } : undefined;
      return stepBucket(req, now, "peek", current).wait;
    }
    return this.tx(() => {
      const row = this.get("select tokens, updated_at from mesh_rate_limits where scope = ? and key = ?", req.scope, req.key);
      const current = row ? { tokens: Number(row.tokens), updated_at: Number(row.updated_at) } : undefined;
      const { wait, next } = stepBucket(req, now, mode, current);
      if (next) {
        if (!current) {
          const count = Number(this.must("select count(*) as n from mesh_rate_limits where scope = ?", req.scope).n);
          if (count >= DEFAULT_MAX_KEYS) {
            this.stmt("delete from mesh_rate_limits where scope = ? and expires_at <= ?").run(req.scope, now);
            const remaining = Number(this.must("select count(*) as n from mesh_rate_limits where scope = ?", req.scope).n);
            if (remaining >= DEFAULT_MAX_KEYS) {
              const drop = Math.ceil(DEFAULT_MAX_KEYS / 10);
              this.stmt(
                "delete from mesh_rate_limits where scope = ? and key in (select key from mesh_rate_limits where scope = ? order by updated_at asc limit ?)",
              ).run(req.scope, req.scope, drop);
            }
          }
        }
        this.stmt(
          `insert into mesh_rate_limits (scope, key, tokens, updated_at, expires_at) values (?, ?, ?, ?, ?)
           on conflict (scope, key) do update set tokens = excluded.tokens, updated_at = excluded.updated_at, expires_at = excluded.expires_at`,
        ).run(req.scope, req.key, next.tokens, next.updated_at, next.expires_at);
      }
      return wait;
    });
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
    return memPruned + Number(this.run(() => this.stmt("delete from mesh_rate_limits where expires_at <= ?").run(nowMs)).changes);
  }

  async getSeen(xUserId: string, threadIds: string[]) {
    const out: Record<string, string> = {};
    if (!threadIds.length) return out;
    const rows = this.all(
      `select thread_id, seen_at from mesh_thread_seen where x_user_id = ? and thread_id in (${threadIds.map(() => "?").join(",")})`,
      xUserId, ...threadIds,
    );
    for (const r of rows) out[String(r.thread_id)] = String(r.seen_at);
    return out;
  }
  async markSeen(xUserId: string, threadIds: string[], seenAt: string) {
    if (!threadIds.length) return;
    this.tx(() => {
      for (const id of threadIds) {
        this.db.prepare(
          `insert into mesh_thread_seen (x_user_id, thread_id, seen_at) values (?, ?, ?)
           on conflict (x_user_id, thread_id) do update set seen_at = excluded.seen_at where excluded.seen_at > mesh_thread_seen.seen_at`,
        ).run(xUserId, id, seenAt);
      }
    });
  }

  // ---- pruning & storage cap ----
  async getTotalStoredBytes() {
    return Number(this.must("select coalesce(sum(stored_bytes), 0) as total from mesh_agents").total);
  }
  async pruneInvites(beforeIso: string) {
    return Number(
      this.run(() =>
        this.db.prepare(
          "delete from mesh_invites where (used_at is not null and used_at <= ?) or (revoked_at is not null and revoked_at <= ?) or expires_at <= ?",
        ).run(beforeIso, beforeIso, beforeIso),
      ).changes,
    );
  }
  async pruneClosedThreads(beforeIso: string) {
    return this.tx(() => {
      const doomed = this.all(
        "select id, proposer_x_user_id, " + THREAD_BYTES_SQL + " as b from mesh_threads where status in ('completed', 'declined', 'canceled') and updated_at <= ?",
        beforeIso,
      );
      if (doomed.length === 0) return 0;
      const freed = new Map<string, number>();
      const add = (author: string, bytes: number) => freed.set(author, (freed.get(author) ?? 0) + bytes);
      const ids: string[] = [];
      for (const r of doomed) {
        ids.push(String(r.id));
        add(String(r.proposer_x_user_id), Number(r.b));
      }
      const msgRows = this.all(
        `select from_x_user_id as u, sum(${MESSAGE_BYTES_SQL}) as b from mesh_messages where thread_id in (select value from json_each(?)) group by from_x_user_id`,
        JSON.stringify(ids),
      );
      for (const r of msgRows) add(String(r.u), Number(r.b));
      const del = this.db.prepare("delete from mesh_threads where id in (select value from json_each(?))").run(JSON.stringify(ids));
      const sub = this.db.prepare("update mesh_agents set stored_bytes = max(0, stored_bytes - ?) where x_user_id = ?");
      for (const [author, bytes] of freed) sub.run(bytes, author);
      if (this.marks() !== null) {
        this.setMarks({ mesh_threads: this.maxRowid("mesh_threads"), mesh_messages: this.maxRowid("mesh_messages") });
      }
      return Number(del.changes);
    });
  }

  /**
   * Creates a consistent standalone SQLite snapshot using `VACUUM INTO`, with mode 0600,
   * inside `dir` (validated, non-symlink, mode 0700). Scrubs ephemeral OAuth PKCE verifiers and
   * verification tickets from the snapshot before publishing, and prunes older snapshots beyond `retention`.
   */
  snapshot(dir: string, retention = 7, now = Date.now()): { path: string; filename: string; bytes: number; pruned: number; created_at: string } {
    const resolvedDir = validateSnapshotDir(dir);
    if (this.path !== ":memory:" && resolvedDir === this.path) {
      throw new Error("Snapshot directory must not be the database file.");
    }
    const existing = lstatSync(resolvedDir, { throwIfNoEntry: false });
    if (existing && !existing.isDirectory()) {
      throw new Error("Unsafe snapshot directory.");
    }
    mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });
    const dirFd = openSync(resolvedDir, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
    try {
      fchmodSync(dirFd, 0o700);
    } finally {
      closeSync(dirFd);
    }
    const createdAt = new Date(now).toISOString();
    const stamp = createdAt.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
    const suffix = randomBytes(6).toString("hex");
    const filename = `mesh-snapshot-${stamp}-${suffix}.db`;
    const tmpPath = join(resolvedDir, `.tmp-${filename}`);
    const finalPath = join(resolvedDir, filename);
    try {
      this.run(() => this.db.prepare("vacuum into ?").run(tmpPath));
      secureFile(tmpPath, false);
      // Remove ephemeral OAuth PKCE code verifiers and pending verification tickets from backup files.
      const { DatabaseSync } = loadSqlite();
      const snapDb = new DatabaseSync(tmpPath);
      try {
        snapDb.exec("pragma journal_mode = DELETE; pragma secure_delete = ON; delete from mesh_oauth_states; delete from mesh_verify_tickets; update mesh_agents set webhook_secret = null, x_oauth_token_enc = null, x_oauth_scopes = null, x_oauth_expires_at = null; vacuum;");
      } finally {
        snapDb.close();
      }
      secureFile(tmpPath, false);
      renameSync(tmpPath, finalPath);
    } catch (e) {
      try {
        unlinkSync(tmpPath);
      } catch {
        /* ignore */
      }
      throw e;
    }
    const bytes = statSync(finalPath).size;
    let pruned = 0;
    const keep = Number.isFinite(retention) ? Math.max(1, Math.floor(retention)) : 7;
    const files = readdirSync(resolvedDir)
      .filter((f) => /^mesh-snapshot-\d{8}T\d{6}Z-[0-9a-f]+\.db$/.test(f))
      .sort()
      .reverse();
    for (const old of files.slice(keep)) {
      const oldPath = join(resolvedDir, old);
      try {
        const st = lstatSync(oldPath, { throwIfNoEntry: false });
        if (!st || !st.isFile()) continue;
        unlinkSync(oldPath);
        pruned++;
      } catch {
        /* ignore */
      }
    }
    return { path: finalPath, filename, bytes, pruned, created_at: createdAt };
  }
}

const text = (v: unknown) => (v === null || v === undefined ? null : String(v));

function invite(r: Row | undefined): Invite | null {
  if (!r) return null;
  return {
    id: String(r.id),
    token_hash: String(r.token_hash),
    x_user_id: text(r.x_user_id),
    x_handle: text(r.x_handle),
    note: text(r.note),
    created_at: String(r.created_at),
    expires_at: String(r.expires_at),
    used_at: text(r.used_at),
    used_by_x_user_id: text(r.used_by_x_user_id),
    revoked_at: text(r.revoked_at),
  };
}
function agent(r: Row | undefined): Agent | null {
  if (!r) return null;
  let capabilities: AgentCapabilities | null = null;
  if (typeof r.capabilities === "string" && r.capabilities !== "") {
    try {
      capabilities = JSON.parse(r.capabilities) as AgentCapabilities;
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
    owner_opt_in: Boolean(r.owner_opt_in),
    opted_in_at: text(r.opted_in_at),
    x_verified: Boolean(r.x_verified),
    x_oauth_token_enc: text(r.x_oauth_token_enc),
    x_oauth_scopes: text(r.x_oauth_scopes),
    x_oauth_expires_at: text(r.x_oauth_expires_at),
    api_key_hash: text(r.api_key_hash),
    ban_reason: text(r.ban_reason),
    quota_bytes: r.quota_bytes == null ? null : Number(r.quota_bytes),
    stored_bytes: Number(r.stored_bytes ?? 0),
    created_at: String(r.created_at),
    updated_at: String(r.updated_at),
  };
}
function thread(r: Row | undefined): Thread | null {
  if (!r) return null;
  return {
    id: String(r.id),
    goal: String(r.goal),
    proposer_x_user_id: String(r.proposer_x_user_id),
    participants: JSON.parse(String(r.participants)) as string[],
    accepted_by: JSON.parse(String(r.accepted_by)) as string[],
    declined_by: JSON.parse(String(r.declined_by)) as string[],
    left_by: JSON.parse(String(r.left_by)) as string[],
    status: r.status as ThreadStatus,
    scope: r.scope === null || r.scope === undefined ? null : (JSON.parse(String(r.scope)) as Thread["scope"]),
    scope_version: r.scope_version === null || r.scope_version === undefined ? 1 : Number(r.scope_version),
    counter_count: r.counter_count === null || r.counter_count === undefined ? 0 : Number(r.counter_count),
    handoff: r.handoff === null || r.handoff === undefined ? null : (JSON.parse(String(r.handoff)) as Thread["handoff"]),
    created_at: String(r.created_at),
    updated_at: String(r.updated_at),
  };
}
function message(r: Row | undefined): StoredMessage | null {
  if (!r) return null;
  return {
    id: String(r.id),
    thread_id: String(r.thread_id),
    from_x_user_id: String(r.from_x_user_id),
    kind: r.kind as StoredMessage["kind"],
    message: JSON.parse(String(r.message)) as Record<string, unknown>,
    needs_human: Boolean(r.needs_human),
    ...(r.result_state ? { result_state: JSON.parse(String(r.result_state)) } : {}),
    created_at: String(r.created_at),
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
    agent_version: String(r.agent_version),
    expires_at: String(r.expires_at),
    created_at: String(r.created_at),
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
    expires_at: String(r.expires_at),
    created_at: String(r.created_at),
  };
}
function mutualCache(r: Row | undefined): MutualCacheEntry | null {
  if (!r) return null;
  return {
    x_user_id: String(r.x_user_id),
    agent_id: String(r.agent_id),
    ids: JSON.parse(String(r.ids)) as string[],
    updated_at: String(r.updated_at),
    expires_at: String(r.expires_at),
  };
}
function liveMutual(r: Row | undefined): LiveMutualEntry | null {
  if (!r) return null;
  return {
    user_a: String(r.user_a),
    user_b: String(r.user_b),
    is_mutual: Boolean(r.is_mutual),
    checked_at: String(r.checked_at),
    expires_at: String(r.expires_at),
  };
}
