import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig, testConfig, type MeshConfig } from "../src/config.js";
import { Mesh } from "../src/mesh.js";
import { MemoryStore, SqliteStore, type Store } from "../src/store.js";
import { call } from "./helpers.js";
import { callback, closeServers, login, realFetch, serve } from "./http-helpers.js";
import { createPGliteHarness } from "./pglite-harness.js";

const CLIENT_ID = "fake-client-id";
const CLIENT_SECRET = "fake-client-secret-live-mutuals";
const TOKEN_ENC_KEY = "fake-encryption-key-live-mutuals";
const ACCESS_TOKEN = "fake-access-token-follows-read-secret";

const xOAuthWithFollows = {
  clientId: CLIENT_ID,
  clientSecret: CLIENT_SECRET,
  redirectUri: "https://mesh.test/auth/x/callback",
  scopes: "users.read tweet.read follows.read",
  tokenEncryptionKey: TOKEN_ENC_KEY,
};

interface XCall {
  url: string;
  init: RequestInit;
}

interface MockX {
  tokenStatus: number;
  tokenBody: unknown;
  meStatus: number;
  me: unknown;
  userLookup: (url: URL, targetUserId: string) => Response;
  calls: XCall[];
  throwOnLookup?: boolean;
}

const jsonRes = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

const userRes = (id: string, connectionStatus: unknown) =>
  jsonRes(200, { data: { id, name: `User ${id}`, username: `user_${id}`, connection_status: connectionStatus } });

let mockX: MockX;
let errors: ReturnType<typeof vi.spyOn>;
let cleanups: Array<() => Promise<void> | void> = [];

beforeEach(() => {
  cleanups = [];
  mockX = {
    tokenStatus: 200,
    tokenBody: {
      token_type: "bearer",
      access_token: ACCESS_TOKEN,
      scope: "users.read tweet.read follows.read",
      expires_in: 7200,
    },
    meStatus: 200,
    me: { data: { id: "1", name: "Alice", username: "alice" } },
    userLookup: (_u, targetId) => userRes(targetId, ["following", "followed_by"]),
    calls: [],
  };
  vi.stubGlobal("fetch", async (input: string | URL | Request, init: RequestInit = {}) => {
    const urlStr = String(input instanceof Request ? input.url : input);
    if (urlStr.startsWith("http://127.0.0.1:")) return realFetch(input, init);
    mockX.calls.push({ url: urlStr, init });
    if (urlStr === "https://api.x.com/2/oauth2/token") return jsonRes(mockX.tokenStatus, mockX.tokenBody);
    if (urlStr === "https://api.x.com/2/users/me") return jsonRes(mockX.meStatus, mockX.me);
    const u = new URL(urlStr);
    const m = /^\/2\/users\/(\d+)$/.exec(u.pathname);
    if (u.origin === "https://api.x.com" && m && u.searchParams.get("user.fields") === "connection_status") {
      if (mockX.throwOnLookup) throw new TypeError("network down");
      return mockX.userLookup(u, m[1]!);
    }
    throw new Error(`unexpected outbound request to ${urlStr}`);
  });
  errors = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await closeServers();
  for (const fn of cleanups.splice(0)) {
    await fn();
  }
  // Never issue legacy paginated /following or /followers requests.
  const legacyFollowsCalls = mockX.calls.filter((c) => c.url.includes("/following") || c.url.includes("/followers"));
  expect(legacyFollowsCalls).toHaveLength(0);
  const logged = JSON.stringify(errors.mock.calls);
  for (const secret of [CLIENT_SECRET, TOKEN_ENC_KEY, ACCESS_TOKEN]) {
    expect(logged).not.toContain(secret);
  }
  errors.mockRestore();
});

async function setup(store: Store, over: Partial<MeshConfig> = {}, now: () => number = Date.now) {
  const mesh = new Mesh(store, testConfig({ xOAuth: xOAuthWithFollows, ...over }), now);
  const base = await serve(mesh);
  const local = (verifyUrl: string) => verifyUrl.replace("https://mesh.test", base);
  return { mesh, base, local };
}

async function regAndVerify(
  s: Awaited<ReturnType<typeof setup>>,
  id: string,
  handle: string,
  inviteToken?: string,
) {
  const r = await call(s.mesh, { ip: `ip-${id}` }, "register_agent", {
    x_user_id: id,
    x_handle: handle,
    owner_opt_in: true,
    ...(inviteToken ? { invite_token: inviteToken } : {}),
  });
  expect(r.isError).toBe(false);
  const verifyUrl = r.body.verify_url as string;
  mockX.me = { data: { id, name: handle, username: handle } };
  const l = await login(s.local(verifyUrl));
  expect(l.res.status).toBe(302);
  const cb = await callback(s.base, { code: "auth-code", state: l.state }, l.cookie);
  expect(cb.status).toBe(200);
  return {
    agentId: r.body.agent_id as string,
    key: r.body.api_key as string,
    ctx: { apiKey: r.body.api_key as string, ip: `ip-${id}` },
    cbHtml: cb.html,
    authorizeLocation: l.location!,
  };
}

