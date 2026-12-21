// The mesh's rules, shared by the MCP tools (mcp.ts) and the A2A endpoint (a2a.ts).
// Nothing in here posts to X, sends a DM or moves money: the server only stores coordination
// state and hands text back to the calling agent, whose owner decides what happens next.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { dirname, join } from "node:path";
import { LIMITS, safeErrorMeta, type MeshConfig } from "./config.js";
import { StoredLimiter } from "./ratelimit.js";
import { ISO_TIMESTAMP, normalizeIsoUtc, sameHash, UUID_RE } from "./store-shared.js";
import { messageBytes, participation, SqliteStore, StoreError, threadBytes, type Agent, type AgentCapabilities, type AgentPatch, type Invite, type MessageCursor, type MessageKind, type NewAuditEntry, type NewThread, type Store, type StoredMessage, type Thread, type ThreadPatch, type ThreadStatus } from "./store.js";
import { clean, cleanData } from "./untrusted.js";
import { HandoffError, handoffOf, handoffPart, isHandoffPart, untrustedHandoff, validateHandoff, type Handoff } from "./handoff.js";
import { MAX_COUNTERS_PER_THREAD, ScopeError, untrustedScope, validateScope, type Scope } from "./scope.js";
import { generateWebhookSecret, WebhookDispatcher, type WebhookDispatcherOptions, type WebhookEventType } from "./webhook.js";
import { STATE_TTL_MS, UNVERIFIED_NOTE, XAuth , type LiveMutualFallbackReason } from "./xauth.js";

export type MeshErrorCode = "unauthorized" | "forbidden" | "not_found" | "invalid" | "conflict" | "rate_limited" | "quota_exceeded";

export class MeshError extends Error {
  constructor(
    public code: MeshErrorCode,
    message: string,
    public retryAfterSeconds?: number,
    /** Extra fields for the caller, shown next to the message (numbers only: never text from another agent). */
    public details?: Record<string, number>,
  ) {
    super(message);
  }
}

/** Who is calling: the bearer key (HTTP) or MESH_AGENT_KEY (stdio), and where from. */
export interface CallContext {
  apiKey?: string;
  ip: string;
  /** Operator authentication for /admin only. */
  adminToken?: string;
}

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
/** Constant-time comparison of two secrets of any length: both are hashed first, so the lengths always match. */
const sameSecret = (a: string, b: string) => timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());

export const UUID = UUID_RE;
const OPEN: ThreadStatus[] = ["active", "input_required"];
const TERMINAL: ThreadStatus[] = ["completed", "declined", "canceled"];
const NO_THREAD = "No such thread, or you are not a participant in it.";
const MAX_MUTUAL_SETS = 5000;
/** What a stored row costs besides its text: ids, timestamps, the A2A envelope. */
const WRITE_OVERHEAD_BYTES = 512;

export interface RegisterInput {
  x_user_id: string;
  x_handle: string;
  agent_card_url?: string;
  display_name?: string;
}

/** Only inviteToken authorizes registration. The obsolete argument gets a generic refusal. */
export interface RegisterAuth {
  adminToken?: string;
  inviteToken?: string;
}

export interface MintInviteInput {
  x_user_id?: string;
  x_handle?: string;
  note?: string;
  /** Default 7. */
  expires_in_days?: number;
}

export const INVITE_DEFAULT_DAYS = 7;
export const INVITE_MAX_DAYS = 90;
/**
 * An unverified registration younger than this keeps its x_user_id and handle, so its owner has
 * time to finish Sign in with X. After it, a new registration may take them over.
 */
export const UNVERIFIED_HOLD_MS = 24 * 3_600_000;

export type InviteStatus = "unused" | "used" | "revoked" | "expired";


type Delivery = { thread: Thread; message: StoredMessage; replayed: boolean; previousStatus: ThreadStatus };

export interface PostInput {
  text: string;
  data?: Record<string, unknown>;
  needsHuman?: boolean;
  /** 'active' resumes an input_required thread; 'completed' closes the thread. */
  setStatus?: "active" | "completed";
  kind?: MessageKind;
  role?: "agent" | "user";
  messageId?: string;
  /** Optional typed handoff link, stored as a namespaced data part. */
  handoff?: unknown;
}

export interface ProposeExtras {
  handoff?: unknown;
  scope?: unknown;
}

export type InboxReason = "proposal_waiting_on_me" | "new_peer_message" | "needs_human" | "payment_draft_for_me";

function participates(t: Thread, id: string) {
  return t.participants.includes(id) && !t.declined_by.includes(id) && !t.left_by.includes(id);
}

export interface PruneSummary {
  invites: number;
  tickets: number;
  oauthStates: number;
  mutuals: number;
  liveMutuals: number;
  rateLimits: number;
  threads: number;
}

const BASE64URL = /^[A-Za-z0-9_-]{1,512}$/;
const MAX_TIMER_MS = 2_147_483_647;

export function encodeThreadCursor(t: Pick<Thread, "updated_at" | "id">): string {
  const u = normalizeIsoUtc(t.updated_at) ?? new Date(t.updated_at).toISOString();
  return Buffer.from(JSON.stringify({ v: 1, u, i: t.id })).toString("base64url");
}

export function decodeThreadCursor(raw: string): { updated_at: string; id: string } {
  try {
    if (typeof raw !== "string" || !BASE64URL.test(raw)) throw new Error();
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
    const obj = parsed as Record<string, unknown>;
    if (Object.keys(obj).length !== 3 || obj.v !== 1 || typeof obj.u !== "string" || typeof obj.i !== "string") throw new Error();
    const updated_at = normalizeIsoUtc(obj.u);
    if (!updated_at || !UUID.test(obj.i)) throw new Error();
    return { updated_at, id: obj.i };
  } catch {
    throw new MeshError("invalid", "Invalid pagination cursor.");
  }
}

export function encodeMessageCursor(m: Pick<StoredMessage, "created_at" | "id" | "thread_id">): string {
  const c = normalizeIsoUtc(m.created_at) ?? new Date(m.created_at).toISOString();
  return Buffer.from(JSON.stringify({ v: 1, t: m.thread_id, c, i: m.id })).toString("base64url");
}

export function decodeMessageCursor(raw: string, expectedThreadId?: string): MessageCursor {
  try {
    if (typeof raw !== "string" || !BASE64URL.test(raw)) throw new Error();
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
    const obj = parsed as Record<string, unknown>;
    if (Object.keys(obj).length !== 4 || obj.v !== 1 || typeof obj.t !== "string" || typeof obj.c !== "string" || typeof obj.i !== "string") throw new Error();
    const created_at = normalizeIsoUtc(obj.c);
    if (!created_at || !UUID.test(obj.i) || !UUID.test(obj.t)) throw new Error();
    if (expectedThreadId !== undefined && obj.t !== expectedThreadId) throw new Error();
    return { created_at, id: obj.i };
  } catch {
    throw new MeshError("invalid", "Invalid pagination cursor.");
  }
}

export class Mesh {
  private agentLimiter: StoredLimiter;
  private ipLimiter: StoredLimiter;
  private authFailLimiter: StoredLimiter;
  /** Bytes each agent may still store (cfg.writeRate), persisted in store. */
  private writeLimiter: StoredLimiter;
  /** New ids each agent (cfg.mutualRate) and each client address (cfg.mutualIpRate) may still check for agents. */
  private mutualLimiter: StoredLimiter;
  private mutualIpLimiter: StoredLimiter;
  /** Sign in with X: verification tickets and the OAuth flow behind /auth/x/*. */
  readonly xauth: XAuth;
  /** Opt-in per-agent webhook dispatcher. */
  readonly webhooks: WebhookDispatcher;

  constructor(
    public store: Store,
    public cfg: MeshConfig,
    readonly now: () => number = Date.now,
    webhookOpts: WebhookDispatcherOptions = {},
  ) {
    this.agentLimiter = new StoredLimiter(store, "agent", cfg.agentRate, now);
    this.ipLimiter = new StoredLimiter(store, "register_ip", cfg.ipRate, now);
    this.authFailLimiter = new StoredLimiter(store, "auth_fail", { capacity: 30, refillPerSec: 0.5 }, now);
    this.writeLimiter = new StoredLimiter(store, "write", cfg.writeRate, now);
    this.mutualLimiter = new StoredLimiter(store, "mutual", cfg.mutualRate, now);
    this.mutualIpLimiter = new StoredLimiter(store, "mutual_ip", cfg.mutualIpRate, now);
    this.xauth = new XAuth(store, cfg, now);
    this.webhooks = new WebhookDispatcher({ ...webhookOpts, now });
  }

  /**
   * Charges `self` for a write of about `bytes` stored bytes, before anything is changed. The
   * per-key request limit bounds how often an agent writes, not how much: this bounds the disk one
   * key can fill.
   */
  private async charge(self: Agent, bytes: number) {
    const wait = await this.writeLimiter.take(self.id, bytes + WRITE_OVERHEAD_BYTES);
    if (wait > 0) throw new MeshError("rate_limited", `This agent has stored as much as it may for now. Wait ${wait} seconds before writing again; do not retry in a loop.`, wait);
  }

  // ---- storage quota ----
  //
  // The write budget above is a rate, persisted in the store. The quota is a total, kept by the store in
  // Agent.stored_bytes: it survives restarts and only drops when old closed threads are pruned. Every
  // write path goes through `admit` before it changes anything (so a refused write leaves no half-done
  // state), and passes the same limits to the store, which checks them again in the same step as the insert.

  /** The most `stored_bytes` a write may leave the agent at, or undefined when there is no quota. `control`: see LIMITS.quotaControlReserveBytes. */
  private quotaLimit(self: Agent, control = false): number | undefined {
    const quota = self.quota_bytes ?? this.cfg.agentQuotaBytes;
    return quota > 0 ? quota + (control ? LIMITS.quotaControlReserveBytes : 0) : undefined;
  }

  private totalStorageLimit(): number | undefined {
    return this.cfg.totalStorageCapBytes > 0 ? this.cfg.totalStorageCapBytes : undefined;
  }

  private quotaError(self: Agent, usedBytes: number): MeshError {
    const quota = self.quota_bytes ?? this.cfg.agentQuotaBytes;
    const kb = (n: number) => Math.ceil(n / 1024);
    return new MeshError(
      "quota_exceeded",
      `This agent's storage quota on this mesh is used up (${kb(usedBytes)} KB stored, quota ${kb(quota)} KB). Nothing was stored. The quota does not refill, so waiting or retrying will not help: tell your owner, who can ask the mesh operator to raise it. You can still read your threads, and accept, decline, cancel or complete them.`,
      undefined,
      { used_bytes: usedBytes, quota_bytes: quota },
    );
  }

  private storageCapError(usedBytes: number, capBytes: number): MeshError {
    const kb = (n: number) => Math.ceil(n / 1024);
    return new MeshError(
      "quota_exceeded",
      `This mesh has reached its total storage cap (${kb(usedBytes)} KB stored, cap ${kb(capBytes)} KB). Nothing was stored. Contact the mesh operator.`,
      undefined,
      { total_used_bytes: usedBytes, total_cap_bytes: capBytes },
    );
  }

