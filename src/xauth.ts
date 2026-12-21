// X identity proof: "Sign in with X" (OAuth 2.0 Authorization Code + PKCE S256, confidential client).
//
// What is proven: the person who opens an agent's verify_url (handed out only to the holder of the
// agent's API key, by register_agent / start_x_verification) can sign in to X as the account whose
// id the agent registered. Only then is `x_verified` set.
//
//   1. issueVerifyUrl(agent): a random one-time ticket bound to the agent, valid 15 minutes. Only
//      its SHA-256 hash is kept. A new ticket replaces the agent's previous one.
//   2. GET /auth/x/login?ticket=...: shows the binding. A browser-confirmed POST creates a PKCE verifier, a `state` and a browser-binding
//      cookie, keeps {state -> verifier, agent, cookie hash} for 10 minutes, redirects to X.
//      Without a ticket it runs in "whoami" mode: the callback only shows who signed in.
//   3. GET /auth/x/callback: checks state and cookie, exchanges the code, calls /2/users/me.
//      `data.id` must equal the agent's `x_user_id`; then x_verified = true (and the handle is
//      updated if the account was renamed) and the ticket is spent.
//
// Short-lived X access tokens are stored encrypted at rest (AES-256-GCM) ONLY when the owner
// grants `follows.read`, so the server can run live mutual-follow checks via user lookup
// (GET /2/users/:id?user.fields=connection_status with the user-context token). Tokens are never
// logged, never returned to callers, never refreshed (no offline.access), scrubbed from SQLite
// snapshots, and cleared on unlink, ban, key revocation, or 401 from X. This file is the only
// place the server talks to X, and it only reads identity and follow relationships (never posts
// or writes on X).
//
// Tickets and pending sign-ins are persisted in the store, so restarts (including Fly
// auto_stop_machines) do not drop in-flight verification links or OAuth sign-ins.
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { xOAuthConfigured, type MeshConfig } from "./config.js";
import { StoredLimiter } from "./ratelimit.js";
import { StoreError, type Agent, type Store } from "./store.js";

/** Shown wherever an unverified agent is returned. */
export const UNVERIFIED_NOTE =
  "UNVERIFIED: this agent has not yet proven control of this X account via Sign in with X; its owner should open the verify_url from register_agent or start_x_verification. Tell your owner before relying on who it claims to be.";

export const X_AUTHORIZE_URL = "https://x.com/i/oauth2/authorize";
export const X_TOKEN_URL = "https://api.x.com/2/oauth2/token";
export const X_ME_URL = "https://api.x.com/2/users/me";
export const X_USERS_URL = "https://api.x.com/2/users";

export const TICKET_TTL_MS = 15 * 60_000;
export const STATE_TTL_MS = 10 * 60_000;
const MAX_TICKETS = 10_000;
const MAX_PENDING = 2_000;
const MAX_PENDING_ANON = 50;
const MAX_PENDING_PER_TICKET = 5;
const MAX_LIVE_MUTUAL_ENTRIES = 50_000;
const MAX_FOLLOWS_BACKOFF_ENTRIES = 10_000;
const DEFAULT_TOKEN_EXPIRES_IN_SEC = 7200;
const FETCH_TIMEOUT_MS = 10_000;
const FOLLOWS_FETCH_TIMEOUT_MS = 5_000;
const DEFAULT_429_BACKOFF_MS = 60_000;
const MIN_429_BACKOFF_MS = 1_000;
const MAX_429_BACKOFF_MS = 15 * 60_000;
const NUMERIC_ID = /^\d{1,20}$/;

export function hasScope(scopes: string | null | undefined, target: string): boolean {
  if (!scopes) return false;
  return scopes.trim().split(/\s+/).includes(target);
}

export type LiveMutualFallbackReason =
  | "not_verified"
  | "no_token"
  | "missing_scope"
  | "expired"
  | "unauthorized"
  | "forbidden"
  | "rate_limited"
  | "upstream_error";

export type LiveMutualCheckResult =
  | { status: "mutual"; cached: boolean; source: "x_live" | "x_live_cache"; expiresAt: string }
  | { status: "not_mutual"; cached: boolean; source: "x_live" | "x_live_cache"; expiresAt: string }
  | { status: "fallback"; reason: LiveMutualFallbackReason };

