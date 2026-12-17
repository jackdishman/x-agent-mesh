import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig, testConfig, type MeshConfig } from "../src/config.js";
import { Mesh } from "../src/mesh.js";
import { MemoryStore, SqliteStore, type Store } from "../src/store.js";
import { call } from "./helpers.js";
import { callback, closeServers, login, realFetch, serve } from "./http-helpers.js";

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
  following: (url: URL) => Response;
  followers: (url: URL) => Response;
  calls: XCall[];
  throwOnFollows?: boolean;
}

const jsonRes = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

let mockX: MockX;
let errors: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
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
    following: () => jsonRes(200, { data: [{ id: "2" }], meta: { result_count: 1 } }),
    followers: () => jsonRes(200, { data: [{ id: "2" }], meta: { result_count: 1 } }),
    calls: [],
  };
  vi.stubGlobal("fetch", async (input: string | URL | Request, init: RequestInit = {}) => {
    const urlStr = String(input instanceof Request ? input.url : input);
    if (urlStr.startsWith("http://127.0.0.1:")) return realFetch(input, init);
    mockX.calls.push({ url: urlStr, init });
    if (urlStr === "https://api.x.com/2/oauth2/token") return jsonRes(mockX.tokenStatus, mockX.tokenBody);
    if (urlStr === "https://api.x.com/2/users/me") return jsonRes(mockX.meStatus, mockX.me);
    const u = new URL(urlStr);
    if (u.origin === "https://api.x.com" && /^\/2\/users\/\d+\/following$/.test(u.pathname)) {
      if (mockX.throwOnFollows) throw new TypeError("network down");
      return mockX.following(u);
    }
    if (u.origin === "https://api.x.com" && /^\/2\/users\/\d+\/followers$/.test(u.pathname)) {
      if (mockX.throwOnFollows) throw new TypeError("network down");
      return mockX.followers(u);
    }
    throw new Error(`unexpected outbound request to ${urlStr}`);
  });
  errors = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await closeServers();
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

const followsCalls = () => mockX.calls.filter((c) => c.url.includes("/following") || c.url.includes("/followers"));