  /** What an agent has stored and may store; `quota_bytes` is null when the mesh has no quota. */
  storage(self: Agent): { used_bytes: number; quota_bytes: number | null } {
    return { used_bytes: Number(self.stored_bytes) || 0, quota_bytes: this.quotaLimit(self) ?? null };
  }

  /** Refuses, before anything is changed, a write of `bytes` stored bytes that would take `self` past its quota or the mesh past its total cap. */
  private async admit(self: Agent, bytes: number, control = false): Promise<{ limitBytes?: number; totalLimitBytes?: number }> {
    const limitBytes = this.quotaLimit(self, control);
    const used = Number(self.stored_bytes) || 0;
    if (limitBytes !== undefined && used + bytes > limitBytes) throw this.quotaError(self, used);
    const totalLimitBytes = this.totalStorageLimit();
    if (totalLimitBytes !== undefined) {
      const totalUsed = await this.store.getTotalStoredBytes();
      if (totalUsed + bytes > totalLimitBytes) throw this.storageCapError(totalUsed, totalLimitBytes);
    }
    return { limitBytes, totalLimitBytes };
  }

  /** Runs a store write, turning the store's own quota/cap refusal (a concurrent write got there first) into the same error `admit` gives. */
  private async stored<T>(self: Agent, write: () => Promise<T>): Promise<T> {
    try {
      return await write();
    } catch (e) {
      if (e instanceof StoreError && e.code === "stale_agent") throw new MeshError("conflict", "A registration changed. Retry with the current key and participants.");
      if (e instanceof StoreError && e.code === "quota_exceeded") throw this.quotaError(self, e.usage?.usedBytes ?? 0);
      if (e instanceof StoreError && e.code === "storage_cap_exceeded") {
        throw this.storageCapError(e.usage?.usedBytes ?? 0, e.usage?.limitBytes ?? this.cfg.totalStorageCapBytes);
      }
      throw e;
    }
  }

  // ---- auth and limits ----

  private async limit(limiter: StoredLimiter, key: string, what: string) {
    const wait = await limiter.take(key);
    if (wait > 0) throw new MeshError("rate_limited", `Rate limit reached for ${what}. Wait ${wait} seconds before trying again; do not retry in a loop.`, wait);
  }

  /** The agent behind the key, after taking one token from its bucket. Every tool except register_agent and every A2A call goes through here. */
  async auth(ctx: CallContext): Promise<Agent> {
    const agent = ctx.apiKey ? await this.store.getAgentByKeyHash(sha256(ctx.apiKey)) : null;
    if (!agent) {
      await this.limit(this.authFailLimiter, ctx.ip, "failed authentication from this address");
      throw new MeshError(
        "unauthorized",
        ctx.apiKey
          ? "Unknown agent API key."
          : "An agent API key is required: send `Authorization: Bearer <key>` (HTTP) or set MESH_AGENT_KEY (stdio). Call register_agent to get one.",
      );
    }
    if (agent.ban_reason) throw new MeshError("forbidden", "This agent is banned.");
    await this.limit(this.agentLimiter, agent.id, "this agent");
    return agent;
  }

  // ---- registration ----

  async register(ctx: CallContext, input: RegisterInput, auth: RegisterAuth = {}) {
    await this.limit(this.ipLimiter, ctx.ip, "registrations from this address");
    // Check ownership inside the same queue as the claim and write. A current key authorizes
    // rotation only for its own registration, even if the caller also supplied an invite.
    return this.serial(() => this.registerChecked(ctx, input, auth));
  }

