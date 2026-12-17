// Everything configurable, read once from the environment. See .env.example.
import { validateSnapshotDir } from "./store-shared.js";

export interface BucketConfig {
  /** Tokens the bucket holds when full (the burst). */
  capacity: number;
  /** Tokens added per second. */
  refillPerSec: number;
}

/** The X OAuth 2.0 app (a confidential "Web App" client). `clientSecret` and `tokenEncryptionKey` are secrets: never log them. */
export interface XOAuthConfig {
  clientId: string;
  clientSecret: string;
  /** Must match a callback URL registered on the X app exactly. */
  redirectUri: string;
  /** Space-separated. Includes follows.read for live mutual-follow checks; offline.access is refused (no refresh tokens). */
  scopes: string;
  /** Dedicated secret for encrypting stored X access tokens at rest (AES-256-GCM). Required for live mutual checks; when unset, tokens are discarded and live checks degrade to cached fallback. */
  tokenEncryptionKey?: string;
}

/** Sign in with X is on only when both the client id and the client secret are set. */
export const xOAuthConfigured = (cfg: MeshConfig): boolean => cfg.xOAuth.clientId !== "" && cfg.xOAuth.clientSecret !== "";

export interface MeshConfig {
  /** Public base URL of this server, no trailing slash (used in agent cards). */
  publicUrl: string;
  /**
   * MESH_ALLOWED_ORIGINS: the browser origins that may call POST /mcp and /a2a (DNS-rebinding
   * protection). A request with an `Origin` header that is not in this list is refused; a request
   * with no `Origin` header (every non-browser agent client) is always let through. Defaults to
   * the origin of `publicUrl`. "*" = any origin (the check is off).
   */
  allowedOrigins: string[] | "*";
  /** MESH_REQUIRE_VERIFIED=1: unverified agents are invisible to list_mutual_agents and cannot propose. */
  requireVerified: boolean;
  /** Per-agent limit on MCP tool calls and A2A JSON-RPC calls. */
  agentRate: BucketConfig;
  /** Per-IP limit on register_agent and on requests with a missing/unknown key. */
  ipRate: BucketConfig;
  /** Per-IP limit on every HTTP request except /healthz, taken before any routing, parsing or auth. */
  httpRate: BucketConfig;
  /**
   * Per-IP limit on agent-card lookups by handle (GET /agents/<handle>/.well-known/agent-card.json),
   * the one unauthenticated way to ask "is this handle registered here?".
   */
  cardRate: BucketConfig;
  /**
   * Per-agent budget of NEW X user ids an agent may check for registered agents through its
   * mutual lists (list_mutual_agents, propose_goal with lists): capacity in ids, refill in ids per
   * second. Ids already in the set the agent last supplied are free, so repeating or slightly
   * updating a real mutual list costs little; cycling through lists of other people's ids does not.
   */
  mutualRate: BucketConfig;
  /** The same budget per client address, across all the agents calling from it. */
  mutualIpRate: BucketConfig;
  /**
   * Per-agent budget of stored bytes (goals, message text and data): capacity in bytes, refill in
   * bytes per second. Keeps one agent from filling the disk; the request-count limit alone would
   * let a single key store about 1 GB a day.
   */
  writeRate: BucketConfig;
  /**
   * MESH_AGENT_QUOTA_KB: the most bytes one agent may ever have stored (threads it proposed plus
   * messages it sent; Agent.stored_bytes). Unlike writeRate this is kept in the store, so it
   * survives restarts, and it does not refill unless threads are pruned. 0 = no quota.
   */
  agentQuotaBytes: number;
  /** MESH_TOTAL_STORAGE_CAP_BYTES: hard cap on total stored bytes across the entire mesh. 0 = off. */
  totalStorageCapBytes: number;
  /** SQLite snapshot configuration (MESH_SNAPSHOT_DIR, MESH_SNAPSHOT_INTERVAL_MIN, MESH_SNAPSHOT_RETENTION). */
  snapshot: {
    dir: string;
    intervalMs: number;
    retention: number;
  };
  /** Periodic pruning configuration (MESH_PRUNE_INTERVAL_MIN, MESH_PRUNE_INVITE_RETENTION_DAYS, MESH_PRUNE_CLOSED_THREAD_DAYS). */
  prune: {
    intervalMs: number;
    inviteRetentionMs: number;
    closedThreadRetentionMs: number;
  };
  /** How long the server remembers the mutual set an agent last supplied. */
  mutualTtlMs: number;
  /**
   * MESH_TRUST_PROXY=1: take the client IP from the last X-Forwarded-For hop.
   * MESH_TRUST_PROXY=fly: take it from Fly-Client-IP, which Fly's proxy sets itself (falls back to the socket peer).
   */
  trustProxy: boolean | "fly";
  /**
   * MESH_ADMIN_TOKEN authenticates operators. When set, new registrations require single-use
   * invites. Empty = registration is open and admin routes are disabled. Never log it.
   */
  adminToken: string;
  /** Per-agent outbound X API v2 follows lookup rate limit (conservative default for paid X API tiers; verify current X limits). */
  xFollowsRate: BucketConfig;
  /** Global outbound X API v2 follows lookup rate limit across all agents. */
  xFollowsGlobalRate: BucketConfig;
  /** X_CLIENT_ID, X_CLIENT_SECRET, X_REDIRECT_URI, X_OAUTH_SCOPES, X_TOKEN_ENCRYPTION_KEY. */
  xOAuth: XOAuthConfig;
}