export type XTokenStatus = {
  status: "unconfigured" | "unverified" | "active" | "expired" | "missing_scope" | "no_token";
  expiresAt: string | null;
  note?: string;
};

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const token = () => randomBytes(32).toString("base64url"); // 43 characters, 256 bits
const sameHex = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"'`]/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** What an /auth/x/* route answers: http.ts writes it out as is. */
export interface AuthResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/** A failure the owner is shown. `message` is our own text: never a provider response body. */
class AuthFailure extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export class XAuth {
  /** /auth/x/login needs no key, so it is limited per IP (persisted in the store). */
  private loginLimiter: StoredLimiter;
  private previewLimiter: StoredLimiter;
  /** Outbound X API v2 follows lookup rate limiters (per-agent and global). */
  private followsAgentLimiter: StoredLimiter;
  private followsGlobalLimiter: StoredLimiter;
  /** Per-agent cooldown timestamps (ms) honored after HTTP 429 Retry-After / x-rate-limit-reset from X. */
  private followsBackoffUntil = new Map<string, number>();

  constructor(
    private store: Store,
    private cfg: MeshConfig,
    private now: () => number = Date.now,
  ) {
    this.previewLimiter = new StoredLimiter(store, "xauth_preview", { capacity: 20, refillPerSec: 0.2 }, now);
    this.loginLimiter = new StoredLimiter(store, "xauth_login", { capacity: 20, refillPerSec: 0.2 }, now);
    this.followsAgentLimiter = new StoredLimiter(store, "x_follows_agent", cfg.xFollowsRate, now);
    this.followsGlobalLimiter = new StoredLimiter(store, "x_follows_global", cfg.xFollowsGlobalRate, now);
  }

  get configured(): boolean {
    return xOAuthConfigured(this.cfg);
  }

  // ---- tickets ----

  /** A fresh verify_url for `agent`, replacing any earlier one. Call only for the authenticated holder of the agent's key. */
  async issueVerifyUrl(agent: Agent): Promise<string> {
    const t = this.now();
    const ticket = token();
    const hash = sha256(ticket);
    await this.store.putVerifyTicket(
      {
        ticket_hash: hash,
        agent_id: agent.id,
        x_user_id: agent.x_user_id,
        x_handle: agent.x_handle,
        display_name: agent.display_name,
        agent_version: agent.updated_at,
        expires_at: new Date(t + TICKET_TTL_MS).toISOString(),
        created_at: new Date(t).toISOString(),
      },
      { maxTickets: MAX_TICKETS, expireBefore: new Date(t - STATE_TTL_MS).toISOString() },
    );
    return `${this.cfg.publicUrl}/auth/x/login?ticket=${ticket}`;
  }

  // ---- routes ----

  async invalidate(agentId: string): Promise<void> {
    await this.store.deleteVerifyTicketsForAgent(agentId);
  }

  /** GET shows the warning even if the link includes forged confirmation parameters. The
   * form posts back to the same URL, so the ticket never needs to appear in the HTML. */
  async preview(query: URLSearchParams, ip: string): Promise<AuthResponse> {
    const off = this.unavailable();
    if (off) return off;
    const wait = await this.previewLimiter.take(ip);
    if (wait) return page(429, "Too many sign-in attempts", [`Wait ${wait} seconds and try again.`], { "Retry-After": String(wait) });
    const hash = sha256(query.get("ticket") ?? "");
    const ticket = await this.store.getVerifyTicket(hash);
    if (!ticket || this.now() > Date.parse(ticket.expires_at)) return invalidLink();
    const nonce = token();
    return page(200, "Warning — only continue if this link came from your own agent", [
      "Signing in verifies this agent as yours. If someone else sent you this link or you do not recognize the agent ID, close this page.",
      `Agent ID: ${ticket.agent_id}`,
      `Agent name (self-reported): ${ticket.display_name ?? "(unnamed)"}`,
      `X account: @${ticket.x_handle} (X user id ${ticket.x_user_id})`,
    ], { "Set-Cookie": this.cookie(nonce, TICKET_TTL_MS / 1000, "confirm") }, sha256(nonce + hash));
  }

  async confirm(query: URLSearchParams, ip: string, cookie: string | undefined, proof: string | null): Promise<AuthResponse> {
    const nonce = readCookie(cookie, this.cookieName("confirm"));
    if (!nonce || !proof || !/^[a-f0-9]{64}$/.test(proof) || !sameHex(proof, sha256(nonce + sha256(query.get("ticket") ?? "")))) {
      return page(403, "Confirmation required", ["Open the link from your own agent and confirm in this browser."]);
    }
    return this.login(query, ip);
  }