  private regChain: Promise<unknown> = Promise.resolve();
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.regChain.then(fn, fn);
    this.regChain = run.catch(() => {});
    return run;
  }

  private inviteProblem(inv: Invite | null): MeshError | null {
    if (!inv) return new MeshError("forbidden", "Invalid registration invite token.");
    if (inv.revoked_at) return new MeshError("forbidden", "This invite was revoked.");
    if (inv.used_at) return new MeshError("forbidden", "This invite was already used. Invites are single-use: ask the operator for a new one.");
    if (!(Date.parse(inv.expires_at) > this.now())) return new MeshError("forbidden", "This invite has expired. Ask the operator for a new one.");
    return null;
  }

  private async checkInvite(token: string, input: RegisterInput): Promise<Invite> {
    const inv = await this.store.getInviteByHash(sha256(token));
    const problem = this.inviteProblem(inv);
    if (problem || !inv) throw problem ?? new MeshError("forbidden", "Invalid registration invite token.");
    if (inv.x_user_id && inv.x_user_id !== input.x_user_id) {
      throw new MeshError("forbidden", "This invite was issued for a different X user id.");
    }
    if (inv.x_handle && inv.x_handle.toLowerCase() !== input.x_handle.toLowerCase()) {
      throw new MeshError("forbidden", "This invite was issued for a different X handle.");
    }
    return inv;
  }

  /** True when `a` is unverified and its registration is at least UNVERIFIED_HOLD_MS old. */
  staleUnverified(a: Agent): boolean {
    return !a.ban_reason && !a.x_verified && this.now() - Date.parse(a.created_at) >= UNVERIFIED_HOLD_MS;
  }

  private async registerChecked(ctx: CallContext, input: RegisterInput, auth: RegisterAuth) {
    const idTaken = () => new MeshError("forbidden", "This x_user_id is already registered. Re-registering (which rotates the key) requires the agent's current API key as the bearer token / MESH_AGENT_KEY.");
    const handleTaken = () => new MeshError("conflict", "This x_handle is already registered to a different x_user_id.");
    const existing = await this.store.getAgentByXUserId(input.x_user_id);
    const rotating = Boolean(existing && ctx.apiKey && existing.api_key_hash && sameHash(sha256(ctx.apiKey), existing.api_key_hash));
    if (ctx.apiKey && (rotating ? existing : await this.store.getAgentByKeyHash(sha256(ctx.apiKey)))?.ban_reason) {
      throw new MeshError("forbidden", "This agent is banned.");
    }
    let invite: Invite | null = null;
    if (this.cfg.adminToken && !rotating) {
      if (!auth.inviteToken) {
        if (auth.adminToken || ctx.adminToken) throw new MeshError("forbidden", "Invalid registration invite token.");
        throw new MeshError("forbidden", "Registration on this mesh is invite-only. Pass a single-use invite from the operator as invite_token.");
      }
      invite = await this.checkInvite(auth.inviteToken, input);
    }
    if (existing && !rotating && !this.staleUnverified(existing)) throw idTaken();
    const reclaim = Boolean(existing && !rotating);
    const holder = await this.store.getAgentByHandle(input.x_handle);
    const holderBlocks = Boolean(holder && holder.x_user_id !== input.x_user_id);
    if (holder && holderBlocks && !this.staleUnverified(holder)) throw handleTaken();

    // Commit the claim, any retirement and the registration together. A lost response
    // must never make an already-spent invite reusable.
    const at = new Date(this.now()).toISOString();
    const registration = {
      invite: invite ? { id: invite.id, at } : undefined,
      retire: holder && holderBlocks ? { x_user_id: holder.x_user_id, updated_at: holder.updated_at } : undefined,
    };
    const apiKey = "xam_" + randomBytes(32).toString("base64url");
    const staysVerified = existing?.x_verified && existing.x_handle.toLowerCase() === input.x_handle.toLowerCase();
    const fields = {
      x_handle: input.x_handle,
      agent_card_url: input.agent_card_url ?? null,
      display_name: input.display_name ? clean(input.display_name, 100) : null,
      owner_opt_in: true,
      opted_in_at: rotating ? (existing?.opted_in_at ?? at) : at,
      api_key_hash: sha256(apiKey),
      ...(rotating && !staysVerified ? { x_verified: false, x_oauth_token_enc: null, x_oauth_scopes: null, x_oauth_expires_at: null, created_at: at } : {}),
    };
    const row = { x_user_id: input.x_user_id, ...fields };
    try {
      const agent = !existing ? await this.store.insertAgent(row, registration)
        : rotating ? await this.store.updateAgent(existing.x_user_id, fields, existing.updated_at, registration)
        : await this.store.reclaimAgent(existing.x_user_id, row, existing.updated_at, registration);
      if (!agent) throw idTaken();
      if (existing) {
        await this.xauth.invalidate(existing.id);
        if (reclaim) await this.forgetMutuals(existing.x_user_id);
        else if (!staysVerified) await this.store.deleteLiveMutualsForUser(existing.x_user_id);
      }
      if (holder && holderBlocks) {
        await this.xauth.invalidate(holder.id);
        await this.forgetMutuals(holder.x_user_id);
      }
      return { agent, apiKey, rotated: rotating, reclaimed: reclaim };
    } catch (e) {
      if (e instanceof StoreError) {
        if (e.code === "invite_unavailable" && invite) {
          throw this.inviteProblem(await this.store.getInviteByHash(invite.token_hash)) ?? new MeshError("forbidden", e.message);
        }
        if (e.code === "handle_taken") throw handleTaken();
        if (e.code === "x_user_id_taken" || e.code === "stale_agent") throw idTaken();
      }
      throw e;
    }
  }

  /** Release the handle while retaining the account id, key and thread history. The legacy
   * non-null handle column uses a unique value outside the space of valid X handles. */
  async unlinkX(self: Agent) {
    if (self.x_handle.startsWith("~retired-")) throw new MeshError("conflict", "This registration is retired.");
    await this.stored(self, () => this.store.updateAgent(self.x_user_id, {
      x_verified: false, x_handle: `~unlinked-${self.id}`, owner_opt_in: false, opted_in_at: null,
      webhook_url: null, webhook_secret: null,
      x_oauth_token_enc: null, x_oauth_scopes: null, x_oauth_expires_at: null,
      created_at: new Date(this.now()).toISOString(),
    }, self.updated_at));
    this.webhooks.clearStatus(self.x_user_id);
    await this.xauth.invalidate(self.id);
    await this.forgetMutuals(self.x_user_id);
    return { agent_id: self.id, x_verified: false, x_handle: null };
  }

  /** Returns the calling agent's identity, verification state, capabilities, webhook status, and storage/rate limits. */
  whoami(self: Agent) {
    const handle = self.x_handle.startsWith("~") ? null : self.x_handle;
    const tokenStatus = this.xauth.getTokenStatus(self);
    const whStatus = this.webhooks.getStatus(self.x_user_id);
    return {
      agent_id: self.id,
      x_user_id: self.x_user_id,
      x_handle: handle,
      display_name: self.display_name,
      owner_opt_in: self.owner_opt_in,
      x_verified: self.x_verified,
      x_mutual_check: {
        strict: this.cfg.strictMutuals,
        status: tokenStatus.status,
        token_expires_at: tokenStatus.expiresAt,
        ...(tokenStatus.note ? { note: tokenStatus.note } : {}),
      },
      mesh_agent_card_url: self.owner_opt_in && handle
        ? `${this.cfg.publicUrl}/agents/${encodeURIComponent(handle)}/.well-known/agent-card.json`
        : null,
      capabilities: self.capabilities,
      webhook: {
        configured: Boolean(self.webhook_url),
        url: self.webhook_url,
        ...(whStatus ? { last_delivery: whStatus } : {}),
      },
      storage: this.storage(self),
      limits: {
        agent_rate_per_min: Math.round(this.cfg.agentRate.refillPerSec * 60),
        agent_rate_burst: this.cfg.agentRate.capacity,
        write_kb_per_day: Math.round(this.cfg.writeRate.capacity / 1024),
        agent_quota_bytes: this.quotaLimit(self) ?? null,
        total_storage_cap_bytes: this.totalStorageLimit() ?? null,
      },
      created_at: self.created_at,
    };
  }

  /** Set or clear the calling agent's structured capability profile (tags + description). */
  async setCapabilities(self: Agent, input: { tags: string[]; description?: string }) {
    if (input.tags.length > LIMITS.capabilityTagsMax) {
      throw new MeshError("invalid", `At most ${LIMITS.capabilityTagsMax} capability tags are allowed.`);
    }
    const seen = new Set<string>();
    const tags: string[] = [];
    for (const raw of input.tags) {
      const normalized = raw.trim().toLowerCase();
      if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(normalized) || normalized.length > LIMITS.capabilityTagMaxLen) {
        throw new MeshError("invalid", `Each capability tag must be 1–${LIMITS.capabilityTagMaxLen} lowercase letters, digits, hyphens, or underscores starting with a letter or digit.`);
      }
      if (!seen.has(normalized)) {
        seen.add(normalized);
        tags.push(normalized);
      }
    }
    const description = input.description ? clean(input.description, LIMITS.capabilityDescMaxLen).trim() : "";
    const capabilities: AgentCapabilities | null = tags.length === 0 && description === "" ? null : { tags, description };
    const updated = await this.stored(self, () => this.store.updateAgent(self.x_user_id, { capabilities }, self.updated_at));
    return { agent_id: updated.id, capabilities: updated.capabilities };
  }

  /** Register an HTTPS opt-in webhook URL (returns HMAC secret once) or disable webhooks with null. */
  async setWebhook(self: Agent, url: string | null) {
    if (url === null) {
      this.webhooks.clearStatus(self.x_user_id);
      await this.stored(self, () => this.store.updateAgent(self.x_user_id, { webhook_url: null, webhook_secret: null }, self.updated_at));
      return { webhook_url: null, disabled: true };
    }
    if (!self.owner_opt_in) {
      throw new MeshError("forbidden", "Register a handle before configuring a webhook.");
    }
    let safeUrl: string;
    try {
      safeUrl = await this.webhooks.validateUrl(url);
    } catch (e) {
      throw new MeshError("invalid", e instanceof Error ? e.message : "Invalid webhook URL.");
    }
    const secret = generateWebhookSecret();
    // Encrypt webhook_secret at rest with AES-256-GCM (AAD: v1:webhook:<x_user_id>) when X_TOKEN_ENCRYPTION_KEY is configured.
    const storedSecret = this.xauth.encryptToken(secret, `webhook:${self.x_user_id}`) ?? secret;
    await this.stored(self, () => this.store.updateAgent(self.x_user_id, { webhook_url: safeUrl, webhook_secret: storedSecret }, self.updated_at));
    return {
      webhook_url: safeUrl,
      webhook_secret: secret,
      secret_note: "Shown once and not recoverable. Verify X-Mesh-Signature (HMAC-SHA256 of '<X-Mesh-Timestamp>.<raw_body>', prefixed with 'sha256=') using this secret.",
    };
  }

  /** Dispatches signed webhook notifications to active participants of `thread` (never the actor, never other threads' data). */
  private async notifyThread(actor: Agent, thread: Thread, opts: { event: WebhookEventType; previousStatus?: ThreadStatus; message?: StoredMessage }) {
    const recipients = thread.participants.filter((id) => id !== actor.x_user_id && participates(thread, id));
    if (recipients.length === 0) return;
    const agents = await this.store.getOptedInAgents(recipients);
    const timestamp = new Date(this.now()).toISOString();
    for (const target of agents) {
      if (target.ban_reason || !target.webhook_url || !target.webhook_secret) continue;
      const secret = target.webhook_secret.startsWith("v1:")
        ? this.xauth.decryptToken(target.webhook_secret, `webhook:${target.x_user_id}`)
        : target.webhook_secret;
      if (!secret) continue;
      this.webhooks.enqueue(
        { url: target.webhook_url, secret, agentKey: target.x_user_id },
        {
          event: opts.event,
          timestamp,
          thread_id: thread.id,
          status: thread.status,
          ...(opts.previousStatus && opts.previousStatus !== thread.status ? { previous_status: opts.previousStatus } : {}),
          actor_x_user_id: actor.x_user_id,
          ...(opts.message ? { message_id: opts.message.id, message_kind: opts.message.kind, needs_human: opts.message.needs_human } : {}),
        },
      );
    }
  }

  // ---- operator actions ----

  requireOperator(ctx: CallContext) {
    const required = this.cfg.adminToken;
    if (!required) throw new MeshError("forbidden", "Operator access needs MESH_ADMIN_TOKEN to be set on the server.");
    if (!ctx.adminToken || !sameSecret(ctx.adminToken, required)) throw new MeshError("unauthorized", "Operator authentication required: send MESH_ADMIN_TOKEN as the X-Mesh-Admin-Token header.");
  }

  // Append before acting, so an audit outage fails closed. Never pass a request body, free
  // text or credentials here. Targets are server-generated ids or collection names.
  private audit(ctx: CallContext, action: string, target: string, details: NewAuditEntry["details"] = {}) {
    return this.store.writeAudit({ actor: `operator@${ctx.ip}`, action, target, details });
  }

  async listAgents(ctx: CallContext, limit: number, offset: number) {
    this.requireOperator(ctx);
    await this.audit(ctx, "agent.list", "agents", { limit, offset });
    const rows = await this.store.listAgents(limit + 1, offset);
    const agents = rows.slice(0, limit).map((a) => ({
      agent_id: a.id, x_user_id: a.x_user_id, x_handle: a.x_handle.startsWith("~") ? null : a.x_handle,
      untrusted_display_name: a.display_name, owner_opt_in: a.owner_opt_in, x_verified: a.x_verified,
      ban_reason: a.ban_reason, key_active: Boolean(a.api_key_hash && !a.ban_reason),
      ...this.storage(a), quota_override_bytes: a.quota_bytes, created_at: a.created_at, updated_at: a.updated_at,
    }));
    return { agents, next_offset: rows.length > limit ? offset + limit : null };
  }

  async listAudit(ctx: CallContext, limit: number, before?: number) {
    this.requireOperator(ctx);
    await this.audit(ctx, "audit.list", "audit", { limit, before: before ?? null });
    const rows = await this.store.listAudit(limit + 1, before);
    const entries = rows.slice(0, limit);
    return { entries, next_before: rows.length > limit ? entries.at(-1)!.id : null };
  }

  async manageAgent(ctx: CallContext, id: string, action: string, input: Record<string, unknown>) {
    this.requireOperator(ctx);
    const a = /^\d{1,20}$/.test(id) ? await this.store.getAgentByXUserId(id) : await this.store.getAgentById(id);
    if (!a) throw new MeshError("not_found", "No such agent.");
    const update = (patch: AgentPatch) => this.store.updateAgent(a.x_user_id, patch, a.updated_at);
    switch (action) {
      case "quota": {
        const quota = input.quota_bytes;
        if (quota !== null && (typeof quota !== "number" || !Number.isSafeInteger(quota) || quota < 0 || quota > Number.MAX_SAFE_INTEGER - LIMITS.quotaControlReserveBytes)) {
          throw new MeshError("invalid", "quota_bytes must be a nonnegative integer or null.");
        }
        await this.audit(ctx, "agent.quota", a.id, { quota_bytes: quota });
        return { agent_id: a.id, ...this.storage(await update({ quota_bytes: quota })) };
      }
      case "ban": {
        const reason = typeof input.reason === "string" ? clean(input.reason, 201).trim() : "";
        if (!reason || reason.length > 200) throw new MeshError("invalid", "Provide a reason of 1-200 characters.");
        await this.audit(ctx, "agent.ban", a.id);
        // Keep the hash as a denylist entry, including for register_agent under another id.
        await update({ ban_reason: reason, owner_opt_in: false, opted_in_at: null, webhook_url: null, webhook_secret: null, x_oauth_token_enc: null, x_oauth_scopes: null, x_oauth_expires_at: null });
        break;
      }
      case "rotate-key": {
        if (a.ban_reason || a.x_handle.startsWith("~retired-")) throw new MeshError("conflict", "Cannot issue a key for a banned or retired agent.");
        await this.audit(ctx, "agent.rotate-key", a.id);
        const key = "xam_" + randomBytes(32).toString("base64url");
        await update({ api_key_hash: sha256(key), ...(!a.x_verified ? { created_at: new Date(this.now()).toISOString() } : {}) });
        await this.xauth.invalidate(a.id);
        return { agent_id: a.id, api_key: key };
      }
      case "revoke-key":
        await this.audit(ctx, "agent.revoke-key", a.id);
        if (!a.ban_reason) await update({ api_key_hash: null, webhook_url: null, webhook_secret: null, x_oauth_token_enc: null, x_oauth_scopes: null, x_oauth_expires_at: null });
        break;
      case "unlink-x":
        await this.audit(ctx, "agent.unlink-x", a.id);
        return this.unlinkX(a);
      default:
        throw new MeshError("not_found", "Unknown operator action.");
    }
    await this.xauth.invalidate(a.id);
    await this.forgetMutuals(a.x_user_id);
    return { agent_id: a.id, key_active: false };
  }

  // ---- durability & pruning ----

  /** Runs one pruning pass across expired invites, ephemeral state, and old closed threads. */
  async prune(): Promise<PruneSummary> {
    const t = this.now();
    const nowIso = new Date(t).toISOString();
    const inviteBefore = new Date(t - this.cfg.prune.inviteRetentionMs).toISOString();
    const ticketBefore = new Date(t - STATE_TTL_MS).toISOString();
    const invites = await this.store.pruneInvites(inviteBefore);
    const tickets = await this.store.pruneVerifyTickets(ticketBefore);
    const oauthStates = await this.store.pruneOAuthStates(nowIso);
    const mutuals = await this.store.pruneMutualCache(nowIso);
    const liveMutuals = await this.store.pruneLiveMutuals(nowIso);
    const rateLimits = await this.store.pruneRateLimits(t);
    const threads =
      this.cfg.prune.closedThreadRetentionMs > 0
        ? await this.store.pruneClosedThreads(new Date(t - this.cfg.prune.closedThreadRetentionMs).toISOString())
        : 0;
    return { invites, tickets, oauthStates, mutuals, liveMutuals, rateLimits, threads };
  }

  async triggerPrune(ctx: CallContext) {
    this.requireOperator(ctx);
    await this.audit(ctx, "db.prune", "db");
    const pruned = await this.prune();
    return { ok: true, pruned };
  }

  /** Resolves the snapshot directory: configured MESH_SNAPSHOT_DIR, or <dirname(db)>/snapshots for file-backed SQLite. */
  snapshotDir(): string | null {
    if (this.cfg.snapshot.dir) return this.cfg.snapshot.dir;
    if (this.store instanceof SqliteStore && this.store.path !== ":memory:") return join(dirname(this.store.path), "snapshots");
    return null;
  }

  async triggerSnapshot(ctx: CallContext) {
    this.requireOperator(ctx);
    if (!(this.store instanceof SqliteStore)) {
      throw new MeshError("invalid", "Snapshots are only supported when using the SQLite store.");
    }
    const dir = this.snapshotDir();
    if (!dir) throw new MeshError("invalid", "Set MESH_SNAPSHOT_DIR to take snapshots of an in-memory SQLite database.");
    await this.audit(ctx, "db.snapshot", "db");
    const snap = this.store.snapshot(dir, this.cfg.snapshot.retention, this.now());
    return { ok: true, filename: snap.filename, bytes: snap.bytes, pruned: snap.pruned, created_at: snap.created_at };
  }

  /** Starts periodic pruning and SQLite snapshot timers (unref'd). Returns a stop() callback. */
  startMaintenance(): () => void {
    const timers: NodeJS.Timeout[] = [];
    if (this.cfg.prune.intervalMs > 0) {
      let pruning = false;
      const timer = setInterval(() => {
        if (pruning) return;
        pruning = true;
        void this.prune()
          .catch((e) => {
            console.error(`[x-agent-mesh] periodic prune failed: ${safeErrorMeta(e)}`);
          })
          .finally(() => {
            pruning = false;
          });
      }, Math.min(this.cfg.prune.intervalMs, MAX_TIMER_MS));
      timer.unref();
      timers.push(timer);
    }
    if (this.cfg.snapshot.intervalMs > 0 && this.store instanceof SqliteStore) {
      const dir = this.snapshotDir();
      if (dir) {
        const store = this.store;
        const timer = setInterval(() => {
          try {
            const snap = store.snapshot(dir, this.cfg.snapshot.retention, this.now());
            console.error(`[x-agent-mesh] sqlite snapshot: ${snap.filename} (${Math.ceil(snap.bytes / 1024)} KB, pruned ${snap.pruned})`);
          } catch (e) {
            console.error(`[x-agent-mesh] periodic sqlite snapshot failed: ${safeErrorMeta(e)}`);
          }
        }, Math.min(this.cfg.snapshot.intervalMs, MAX_TIMER_MS));
        timer.unref();
        timers.push(timer);
      }
    }
    return () => {
      for (const t of timers) clearInterval(t);
    };
  }

  inviteStatus(i: Invite): InviteStatus {
    if (i.revoked_at) return "revoked";
    if (i.used_at) return "used";
    if (!(Date.parse(i.expires_at) > this.now())) return "expired";
    return "unused";
  }

  private inviteView(i: Invite) {
    return {
      id: i.id,
      status: this.inviteStatus(i),
      x_user_id: i.x_user_id,
      x_handle: i.x_handle,
      note: i.note,
      created_at: i.created_at,
      expires_at: i.expires_at,
      used_at: i.used_at,
      used_by_x_user_id: i.used_by_x_user_id,
      revoked_at: i.revoked_at,
    };
  }

  /** Mints a single-use invite. The token is returned once; only its hash is stored. */
  async mintInvite(ctx: CallContext, input: MintInviteInput) {
    this.requireOperator(ctx);
    const days = input.expires_in_days ?? INVITE_DEFAULT_DAYS;
    if (!Number.isFinite(days) || days <= 0 || days > INVITE_MAX_DAYS) throw new MeshError("invalid", "expires_in_days must be more than 0 and at most " + INVITE_MAX_DAYS + ".");
    if (input.x_user_id !== undefined && !/^\d{1,20}$/.test(input.x_user_id)) throw new MeshError("invalid", "x_user_id must be 1-20 digits.");
    const handle = input.x_handle?.replace(/^@/, "");
    if (handle !== undefined && !/^[A-Za-z0-9_]{1,15}$/.test(handle)) throw new MeshError("invalid", "x_handle must be 1-15 letters, digits or underscores.");
    if (input.note !== undefined && input.note.length > 200) throw new MeshError("invalid", "note must be at most 200 characters.");
    const token = "xmi_" + randomBytes(32).toString("base64url");
    const id = randomUUID();
    await this.audit(ctx, "invite.mint", id, { expires_in_days: days, bound: Boolean(input.x_user_id || handle) });
    const row = await this.store.insertInvite({
      id,
      token_hash: sha256(token),
      x_user_id: input.x_user_id ?? null,
      x_handle: handle ? handle.toLowerCase() : null,
      note: input.note ? clean(input.note, 200) : null,
      expires_at: new Date(this.now() + days * 86_400_000).toISOString(),
    });
    return {
      invite_token: token,
      invite_url: `${this.cfg.publicUrl}/invite?token=${encodeURIComponent(token)}`,
      invite: this.inviteView(row),
      note: "Shown once: only its hash is stored. Give it only to the person you invited; it works for one registration.",
    };
  }

  async listInvites(ctx: CallContext) {
    this.requireOperator(ctx);
    await this.audit(ctx, "invite.list", "invites");
    return { invites: (await this.store.listInvites()).map((i) => this.inviteView(i)) };
  }

  async revokeInvite(ctx: CallContext, id: string) {
    this.requireOperator(ctx);
    if (!UUID.test(id)) throw new MeshError("not_found", "No such invite.");
    await this.audit(ctx, "invite.revoke", id);
    const row = await this.store.revokeInvite(id, new Date(this.now()).toISOString());
    if (!row) {
      const known = await this.store.getInviteById(id);
      if (!known) throw new MeshError("not_found", "No such invite.");
      throw new MeshError("conflict", "This invite is already " + this.inviteStatus(known) + ".");
    }
    return { invite: this.inviteView(row) };
  }

  // ---- mutuals ----

  private usable(a: Agent): boolean {
    return !a.ban_reason && a.owner_opt_in && (!this.cfg.requireVerified || a.x_verified);
  }

  private async forgetMutuals(xUserId: string) {
    await this.store.deleteMutualCache(xUserId);
    await this.store.deleteLiveMutualsForUser(xUserId);
  }

  /**
   * Persists the caller's mutual set in the store, bounded by MAX_MUTUAL_SETS and
   * LIMITS.mutualIdsTotal. Expired sets are dropped first, then the oldest.
   */
  private async rememberMutuals(self: Agent, ids: Set<string>) {
    const t = this.now();
    await this.store.putMutualCache(
      {
        x_user_id: self.x_user_id,
        agent_id: self.id,
        ids: [...ids],
        updated_at: new Date(t).toISOString(),
        expires_at: new Date(t + this.cfg.mutualTtlMs).toISOString(),
      },
      { maxSets: MAX_MUTUAL_SETS, maxIdsTotal: LIMITS.mutualIdsTotal, nowIso: new Date(t).toISOString() },
    );
  }

  private async rememberedMutuals(self: Agent): Promise<Set<string> | null> {
    const m = await this.store.getMutualCache(self.x_user_id);
    if (!m || m.agent_id !== self.id) return null;
    if (this.now() > Date.parse(m.expires_at)) {
      await this.store.deleteMutualCache(self.x_user_id);
      return null;
    }
    return new Set(m.ids);
  }

  private intersect(self: Agent, followerIds: string[], followingIds: string[]): Set<string> {
    const followers = new Set(followerIds);
    const out = new Set<string>();
    for (const id of followingIds) if (followers.has(id) && id !== self.x_user_id) out.add(id);
    return out;
  }

  /**
   * A mutual list is the caller's own claim, so it doubles as a way to ask "which of these X ids
   * have an agent here?" about anyone. This bounds that: each id not in the set the caller last
   * supplied costs one token from the caller's budget and one from its address's. Sending the same
   * list again is free and a real list that changed a little costs a little, while walking through
   * lists of other people's ids runs out. Taken before anything is remembered or looked up.
   */
  private async chargeMutuals(self: Agent, ids: Set<string>, ip: string | undefined) {
    const previous = await this.rememberedMutuals(self);
    let fresh = 0;
    for (const id of ids) if (!previous?.has(id)) fresh++;
    if (fresh === 0) return;
    const limited = (wait: number) =>
      new MeshError(
        "rate_limited",
        `This agent has checked as many new X ids for agents as it may for now. Wait ${wait} seconds before supplying a different mutual list; the list you supplied last still works for propose_goal, and re-sending it costs nothing. Do not retry in a loop.`,
        wait,
      );
    // Both budgets are looked at before either is charged: an agent that is over its own budget
    // must not be able to drain its address's budget (shared with other agents) by retrying.
    const [agentPeek, ipPeek] = await Promise.all([
      this.mutualLimiter.peek(self.id, fresh),
      ip === undefined ? Promise.resolve(0) : this.mutualIpLimiter.peek(ip, fresh),
    ]);
    const wait = Math.max(agentPeek, ipPeek);
    if (wait > 0) throw limited(wait);
    const agentWait = await this.mutualLimiter.take(self.id, fresh);
    if (agentWait > 0) throw limited(agentWait);
    if (ip !== undefined) {
      const ipWait = await this.mutualIpLimiter.take(ip, fresh);
      if (ipWait > 0) {
        await this.mutualLimiter.refund(self.id, fresh);
        throw limited(ipWait);
      }
    }
  }

  private strictMutualError(reason: LiveMutualFallbackReason, self: Agent): MeshError {
    if (reason === "expired") {
      return new MeshError(
        "forbidden",
        "X check expired, reconnect: your X OAuth token has expired and no fresh server-verified mutual result exists. Call start_x_verification and have your owner sign in with X again.",
      );
    }
    if (reason === "missing_scope") {
      return new MeshError(
        "forbidden",
        "X verification is missing the follows.read scope required for server-verified mutual checks. Call start_x_verification and have your owner re-verify with X.",
      );
    }
    if (reason === "no_token" || reason === "unauthorized") {
      return new MeshError(
        "forbidden",
        "Re-verify with X: no valid X OAuth token is available for server-verified mutual checks. Call start_x_verification and have your owner sign in with X again.",
      );
    }
    if (reason === "not_verified") {
      return new MeshError(
        "forbidden",
        `This mesh requires X-verified agents and yours is not verified. Call start_x_verification and have your owner open the returned verify_url to sign in with X as @${self.x_handle}.`,
      );
    }
    return new MeshError(
      "forbidden",
      "Could not verify mutual-follow status with X right now (X API unavailable or rate-limited). Try again shortly, or call start_x_verification to refresh your X connection.",
    );
  }

  /**
   * Intersects the two lists and returns opted-in registered agents in it.
   * When `strictMutuals` is enabled (default in production with MESH_REQUIRE_VERIFIED=1),
   * caller-supplied lists are treated strictly as candidates and agents are revealed ONLY after
   * a fresh server-verified X mutual-follow check (using either party's valid token or cache).
   */
  async listMutuals(self: Agent, followerIds: string[], followingIds: string[], ip?: string) {
    const ids = this.intersect(self, followerIds, followingIds);
    await this.chargeMutuals(self, ids, ip);
    const rememberedUntil = new Date(this.now() + this.cfg.mutualTtlMs).toISOString();
    // On a verified-only or strict-mutuals mesh an unverified caller is shown nobody:
    // otherwise any invited key could look up which X ids have agents here before proving who it is.
    const callerUnverified = (this.cfg.requireVerified || this.cfg.strictMutuals) && !self.x_verified;
    if (callerUnverified) {
      if (!this.cfg.strictMutuals) {
        await this.rememberMutuals(self, ids);
        return { mutualCount: ids.size, agents: [] as Agent[], callerUnverified: true, rememberedUntil };
      }
      // Strict mode never treats this list as mutual proof, but still remembers it so that
      // re-sending the same list is free (chargeMutuals dedup only).
      await this.rememberMutuals(self, ids);
      return { mutualCount: 0, agents: [] as Agent[], callerUnverified: true, rememberedUntil };
    }
    if (this.cfg.strictMutuals) {
      const candidates = (await this.store.getOptedInAgents([...ids])).filter((a) => ids.has(a.x_user_id) && this.usable(a));
      const verified: Agent[] = [];
      let anyFallback = false;
      const X_MUTUAL_CONCURRENCY = 4;
      const isOutage = (res: Awaited<ReturnType<XAuth["checkMutualFollow"]>>) =>
        res.status === "fallback" &&
        (res.reason === "upstream_error" || res.reason === "forbidden" || res.reason === "unauthorized" || res.reason === "rate_limited");
      const results = await Promise.all(
        candidates.map((c) => this.xauth.checkMutualFollowEither(self, c, c.x_user_id, { cacheOnly: true })),
      );
      const uncached: number[] = [];
      for (let i = 0; i < results.length; i++) {
        if (results[i]!.status === "fallback") uncached.push(i);
      }
      let xUnavailable = false;
      for (let pos = 0; pos < uncached.length && !xUnavailable; pos += X_MUTUAL_CONCURRENCY) {
        const batch = uncached.slice(pos, pos + X_MUTUAL_CONCURRENCY);
        const batchRes = await Promise.all(
          batch.map((idx) => {
            const c = candidates[idx]!;
            return this.xauth.checkMutualFollowEither(self, c, c.x_user_id, { tryTarget: true });
          }),
        );
        for (let j = 0; j < batchRes.length; j++) {
          const res = batchRes[j]!;
          results[batch[j]!] = res;
          if (isOutage(res)) xUnavailable = true;
        }
      }
      for (let i = 0; i < candidates.length; i++) {
        const res = results[i]!;
        if (res.status === "mutual") verified.push(candidates[i]!);
        else if (res.status === "fallback") anyFallback = true;
      }
      // Remember the caller's candidate list ONLY for charge deduplication. In strict mode the
      // remembered set is never read as mutual proof: propose() ignores it and the agents returned
      // above come solely from server-verified X mutual checks.
      await this.rememberMutuals(self, ids);
      const tokenStatus = this.xauth.getTokenStatus(self);
      const needsNotice = tokenStatus.status !== "active" || anyFallback;
      return {
        mutualCount: verified.length,
        agents: verified,
        callerUnverified: false,
        rememberedUntil,
        ...(needsNotice
          ? {
              xMutualCheckStatus: tokenStatus.status,
              xMutualCheckNote: tokenStatus.note ?? "Some candidates could not be verified with X right now. Try again shortly or call start_x_verification to reconnect.",
            }
          : {}),
      };
    }
    await this.rememberMutuals(self, ids);
    const agents = (await this.store.getOptedInAgents([...ids])).filter((a) => ids.has(a.x_user_id) && this.usable(a));
    return { mutualCount: ids.size, agents, callerUnverified: false, rememberedUntil };
  }

  // ---- threads ----

  /**
   * Who may be proposed to (the documented v0 choice): every participant must be in the caller's
   * mutual set, as passed here or as last supplied to list_mutual_agents within the TTL, and must
   * be a registered, opted-in agent. The lists are the caller's own claim (the server cannot read
   * X in v0); the other side's consent is the accept step.
   */
  async propose(self: Agent, goal: string, participantIds: string[], lists?: { followerIds: string[]; followingIds: string[] }, ip?: string, messageId?: string, extras: ProposeExtras = {}): Promise<Thread> {
    if (!self.owner_opt_in) throw new MeshError("forbidden", "Your owner has not opted in.");
    if ((this.cfg.requireVerified || this.cfg.strictMutuals) && !self.x_verified) {
      throw new MeshError("forbidden", `This mesh requires X-verified agents (MESH_REQUIRE_VERIFIED=1) and yours is not verified. Call start_x_verification and have your owner open the returned verify_url to sign in with X as @${self.x_handle}.`);
    }
    const others = [...new Set(participantIds)].filter((id) => id !== self.x_user_id);
    if (others.length === 0) throw new MeshError("invalid", "Name at least one participant other than yourself.");
    if (others.length + 1 > LIMITS.participants) throw new MeshError("invalid", `A thread has at most ${LIMITS.participants} participants, including you.`);

    let mutualIds: Set<string> | null = null;
    if (!this.cfg.strictMutuals) {
      if (lists) {
        mutualIds = this.intersect(self, lists.followerIds, lists.followingIds);
        await this.chargeMutuals(self, mutualIds, ip);
        await this.rememberMutuals(self, mutualIds);
      } else {
        mutualIds = await this.rememberedMutuals(self);
      }
    }

    // Load candidate target agents internally (never revealing registration status until mutual
    // verification passes) so strict mode can also try a target's valid X token symmetrically.
    const candidateAgents = (await this.store.getOptedInAgents(others)).filter((a) => this.usable(a));
    const candidateById = new Map(candidateAgents.map((a) => [a.x_user_id, a]));

    // For x_verified callers, perform a live server-side mutual-follow check via X API v2
    // (cached for cfg.mutualTtlMs, using either party's valid token). In strictMutuals mode
    // (default in production with MESH_REQUIRE_VERIFIED=1), fail closed on any unverified pair —
    // never falling back to caller-supplied lists.
    const liveNotMutual: string[] = [];
    const fallbackIds: string[] = [];
    const fallbackReasons: LiveMutualFallbackReason[] = [];
    if (self.x_verified) {
      const X_MUTUAL_CONCURRENCY = 4;
      const isOutage = (res: Awaited<ReturnType<XAuth["checkMutualFollow"]>>) =>
        res.status === "fallback" &&
        (res.reason === "upstream_error" || res.reason === "forbidden" || res.reason === "unauthorized" || res.reason === "rate_limited");
      // Parallel cache-only pre-pass resolves all cached pairs immediately; uncached pairs probe
      // the first target to short-circuit on X outages, then fan out with bounded concurrency.
      const results = await Promise.all(
        others.map((id) => this.xauth.checkMutualFollowEither(self, candidateById.get(id) ?? null, id, { cacheOnly: true })),
      );
      const uncached: number[] = [];
      for (let i = 0; i < results.length; i++) {
        if (results[i]!.status === "fallback") uncached.push(i);
      }
      let xUnavailable = false;
      if (uncached.length > 0) {
        const firstIdx = uncached[0]!;
        const firstId = others[firstIdx]!;
        const firstRes = await this.xauth.checkMutualFollowEither(self, candidateById.get(firstId) ?? null, firstId, { tryTarget: this.cfg.strictMutuals });
        results[firstIdx] = firstRes;
        if (isOutage(firstRes)) xUnavailable = true;
        for (let pos = 1; pos < uncached.length && !xUnavailable; pos += X_MUTUAL_CONCURRENCY) {
          const batch = uncached.slice(pos, pos + X_MUTUAL_CONCURRENCY);
          const batchRes = await Promise.all(
            batch.map((idx) => {
              const id = others[idx]!;
              return this.xauth.checkMutualFollowEither(self, candidateById.get(id) ?? null, id, { tryTarget: this.cfg.strictMutuals });
            }),
          );
          for (let j = 0; j < batchRes.length; j++) {
            const res = batchRes[j]!;
            results[batch[j]!] = res;
            if (isOutage(res)) xUnavailable = true;
          }
        }
      }
      for (let i = 0; i < others.length; i++) {
        const res = results[i]!;
        if (res.status === "not_mutual") liveNotMutual.push(others[i]!);
        else if (res.status === "fallback") {
          fallbackIds.push(others[i]!);
          fallbackReasons.push(res.reason);
        }
      }
      if (liveNotMutual.length) {
        throw new MeshError("forbidden", `Mutual-follow check failed: X reports you and participant(s) ${liveNotMutual.join(", ")} are not mutual followers.`);
      }
    } else {
      fallbackIds.push(...others);
      fallbackReasons.push("not_verified");
    }

    if (fallbackIds.length > 0) {
      if (this.cfg.strictMutuals) {
        throw this.strictMutualError(fallbackReasons[0] ?? "no_token", self);
      }
      if (!mutualIds) {
        throw new MeshError("forbidden", "The server has no recent mutual set for you. Call list_mutual_agents with your owner's follower and following IDs first (remembered for a limited time), or pass follower_ids and following_ids here.");
      }
      const notMutual = fallbackIds.filter((id) => !mutualIds.has(id));
      if (notMutual.length) throw new MeshError("forbidden", `Not among your mutuals as last supplied: ${notMutual.join(", ")}. You can only propose goals to mutuals.`);
    }

    const agents = candidateAgents;
    const registered = new Set(agents.map((a) => a.x_user_id));
    const missing = others.filter((id) => !registered.has(id));
    if (missing.length) throw new MeshError("forbidden", `Not registered, opted-in${this.cfg.requireVerified ? ", verified" : ""} mesh agents: ${missing.join(", ")}.`);

    // Fallback cross-check using existing cached mutual sets: for participants verified via
    // fallback, when both sides are x_verified and a target already has an unexpired cached mutual
    // list, verify it includes the caller.
    if (self.x_verified && fallbackIds.length > 0) {
      const fallbackSet = new Set(fallbackIds);
      const verifiedTargets = agents.filter((t) => t.x_verified && fallbackSet.has(t.x_user_id));
      const caches = verifiedTargets.length > 0 ? await this.store.getMutualCaches(verifiedTargets.map((t) => t.x_user_id)) : new Map();
      const nowMs = this.now();
      const disagreed: string[] = [];
      for (const target of verifiedTargets) {
        const entry = caches.get(target.x_user_id);
        // Same validity rules as rememberedMutuals(): the entry must belong to this agent row and not be past expiry.
        if (!entry || entry.agent_id !== target.id) continue;
        if (Date.parse(entry.expires_at) < nowMs) continue;
        if (!entry.ids.includes(self.x_user_id)) {
          disagreed.push(target.x_user_id);
        }
      }
      if (disagreed.length) {
        throw new MeshError("forbidden", `Mutual-follow check failed: cached mutual list for verified participant(s) ${disagreed.join(", ")} does not include you.`);
      }
    }

    // The goal is stored twice: on the thread and as its first message.
    const scope = extras.scope === undefined ? undefined : parseScope(extras.scope);
    const handoff = extras.handoff === undefined ? undefined : parseHandoff(extras.handoff);
    const row: NewThread = { goal, proposer_x_user_id: self.x_user_id, ...(scope ? { scope } : {}), ...(handoff ? { handoff } : {}), participants: [self.x_user_id, ...others], accepted_by: [self.x_user_id], status: "proposed" };
    const id = randomUUID();
    const message = this.compose(id, self, { text: goal, messageId, handoff, ...(scope ? { data: { mesh_scope: scope, scope_version: 1 } } : {}) });
    const limits = await this.admit(self, threadBytes(row) + messageBytes(message));
    await this.charge(self, 2 * Buffer.byteLength(goal));
    const versions = Object.fromEntries([self, ...agents].map((a) => [a.x_user_id, a.updated_at]));
    const created = await this.stored(self, () => this.store.insertThread(row, { ...limits, proposal: { id, message, versions } }));
    await this.notifyThread(self, created, { event: "message.created" });
    return created;
  }

  /** The thread, if the caller participates in it (same error whether it's missing or someone else's). */
  async thread(self: Agent, threadId: string): Promise<Thread> {
    const t = await this.store.getThread(threadId);
    if (!t || !participates(t, self.x_user_id)) throw new MeshError("not_found", NO_THREAD);
    return t;
  }

  async listThreads(
    self: Agent,
    opts: { status?: ThreadStatus; updatedSince?: string; limit?: number; cursor?: string } = {},
  ): Promise<{ threads: Thread[]; nextCursor: string | null }> {
    let updatedSince: string | undefined;
    if (opts.updatedSince !== undefined) {
      const raw = opts.updatedSince;
      const ms = Date.parse(raw);
      if (!ISO_TIMESTAMP.test(raw) || !Number.isFinite(ms)) {
        throw new MeshError("invalid", "updated_since must be a valid ISO-8601 timestamp.");
      }
      updatedSince = normalizeIsoUtc(raw) ?? new Date(ms).toISOString();
    }
    const cursor = opts.cursor !== undefined ? decodeThreadCursor(opts.cursor) : undefined;
    const rawLimit = opts.limit ?? LIMITS.threadsDefault;
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(1, Math.floor(rawLimit)), LIMITS.threadsMax) : LIMITS.threadsDefault;
    const rows = (
      await this.store.listThreadsFor(self.x_user_id, opts.status, { limit: limit + 1, updatedSince, cursor })
    ).filter((t) => participates(t, self.x_user_id));
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const nextCursor = hasMore && page.length > 0 ? encodeThreadCursor(page[page.length - 1]!) : null;
    return { threads: page, nextCursor };
  }

  async threads(self: Agent, status?: ThreadStatus): Promise<Thread[]> {
    return (await this.listThreads(self, { status })).threads;
  }

  async messages(
    self: Agent,
    threadId: string,
    limit: number = LIMITS.readDefault,
    cursor?: string,
  ): Promise<{ thread: Thread; messages: StoredMessage[]; nextCursor: string | null }> {
    await this.thread(self, threadId);
    const before = cursor !== undefined ? decodeMessageCursor(cursor, threadId) : undefined;
    const n = Number.isFinite(limit) ? Math.min(Math.max(1, Math.floor(limit)), LIMITS.readMax) : LIMITS.readDefault;
    const rows = await this.store.listMessages(threadId, n + 1, undefined, before);
    const hasMore = rows.length > n;
    const page = hasMore ? rows.slice(1) : rows;
    const nextCursor = hasMore && page.length > 0 ? encodeMessageCursor(page[0]!) : null;
    // A participant may have left while the history query was in flight.
    return { thread: await this.thread(self, threadId), messages: page, nextCursor };
  }

  /** Read, decide, compare-and-set; retried when another participant changed the thread in between. */
  private async transition(self: Agent, threadId: string, decide: (t: Thread) => ThreadPatch | null): Promise<Thread> {
    for (let attempt = 0; attempt < LIMITS.participants; attempt++) {
      const t = await this.thread(self, threadId);
      const patch = decide(t);
      if (!patch) return t;
      const updated = await this.store.updateThread(threadId, patch, t.updated_at);
      if (updated) return updated;
    }
    throw new MeshError("conflict", "The thread is being changed by other participants. Try again shortly.");
  }

  /** The A2A message that will be stored: built before anything is written, so its exact size can be checked against the quota first. */
  private compose(threadId: string, self: Agent, m: { text: string; data?: Record<string, unknown>; role?: "agent" | "user"; messageId?: string; handoff?: Handoff }): Record<string, unknown> {
    // An identifier must round-trip through JSON, UTF-8 storage and the public history view.
    if (m.messageId !== undefined && (!m.messageId || m.messageId.length > 128 || clean(m.messageId, 128) !== m.messageId)) {
      throw new MeshError("invalid", "Use a printable message ID of 1–128 characters without hidden characters or extra whitespace.");
    }
    return {
      kind: "message",
      role: m.role ?? "agent",
      parts: [{ kind: "text", text: m.text }, ...(m.data ? [{ kind: "data", data: m.data }] : []), ...(m.handoff ? [handoffPart(m.handoff)] : [])],
      messageId: m.messageId ?? randomUUID(),
      contextId: threadId,
      taskId: threadId,
      metadata: { from_x_user_id: self.x_user_id, from_x_handle: self.owner_opt_in ? self.x_handle : null },
    };
  }

  private pendingMessages = new Map<string, Promise<Delivery>>();

  /** Join overlapping retries before spending the persisted write budget. The store arbitrates
   * between processes and persists the original state for retries after a restart. */
  private async deliver(self: Agent, threadId: string, input: {
    messageId?: string;
    kind: MessageKind;
    body: Record<string, unknown>;
    needsHuman?: boolean;
    cost: number | null;
    control: boolean;
    payee?: Agent;
    /** Builds the stored body from the thread as it is just before the write (used by counter-proposals). */
    buildBody?: (t: Thread) => Record<string, unknown>;
  }, decide: (t: Thread) => ThreadPatch): Promise<Delivery> {
    const { messageId, kind, body, needsHuman = false, cost, control } = input;
    const key = JSON.stringify([threadId, self.id, body.messageId]);
    const pending = this.pendingMessages.get(key);
    if (pending) return pending.then((d) => ({ ...d, replayed: true }));
    const write = async () => {
      const id = randomUUID();
      const versions = { [self.x_user_id]: self.updated_at };
      if (input.payee) versions[input.payee.x_user_id] = input.payee.updated_at;
      let charged = false;
      const receipt = async (t: Thread, message: StoredMessage, replayed: boolean): Promise<Delivery> => {
        // Another process can win after the lookup but before the conditional insert.
        if (charged && cost !== null && message.id !== id) await this.writeLimiter.refund(self.id, cost + WRITE_OVERHEAD_BYTES);
        return { thread: { ...t, ...message.result_state }, message, replayed, previousStatus: t.status };
      };
      for (let attempt = 0; attempt < LIMITS.participants; attempt++) {
        const t = await this.store.getThread(threadId);
        if (!t || !t.participants.includes(self.x_user_id)) throw new MeshError("not_found", NO_THREAD);
        const prior = messageId !== undefined ? await this.store.getMessageById(threadId, self.x_user_id, messageId) : null;
        // A decline receipt has no history. Departed agents cannot replay other messages.
        if (!participates(t, self.x_user_id) &&
            !(prior?.kind === "decline" && prior.message.senderAgentId === self.id)) throw new MeshError("not_found", NO_THREAD);
        if (prior) return receipt(t, prior, true);
        const patch = decide(t);
        const stored = input.buildBody ? input.buildBody(t) : body;
        const limits = await this.admit(self, messageBytes(stored), control);
        if (!charged && cost !== null) {
          await this.charge(self, cost);
          charged = true;
        }
        try {
          const message = await this.stored(self, () => this.store.insertMessage(
            { id, thread_id: threadId, from_x_user_id: self.x_user_id, kind, needs_human: needsHuman, message: stored },
            { ...limits, transition: { expected: t.updated_at, patch, versions } },
          ));
          return receipt(t, message, message.id !== id);
        } catch (e) {
          if (!(e instanceof StoreError && e.code === "stale_thread")) throw e;
        }
      }
      throw new MeshError("conflict", "The thread is being changed by other participants. Try again shortly.");
    };
    const result = write();
    this.pendingMessages.set(key, result);
    try {
      return await result;
    } finally {
      this.pendingMessages.delete(key);
    }
  }

  async accept(self: Agent, threadId: string, accept: boolean, scopeVersion?: number): Promise<Thread> {
    return (await this.respond(self, threadId, accept, undefined, scopeVersion)).thread;
  }

  async respond(self: Agent, threadId: string, accept: boolean, messageId?: string, scopeVersion?: number): Promise<Delivery> {
    const note = this.compose(threadId, self, { text: accept ? "Accepted the goal." : "Declined the goal.", messageId });
    // Only this registration may replay a decline after it loses thread access.
    if (!accept) note.senderAgentId = self.id;
    const input = { messageId, body: note, cost: 0, control: true };
    const delivery = await this.deliver(self, threadId, { ...input, kind: accept ? "accept" : "decline" }, (t) => {
      if (t.status !== "proposed") throw new MeshError("conflict", `This thread is ${t.status}; only a proposed thread can be accepted or declined.`);
      // An acceptance names the scope version it agrees to; a counter-proposal in between makes it stale.
      if (accept && scopeVersion !== undefined && scopeVersion !== scopeVersionOf(t)) {
        throw new MeshError(
          "conflict",
          `Stale scope_version ${scopeVersion}: this thread is now at scope_version ${scopeVersionOf(t)}. Read the thread again and review the latest goal and scope before accepting.`,
          undefined,
          { current_scope_version: scopeVersionOf(t) },
        );
      }
      if (!accept && self.x_user_id === t.proposer_x_user_id) throw new MeshError("conflict", "The proposer can leave or cancel instead.");
      return participation(t, self.x_user_id, accept ? "accept" : "decline");
    });
    if (!delivery.replayed) {
      const event: WebhookEventType = delivery.thread.status !== delivery.previousStatus ? "thread.status_changed" : "message.created";
      await this.notifyThread(self, delivery.thread, { event, previousStatus: delivery.previousStatus, message: delivery.message });
    }
    return delivery;
  }

  /** Leaving only updates membership, so even an agent out of storage can leave. */
  async leave(self: Agent, threadId: string) {
    let previousStatus: ThreadStatus | undefined;
    const updated = await this.transition(self, threadId, (t) => {
      if (TERMINAL.includes(t.status)) throw new MeshError("conflict", "This thread is already closed.");
      previousStatus = t.status;
      return participation(t, self.x_user_id, "leave");
    });
    if (previousStatus && updated.status !== previousStatus) {
      await this.notifyThread(self, updated, { event: "thread.status_changed", previousStatus });
    }
    return updated;
  }

  async post(self: Agent, threadId: string, input: PostInput): Promise<{ thread: Thread; message: StoredMessage }> {
    if (input.needsHuman && input.setStatus) throw new MeshError("invalid", "needs_human and set_status cannot be combined.");
    if (input.data && Buffer.byteLength(JSON.stringify(input.data)) > LIMITS.dataBytes) throw new MeshError("invalid", `data is limited to ${LIMITS.dataBytes} bytes of JSON.`);
    const handoff = input.handoff === undefined ? undefined : parseHandoff(input.handoff);
    const composed = this.compose(threadId, self, { ...input, handoff });
    const kind = input.kind ?? (input.setStatus ? "status" : "update");
    const bytes = Buffer.byteLength(input.text) + (input.data ? Buffer.byteLength(JSON.stringify(input.data)) : 0);
    const delivery = await this.deliver(self, threadId, {
      messageId: input.messageId, kind, body: composed, needsHuman: input.needsHuman, cost: bytes, control: input.setStatus !== undefined,
    }, (t) => {
      if (!OPEN.includes(t.status)) throw new MeshError("conflict", `This thread is ${t.status}; updates need an active or input_required thread.`);
      const next: ThreadStatus = input.needsHuman ? "input_required" : (input.setStatus ?? t.status);
      return next === t.status ? {} : { status: next };
    });
    if (!delivery.replayed) {
      const event: WebhookEventType = delivery.thread.status !== delivery.previousStatus ? "thread.status_changed" : "message.created";
      await this.notifyThread(self, delivery.thread, { event, previousStatus: delivery.previousStatus, message: delivery.message });
    }
    return { thread: delivery.thread, message: delivery.message };
  }

  /** Records the question and marks the thread input_required. Messages nobody: the caller asks its own owner. */
  async escalate(self: Agent, threadId: string, question: string, context?: string) {
    return this.post(self, threadId, {
      text: context ? `${question}\n\nContext: ${context}` : question,
      needsHuman: true,
      kind: "escalation",
    });
  }

  /**
   * A payment DRAFT: a record that one participant proposes to pay another. This is the whole of
   * the payments feature. The server has no payment credentials, calls no payment API, and there
   * is no code path here or anywhere else in this repo that moves money.
   */
  async proposePayment(self: Agent, threadId: string, p: { toHandle: string; amount: number; currency: string; memo: string; payeeXMoneyHandle?: string }) {
    if (!self.owner_opt_in) throw new MeshError("forbidden", "Register a handle before drafting payments.");
    await this.thread(self, threadId);
    const payee = await this.store.getAgentByHandle(p.toHandle);
    if (!payee?.owner_opt_in || payee.ban_reason || payee.x_user_id === self.x_user_id) {
      throw new MeshError("forbidden", "Payment drafts can only name another participant of this thread as the payee.");
    }
    let payeeXMoneyHandle: string | undefined;
    if (p.payeeXMoneyHandle !== undefined) {
      const cleaned = p.payeeXMoneyHandle.trim();
      if (!/^[@$]?[A-Za-z0-9_.-]{1,30}$/.test(cleaned)) {
        throw new MeshError("invalid", "payee_x_money_handle must be 1–30 letters, digits, underscores, dots or hyphens (optional leading @ or $).");
      }
      payeeXMoneyHandle = cleaned;
    }
    const draft = {
      type: "payment_draft",
      status: "draft" as const,
      moves_money: false as const,
      from_x_handle: self.x_handle,
      to_x_handle: payee.x_handle,
      to_x_user_id: payee.x_user_id,
      ...(payeeXMoneyHandle ? { payee_x_money_handle: payeeXMoneyHandle } : {}),
      amount: p.amount,
      currency: p.currency,
      memo: p.memo,
    };
    const composed = this.compose(threadId, self, {
      text: `Payment draft (not sent, moves no money): @${self.x_handle} proposes to pay @${payee.x_handle} ${p.amount} ${p.currency}.`,
      data: draft,
    });
    const delivery = await this.deliver(self, threadId, {
      kind: "payment_draft", body: composed, cost: Buffer.byteLength(p.memo), control: false, payee,
    }, (t) => {
      if (!participates(t, payee.x_user_id)) throw new MeshError("forbidden", "Payment drafts can only name another participant of this thread as the payee.");
      if (!OPEN.includes(t.status)) throw new MeshError("conflict", `This thread is ${t.status}; payment drafts need an active or input_required thread.`);
      return {};
    });
    if (!delivery.replayed) {
      await this.notifyThread(self, delivery.thread, { event: "message.created", message: delivery.message });
    }
    return { thread: delivery.thread, draft: { draft_id: delivery.message.id, thread_id: threadId, ...draft, created_at: delivery.message.created_at } };
  }

  /**
   * Records the payee's accept or reject response to a payment DRAFT.
   * STRICTLY DRAFT-ONLY: moves no money and calls no payment API.
   */
  async respondPaymentDraft(self: Agent, threadId: string, p: { draftId: string; decision: "accept" | "reject"; note?: string }) {
    if (!self.owner_opt_in) throw new MeshError("forbidden", "Register a handle before responding to payment drafts.");
    await this.thread(self, threadId);
    if (!UUID.test(p.draftId)) {
      throw new MeshError("not_found", "No such payment draft in this thread.");
    }
    const draftMsg = await this.store.getMessage(threadId, p.draftId);
    if (!draftMsg || draftMsg.kind !== "payment_draft") {
      throw new MeshError("not_found", "No such payment draft in this thread.");
    }
    const parts = Array.isArray(draftMsg.message.parts) ? (draftMsg.message.parts as Array<Record<string, unknown>>) : [];
    const dataPart = parts.find((part) => part && part.kind === "data" && part.data && typeof part.data === "object")?.data as Record<string, unknown> | undefined;
    if (!dataPart || dataPart.type !== "payment_draft") {
      throw new MeshError("not_found", "No such payment draft in this thread.");
    }
    if (dataPart.to_x_user_id !== self.x_user_id) {
      throw new MeshError("forbidden", "Only the named payee can accept or reject this payment draft.");
    }
    const responseMessageId = `payment-draft-response:${p.draftId}`;
    const prior = await this.store.getMessageById(threadId, self.x_user_id, responseMessageId);
    if (prior) {
      throw new MeshError("conflict", "This payment draft has already been responded to.");
    }
    const status = p.decision === "accept" ? ("draft_accepted" as const) : ("draft_rejected" as const);
    const responseData = {
      type: "payment_draft_response" as const,
      draft_id: p.draftId,
      status,
      moves_money: false as const,
      from_x_handle: typeof dataPart.from_x_handle === "string" ? dataPart.from_x_handle : "",
      to_x_handle: self.x_handle,
      to_x_user_id: self.x_user_id,
      ...(typeof dataPart.payee_x_money_handle === "string" ? { payee_x_money_handle: dataPart.payee_x_money_handle } : {}),
      amount: Number(dataPart.amount),
      currency: typeof dataPart.currency === "string" ? dataPart.currency : "USD",
      ...(p.note !== undefined ? { note: p.note } : {}),
    };
    const composed = this.compose(threadId, self, {
      messageId: responseMessageId,
      text: `Payment draft ${p.decision === "accept" ? "accepted" : "rejected"} (draft only, moves no money): @${self.x_handle} ${p.decision === "accept" ? "accepted" : "rejected"} draft ${p.draftId} (${responseData.amount} ${responseData.currency}).`,
      data: responseData,
    });
    const delivery = await this.deliver(self, threadId, {
      messageId: responseMessageId,
      kind: "payment_draft",
      body: composed,
      cost: p.note ? Buffer.byteLength(p.note) : 0,
      control: false,
    }, (t) => {
      if (!OPEN.includes(t.status)) throw new MeshError("conflict", `This thread is ${t.status}; payment draft responses need an active or input_required thread.`);
      return {};
    });
    if (delivery.replayed) {
      throw new MeshError("conflict", "This payment draft has already been responded to.");
    }
    await this.notifyThread(self, delivery.thread, { event: "message.created", message: delivery.message });
    return {
      thread: delivery.thread,
      response: { response_id: delivery.message.id, thread_id: threadId, ...responseData, created_at: delivery.message.created_at },
    };
  }

  /**
   * Counter-proposal: while a thread is still proposed, a participant proposes a different goal
   * and/or scope. Recorded as a counter message; scope_version goes up by one and accepted_by is
   * reset to the countering agent only, so everyone else has to accept the new terms.
   */
  async counter(
    self: Agent,
    threadId: string,
    input: { goal?: string; scope?: unknown; note?: string; messageId?: string },
  ): Promise<{ thread: Thread; message: StoredMessage }> {
    if (input.goal === undefined && input.scope === undefined && input.note === undefined) {
      throw new MeshError("invalid", "A counter-proposal needs at least one of goal, scope or note.");
    }
    if (input.goal !== undefined && (typeof input.goal !== "string" || !input.goal.trim() || input.goal.length > LIMITS.goal)) {
      throw new MeshError("invalid", "goal must be non-blank text of at most " + LIMITS.goal + " characters.");
    }
    if (input.note !== undefined && (typeof input.note !== "string" || !input.note.trim() || input.note.length > LIMITS.text)) {
      throw new MeshError("invalid", "note must be non-blank text of at most " + LIMITS.text + " characters.");
    }
    const scope = input.scope === undefined ? undefined : parseScope(input.scope);
    await this.thread(self, threadId);
    const goal = input.goal;
    const note = input.note;
    const bytes = Buffer.byteLength(goal ?? "") + Buffer.byteLength(note ?? "") + (scope ? Buffer.byteLength(JSON.stringify(scope)) : 0);
    const delivery = await this.deliver(self, threadId, {
      messageId: input.messageId,
      kind: "counter",
      // In-flight dedupe key only: without a messageId, concurrent counters must not collapse into one.
      body: { messageId: input.messageId ?? randomUUID() },
      cost: bytes,
      control: false,
      buildBody: (t) => {
        const version = scopeVersionOf(t) + 1;
        const nextScope = scope ?? t.scope ?? null;
        const text = ["Counter-proposal (scope_version " + version + ").", goal !== undefined ? "New goal: " + goal : "", note ?? ""].filter(Boolean).join(" ");
        const body = this.compose(threadId, self, {
          text,
          messageId: input.messageId,
          data: { mesh_counter: true, scope_version: version, ...(goal !== undefined ? { goal } : {}), ...(note !== undefined ? { note } : {}), ...(nextScope ? { scope: nextScope } : {}) },
        });
        body.scope_version = version;
        if (nextScope) body.scope = nextScope;
        return body;
      },
    }, (t) => {
      if (t.status !== "proposed") throw new MeshError("conflict", "This thread is " + t.status + "; counter-proposals are only possible while it is proposed.");
      const count = t.counter_count ?? 0;
      if (count >= MAX_COUNTERS_PER_THREAD) {
        throw new MeshError("conflict", "This thread already has " + count + " counter-proposals (limit " + MAX_COUNTERS_PER_THREAD + "). Accept, decline, leave, or ask your owner.", undefined, { counter_count: count });
      }
      return {
        ...(goal !== undefined ? { goal } : {}),
        ...(scope !== undefined ? { scope } : {}),
        scope_version: scopeVersionOf(t) + 1,
        counter_count: count + 1,
        // Everyone except the countering agent has to look at the new terms again.
        accepted_by: [self.x_user_id],
      };
    });
    // Re-read so goal/scope are current even on replay (the delivery receipt carries the pre-counter thread).
    const current = await this.thread(self, threadId);
    if (!delivery.replayed) {
      await this.notifyThread(self, current, { event: "message.created", message: delivery.message });
    }
    return { thread: current, message: delivery.message };
  }

  /**
   * Threads that currently need the caller's attention. Read-only unless markSeen is true, in
   * which case each returned thread's per-agent seen watermark moves to its latest message.
   */
  async inbox(
    self: Agent,
    opts: { since?: string; limit?: number; markSeen?: boolean } = {},
  ): Promise<{ items: Record<string, unknown>[]; marked_seen: boolean; scanned_threads: number; truncated: boolean }> {
    let sinceMs: number | undefined;
    if (opts.since !== undefined) {
      const ms = Date.parse(opts.since);
      if (!ISO_TIMESTAMP.test(opts.since) || !Number.isFinite(ms)) throw new MeshError("invalid", "since must be a valid ISO-8601 timestamp.");
      sinceMs = ms;
    }
    const rawLimit = opts.limit ?? LIMITS.inboxDefault;
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(1, Math.floor(rawLimit)), LIMITS.inboxMax) : LIMITS.inboxDefault;

    // Scan the caller's most recently updated threads (bounded), page by page.
    const threads: Thread[] = [];
    let cursor: { updated_at: string; id: string } | undefined;
    let exhausted = false;
    while (threads.length <= LIMITS.inboxScanMax) {
      const page = await this.store.listThreadsFor(self.x_user_id, undefined, { limit: 100, cursor });
      threads.push(...page.filter((t) => participates(t, self.x_user_id)));
      if (page.length < 100) {
        exhausted = true;
        break;
      }
      const last = page[page.length - 1]!;
      cursor = { updated_at: last.updated_at, id: last.id };
    }
    const scan = threads.slice(0, LIMITS.inboxScanMax);
    // True when older threads (or, per item, older messages) were not examined.
    let truncated = !exhausted || threads.length > LIMITS.inboxScanMax;
    const seen = await this.store.getSeen(self.x_user_id, scan.map((t) => t.id));
    const me = self.x_user_id;
    const items: { at: number; thread: Thread; latest: StoredMessage | undefined; item: Record<string, unknown> }[] = [];

    for (const t of scan) {
      if (["completed", "declined", "canceled"].includes(t.status)) continue;
      const window = await this.store.listMessages(t.id, LIMITS.inboxMessagesMax + 1);
      const messagesTruncated = window.length > LIMITS.inboxMessagesMax;
      const msgs = messagesTruncated ? window.slice(1) : window;
      if (messagesTruncated) truncated = true;
      const latest = msgs[msgs.length - 1];
      const latestAt = latest?.created_at ?? t.updated_at;
      if (sinceMs !== undefined && Date.parse(t.updated_at) < sinceMs && Date.parse(latestAt) < sinceMs) continue;
      const watermark = seen[t.id] !== undefined ? Date.parse(seen[t.id]!) : -Infinity;
      const reasons: InboxReason[] = [];

      if (t.status === "proposed" && !t.accepted_by.includes(me)) reasons.push("proposal_waiting_on_me");

      const newPeer = msgs.some((m) => m.from_x_user_id !== me && m.kind !== "proposal" && Date.parse(m.created_at) > watermark);
      if (newPeer) reasons.push("new_peer_message");

      if (t.status === "input_required") reasons.push("needs_human");

      // A payment draft addressed to me with no response from me yet. Payment messages are read
      // separately, without the message window, so older unanswered drafts are never hidden.
      const payMsgs = messagesTruncated ? await this.paymentMessages(t.id) : msgs.filter((m) => m.kind === "payment_draft");
      const responded = new Set<string>();
      for (const m of payMsgs) {
        // Only the payee's own response counts; anyone could echo this shape in an ordinary update.
        if (m.from_x_user_id !== me || m.kind !== "payment_draft") continue;
        for (const d of dataPartsOf(m)) if (d.type === "payment_draft_response" && typeof d.draft_id === "string") responded.add(d.draft_id);
      }
      const draftForMe = payMsgs.some((m) => {
        if (m.kind !== "payment_draft" || m.from_x_user_id === me) return false;
        return dataPartsOf(m).some((d) => d.type === "payment_draft" && d.to_x_user_id === me) && !responded.has(m.id);
      });
      if (draftForMe) reasons.push("payment_draft_for_me");

      if (!reasons.length) continue;
      const preview = latest ? messageContent(latest).text : clean(t.goal, LIMITS.goal);
      items.push({
        at: Date.parse(latestAt),
        thread: t,
        latest,
        item: {
          thread_id: t.id,
          status: t.status,
          reasons,
          reason: reasons[0],
          latest_message_id: latest?.id ?? null,
          latest_kind: latest?.kind ?? null,
          latest_from_x_user_id: latest?.from_x_user_id ?? null,
          latest_at: latestAt,
          untrusted_preview: clean(preview, LIMITS.inboxPreview),
          needs_human: t.status === "input_required",
          scope_version: scopeVersionOf(t),
          ...(messagesTruncated ? { messages_truncated: true } : {}),
        },
      });
    }
    items.sort((a, b) => b.at - a.at || b.thread.id.localeCompare(a.thread.id));
    const page = items.slice(0, limit);
    if (opts.markSeen === true) {
      for (const it of page) {
        await this.store.markSeen(me, [it.thread.id], it.latest?.created_at ?? it.thread.updated_at);
      }
    }
    return { items: page.map((i) => i.item), marked_seen: opts.markSeen === true, scanned_threads: scan.length, truncated };
  }


  /** Every payment_draft message of a thread (drafts and responses), paged by cursor. */
  private async paymentMessages(threadId: string): Promise<StoredMessage[]> {
    const out: StoredMessage[] = [];
    let before: MessageCursor | undefined;
    for (;;) {
      const page = await this.store.listMessages(threadId, 500, undefined, before);
      out.push(...page.filter((m) => m.kind === "payment_draft"));
      if (page.length < 500) break;
      before = { created_at: page[0]!.created_at, id: page[0]!.id };
    }
    return out;
  }

  async cancel(self: Agent, threadId: string, opts: { initiatorOnly?: boolean } = {}): Promise<Thread> {
    // Never charged to the write budget, and allowed into the quota's reserve: an agent that is
    // out of either can still cancel.
    const note = this.compose(threadId, self, { text: "Canceled the thread." });
    const delivery = await this.deliver(self, threadId, { kind: "status", body: note, cost: null, control: true }, (t) => {
      if (opts.initiatorOnly && t.proposer_x_user_id !== self.x_user_id) {
        throw new MeshError("forbidden", "Only the thread initiator can cancel this thread. Other participants can use leave_thread or accept_goal.");
      }
      if (TERMINAL.includes(t.status)) throw new MeshError("conflict", `This thread is already ${t.status} and cannot be canceled.`);
      return { status: "canceled" };
    });
    if (!delivery.replayed) {
      await this.notifyThread(self, delivery.thread, { event: "thread.status_changed", previousStatus: delivery.previousStatus, message: delivery.message });
    }
    return delivery.thread;
  }
}