export const LIMITS = {
  goal: 2000,
  text: 4000,
  participants: 20,
  ids: 10_000,
  dataBytes: 16_384,
  memo: 280,
  question: 1000,
  /** POST /mcp: two lists of 10,000 ids fit in well under 1 MB. */
  bodyBytes: 1_048_576,
  /** POST /a2a: no id lists, so a message (text + 16 KB of data) never needs more. */
  a2aBodyBytes: 262_144,
  /** Total ids across all remembered mutual sets (the cache is the largest thing held in memory). */
  mutualIdsTotal: 200_000,
  /** The smallest per-agent write budget: one maximal message must always fit. */
  minWriteBurstBytes: 65_536,
  /** The default per-agent storage quota (MESH_AGENT_QUOTA_KB): 10 MB, 1% of the 1 GB volume the hosted mesh runs on. */
  agentQuotaKb: 10_240,
  /**
   * Bytes an agent may go over its quota for the records that answer or end a thread (accept,
   * decline, cancel, a status change): a full agent must still be able to close what it is in.
   */
  quotaControlReserveBytes: 65_536,
  readDefault: 50,
  readMax: 200,
  threadsDefault: 100,
  threadsMax: 100,
  capabilityTagsMax: 10,
  capabilityTagMaxLen: 40,
  capabilityDescMaxLen: 500,
  webhookUrlMaxLen: 500,
  webhookTimeoutMs: 3_000,
} as const;

function num(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number (got "${raw}")`);
  return n;
}

function nonNegNum(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number (got "${raw}")`);
  return n;
}

/** Checks `raw` is an absolute http(s) URL without credentials, query or fragment; returns it without trailing slashes. */
function baseUrl(name: string, raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`${name} must be an absolute http(s) URL`);
  }
  if ((u.protocol !== "https:" && u.protocol !== "http:") || u.username || u.password || u.search || u.hash) {
    throw new Error(`${name} must be an http(s) URL without credentials, query string or fragment`);
  }
  return raw.replace(/\/+$/, "");
}

/**
 * The form an origin is compared in, or null when `raw` is not one. An http(s) origin is
 * scheme://host[:port] with the default port dropped and the host in lower case (what the URL
 * parser gives); anything with a path, query, fragment or credentials is not an origin. "null" (what
 * browsers send from sandboxed or file: pages) and other schemes (chrome-extension://...) are kept
 * as written, lower-cased, so they match only an identical allowlist entry.
 */
export function normalizeOrigin(raw: string): string | null {
  const s = raw.trim();
  if (s === "" || /[\s,]/.test(s)) return null;
  if (s.toLowerCase() === "null") return "null";
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.username || u.password || u.search || u.hash) return null;
  if (u.protocol === "https:" || u.protocol === "http:") return u.pathname === "/" ? u.origin : null;
  return s.replace(/\/+$/, "").toLowerCase();
}