describe("live X mutual-follow checks (follows.read)", () => {
  it("includes follows.read in default X_OAUTH_SCOPES and authorizes with it (never offline.access)", () => {
    const cfg = loadConfig({ X_CLIENT_ID: "cid", X_CLIENT_SECRET: "sec" });
    expect(cfg.xOAuth.scopes).toBe("users.read tweet.read follows.read");
    expect(cfg.xOAuth.scopes.split(" ")).toContain("follows.read");
    expect(() => loadConfig({ X_OAUTH_SCOPES: "users.read follows.read offline.access" })).toThrow(/offline\.access/);
  });

  describe.each<[string, () => Store]>([
    ["memory", () => new MemoryStore()],
    ["sqlite", () => new SqliteStore(":memory:")],
  ])("store: %s", (_name, makeStore) => {
    it("confirms mutual follows live via X API v2 (including pagination) and caches for 24h", async () => {
      let t = 1_800_000_000_000;
      const s = await setup(makeStore(), {}, () => t);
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

      // Paginated following + followers lookup: page 1 has next_token, page 2 has Bob ("2").
      mockX.following = (u) =>
        u.searchParams.get("pagination_token") === "p2"
          ? jsonRes(200, { data: [{ id: "2" }], meta: { result_count: 1 } })
          : jsonRes(200, { data: [{ id: "99" }], meta: { result_count: 1, next_token: "p2" } });
      mockX.followers = () => jsonRes(200, { data: [{ id: "2" }], meta: { result_count: 1 } });

      // Alice proposes WITHOUT calling list_mutual_agents first: live check confirms mutual!
      const p1 = await call(s.mesh, alice.ctx, "propose_goal", { goal: "Ship PR B", participant_x_user_ids: ["2"] });
      expect(p1.isError).toBe(false);
      expect(p1.body.thread.status).toBe("proposed");
      expect(followsCalls()).toHaveLength(3); // 2 pages following + 1 page followers

      // Second proposal within 24h hits cache: ZERO additional outbound X calls.
      const beforeCount = followsCalls().length;
      const p2 = await call(s.mesh, alice.ctx, "propose_goal", { goal: "Follow-up", participant_x_user_ids: ["2"] });
      expect(p2.isError).toBe(false);
      expect(followsCalls()).toHaveLength(beforeCount);

      // Reverse direction (Bob -> Alice) also hits the canonical pair cache.
      const p3 = await call(s.mesh, bob.ctx, "propose_goal", { goal: "From Bob", participant_x_user_ids: ["1"] });
      expect(p3.isError).toBe(false);
      expect(followsCalls()).toHaveLength(beforeCount);

      // Advance past 24h TTL (and refresh Alice's token expiry for the test): cache expires and X is queried again.
      t += 24 * 3_600_000 + 1000;
      await s.mesh.store.updateAgent("1", { x_oauth_expires_at: new Date(t + 3_600_000).toISOString() });
      mockX.following = () => jsonRes(200, { data: [{ id: "2" }], meta: { result_count: 1 } });
      const p4 = await call(s.mesh, alice.ctx, "propose_goal", { goal: "After TTL", participant_x_user_ids: ["2"] });
      expect(p4.isError).toBe(false);
      expect(followsCalls().length).toBe(beforeCount + 2);
    });

    it("rejects non-mutuals live even when self-reported mutual lists claim they are mutuals", async () => {
      const s = await setup(makeStore());
      const alice = await regAndVerify(s, "1", "alice");
      await regAndVerify(s, "2", "bob");
      await regAndVerify(s, "3", "carol");

      // Alice claims both Bob and Carol are mutuals in her self-reported list.
      await call(s.mesh, alice.ctx, "list_mutual_agents", { follower_ids: ["2", "3"], following_ids: ["2", "3"] });

      // Case 1: Alice does NOT follow Bob -> short-circuits without calling /followers.
      mockX.following = () => jsonRes(200, { data: [{ id: "3" }], meta: { result_count: 1 } });
      mockX.followers = () => jsonRes(200, { data: [{ id: "2" }], meta: { result_count: 1 } });

      const r1 = await call(s.mesh, alice.ctx, "propose_goal", { goal: "Blocked 1", participant_x_user_ids: ["2"] });
      expect(r1.isError).toBe(true);
      expect(r1.body.error).toBe("forbidden");
      expect(r1.body.message).toContain("Mutual-follow check failed");
      expect(followsCalls().map((c) => new URL(c.url).pathname)).toEqual(["/2/users/1/following"]);

      // Case 2: Alice follows Carol ("3"), but Carol does NOT follow Alice -> calls /following then /followers and rejects.
      const r2 = await call(s.mesh, alice.ctx, "propose_goal", { goal: "Blocked 2", participant_x_user_ids: ["3"] });
      expect(r2.isError).toBe(true);
      expect(r2.body.error).toBe("forbidden");
      expect(r2.body.message).toContain("Mutual-follow check failed");
      expect(followsCalls().map((c) => new URL(c.url).pathname)).toEqual([
        "/2/users/1/following",
        "/2/users/1/following",
        "/2/users/1/followers",
      ]);

      // Negative result is cached too: retrying Bob makes zero new X calls.
      const countBefore = followsCalls().length;
      const r3 = await call(s.mesh, alice.ctx, "propose_goal", { goal: "Retry Bob", participant_x_user_ids: ["2"] });
      expect(r3.isError).toBe(true);
      expect(r3.body.error).toBe("forbidden");
      expect(followsCalls()).toHaveLength(countBefore);
    });

    it("falls back gracefully when token lacks follows.read scope", async () => {
      mockX.tokenBody = {
        token_type: "bearer",
        access_token: ACCESS_TOKEN,
        scope: "users.read tweet.read",
        expires_in: 7200,
      };
      const s = await setup(makeStore());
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
      expect(followsCalls()).toHaveLength(0);

      // With cached mutual list, fallback succeeds with zero X calls.
      await call(s.mesh, alice.ctx, "list_mutual_agents", { follower_ids: ["2"], following_ids: ["2"] });
      const ok = await call(s.mesh, alice.ctx, "propose_goal", { goal: "With cache", participant_x_user_ids: ["2"] });
      expect(ok.isError).toBe(false);
      expect(followsCalls()).toHaveLength(0);
    });

    it("falls back gracefully on expired token without calling X", async () => {
      let t = 1_800_000_000_000;
      const s = await setup(makeStore(), {}, () => t);
      const alice = await regAndVerify(s, "1", "alice");
      await regAndVerify(s, "2", "bob");
      await call(s.mesh, alice.ctx, "list_mutual_agents", { follower_ids: ["2"], following_ids: ["2"] });

      // Advance past the 2-hour token expiry (still within 24h mutual cache).
      t += 7201 * 1000;
      const ok = await call(s.mesh, alice.ctx, "propose_goal", { goal: "Expired token", participant_x_user_ids: ["2"] });
      expect(ok.isError).toBe(false);
      expect(followsCalls()).toHaveLength(0);
    });

    it("falls back on 401 and clears the revoked token so subsequent calls do not retry X", async () => {
      const s = await setup(makeStore());
      const alice = await regAndVerify(s, "1", "alice");
      await regAndVerify(s, "2", "bob");
      await call(s.mesh, alice.ctx, "list_mutual_agents", { follower_ids: ["2"], following_ids: ["2"] });

      mockX.following = () => jsonRes(401, { title: "Unauthorized" });
      const p1 = await call(s.mesh, alice.ctx, "propose_goal", { goal: "401 fallback", participant_x_user_ids: ["2"] });
      expect(p1.isError).toBe(false);
      expect(followsCalls()).toHaveLength(1);

      // Dead token was cleared from the store.
      const aliceRow = await s.mesh.store.getAgentByXUserId("1");
      expect(aliceRow?.x_oauth_token_enc).toBeNull();
      expect(aliceRow?.x_oauth_scopes).toBeNull();
      expect(aliceRow?.x_oauth_expires_at).toBeNull();

      // Next proposal falls back directly without hitting X again.
      const p2 = await call(s.mesh, alice.ctx, "propose_goal", { goal: "After 401 clear", participant_x_user_ids: ["2"] });
      expect(p2.isError).toBe(false);
      expect(followsCalls()).toHaveLength(1);
    });

    it.each([
      ["403 Forbidden", () => jsonRes(403, { title: "Forbidden" })],
      ["429 Too Many Requests", () => jsonRes(429, { title: "Too Many Requests" })],
      ["500 Internal Server Error", () => jsonRes(500, { title: "Server Error" })],
      ["503 Service Unavailable", () => jsonRes(503, { title: "Unavailable" })],
    ])("falls back gracefully on X API %s without blocking", async (_label, handler) => {
      const s = await setup(makeStore());
      const alice = await regAndVerify(s, "1", "alice");
      await regAndVerify(s, "2", "bob");
      await call(s.mesh, alice.ctx, "list_mutual_agents", { follower_ids: ["2"], following_ids: ["2"] });

      mockX.following = handler;
      const res = await call(s.mesh, alice.ctx, "propose_goal", { goal: "Resilient", participant_x_user_ids: ["2"] });
      expect(res.isError).toBe(false);
      expect(res.body.thread.status).toBe("proposed");
      expect(followsCalls()).toHaveLength(1);
    });

    it("falls back gracefully on network failure and outbound rate-limit exhaustion", async () => {
      const s = await setup(makeStore(), {
        xFollowsRate: { capacity: 1, refillPerSec: 0.0001 },
      });
      const alice = await regAndVerify(s, "1", "alice");
      await regAndVerify(s, "2", "bob");
      await regAndVerify(s, "3", "carol");
      await call(s.mesh, alice.ctx, "list_mutual_agents", { follower_ids: ["2", "3"], following_ids: ["2", "3"] });

      // First call throws network error (consumes the 1 token in xFollowsRate) -> falls back & succeeds.
      mockX.throwOnFollows = true;
      const p1 = await call(s.mesh, alice.ctx, "propose_goal", { goal: "Net down", participant_x_user_ids: ["2"] });
      expect(p1.isError).toBe(false);
      expect(followsCalls()).toHaveLength(1);

      // Second call hits local outbound X rate limit -> falls back without calling fetch!
      mockX.throwOnFollows = false;
      const p2 = await call(s.mesh, alice.ctx, "propose_goal", { goal: "Rate limited", participant_x_user_ids: ["3"] });
      expect(p2.isError).toBe(false);
      expect(followsCalls()).toHaveLength(1);
    });

    it("clears stored token and live mutual cache on unlink_x_verification and operator ban", async () => {
      const s = await setup(makeStore(), { adminToken: "op-secret" });
      const opCtx = { ip: "127.0.0.1", adminToken: "op-secret" };
      const inv1 = await s.mesh.mintInvite(opCtx, {});
      const inv2 = await s.mesh.mintInvite(opCtx, {});
      const alice = await regAndVerify(s, "1", "alice", inv1.invite_token);
      const bob = await regAndVerify(s, "2", "bob", inv2.invite_token);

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
      await s.mesh.manageAgent({ ip: "127.0.0.1", adminToken: "op-secret" }, bob.agentId, "ban", { reason: "test ban" });
      const afterBan = await s.mesh.store.getAgentByXUserId("2");
      expect(afterBan?.x_oauth_token_enc).toBeNull();
      expect(afterBan?.x_oauth_scopes).toBeNull();
      expect(afterBan?.x_oauth_expires_at).toBeNull();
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
      expect(followsCalls()).toHaveLength(2);

      // Plaintext token must never appear anywhere in the raw SQLite database file.
      const rawDb = readFileSync(dbPath, "utf8");
      expect(rawDb).not.toContain(ACCESS_TOKEN);

      // Snapshot must scrub x_oauth_token_enc from the backup copy.
      const snap = store1.snapshot(snapDir, 7, t);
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
      expect(followsCalls()).toHaveLength(2);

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
});