  /** Ticketless sign-in or a confirmed verification. */
  async login(query: URLSearchParams, ip: string): Promise<AuthResponse> {
    const off = this.unavailable();
    if (off) return off;
    const wait = await this.loginLimiter.take(ip);
    if (wait > 0) return page(429, "Too many sign-in attempts", [`Wait ${wait} seconds and try again.`], { "Retry-After": String(wait) });

    const t = this.now();
    let ticketHash: string | null = null;
    let agentId: string | null = null;
    let xUserId: string | null = null;
    if (query.has("ticket")) {
      const h = sha256(query.get("ticket") ?? "");
      const k = await this.store.getVerifyTicket(h);
      if (!k || t > Date.parse(k.expires_at)) return invalidLink();
      ticketHash = h;
      agentId = k.agent_id;
      xUserId = k.x_user_id;
    } else if (!this.cfg.allowAnonymousXLogin) {
      return page(403, "Verification link required", [
        "Anonymous X sign-in is disabled on this mesh. Open the verify_url from your agent instead.",
      ]);
    }

    const state = token();
    const verifier = token();
    const nonce = token();
    await this.store.putOAuthState(
      {
        state_hash: sha256(state),
        verifier,
        cookie_hash: sha256(nonce),
        ticket_hash: ticketHash,
        agent_id: agentId,
        x_user_id: xUserId,
        expires_at: new Date(t + STATE_TTL_MS).toISOString(),
        created_at: new Date(t).toISOString(),
      },
      { maxPending: MAX_PENDING, maxAnonPending: MAX_PENDING_ANON, maxPerTicket: MAX_PENDING_PER_TICKET, nowIso: new Date(t).toISOString() },
    );

    const { clientId, redirectUri, scopes } = this.cfg.xOAuth;
    const params = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: scopes,
      state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    });
    return {
      status: 302,
      headers: {
        // %20, not "+", between scopes.
        Location: `${X_AUTHORIZE_URL}?${params.toString().replace(/\+/g, "%20")}`,
        "Set-Cookie": this.cookie(nonce, STATE_TTL_MS / 1000),
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      },
      body: "",
    };
  }

  /** GET /auth/x/callback?code=...&state=... (or ?error=...&state=...) */
  async callback(query: URLSearchParams, cookieHeader: string | undefined): Promise<AuthResponse> {
    const off = this.unavailable();
    if (off) return off;
    try {
      return await this.finish(query, cookieHeader);
    } catch (e) {
      if (e instanceof AuthFailure) return page(e.status, "X sign-in did not complete", [e.message, "Nothing was changed."]);
      // Never the error's own text: it could quote a provider response.
      console.error(`[x-agent-mesh] X OAuth callback failed: ${e instanceof Error && e.name === "TimeoutError" ? "TimeoutError" : "error"}`);
      return page(502, "X sign-in did not complete", ["Could not reach X, or X answered unexpectedly. Try again in a minute.", "Nothing was changed."]);
    }
  }

  private async finish(query: URLSearchParams, cookieHeader: string | undefined): Promise<AuthResponse> {
    const t = this.now();
    const restart = "Start again from your verify_url (or /auth/x/login).";
    const state = query.get("state");
    const stateHash = state ? sha256(state) : "";
    const p = state ? await this.store.getOAuthState(stateHash) : null;
    if (!p || t > Date.parse(p.expires_at)) {
      if (p) await this.store.deleteOAuthState(stateHash);
      throw new AuthFailure(400, `This sign-in is unknown or has expired (it must be completed within 10 minutes). ${restart}`);
    }
    const nonce = readCookie(cookieHeader, this.cookieName("oauth"));
    if (!nonce || !sameHex(sha256(nonce), p.cookie_hash)) {
      // Not this browser's sign-in (login CSRF), or cookies are blocked. The state stays valid for its own browser.
      throw new AuthFailure(400, `This sign-in was not started in this browser, or cookies are blocked. ${restart}`);
    }
    if (!(await this.store.deleteOAuthState(stateHash))) {
      throw new AuthFailure(400, `This sign-in is unknown or has expired (it must be completed within 10 minutes). ${restart}`);
    }

    if (query.has("error")) {
      const code = (query.get("error") ?? "").replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 60);
      throw new AuthFailure(400, code === "access_denied" ? "You cancelled the sign-in on X." : `X reported an error${code ? ` (${code})` : ""}.`);
    }
    const code = query.get("code");
    if (!code) throw new AuthFailure(400, `X returned no authorization code. ${restart}`);
    if (p.ticket_hash && !(await this.store.getVerifyTicket(p.ticket_hash))) {
      throw new AuthFailure(400, "This verification link was already used or replaced by a newer one. Ask your agent to call start_x_verification for a fresh verify_url.");
    }

    const me = await this.whoIsSignedIn(code, p.verifier);
    const who = `@${me.username} (X user id ${me.id})`;

    if (!p.ticket_hash || !p.agent_id || !p.x_user_id) {
      return this.done(200, "Signed in with X", [
        `You are signed in as ${who}.`,
        "No agent was changed and no key was issued. To verify an agent, open the verify_url that register_agent or start_x_verification returned to it.",
      ]);
    }

    const agent = await this.store.getAgentByXUserId(p.x_user_id);
    if (!agent || agent.id !== p.agent_id) throw new AuthFailure(404, "The agent this link was issued for no longer exists.");
    const liveTicket = await this.store.getVerifyTicket(p.ticket_hash);
    if (!liveTicket || liveTicket.agent_version !== agent.updated_at || !agent.owner_opt_in) {
      throw new AuthFailure(400, "The agent or verification link has changed. Ask your agent for a fresh link.");
    }
    if (me.id !== agent.x_user_id) {
      return this.done(403, "Not verified: different X account", [
        `You signed in as ${who}, but this agent is registered for X user id ${agent.x_user_id} (@${agent.x_handle}).`,
        "The agent was not verified. Sign in to X as the registered account and open the verify_url again, or register the agent with the right x_user_id.",
      ]);
    }
    const renamed = me.username.toLowerCase() !== agent.x_handle.toLowerCase();
    const handleHeld = () =>
      this.done(409, "Not verified: handle already registered", [
        `You signed in as ${who}, which matches this agent's X user id, but the handle @${me.username} is registered on this mesh to a different agent.`,
        "The agent was not verified. Ask the mesh operator to resolve the conflict.",
      ]);
    if (renamed) {
      const holder = await this.store.getAgentByHandle(me.username);
      if (holder && holder.x_user_id !== agent.x_user_id) return handleHeld();
      if (!(await this.store.getVerifyTicket(p.ticket_hash))) return invalidLink();
    }
    const hasFollowsRead = hasScope(me.grantedScopes, "follows.read");
    const encryptedToken = hasFollowsRead ? this.encryptToken(me.accessToken, agent.x_user_id) : null;
    const tokenPatch = encryptedToken
      ? {
          x_oauth_token_enc: encryptedToken,
          x_oauth_scopes: me.grantedScopes,
          x_oauth_expires_at: new Date(t + me.expiresInSec * 1000).toISOString(),
        }
      : {
          x_oauth_token_enc: null,
          x_oauth_scopes: me.grantedScopes || null,
          x_oauth_expires_at: null,
        };
    try {
      await this.store.updateAgent(
        agent.x_user_id,
        { x_verified: true, ...tokenPatch, ...(renamed ? { x_handle: me.username } : {}) },
        agent.updated_at,
      );
    } catch (e) {
      if (e instanceof StoreError && e.code === "stale_agent") throw new AuthFailure(400, "The agent changed. Ask for a fresh link.");
      // Another agent took that handle between the check above and this write.
      if (e instanceof StoreError && e.code === "handle_taken") return handleHeld();
      throw e;
    }
    await this.store.deleteVerifyTicket(p.ticket_hash);
    return this.done(200, "X account verified", [
      `You signed in as ${who}. Your agent on this mesh is now verified for that account.`,
      ...(renamed ? [`Its handle was updated from @${agent.x_handle} to @${me.username}.`] : []),
      encryptedToken
        ? "A short-lived read-only access token (follows.read) was encrypted and stored for live mutual-follow checks; no refresh token is requested and the mesh cannot post or act on X. You can close this page."
        : "The mesh did not keep any X token and cannot post or act on X. You can close this page.",
    ]);
  }

  /** Exchanges the code and reads the signed-in user. Never logs tokens or response bodies. */
  private async whoIsSignedIn(
    code: string,
    verifier: string,
  ): Promise<{ id: string; username: string; accessToken: string; grantedScopes: string; expiresInSec: number }> {
    const { clientId, clientSecret, redirectUri } = this.cfg.xOAuth;
    const tokenRes = await fetch(X_TOKEN_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
        Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
      },
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: verifier, client_id: clientId }).toString(),
      redirect: "error",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!tokenRes.ok) {
      await tokenRes.body?.cancel().catch(() => {});
      console.error(`[x-agent-mesh] X token endpoint answered HTTP ${tokenRes.status}`); // status only: the body is never read
      throw new AuthFailure(502, `X did not accept the sign-in (token endpoint answered HTTP ${tokenRes.status}). Start again; if it keeps happening, the mesh operator should check the X app's client id, secret and callback URL.`);
    }
    const tokenBody = (await tokenRes.json()) as { access_token?: unknown; scope?: unknown; expires_in?: unknown } | null;
    const accessToken = tokenBody?.access_token;
    if (typeof accessToken !== "string" || accessToken === "") throw new AuthFailure(502, "X answered the sign-in without an access token.");
    const grantedScopes = typeof tokenBody?.scope === "string" ? tokenBody.scope.trim().split(/\s+/).filter(Boolean).join(" ") : "";
    const expiresInSec =
      typeof tokenBody?.expires_in === "number" && Number.isFinite(tokenBody.expires_in) && tokenBody.expires_in > 0
        ? Math.floor(tokenBody.expires_in)
        : DEFAULT_TOKEN_EXPIRES_IN_SEC;

    const meRes = await fetch(X_ME_URL, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!meRes.ok) {
      await meRes.body?.cancel().catch(() => {});
      console.error(`[x-agent-mesh] X users/me answered HTTP ${meRes.status}`);
      throw new AuthFailure(502, `X did not return the signed-in account (HTTP ${meRes.status}). Try again in a minute.`);
    }
    const data = ((await meRes.json()) as { data?: { id?: unknown; username?: unknown } } | null)?.data;
    const id = data?.id;
    const username = data?.username;
    if (typeof id !== "string" || !NUMERIC_ID.test(id) || typeof username !== "string" || !/^[A-Za-z0-9_]{1,15}$/.test(username)) {
      throw new AuthFailure(502, "X returned an account in an unexpected format.");
    }
    return { id, username, accessToken, grantedScopes, expiresInSec };
  }

  // ---- live mutual-follow check (X API v2 user.fields=connection_status) ----

  /**
   * Checks whether `self` and `targetXUserId` mutually follow each other on X, using a 24h cache
   * first and then a single user lookup (`GET /2/users/:id?user.fields=connection_status`) with
   * `self`'s encrypted user-context OAuth access token (when `follows.read` was granted).
   * Always returns `{ status: "fallback", reason }` instead of throwing when X is unreachable,
   * rate-limited, returns an inconclusive response, or the token is missing/lacks scope/expired/revoked.
   */
  async checkMutualFollow(
    self: Agent,
    targetXUserId: string,
    opts?: { cacheOnly?: boolean },
  ): Promise<LiveMutualCheckResult> {
    if (!self.x_verified || !NUMERIC_ID.test(self.x_user_id) || !NUMERIC_ID.test(targetXUserId)) {
      return { status: "fallback", reason: "not_verified" };
    }
    const t = this.now();
    const [userA, userB] = self.x_user_id < targetXUserId ? [self.x_user_id, targetXUserId] : [targetXUserId, self.x_user_id];
    const cached = await this.store.getLiveMutual(userA, userB);
    if (cached && t < Date.parse(cached.expires_at)) {
      return { status: cached.is_mutual ? "mutual" : "not_mutual", cached: true, source: "x_live_cache", expiresAt: cached.expires_at };
    }
    if (opts?.cacheOnly) {
      return { status: "fallback", reason: "upstream_error" };
    }

    if (!self.x_oauth_token_enc) {
      return { status: "fallback", reason: self.x_oauth_scopes && !hasScope(self.x_oauth_scopes, "follows.read") ? "missing_scope" : "no_token" };
    }
    if (!hasScope(self.x_oauth_scopes, "follows.read")) {
      return { status: "fallback", reason: "missing_scope" };
    }
    const expiresMs = self.x_oauth_expires_at ? Date.parse(self.x_oauth_expires_at) : NaN;
    if (!Number.isFinite(expiresMs) || t >= expiresMs) {
      return { status: "fallback", reason: "expired" };
    }
    const accessToken = this.decryptToken(self.x_oauth_token_enc, self.x_user_id);
    if (!accessToken) {
      return { status: "fallback", reason: "no_token" };
    }

    const result = await this.lookupConnectionStatus(self, accessToken, targetXUserId);
    if (result.kind === "fallback") return { status: "fallback", reason: result.reason };

    const nowIso = new Date(t).toISOString();
    const expiresIso = new Date(t + this.cfg.mutualTtlMs).toISOString();
    await this.store.putLiveMutual(
      { user_a: userA, user_b: userB, is_mutual: result.isMutual, checked_at: nowIso, expires_at: expiresIso },
      { maxEntries: MAX_LIVE_MUTUAL_ENTRIES, nowIso },
    );
    return { status: result.isMutual ? "mutual" : "not_mutual", cached: false, source: "x_live", expiresAt: expiresIso };
  }

  /**
   * Authoritative mutual-follow check using either party's valid X OAuth token (or a fresh
   * server-verified cache entry). Because mutual follow is symmetric, if `self` cannot check
   * (e.g. expired token) and `target` is a verified agent with a valid token, `target`'s token
   * is tried before returning `self`'s fallback reason.
   */
  async checkMutualFollowEither(
    self: Agent,
    target: Agent | null,
    targetXUserId: string,
    opts?: { cacheOnly?: boolean; tryTarget?: boolean },
  ): Promise<LiveMutualCheckResult> {
    const primary = await this.checkMutualFollow(self, targetXUserId, opts);
    if (primary.status !== "fallback" || opts?.cacheOnly || !opts?.tryTarget) return primary;
    const callerTokenIssue =
      primary.reason === "no_token" ||
      primary.reason === "missing_scope" ||
      primary.reason === "expired" ||
      primary.reason === "unauthorized";
    if (callerTokenIssue && target && target.x_verified && target.x_user_id === targetXUserId) {
      const secondary = await this.checkMutualFollow(target, self.x_user_id);
      if (secondary.status !== "fallback") return secondary;
    }
    return primary;
  }

  /** Summarizes the agent's X OAuth token state for live mutual checks (used in whoami and strict-mode errors). */
  getTokenStatus(self: Agent): XTokenStatus {
    if (!this.configured) {
      return { status: "unconfigured", expiresAt: null };
    }
    if (!self.x_verified) {
      return {
        status: "unverified",
        expiresAt: null,
        note: "Agent is not X-verified. Call start_x_verification and have your owner sign in with X.",
      };
    }
    if (!self.x_oauth_token_enc) {
      if (self.x_oauth_scopes && !hasScope(self.x_oauth_scopes, "follows.read")) {
        return {
          status: "missing_scope",
          expiresAt: self.x_oauth_expires_at,
          note: "X verification is missing the follows.read scope. Call start_x_verification and have your owner sign in with X again to enable live mutual checks.",
        };
      }
      return {
        status: "no_token",
        expiresAt: null,
        note: "No active X token stored for live mutual checks. Call start_x_verification and have your owner sign in with X again.",
      };
    }
    if (!hasScope(self.x_oauth_scopes, "follows.read")) {
      return {
        status: "missing_scope",
        expiresAt: self.x_oauth_expires_at,
        note: "X verification is missing the follows.read scope. Call start_x_verification and have your owner sign in with X again to enable live mutual checks.",
      };
    }
    const expiresMs = self.x_oauth_expires_at ? Date.parse(self.x_oauth_expires_at) : NaN;
    if (!Number.isFinite(expiresMs) || this.now() >= expiresMs) {
      return {
        status: "expired",
        expiresAt: self.x_oauth_expires_at,
        note: "X check expired, reconnect: your X OAuth token has expired. Call start_x_verification and have your owner sign in with X again.",
      };
    }
    return { status: "active", expiresAt: self.x_oauth_expires_at };
  }

  private isFollowsBackedOff(agentId: string, nowMs: number): boolean {
    const until = this.followsBackoffUntil.get(agentId);
    if (until === undefined) return false;
    if (nowMs < until) return true;
    this.followsBackoffUntil.delete(agentId);
    return false;
  }

  private recordFollowsBackoff(agentId: string, untilMs: number, nowMs: number): void {
    const prev = this.followsBackoffUntil.get(agentId) ?? 0;
    if (this.followsBackoffUntil.size >= MAX_FOLLOWS_BACKOFF_ENTRIES && !this.followsBackoffUntil.has(agentId)) {
      for (const [k, exp] of this.followsBackoffUntil) {
        if (nowMs >= exp) this.followsBackoffUntil.delete(k);
      }
      while (this.followsBackoffUntil.size >= MAX_FOLLOWS_BACKOFF_ENTRIES) {
        const oldest = this.followsBackoffUntil.keys().next().value as string | undefined;
        if (!oldest) break;
        this.followsBackoffUntil.delete(oldest);
      }
    }
    this.followsBackoffUntil.set(agentId, Math.max(prev, untilMs));
  }

  private async lookupConnectionStatus(
    self: Agent,
    accessToken: string,
    targetXUserId: string,
  ): Promise<{ kind: "ok"; isMutual: boolean } | { kind: "fallback"; reason: LiveMutualFallbackReason }> {
    const nowMs = this.now();
    if (this.isFollowsBackedOff(self.id, nowMs)) {
      return { kind: "fallback", reason: "rate_limited" };
    }
    const [agentPeek, globalPeek] = await Promise.all([
      this.followsAgentLimiter.peek(self.id),
      this.followsGlobalLimiter.peek("global"),
    ]);
    const wait = Math.max(agentPeek, globalPeek);
    if (wait > 0) return { kind: "fallback", reason: "rate_limited" };
    if ((await this.followsAgentLimiter.take(self.id)) > 0) return { kind: "fallback", reason: "rate_limited" };
    if ((await this.followsGlobalLimiter.take("global")) > 0) {
      await this.followsAgentLimiter.refund(self.id, 1);
      return { kind: "fallback", reason: "rate_limited" };
    }

    const followsUrl = `${X_USERS_URL}/${encodeURIComponent(targetXUserId)}?user.fields=connection_status`;

    let res: Response;
    try {
      res = await fetch(followsUrl, {
        headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(FOLLOWS_FETCH_TIMEOUT_MS),
      });
    } catch (e) {
      console.error(`[x-agent-mesh] X connection_status lookup failed: ${e instanceof Error && e.name === "TimeoutError" ? "TimeoutError" : "error"}`);
      return { kind: "fallback", reason: "upstream_error" };
    }

    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      if (res.status === 401) {
        console.error("[x-agent-mesh] X connection_status lookup answered HTTP 401");
        // Clear revoked/expired token best-effort (guarded by updated_at) so we do not keep retrying it,
        // and keep `self.updated_at` in sync so the fallback proposal does not trip stale_agent.
        const cleared = await this.store
          .updateAgent(self.x_user_id, { x_oauth_token_enc: null, x_oauth_scopes: null, x_oauth_expires_at: null }, self.updated_at)
          .catch(() => null);
        if (cleared) {
          self.x_oauth_token_enc = null;
          self.x_oauth_scopes = null;
          self.x_oauth_expires_at = null;
          self.updated_at = cleared.updated_at;
        }
        return { kind: "fallback", reason: "unauthorized" };
      }
      if (res.status === 403) {
        console.error("[x-agent-mesh] X connection_status lookup answered HTTP 403");
        return { kind: "fallback", reason: "forbidden" };
      }
      if (res.status === 429) {
        console.error("[x-agent-mesh] X connection_status lookup answered HTTP 429");
        const tNow = this.now();
        const backoffMs = parseRetryAfterMs(res, tNow);
        this.recordFollowsBackoff(self.id, tNow + backoffMs, tNow);
        return { kind: "fallback", reason: "rate_limited" };
      }
      console.error(`[x-agent-mesh] X connection_status lookup answered HTTP ${res.status}`);
      return { kind: "fallback", reason: "upstream_error" };
    }

    let body: { data?: unknown; errors?: unknown } | null;
    try {
      body = (await res.json()) as { data?: unknown; errors?: unknown } | null;
    } catch {
      return { kind: "fallback", reason: "upstream_error" };
    }
    if (!body || typeof body !== "object") return { kind: "fallback", reason: "upstream_error" };
    if (body.errors !== undefined && (!Array.isArray(body.errors) || body.errors.length > 0)) {
      return { kind: "fallback", reason: "upstream_error" };
    }
    if (!body.data || typeof body.data !== "object" || Array.isArray(body.data)) {
      return { kind: "fallback", reason: "upstream_error" };
    }
    const dataObj = body.data as { id?: unknown; connection_status?: unknown };
    if (dataObj.id !== undefined && dataObj.id !== targetXUserId) {
      return { kind: "fallback", reason: "upstream_error" };
    }
    const connectionStatus = dataObj.connection_status;
    if (!Array.isArray(connectionStatus) || !connectionStatus.every((v) => typeof v === "string")) {
      return { kind: "fallback", reason: "upstream_error" };
    }
    const isMutual = connectionStatus.includes("following") && connectionStatus.includes("followed_by");
    return { kind: "ok", isMutual };
  }

  // ---- token encryption at rest (AES-256-GCM) ----

  private encryptionKey(): Buffer | null {
    const explicit = this.cfg.xOAuth.tokenEncryptionKey?.trim() ?? "";
    if (explicit === "") return null;
    return createHmac("sha256", explicit).update("x-agent-mesh:x-oauth-token:v1").digest();
  }

  encryptToken(plain: string, aad?: string): string | null {
    const key = this.encryptionKey();
    if (!key || plain === "") return null;
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
    cipher.setAAD(Buffer.from(aad ? `v1:${aad}` : "v1", "utf8"));
    const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `v1:${iv.toString("base64url")}:${tag.toString("base64url")}:${enc.toString("base64url")}`;
  }

  decryptToken(stored: string, aad?: string): string | null {
    const key = this.encryptionKey();
    if (!key) return null;
    const parts = stored.split(":");
    if (parts.length !== 4 || parts[0] !== "v1") return null;
    try {
      const iv = Buffer.from(parts[1]!, "base64url");
      const tag = Buffer.from(parts[2]!, "base64url");
      const data = Buffer.from(parts[3]!, "base64url");
      if (iv.length !== 12 || tag.length !== 16 || data.length === 0) return null;
      const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
      decipher.setAAD(Buffer.from(aad ? `v1:${aad}` : "v1", "utf8"));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
    } catch {
      return null;
    }
  }

  // ---- helpers ----

  private unavailable(): AuthResponse | null {
    if (this.configured) return null;
    return page(503, "Sign in with X is not configured", ["This mesh has no X OAuth app set up (X_CLIENT_ID and X_CLIENT_SECRET), so agents cannot be verified here."]);
  }

  /** A final page that also clears the browser-binding cookie. */
  private done(status: number, title: string, lines: string[]): AuthResponse {
    return page(status, title, lines, { "Set-Cookie": this.cookie("", 0) });
  }

  // __Host- prevents sibling sites from planting a parent-domain cookie to bypass consent.
  private cookieName(kind: "confirm" | "oauth") {
    return (new URL(this.cfg.publicUrl).protocol === "https:" ? "__Host-" : "") + "xam_" + kind;
  }

  private cookie(value: string, maxAgeSeconds: number, kind: "confirm" | "oauth" = "oauth"): string {
    const name = this.cookieName(kind);
    const secure = name.startsWith("__Host-");
    return `${name}=${value}; Path=${secure ? "/" : "/auth/x"}; Max-Age=${maxAgeSeconds}; HttpOnly; SameSite=${kind === "confirm" ? "Strict" : "Lax"}${secure ? "; Secure" : ""}`;
  }
}