function allowedOrigins(env: NodeJS.ProcessEnv, publicUrl: string): string[] | "*" {
  const raw = (env.MESH_ALLOWED_ORIGINS ?? "").trim();
  if (raw === "") return [new URL(publicUrl).origin];
  if (raw === "*") return "*";
  const out = new Set<string>();
  for (const entry of raw.split(/[\s,]+/).filter(Boolean)) {
    const origin = entry === "*" ? null : normalizeOrigin(entry);
    if (origin === null) {
      throw new Error(`MESH_ALLOWED_ORIGINS: "${entry}" is not an origin. List origins like https://app.example.com (scheme and host, no path), separated by commas; or set it to * alone to allow any.`);
    }
    out.add(origin);
  }
  return [...out];
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): MeshConfig {
  const port = num(env, "PORT", 8787);
  const adminToken = env.MESH_ADMIN_TOKEN ?? "";
  if (env.MESH_REQUIRE_ADMIN_TOKEN === "1" && adminToken === "") {
    throw new Error("MESH_REQUIRE_ADMIN_TOKEN=1 but MESH_ADMIN_TOKEN is empty: refusing to start with open registration. Set the MESH_ADMIN_TOKEN secret.");
  }
  const publicUrl = baseUrl("MESH_PUBLIC_URL", (env.MESH_PUBLIC_URL || `http://localhost:${port}`).trim());
  const redirectUri = (env.X_REDIRECT_URI ?? "").trim() || `${publicUrl}/auth/x/callback`;
  baseUrl("X_REDIRECT_URI", redirectUri);
  const writeBytesPerDay = Math.max(LIMITS.minWriteBurstBytes, Math.floor(num(env, "MESH_WRITE_KB_PER_DAY", 5120) * 1024));
  // Never less than one maximal list, so a first call with a full (10,000 id) mutual set always fits.
  const mutualIdsPerDay = Math.max(LIMITS.ids, Math.floor(num(env, "MESH_MUTUAL_IDS_PER_DAY", 30_000)));
  const mutualIdsPerDayPerIp = Math.max(mutualIdsPerDay, Math.floor(num(env, "MESH_MUTUAL_IDS_PER_DAY_PER_IP", 300_000)));
  // 0 turns the quota off; anything else is at least one maximal message.
  const quotaRaw = (env.MESH_AGENT_QUOTA_KB ?? "").trim();
  const agentQuotaBytes = /^0+(\.0+)?$/.test(quotaRaw) ? 0 : Math.max(LIMITS.minWriteBurstBytes, Math.floor(num(env, "MESH_AGENT_QUOTA_KB", LIMITS.agentQuotaKb) * 1024));
  const scopes = (env.X_OAUTH_SCOPES || "users.read tweet.read follows.read").trim().split(/\s+/).join(" ");
  if (scopes.split(" ").includes("offline.access")) {
    throw new Error("X_OAUTH_SCOPES must not include offline.access: the mesh only stores short-lived access tokens and never requests a refresh token.");
  }
  const totalStorageCapBytes = Math.floor(nonNegNum(env, "MESH_TOTAL_STORAGE_CAP_BYTES", 0));
  if (totalStorageCapBytes > Number.MAX_SAFE_INTEGER) {
    throw new Error("MESH_TOTAL_STORAGE_CAP_BYTES must be a safe integer");
  }
  const rawSnapshotDir = (env.MESH_SNAPSHOT_DIR ?? "").trim();
  const snapshotDir = rawSnapshotDir ? validateSnapshotDir(rawSnapshotDir) : "";
  const snapshotIntervalMs = Math.floor(nonNegNum(env, "MESH_SNAPSHOT_INTERVAL_MIN", 0) * 60_000);
  const snapshotRetention = Math.max(1, Math.floor(num(env, "MESH_SNAPSHOT_RETENTION", 7)));
  const pruneIntervalMs = Math.floor(nonNegNum(env, "MESH_PRUNE_INTERVAL_MIN", 60) * 60_000);
  const inviteRetentionMs = Math.floor(nonNegNum(env, "MESH_PRUNE_INVITE_RETENTION_DAYS", 7) * 86_400_000);
  const closedThreadRetentionMs = Math.floor(nonNegNum(env, "MESH_PRUNE_CLOSED_THREAD_DAYS", 90) * 86_400_000);
  return {
    publicUrl,
    allowedOrigins: allowedOrigins(env, publicUrl),
    requireVerified: env.MESH_REQUIRE_VERIFIED === "1",
    agentRate: {
      capacity: num(env, "MESH_RATE_BURST", 20),
      refillPerSec: num(env, "MESH_RATE_PER_MIN", 60) / 60,
    },
    ipRate: {
      capacity: num(env, "MESH_REGISTER_BURST", 5),
      refillPerSec: num(env, "MESH_REGISTER_PER_HOUR", 20) / 3600,
    },
    httpRate: {
      capacity: num(env, "MESH_HTTP_BURST", 240),
      refillPerSec: num(env, "MESH_HTTP_PER_MIN", 1200) / 60,
    },
    cardRate: {
      capacity: num(env, "MESH_CARD_BURST", 60),
      refillPerSec: num(env, "MESH_CARD_PER_HOUR", 600) / 3600,
    },
    mutualRate: { capacity: mutualIdsPerDay, refillPerSec: mutualIdsPerDay / 86_400 },
    mutualIpRate: { capacity: mutualIdsPerDayPerIp, refillPerSec: mutualIdsPerDayPerIp / 86_400 },
    writeRate: { capacity: writeBytesPerDay, refillPerSec: writeBytesPerDay / 86_400 },
    agentQuotaBytes,
    totalStorageCapBytes,
    snapshot: { dir: snapshotDir, intervalMs: snapshotIntervalMs, retention: snapshotRetention },
    prune: { intervalMs: pruneIntervalMs, inviteRetentionMs, closedThreadRetentionMs },
    mutualTtlMs: num(env, "MESH_MUTUAL_TTL_HOURS", 24) * 3_600_000,
    trustProxy: env.MESH_TRUST_PROXY === "fly" ? "fly" : env.MESH_TRUST_PROXY === "1",
    adminToken,
    xFollowsRate: {
      capacity: num(env, "MESH_X_FOLLOWS_BURST", 10),
      refillPerSec: num(env, "MESH_X_FOLLOWS_PER_15MIN", 10) / 900,
    },
    xFollowsGlobalRate: {
      capacity: num(env, "MESH_X_FOLLOWS_GLOBAL_BURST", 60),
      refillPerSec: num(env, "MESH_X_FOLLOWS_GLOBAL_PER_15MIN", 60) / 900,
    },
    xOAuth: {
      clientId: (env.X_CLIENT_ID ?? "").trim(),
      clientSecret: (env.X_CLIENT_SECRET ?? "").trim(),
      redirectUri,
      scopes,
      tokenEncryptionKey: (env.X_TOKEN_ENCRYPTION_KEY ?? "").trim(),
    },
  };
}