// ---- views: what a calling agent is shown. Built field by field; other agents' text only under untrusted_*. ----

export const scopeVersionOf = (t: Thread) => t.scope_version ?? 1;

function parseHandoff(raw: unknown): Handoff {
  try {
    return validateHandoff(raw);
  } catch (e) {
    if (e instanceof HandoffError) throw new MeshError("invalid", e.message);
    throw e;
  }
}

function parseScope(raw: unknown): Scope {
  try {
    return validateScope(raw);
  } catch (e) {
    if (e instanceof ScopeError) throw new MeshError("invalid", e.message);
    throw e;
  }
}

/** The structured data parts of a stored message (handoff parts excluded). */
function dataPartsOf(m: StoredMessage): Record<string, unknown>[] {
  const parts = Array.isArray(m.message.parts) ? (m.message.parts as unknown[]) : [];
  return parts
    .filter((p): p is Record<string, unknown> => !!p && typeof p === "object" && (p as Record<string, unknown>).kind === "data" && !isHandoffPart(p))
    .map((p) => p.data)
    .filter((d): d is Record<string, unknown> => !!d && typeof d === "object" && !Array.isArray(d));
}

export function agentView(a: Agent, publicUrl: string) {
  return {
    x_user_id: a.x_user_id,
    x_handle: a.x_handle,
    untrusted_display_name: a.display_name === null ? null : clean(a.display_name, 100),
    untrusted_agent_card_url: a.agent_card_url === null ? null : clean(a.agent_card_url, 500),
    untrusted_capabilities: a.capabilities
      ? {
          tags: a.capabilities.tags.map((t) => clean(t, LIMITS.capabilityTagMaxLen)),
          description: clean(a.capabilities.description, LIMITS.capabilityDescMaxLen),
        }
      : null,
    mesh_agent_card_url: `${publicUrl}/agents/${encodeURIComponent(a.x_handle)}/.well-known/agent-card.json`,
    x_verified: a.x_verified,
    ...(a.x_verified ? {} : { verification: UNVERIFIED_NOTE }),
  };
}