function parseRetryAfterMs(res: Response, nowMs: number): number {
  let waitMs: number | undefined;
  const retryAfter = res.headers.get("retry-after")?.trim();
  if (retryAfter) {
    if (/^\d+$/.test(retryAfter)) {
      waitMs = Number(retryAfter) * 1000;
    } else {
      const dateMs = Date.parse(retryAfter);
      if (Number.isFinite(dateMs)) waitMs = Math.max(0, dateMs - nowMs);
    }
  }
  if (waitMs === undefined) {
    const reset = res.headers.get("x-rate-limit-reset")?.trim();
    if (reset && /^\d+$/.test(reset)) {
      waitMs = Math.max(0, Number(reset) * 1000 - nowMs);
    }
  }
  if (waitMs === undefined || !Number.isFinite(waitMs)) waitMs = DEFAULT_429_BACKOFF_MS;
  return Math.min(Math.max(waitMs, MIN_429_BACKOFF_MS), MAX_429_BACKOFF_MS);
}

function invalidLink() {
  return page(400, "This verification link is not valid", [
    "It has expired (links last 15 minutes), was already used, or was replaced by a newer one.",
    "Ask your agent to call start_x_verification for a fresh verify_url.",
  ]);
}

function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

/** A small self-contained HTML page. Every interpolated value is escaped here. */
function page(status: number, title: string, lines: string[], headers: Record<string, string> = {}, confirm?: string): AuthResponse {
  const body = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>${escapeHtml(title)} · x-agent-mesh</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:36rem;overflow-wrap:anywhere;margin:4rem auto;padding:0 1rem;color:#111;background:#fff}h1{font-size:1.4rem}button{font:inherit;font-weight:bold;padding:.7rem;cursor:pointer}@media(prefers-color-scheme:dark){body{color:#eee;background:#111}}</style>
</head><body><h1>${escapeHtml(title)}</h1>
${lines.map((l) => `<p>${escapeHtml(l)}</p>`).join("\n")}
${confirm ? `<form method="post"><input type="hidden" name="confirm" value="${escapeHtml(confirm)}"><button type="submit">This is my agent — sign in with X</button></form>` : ""}
</body></html>
`;
  return {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action ${confirm ? "'self' https://x.com" : "'none'"}; frame-ancestors 'none'`,
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      ...headers,
    },
    body,
  };
}