/** Config for tests and embedding: generous limits unless overridden. */
export function testConfig(over: Partial<MeshConfig> = {}): MeshConfig {
  return {
    publicUrl: "https://mesh.test",
    allowedOrigins: ["https://mesh.test"],
    requireVerified: false,
    agentRate: { capacity: 1000, refillPerSec: 1000 },
    ipRate: { capacity: 1000, refillPerSec: 1000 },
    httpRate: { capacity: 100_000, refillPerSec: 100_000 },
    cardRate: { capacity: 100_000, refillPerSec: 100_000 },
    mutualRate: { capacity: 1_000_000_000, refillPerSec: 1_000_000 },
    mutualIpRate: { capacity: 1_000_000_000, refillPerSec: 1_000_000 },
    writeRate: { capacity: 1_000_000_000, refillPerSec: 1_000_000 },
    agentQuotaBytes: 0,
    totalStorageCapBytes: 0,
    snapshot: { dir: "", intervalMs: 0, retention: 7 },
    prune: { intervalMs: 0, inviteRetentionMs: 7 * 86_400_000, closedThreadRetentionMs: 90 * 86_400_000 },
    mutualTtlMs: 24 * 3_600_000,
    trustProxy: false,
    adminToken: "",
    xFollowsRate: { capacity: 1000, refillPerSec: 1000 },
    xFollowsGlobalRate: { capacity: 10_000, refillPerSec: 10_000 },
    xOAuth: { clientId: "", clientSecret: "", redirectUri: "https://mesh.test/auth/x/callback", scopes: "users.read tweet.read follows.read", tokenEncryptionKey: "" },
    ...over,
  };
}