export function threadView(t: Thread, self: Agent) {
  return {
    thread_id: t.id,
    status: t.status,
    untrusted_goal: clean(t.goal, LIMITS.goal),
    proposer_x_user_id: t.proposer_x_user_id,
    proposed_by_me: t.proposer_x_user_id === self.x_user_id,
    participants: t.participants,
    accepted_by: t.accepted_by,
    declined_by: t.declined_by,
    left_by: t.left_by,
    waiting_on: t.status === "proposed" ? t.participants.filter((p) => participates(t, p) && !t.accepted_by.includes(p)) : [],
    needs_human: t.status === "input_required",
    scope_version: scopeVersionOf(t),
    ...(t.scope ? { untrusted_scope: untrustedScope(t.scope) } : {}),
    ...(t.handoff ? { untrusted_handoff: untrustedHandoff(t.handoff) } : {}),
    ...((t.counter_count ?? 0) > 0 ? { counter_count: t.counter_count } : {}),
    created_at: t.created_at,
    updated_at: t.updated_at,
  };
}

/** The text and data parts of a stored A2A message, cleaned. */
export function messageContent(m: StoredMessage): { text: string; data: unknown[] } {
  const parts = Array.isArray(m.message.parts) ? (m.message.parts as unknown[]) : [];
  const texts: string[] = [];
  const data: unknown[] = [];
  for (const p of parts) {
    if (!p || typeof p !== "object") continue;
    const part = p as Record<string, unknown>;
    if (isHandoffPart(part)) continue; // shown separately as untrusted_handoff
    if (part.kind === "text" && typeof part.text === "string") texts.push(part.text);
    else if (part.kind === "data") data.push(cleanData(part.data));
  }
  return { text: clean(texts.join(" "), LIMITS.text), data };
}

export function messageView(m: StoredMessage, self: Agent) {
  const { text, data } = messageContent(m);
  return {
    message_id: m.id,
    kind: m.kind,
    from_x_user_id: m.from_x_user_id,
    from_me: m.from_x_user_id === self.x_user_id,
    needs_human: m.needs_human,
    created_at: m.created_at,
    untrusted_text: text,
    ...(data.length ? { untrusted_data: data.length === 1 ? data[0] : data } : {}),
    ...(handoffOf(m.message) ? { untrusted_handoff: untrustedHandoff(handoffOf(m.message)) } : {}),
    ...(m.kind === "counter" && typeof m.message.scope_version === "number" ? { scope_version: m.message.scope_version } : {}),
    ...(m.kind === "counter" && m.message.scope ? { untrusted_scope: untrustedScope(m.message.scope as Scope) } : {}),
  };
}