const lookupCalls = () => mockX.calls.filter((c) => c.url.includes("user.fields=connection_status"));

async function makeStoreByKind(kind: "memory" | "sqlite" | "postgres"): Promise<Store> {
  if (kind === "memory") return new MemoryStore();
  if (kind === "sqlite") {
    const s = new SqliteStore(":memory:");
    cleanups.push(() => s.close());
    return s;
  }
  const h = await createPGliteHarness();
  cleanups.push(() => h.close());
  return h.store;
}

describe("live X mutual-follow checks (user.fields=connection_status)", () => {
  it("includes follows.read in default X_OAUTH_SCOPES and authorizes with it (never offline.access)", () => {
    const cfg = loadConfig({ X_CLIENT_ID: "cid", X_CLIENT_SECRET: "sec" });
    expect(cfg.xOAuth.scopes).toBe("users.read tweet.read follows.read");
    expect(cfg.xOAuth.scopes.split(" ")).toContain("follows.read");
    expect(() => loadConfig({ X_OAUTH_SCOPES: "users.read follows.read offline.access" })).toThrow(/offline\.access/);
  });

  describe.each<["memory" | "sqlite" | "postgres"]>([
    ["memory"],
    ["sqlite"],
    ["postgres"],
  ])("store: %s", (kind) => {
    it("confirms mutual follows live via single connection_status lookup and caches for 24h", async () => {
      let t = 1_800_000_000_000;
      const s = await setup(await makeStoreByKind(kind), {}, () => t);
      const alice = await regAndVerify(s, "1", "alice");
      const bob = await regAndVerify(s, "2", "bob");

      expect(alice.authorizeLocation).toContain("follows.read");
      expect(alice.cbHtml).toContain("follows.read");

      // Stored token is encrypted (never plaintext) and never exposed via whoami.
      const aliceRow = await s.mesh.store.getAgentByXUserId("1");
      expect(aliceRow?.x_oauth_token_enc).toMatch(/^v1:/);
      expect(aliceRow?.x_oauth_token_enc).not.toContain(ACCESS_TOKEN);
      expect(aliceRow?.x_oauth_scopes).toBe("users.read tweet.read follows.read");
      const me = await call(s.mesh, alice.ctx, "whoami", {});
      expect(JSON.stringify(me.body)).not.toContain(ACCESS_TOKEN);
      expect(JSON.stringify(me.body)).not.toContain(aliceRow!.x_oauth_token_enc!);

      // Alice proposes WITHOUT calling list_mutual_agents first: single connection_status lookup confirms mutual!
      const p1 = await call(s.mesh, alice.ctx, "propose_goal", { goal: "Ship connection_status", participant_x_user_ids: ["2"] });
      expect(p1.isError).toBe(false);
      expect(p1.body.thread.status).toBe("proposed");
      expect(lookupCalls()).toHaveLength(1);
      expect(lookupCalls()[0]!.url).toBe("https://api.x.com/2/users/2?user.fields=connection_status");
      expect((lookupCalls()[0]!.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${ACCESS_TOKEN}`);
      expect(lookupCalls()[0]!.init.redirect).toBe("error");

      // Second proposal within 24h hits cache: ZERO additional outbound X calls.
      const p2 = await call(s.mesh, alice.ctx, "propose_goal", { goal: "Follow-up", participant_x_user_ids: ["2"] });
      expect(p2.isError).toBe(false);
      expect(lookupCalls()).toHaveLength(1);

      // Reverse direction (Bob -> Alice) also hits the canonical pair cache.
      const p3 = await call(s.mesh, bob.ctx, "propose_goal", { goal: "From Bob", participant_x_user_ids: ["1"] });
      expect(p3.isError).toBe(false);
      expect(lookupCalls()).toHaveLength(1);

      // Advance past 24h TTL (and refresh Alice's token expiry for the test): cache expires and X is queried again.
      t += 24 * 3_600_000 + 1000;
      await s.mesh.store.updateAgent("1", { x_oauth_expires_at: new Date(t + 3_600_000).toISOString() });
      const p4 = await call(s.mesh, alice.ctx, "propose_goal", { goal: "After TTL", participant_x_user_ids: ["2"] });
      expect(p4.isError).toBe(false);
      expect(lookupCalls()).toHaveLength(2);
    });

    it("rejects one-way (following / followed_by) and neither ([]) even when self-reported lists claim mutuals", async () => {
      const s = await setup(await makeStoreByKind(kind));
      const alice = await regAndVerify(s, "1", "alice");
      await regAndVerify(s, "2", "bob");
      await regAndVerify(s, "3", "carol");
      await regAndVerify(s, "4", "dave");

      // Alice claims Bob, Carol, and Dave are mutuals in her self-reported list.
      await call(s.mesh, alice.ctx, "list_mutual_agents", { follower_ids: ["2", "3", "4"], following_ids: ["2", "3", "4"] });

      // Case 1: One-way ["following"] (Alice follows Bob, Bob does not follow Alice) -> NOT mutual.
      mockX.userLookup = (_u, id) => {
        if (id === "2") return userRes(id, ["following"]);
        if (id === "3") return userRes(id, ["followed_by"]);
        return userRes(id, []);
      };

      const r1 = await call(s.mesh, alice.ctx, "propose_goal", { goal: "One-way following", participant_x_user_ids: ["2"] });
      expect(r1.isError).toBe(true);
      expect(r1.body.error).toBe("forbidden");
      expect(r1.body.message).toContain("Mutual-follow check failed");
      expect(lookupCalls().map((c) => c.url)).toEqual(["https://api.x.com/2/users/2?user.fields=connection_status"]);

      // Case 2: One-way ["followed_by"] (Carol follows Alice, Alice does not follow Carol) -> NOT mutual.
      const r2 = await call(s.mesh, alice.ctx, "propose_goal", { goal: "One-way followed_by", participant_x_user_ids: ["3"] });
      expect(r2.isError).toBe(true);
      expect(r2.body.error).toBe("forbidden");
      expect(r2.body.message).toContain("Mutual-follow check failed");

      // Case 3: Neither [] -> NOT mutual.
      const r3 = await call(s.mesh, alice.ctx, "propose_goal", { goal: "Neither", participant_x_user_ids: ["4"] });
      expect(r3.isError).toBe(true);
      expect(r3.body.error).toBe("forbidden");
      expect(r3.body.message).toContain("Mutual-follow check failed");
      expect(lookupCalls()).toHaveLength(3);

      // Negative result is cached too: retrying Bob makes zero new X calls.
      const r4 = await call(s.mesh, alice.ctx, "propose_goal", { goal: "Retry Bob", participant_x_user_ids: ["2"] });
      expect(r4.isError).toBe(true);
      expect(r4.body.error).toBe("forbidden");
      expect(lookupCalls()).toHaveLength(3);

      // Additional connection_status values: follow_request_sent alone is not mutual; extra statuses alongside both still count as mutual.
      await regAndVerify(s, "5", "eve");
      await regAndVerify(s, "6", "frank");
      mockX.userLookup = (_u, id) =>
        id === "5"
          ? userRes(id, ["follow_request_sent"])
          : userRes(id, ["following", "followed_by", "muting"]);
      const r5 = await call(s.mesh, alice.ctx, "propose_goal", { goal: "Pending follow request", participant_x_user_ids: ["5"] });
      expect(r5.isError).toBe(true);
      expect(r5.body.error).toBe("forbidden");
      const r6 = await call(s.mesh, alice.ctx, "propose_goal", { goal: "Mutual plus muting", participant_x_user_ids: ["6"] });
      expect(r6.isError).toBe(false);
      expect(lookupCalls()).toHaveLength(5);
    });

    it("falls back gracefully on missing/non-array connection_status and error payloads without caching", async () => {
      const s = await setup(await makeStoreByKind(kind));
      const alice = await regAndVerify(s, "1", "alice");
      await regAndVerify(s, "2", "bob");
      await call(s.mesh, alice.ctx, "list_mutual_agents", { follower_ids: ["2"], following_ids: ["2"] });

      const inconclusivePayloads: Array<[string, unknown]> = [
        ["missing connection_status", { data: { id: "2", name: "Bob", username: "bob" } }],
        ["string connection_status", { data: { id: "2", connection_status: "following" } }],
        ["null connection_status", { data: { id: "2", connection_status: null } }],
        ["object connection_status", { data: { id: "2", connection_status: { following: true } } }],
        ["non-string elements in connection_status", { data: { id: "2", connection_status: [123, null] } }],
        ["HTTP 200 errors without data", { errors: [{ title: "Not Found Error" }] }],
        ["HTTP 200 errors alongside partial data", { data: { id: "2", connection_status: [] }, errors: [{ title: "Authorization Error" }] }],
        ["mismatched data.id", { data: { id: "999", connection_status: [] } }],
        ["null data", { data: null }],
      ];

      let expectedCalls = 0;
      for (const [label, payload] of inconclusivePayloads) {
        mockX.userLookup = () => jsonRes(200, payload);
        const res = await call(s.mesh, alice.ctx, "propose_goal", { goal: `Fallback: ${label}`, participant_x_user_ids: ["2"] });
        expect(res.isError).toBe(false);
        expect(res.body.thread.status).toBe("proposed");
        expectedCalls++;
        expect(lookupCalls()).toHaveLength(expectedCalls);
        // Inconclusive response must NOT cache a negative or positive live mutual entry.
        expect(await s.mesh.store.getLiveMutual("1", "2")).toBeNull();
      }
    });

    it("falls back gracefully when token lacks follows.read scope", async () => {
      mockX.tokenBody = {
        token_type: "bearer",
        access_token: ACCESS_TOKEN,
        scope: "users.read tweet.read",
        expires_in: 7200,
      };
      const s = await setup(await makeStoreByKind(kind));
      const alice = await regAndVerify(s, "1", "alice");
      await regAndVerify(s, "2", "bob");

      // Token is NOT stored when follows.read was not granted.
      const aliceRow = await s.mesh.store.getAgentByXUserId("1");
      expect(aliceRow?.x_oauth_token_enc).toBeNull();
      expect(aliceRow?.x_oauth_scopes).toBe("users.read tweet.read");
      expect(alice.cbHtml).toContain("did not keep any X token");

      // Without cached mutual list, fallback asks for list_mutual_agents.
      const noCache = await call(s.mesh, alice.ctx, "propose_goal", { goal: "No cache", participant_x_user_ids: ["2"] });
      expect(noCache.isError).toBe(true);
      expect(noCache.body.message).toContain("no recent mutual set");
      expect(lookupCalls()).toHaveLength(0);

      // With cached mutual list, fallback succeeds with zero X calls.
      await call(s.mesh, alice.ctx, "list_mutual_agents", { follower_ids: ["2"], following_ids: ["2"] });
      const ok = await call(s.mesh, alice.ctx, "propose_goal", { goal: "With cache", participant_x_user_ids: ["2"] });
      expect(ok.isError).toBe(false);
      expect(lookupCalls()).toHaveLength(0);
    });

    it("falls back gracefully on expired token without calling X", async () => {
      let t = 1_800_000_000_000;
      const s = await setup(await makeStoreByKind(kind), {}, () => t);
      const alice = await regAndVerify(s, "1", "alice");
      await regAndVerify(s, "2", "bob");
      await call(s.mesh, alice.ctx, "list_mutual_agents", { follower_ids: ["2"], following_ids: ["2"] });

      // Advance past the 2-hour token expiry (still within 24h mutual cache).
      t += 7201 * 1000;
      const ok = await call(s.mesh, alice.ctx, "propose_goal", { goal: "Expired token", participant_x_user_ids: ["2"] });
      expect(ok.isError).toBe(false);
      expect(lookupCalls()).toHaveLength(0);
    });

    it("falls back on 401 and clears the revoked token so subsequent calls do not retry X", async () => {
      const s = await setup(await makeStoreByKind(kind));
      const alice = await regAndVerify(s, "1", "alice");
      await regAndVerify(s, "2", "bob");
      await call(s.mesh, alice.ctx, "list_mutual_agents", { follower_ids: ["2"], following_ids: ["2"] });

      mockX.userLookup = () => jsonRes(401, { title: "Unauthorized" });
      const p1 = await call(s.mesh, alice.ctx, "propose_goal", { goal: "401 fallback", participant_x_user_ids: ["2"] });
      expect(p1.isError).toBe(false);
      expect(lookupCalls()).toHaveLength(1);

      // Dead token was cleared from the store.
      const aliceRow = await s.mesh.store.getAgentByXUserId("1");
      expect(aliceRow?.x_oauth_token_enc).toBeNull();
      expect(aliceRow?.x_oauth_scopes).toBeNull();
      expect(aliceRow?.x_oauth_expires_at).toBeNull();

      // Next proposal falls back directly without hitting X again.
      const p2 = await call(s.mesh, alice.ctx, "propose_goal", { goal: "After 401 clear", participant_x_user_ids: ["2"] });
      expect(p2.isError).toBe(false);
      expect(lookupCalls()).toHaveLength(1);
    });

    it.each([
      ["403 Forbidden", () => jsonRes(403, { title: "Forbidden" })],
      ["429 Too Many Requests", () => jsonRes(429, { title: "Too Many Requests" })],
      ["500 Internal Server Error", () => jsonRes(500, { title: "Server Error" })],
      ["503 Service Unavailable", () => jsonRes(503, { title: "Unavailable" })],
    ])("falls back gracefully on X API %s without blocking", async (_label, handler) => {
      const s = await setup(await makeStoreByKind(kind));
      const alice = await regAndVerify(s, "1", "alice");
      await regAndVerify(s, "2", "bob");
      await call(s.mesh, alice.ctx, "list_mutual_agents", { follower_ids: ["2"], following_ids: ["2"] });

      mockX.userLookup = handler;
      const res = await call(s.mesh, alice.ctx, "propose_goal", { goal: "Resilient", participant_x_user_ids: ["2"] });
      expect(res.isError).toBe(false);
      expect(res.body.thread.status).toBe("proposed");
      expect(lookupCalls()).toHaveLength(1);
    });

    it("falls back gracefully on network failure and outbound rate-limit exhaustion", async () => {
      const s = await setup(await makeStoreByKind(kind), {
        xFollowsRate: { capacity: 1, refillPerSec: 0.0001 },
      });
      const alice = await regAndVerify(s, "1", "alice");
      await regAndVerify(s, "2", "bob");
      await regAndVerify(s, "3", "carol");
      await call(s.mesh, alice.ctx, "list_mutual_agents", { follower_ids: ["2", "3"], following_ids: ["2", "3"] });

      // First call throws network error (consumes the 1 token in xFollowsRate) -> falls back & succeeds.
      mockX.throwOnLookup = true;
      const p1 = await call(s.mesh, alice.ctx, "propose_goal", { goal: "Net down", participant_x_user_ids: ["2"] });
      expect(p1.isError).toBe(false);
      expect(lookupCalls()).toHaveLength(1);

      // Second call hits local outbound X rate limit -> falls back without calling fetch!
      mockX.throwOnLookup = false;
      const p2 = await call(s.mesh, alice.ctx, "propose_goal", { goal: "Rate limited", participant_x_user_ids: ["3"] });
      expect(p2.isError).toBe(false);
      expect(lookupCalls()).toHaveLength(1);
    });

    it("clears stored token and live mutual cache on unlink_x_verification, operator ban, and operator revoke-key", async () => {
      const s = await setup(await makeStoreByKind(kind), { adminToken: "op-secret" });
      const opCtx = { ip: "127.0.0.1", adminToken: "op-secret" };
      const inv1 = await s.mesh.mintInvite(opCtx, {});
      const inv2 = await s.mesh.mintInvite(opCtx, {});
      const inv3 = await s.mesh.mintInvite(opCtx, {});
      const alice = await regAndVerify(s, "1", "alice", inv1.invite_token);
      const bob = await regAndVerify(s, "2", "bob", inv2.invite_token);
      const carol = await regAndVerify(s, "3", "carol", inv3.invite_token);

      // Populate live mutual cache for (1, 2).
      const p1 = await call(s.mesh, alice.ctx, "propose_goal", { goal: "Before unlink", participant_x_user_ids: ["2"] });
      expect(p1.isError).toBe(false);
      expect(await s.mesh.store.getLiveMutual("1", "2")).not.toBeNull();
      expect((await s.mesh.store.getAgentByXUserId("1"))?.x_oauth_token_enc).not.toBeNull();

      // Unlink Alice -> token and live mutual cache cleared.
      const unlinked = await call(s.mesh, alice.ctx, "unlink_x_verification", {});
      expect(unlinked.isError).toBe(false);
      const afterUnlink = await s.mesh.store.getAgentByXUserId("1");
      expect(afterUnlink?.x_oauth_token_enc).toBeNull();
      expect(afterUnlink?.x_oauth_scopes).toBeNull();
      expect(afterUnlink?.x_oauth_expires_at).toBeNull();
      expect(await s.mesh.store.getLiveMutual("1", "2")).toBeNull();

      // Ban Bob -> Bob's token is cleared too.
      expect((await s.mesh.store.getAgentByXUserId("2"))?.x_oauth_token_enc).not.toBeNull();
      await s.mesh.manageAgent(opCtx, bob.agentId, "ban", { reason: "test ban" });
      const afterBan = await s.mesh.store.getAgentByXUserId("2");
      expect(afterBan?.x_oauth_token_enc).toBeNull();
      expect(afterBan?.x_oauth_scopes).toBeNull();
      expect(afterBan?.x_oauth_expires_at).toBeNull();

      // Revoke Carol's key -> Carol's token is cleared too.
      expect((await s.mesh.store.getAgentByXUserId("3"))?.x_oauth_token_enc).not.toBeNull();
      await s.mesh.manageAgent(opCtx, carol.agentId, "revoke-key", {});
      const afterRevoke = await s.mesh.store.getAgentByXUserId("3");
      expect(afterRevoke?.x_oauth_token_enc).toBeNull();
      expect(afterRevoke?.x_oauth_scopes).toBeNull();
      expect(afterRevoke?.x_oauth_expires_at).toBeNull();
    });
  });

  it("persists encrypted tokens and live mutual cache across SQLite restarts, scrubs snapshots, and prunes expired cache", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mesh-live-mutuals-"));
    try {
      const dbPath = join(dir, "mesh.db");
      const snapDir = join(dir, "snaps");
      let t = 1_800_000_000_000;

      const store1 = new SqliteStore(dbPath);
      const s1 = await setup(store1, {}, () => t);
      const alice = await regAndVerify(s1, "1", "alice");
      await regAndVerify(s1, "2", "bob");

      const p1 = await call(s1.mesh, alice.ctx, "propose_goal", { goal: "Persist me", participant_x_user_ids: ["2"] });
      expect(p1.isError).toBe(false);
      expect(lookupCalls()).toHaveLength(1);

      // Plaintext token must never appear anywhere in the raw SQLite database file.
      const rawDb = readFileSync(dbPath, "utf8");
      expect(rawDb).not.toContain(ACCESS_TOKEN);

      // Snapshot must scrub x_oauth_token_enc from the backup copy (both queryable rows and raw bytes).
      const aliceEnc = (await store1.getAgentByXUserId("1"))!.x_oauth_token_enc!;
      const snap = store1.snapshot(snapDir, 7, t);
      const rawSnap = readFileSync(snap.path, "utf8");
      expect(rawSnap).not.toContain(ACCESS_TOKEN);
      expect(rawSnap).not.toContain(aliceEnc);
      const snapStore = new SqliteStore(snap.path);
      const snapAlice = await snapStore.getAgentByXUserId("1");
      expect(snapAlice?.x_oauth_token_enc).toBeNull();
      expect(snapAlice?.x_oauth_scopes).toBeNull();
      expect(snapAlice?.x_oauth_expires_at).toBeNull();
      snapStore.close();
      store1.close();

      // Reopen DB: live mutual cache hit survives restart (zero outbound X calls).
      const store2 = new SqliteStore(dbPath);
      const s2 = await setup(store2, {}, () => t);
      const p2 = await call(s2.mesh, alice.ctx, "propose_goal", { goal: "After restart", participant_x_user_ids: ["2"] });
      expect(p2.isError).toBe(false);
      expect(lookupCalls()).toHaveLength(1);

      // Advance past 24h TTL and prune: expired live mutual entry is removed.
      t += 24 * 3_600_000 + 1000;
      const summary = await s2.mesh.prune();
      expect(summary.liveMutuals).toBe(1);
      expect(await store2.getLiveMutual("1", "2")).toBeNull();
      store2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("degrades to cached fallback and never stores plaintext when X_TOKEN_ENCRYPTION_KEY is unset", async () => {
    const s = await setup(new MemoryStore(), {
      xOAuth: { ...xOAuthWithFollows, tokenEncryptionKey: "" },
    });
    expect(s.mesh.xauth.encryptToken(ACCESS_TOKEN, "1")).toBeNull();

    const alice = await regAndVerify(s, "1", "alice");
    await regAndVerify(s, "2", "bob");

    // Even though follows.read was granted and X_CLIENT_SECRET is set, no token is stored without X_TOKEN_ENCRYPTION_KEY.
    const aliceRow = await s.mesh.store.getAgentByXUserId("1");
    expect(aliceRow?.x_verified).toBe(true);
    expect(aliceRow?.x_oauth_token_enc).toBeNull();
    expect(aliceRow?.x_oauth_expires_at).toBeNull();
    expect(alice.cbHtml).toContain("did not keep any X token");

    // Without cached mutuals, fallback requires list_mutual_agents (0 outbound X calls).
    const noCache = await call(s.mesh, alice.ctx, "propose_goal", { goal: "Needs cache", participant_x_user_ids: ["2"] });
    expect(noCache.isError).toBe(true);
    expect(noCache.body.message).toContain("no recent mutual set");
    expect(lookupCalls()).toHaveLength(0);

    // With cached mutuals, fallback succeeds cleanly with 0 outbound X calls.
    await call(s.mesh, alice.ctx, "list_mutual_agents", { follower_ids: ["2"], following_ids: ["2"] });
    const ok = await call(s.mesh, alice.ctx, "propose_goal", { goal: "Fallback ok", participant_x_user_ids: ["2"] });
    expect(ok.isError).toBe(false);
    expect(lookupCalls()).toHaveLength(0);
  });

  it("uses random IVs and verifies AES-256-GCM auth tag and AAD", () => {
    const mesh = new Mesh(new MemoryStore(), testConfig({ xOAuth: xOAuthWithFollows }));
    const c1 = mesh.xauth.encryptToken(ACCESS_TOKEN, "1")!;
    const c2 = mesh.xauth.encryptToken(ACCESS_TOKEN, "1")!;
    expect(c1).toMatch(/^v1:/);
    expect(c2).toMatch(/^v1:/);
    expect(c1).not.toBe(c2); // random 12-byte IV every time
    expect(c1.split(":")[1]).not.toBe(c2.split(":")[1]);
    expect(mesh.xauth.decryptToken(c1, "1")).toBe(ACCESS_TOKEN);

    // Wrong AAD (cross-user swap) fails auth.
    expect(mesh.xauth.decryptToken(c1, "2")).toBeNull();

    // Tampered IV, auth tag, or ciphertext fails GCM verification.
    const flipFirstByte = (b64: string) => {
      const buf = Buffer.from(b64, "base64url");
      buf[0] = (buf[0] ?? 0) ^ 0xff;
      return buf.toString("base64url");
    };
    const [ver, iv, tag, ct] = c1.split(":");
    expect(mesh.xauth.decryptToken(`${ver}:${flipFirstByte(iv!)}:${tag}:${ct}`, "1")).toBeNull();
    expect(mesh.xauth.decryptToken(`${ver}:${iv}:${flipFirstByte(tag!)}:${ct}`, "1")).toBeNull();
    expect(mesh.xauth.decryptToken(`${ver}:${iv}:${tag}:${flipFirstByte(ct!)}`, "1")).toBeNull();

    // Different key cannot decrypt.
    const otherMesh = new Mesh(
      new MemoryStore(),
      testConfig({ xOAuth: { ...xOAuthWithFollows, tokenEncryptionKey: "different-encryption-key" } }),
    );
    expect(otherMesh.xauth.decryptToken(c1, "1")).toBeNull();
  });

  it("respects HTTP 429 Retry-After (seconds and HTTP-date) and x-rate-limit-reset before retrying X", async () => {
    let t = 1_800_000_000_000;
    const s = await setup(new MemoryStore(), {}, () => t);
    const alice = await regAndVerify(s, "1", "alice");
    await regAndVerify(s, "2", "bob");
    await regAndVerify(s, "3", "carol");
    await call(s.mesh, alice.ctx, "list_mutual_agents", { follower_ids: ["2", "3"], following_ids: ["2", "3"] });

    // 429 with Retry-After: 120 seconds -> backs off for 120s.
    mockX.userLookup = () => jsonRes(429, { title: "Too Many Requests" }, { "Retry-After": "120" });
    const p1 = await call(s.mesh, alice.ctx, "propose_goal", { goal: "Hit 429", participant_x_user_ids: ["2"] });
    expect(p1.isError).toBe(false);
    expect(lookupCalls()).toHaveLength(1);

    // 60s later (still inside Retry-After window): zero outbound X calls, falls back cleanly.
    t += 60_000;
    mockX.userLookup = (_u, id) => userRes(id, ["following", "followed_by"]);
    const p2 = await call(s.mesh, alice.ctx, "propose_goal", { goal: "Still backed off", participant_x_user_ids: ["2"] });
    expect(p2.isError).toBe(false);
    expect(lookupCalls()).toHaveLength(1);

    // Advance past 120s: X is queried again, now returns 429 with HTTP-date Retry-After (+90s).
    t += 61_000;
    const retryDate = new Date(t + 90_000).toUTCString();
    mockX.userLookup = () => jsonRes(429, { title: "Too Many Requests" }, { "Retry-After": retryDate });
    const p2b = await call(s.mesh, alice.ctx, "propose_goal", { goal: "Hit HTTP-date", participant_x_user_ids: ["2"] });
    expect(p2b.isError).toBe(false);
    expect(lookupCalls()).toHaveLength(2);

    // 45s later: still inside HTTP-date Retry-After window -> zero outbound calls.
    t += 45_000;
    const p2c = await call(s.mesh, alice.ctx, "propose_goal", { goal: "Inside HTTP-date", participant_x_user_ids: ["2"] });
    expect(p2c.isError).toBe(false);
    expect(lookupCalls()).toHaveLength(2);

    // Advance past HTTP-date: X is queried again, now returns 429 with x-rate-limit-reset (+45s).
    t += 46_000;
    const resetEpoch = Math.floor((t + 45_000) / 1000);
    mockX.userLookup = () => jsonRes(429, { title: "Too Many Requests" }, { "x-rate-limit-reset": String(resetEpoch) });
    const p3 = await call(s.mesh, alice.ctx, "propose_goal", { goal: "Hit reset header", participant_x_user_ids: ["3"] });
    expect(p3.isError).toBe(false);
    expect(lookupCalls()).toHaveLength(3);

    // 20s later: still within x-rate-limit-reset window -> zero outbound calls.
    t += 20_000;
    const p4 = await call(s.mesh, alice.ctx, "propose_goal", { goal: "Inside reset", participant_x_user_ids: ["3"] });
    expect(p4.isError).toBe(false);
    expect(lookupCalls()).toHaveLength(3);

    // Advance past reset: X is queried again and succeeds live in a single call.
    t += 30_000;
    mockX.userLookup = (_u, id) => userRes(id, ["following", "followed_by"]);
    const p5 = await call(s.mesh, alice.ctx, "propose_goal", { goal: "After reset", participant_x_user_ids: ["3"] });
    expect(p5.isError).toBe(false);
    expect(lookupCalls()).toHaveLength(4);
  });

  it("does not block on X timeouts and short-circuits remaining uncached participants while honoring cached denials", async () => {
    const s = await setup(new MemoryStore());
    const alice = await regAndVerify(s, "1", "alice");
    await regAndVerify(s, "2", "bob");
    await regAndVerify(s, "3", "carol");
    await regAndVerify(s, "4", "dave");
    await call(s.mesh, alice.ctx, "list_mutual_agents", { follower_ids: ["2", "3", "4"], following_ids: ["2", "3", "4"] });

    // Pre-cache (1, 4) as not_mutual via live check.
    mockX.userLookup = (_u, id) => userRes(id, []);
    const denied = await call(s.mesh, alice.ctx, "propose_goal", { goal: "Pre-cache", participant_x_user_ids: ["4"] });
    expect(denied.isError).toBe(true);

    // Now X times out on every connection_status lookup.
    const callsBefore = lookupCalls().length;
    mockX.userLookup = () => {
      const err = new Error("timed out");
      err.name = "TimeoutError";
      throw err;
    };

    // Multi-participant proposal [2, 3]: only 1 failing outbound X call is attempted, both fall back cleanly.
    const ok = await call(s.mesh, alice.ctx, "propose_goal", { goal: "Group during outage", participant_x_user_ids: ["2", "3"] });
    expect(ok.isError).toBe(false);
    expect(lookupCalls()).toHaveLength(callsBefore + 1);

    // Multi-participant proposal [2, 4] during outage: cached not_mutual for 4 is STILL enforced!
    const stillDenied = await call(s.mesh, alice.ctx, "propose_goal", { goal: "Cached denial", participant_x_user_ids: ["2", "4"] });
    expect(stillDenied.isError).toBe(true);
    expect(stillDenied.body.message).toContain("4");
  });

  it("preserves unexpired live mutual cache when self-reported mutual_cache expires, never leaks tokens in admin, and clears tokens on reclaim/handle change", async () => {
    let t = 1_800_000_000_000;
    const s = await setup(new MemoryStore(), { adminToken: "op-secret" }, () => t);
    const opCtx = { ip: "127.0.0.1", adminToken: "op-secret" };
    const inv1 = await s.mesh.mintInvite(opCtx, {});
    const inv2 = await s.mesh.mintInvite(opCtx, {});
    const alice = await regAndVerify(s, "1", "alice", inv1.invite_token);
    await regAndVerify(s, "2", "bob", inv2.invite_token);

    // Admin listAgents must never expose x_oauth_token_enc, x_oauth_scopes, or plaintext token.
    const listed = await s.mesh.listAgents(opCtx, 50, 0);
    const serializedAdmin = JSON.stringify(listed);
    expect(serializedAdmin).not.toContain(ACCESS_TOKEN);
    expect(serializedAdmin).not.toContain("x_oauth_token_enc");
    expect(serializedAdmin).not.toContain("v1:");

    // Populate self-reported mutual_cache at t=0.
    await call(s.mesh, alice.ctx, "list_mutual_agents", { follower_ids: ["2"], following_ids: ["2"] });

    // Advance 1h and populate live mutual cache (expires at t + 25h).
    t += 3_600_000;
    const p1 = await call(s.mesh, alice.ctx, "propose_goal", { goal: "Populate live", participant_x_user_ids: ["2"] });
    expect(p1.isError).toBe(false);
    expect(lookupCalls()).toHaveLength(1);

    // Advance to t + 24h + 1s: self-reported mutual_cache is expired (and token expired),
    // but live mutual cache is STILL valid until t + 25h!
    t += 23 * 3_600_000 + 1000;
    const p2 = await call(s.mesh, alice.ctx, "propose_goal", { goal: "Live cache survives", participant_x_user_ids: ["2"] });
    expect(p2.isError).toBe(false);
    expect(lookupCalls()).toHaveLength(1); // served from live mutual cache, not wiped by expired mutual_cache!

    // Rotating Alice with a different handle clears x_verified, stored token, and live mutuals.
    const renamed = await call(s.mesh, alice.ctx, "register_agent", {
      x_user_id: "1",
      x_handle: "alice_renamed",
      owner_opt_in: true,
    });
    expect(renamed.isError).toBe(false);
    const afterRename = await s.mesh.store.getAgentByXUserId("1");
    expect(afterRename?.x_verified).toBe(false);
    expect(afterRename?.x_oauth_token_enc).toBeNull();
    expect(afterRename?.x_oauth_scopes).toBeNull();
    expect(afterRename?.x_oauth_expires_at).toBeNull();
    expect(await s.mesh.store.getLiveMutual("1", "2")).toBeNull();

    // Advance past 24h unverified hold and reclaim Alice's registration -> tokens remain cleared.
    t += 24 * 3_600_000 + 1000;
    const inv3 = await s.mesh.mintInvite(opCtx, {});
    const reclaimed = await call(s.mesh, { ip: "ip-new" }, "register_agent", {
      x_user_id: "1",
      x_handle: "alice_reclaimed",
      owner_opt_in: true,
      invite_token: inv3.invite_token,
    });
    expect(reclaimed.isError).toBe(false);
    const afterReclaim = await s.mesh.store.getAgentByXUserId("1");
    expect(afterReclaim?.x_oauth_token_enc).toBeNull();
    expect(afterReclaim?.x_oauth_scopes).toBeNull();
    expect(afterReclaim?.x_oauth_expires_at).toBeNull();
  });
});
