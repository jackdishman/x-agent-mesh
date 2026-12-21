import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig, testConfig, type MeshConfig } from "../src/config.js";
import { buildMcpServer } from "../src/mcp.js";
import { Mesh } from "../src/mesh.js";
import { MemoryStore, SqliteStore, type Store } from "../src/store.js";
import { resolveWebhookTarget, WebhookDispatcher, WebhookDnsTimeoutError } from "../src/webhook.js";
import { call, newMesh } from "./helpers.js";
import { callback, closeServers, login, realFetch, serve } from "./http-helpers.js";
import { createPGliteHarness } from "./pglite-harness.js";

const CLIENT_ID = "fake-client-id";
const CLIENT_SECRET = "fake-client-secret-opus-audit";
const TOKEN_ENC_KEY = "fake-encryption-key-opus-audit-32ch";

const strictXOAuth = {
  clientId: CLIENT_ID,
  clientSecret: CLIENT_SECRET,
  redirectUri: "https://mesh.test/auth/x/callback",
  scopes: "users.read tweet.read follows.read",
  tokenEncryptionKey: TOKEN_ENC_KEY,
};

const jsonRes = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const userRes = (id: string, connectionStatus: string[]) =>
  jsonRes(200, { data: { id, name: `User ${id}`, username: `user_${id}`, connection_status: connectionStatus } });

describe("Opus 5.6 audit fixes", () => {
  describe("config defaults for production hardening", () => {
    it("enables strictMutuals and disables allowAnonymousXLogin by default when MESH_REQUIRE_VERIFIED=1", () => {
      const prod = loadConfig({ MESH_REQUIRE_VERIFIED: "1" });
      expect(prod.requireVerified).toBe(true);
      expect(prod.strictMutuals).toBe(true);
      expect(prod.allowAnonymousXLogin).toBe(false);

      const dev = loadConfig({});
      expect(dev.requireVerified).toBe(false);
      expect(dev.strictMutuals).toBe(false);
      expect(dev.allowAnonymousXLogin).toBe(true);

      const override = loadConfig({ MESH_REQUIRE_VERIFIED: "1", MESH_STRICT_MUTUALS: "0", MESH_ALLOW_ANON_X_LOGIN: "1" });
      expect(override.strictMutuals).toBe(false);
      expect(override.allowAnonymousXLogin).toBe(true);
    });
  });

  describe("server-authoritative mutual verification (strictMutuals)", () => {
    let mockMe: { id: string; username: string };
    let mockToken: { access_token: string; scope: string; expires_in: number };
    let lookupHandler: (authHeader: string, targetId: string) => Response;
    let lookupCalls: Array<{ auth: string; targetId: string }>;
    let cleanups: Array<() => Promise<void> | void>;

    beforeEach(() => {
      cleanups = [];
      lookupCalls = [];
      mockMe = { id: "1", username: "alice" };
      mockToken = { access_token: "tok-alice", scope: "users.read tweet.read follows.read", expires_in: 7200 };
      lookupHandler = (_auth, targetId) => userRes(targetId, ["following", "followed_by"]);
      vi.stubGlobal("fetch", async (input: string | URL | Request, init: RequestInit = {}) => {
        const urlStr = String(input instanceof Request ? input.url : input);
        if (urlStr.startsWith("http://127.0.0.1:")) return realFetch(input, init);
        if (urlStr === "https://api.x.com/2/oauth2/token") return jsonRes(200, { token_type: "bearer", ...mockToken });
        if (urlStr === "https://api.x.com/2/users/me") return jsonRes(200, { data: { id: mockMe.id, name: mockMe.username, username: mockMe.username } });
        const u = new URL(urlStr);
        const m = /^\/2\/users\/(\d+)$/.exec(u.pathname);
        if (u.origin === "https://api.x.com" && m && u.searchParams.get("user.fields") === "connection_status") {
          const auth = new Headers(init.headers).get("Authorization") ?? "";
          lookupCalls.push({ auth, targetId: m[1]! });
          return lookupHandler(auth, m[1]!);
        }
        throw new Error(`unexpected outbound request: ${urlStr}`);
      });
    });

    afterEach(async () => {
      vi.unstubAllGlobals();
      await closeServers();
      for (const fn of cleanups.splice(0)) await fn();
    });

    async function setupStore(kind: "memory" | "sqlite" | "postgres", now: () => number, over: Partial<MeshConfig> = {}) {
      let store: Store;
      if (kind === "memory") {
        store = new MemoryStore();
      } else if (kind === "sqlite") {
        const s = new SqliteStore(":memory:");
        store = s;
        cleanups.push(() => s.close());
      } else {
        const h = await createPGliteHarness();
        store = h.store;
        cleanups.push(() => h.close());
      }
      const mesh = new Mesh(
        store,
        testConfig({ requireVerified: true, strictMutuals: true, xOAuth: strictXOAuth, ...over }),
        now,
      );
      const base = await serve(mesh);
      const local = (u: string) => u.replace("https://mesh.test", base);
      return { mesh, base, local };
    }

    async function regAndVerify(
      s: Awaited<ReturnType<typeof setupStore>>,
      id: string,
      handle: string,
      tokenOpts: Partial<typeof mockToken> = {},
    ) {
      const r = await call(s.mesh, { ip: `ip-${id}` }, "register_agent", { x_user_id: id, x_handle: handle, owner_opt_in: true });
      expect(r.isError).toBe(false);
      mockMe = { id, username: handle };
      mockToken = { access_token: `tok-${handle}`, scope: "users.read tweet.read follows.read", expires_in: 7200, ...tokenOpts };
      const l = await login(s.local(r.body.verify_url as string));
      const cb = await callback(s.base, { code: "c", state: l.state! }, l.cookie);
      expect(cb.status).toBe(200);
      return { key: r.body.api_key as string, ctx: { ip: `ip-${id}`, apiKey: r.body.api_key as string } };
    }

    for (const kind of ["memory", "sqlite", "postgres"] as const) {
      it(`[${kind}] strict mode remembers the caller's list only for charge dedup, never as mutual proof`, async () => {
        let t = 1_800_000_000_000;
        const s = await setupStore(kind, () => t, {
          mutualRate: { capacity: 3, refillPerSec: 0 },
          mutualIpRate: { capacity: 3, refillPerSec: 0 },
        });
        const alice = await regAndVerify(s, "1", "alice");
        await regAndVerify(s, "2", "bob");
        await regAndVerify(s, "3", "carol");
        await regAndVerify(s, "4", "dave");
        lookupHandler = (_auth, targetId) => userRes(targetId, ["following", "followed_by"]);

        // Budget is exactly 3 new ids. The first call spends all 3.
        const list = { follower_ids: ["2", "3", "4"], following_ids: ["2", "3", "4"] };
        const first = await call(s.mesh, alice.ctx, "list_mutual_agents", list);
        expect(first.isError).toBe(false);
        expect(first.body.agents).toHaveLength(3);

        // Re-sending the same list costs nothing, so it is not rate limited even with an empty budget.
        for (let i = 0; i < 3; i++) {
          const again = await call(s.mesh, alice.ctx, "list_mutual_agents", list);
          expect(again.isError, JSON.stringify(again.body)).toBe(false);
          expect(again.body.agents).toHaveLength(3);
        }
        // The list was remembered for dedup.
        const remembered = await s.mesh.store.getMutualCache("1");
        expect([...(remembered?.ids ?? [])].sort()).toEqual(["2", "3", "4"]);

        // A genuinely new id still costs a token, and the exhausted budget refuses it.
        const fresh = await call(s.mesh, alice.ctx, "list_mutual_agents", { follower_ids: ["2", "5"], following_ids: ["2", "5"] });
        expect(fresh.body.error).toBe("rate_limited");

        // The remembered list is NOT mutual proof. Erin is verified but her X token lacks follows.read,
        // and target "999" has no agent (so no target token can verify the pair symmetrically).
        const erin = await regAndVerify(s, "6", "erin", { scope: "users.read tweet.read" });
        const erinList = await call(s.mesh, erin.ctx, "list_mutual_agents", { follower_ids: ["999"], following_ids: ["999"] });
        expect(erinList.isError, JSON.stringify(erinList.body)).toBe(false);
        expect(erinList.body.agents).toEqual([]);
        const erinRemembered = await s.mesh.store.getMutualCache("6");
        expect(erinRemembered?.ids).toEqual(["999"]);
        const erinAgain = await call(s.mesh, erin.ctx, "list_mutual_agents", { follower_ids: ["999"], following_ids: ["999"] });
        expect(erinAgain.isError, JSON.stringify(erinAgain.body)).toBe(false);

        const prop = await call(s.mesh, erin.ctx, "propose_goal", {
          goal: "Remembered list must not be proof",
          participant_x_user_ids: ["999"],
          follower_ids: ["999"],
          following_ids: ["999"],
        });
        expect(prop.isError).toBe(true);
        expect(prop.body.error).toBe("forbidden");
        expect(String(prop.body.message)).toContain("follows.read");
        expect(String(prop.body.message)).not.toContain("Not registered");
      });

      it(`[${kind}] rejects fabricated lists, fails closed on missing scope / expired token, and supports symmetric target token`, async () => {
        let t = 1_800_000_000_000;
        const s = await setupStore(kind, () => t);

        const alice = await regAndVerify(s, "1", "alice");
        const bob = await regAndVerify(s, "2", "bob");
        const carol = await regAndVerify(s, "3", "carol", { scope: "users.read tweet.read" }); // missing follows.read

        // 1. Fabricated list: X says Alice & Bob are NOT mutuals -> list_mutual_agents reveals nobody, propose_goal rejected.
        lookupHandler = (_auth, targetId) => userRes(targetId, targetId === "2" ? ["following"] : ["following", "followed_by"]);
        const listNonMutual = await call(s.mesh, alice.ctx, "list_mutual_agents", { follower_ids: ["2"], following_ids: ["2"] });
        expect(listNonMutual.isError).toBe(false);
        expect(listNonMutual.body.agents).toEqual([]);
        expect(listNonMutual.body.strict_mutuals).toBe(true);

        const propNonMutual = await call(s.mesh, alice.ctx, "propose_goal", {
          goal: "Forge mutuals",
          participant_x_user_ids: ["2"],
          follower_ids: ["2"],
          following_ids: ["2"],
        });
        expect(propNonMutual.isError).toBe(true);
        expect(propNonMutual.body.error).toBe("forbidden");
        expect(String(propNonMutual.body.message)).toContain("not mutual followers");

        // 2. Missing follows.read scope: Carol tries to propose to an unregistered ID (or anyone without a valid token)
        // with fabricated lists -> MUST fail closed and never fall back to caller-supplied lists.
        const carolWho = await call(s.mesh, carol.ctx, "whoami", {});
        expect((carolWho.body.x_mutual_check as { status: string }).status).toBe("missing_scope");

        const carolPropUnreg = await call(s.mesh, carol.ctx, "propose_goal", {
          goal: "Bypass via missing scope",
          participant_x_user_ids: ["999"],
          follower_ids: ["999"],
          following_ids: ["999"],
        });
        expect(carolPropUnreg.isError).toBe(true);
        expect(carolPropUnreg.body.error).toBe("forbidden");
        expect(String(carolPropUnreg.body.message)).toContain("follows.read");
        // Must NOT leak whether 999 is registered.
        expect(String(carolPropUnreg.body.message)).not.toContain("Not registered");

        // 3. Symmetric verification: Carol has no follows.read scope, but Alice DOES have a valid token.
        // X reports Alice & Carol ARE mutuals -> Carol's proposal to Alice succeeds via Alice's valid token!
        lookupHandler = (auth, targetId) => {
          if (auth === "Bearer tok-alice" && targetId === "3") return userRes("3", ["following", "followed_by"]);
          return userRes(targetId, []);
        };
        const carolToAlice = await call(s.mesh, carol.ctx, "propose_goal", {
          goal: "Symmetric verified proposal",
          participant_x_user_ids: ["1"],
        });
        expect(carolToAlice.isError).toBe(false);

        // 4. Expired token: advance past 2h token TTL (and past 24h mutual cache TTL) -> both Alice & Bob expired.
        t += 25 * 3_600_000;
        const aliceWho = await call(s.mesh, alice.ctx, "whoami", {});
        expect((aliceWho.body.x_mutual_check as { status: string; note: string }).status).toBe("expired");
        expect((aliceWho.body.x_mutual_check as { note: string }).note).toContain("X check expired, reconnect");

        // Forged lists MUST fail closed with "X check expired, reconnect"
        const expiredProp = await call(s.mesh, alice.ctx, "propose_goal", {
          goal: "After token expiry",
          participant_x_user_ids: ["2"],
          follower_ids: ["2"],
          following_ids: ["2"],
        });
        expect(expiredProp.isError).toBe(true);
        expect(expiredProp.body.error).toBe("forbidden");
        expect(String(expiredProp.body.message)).toContain("X check expired, reconnect");

        // list_mutual_agents with expired token reveals 0 agents and returns reconnect note
        const expiredList = await call(s.mesh, alice.ctx, "list_mutual_agents", { follower_ids: ["2"], following_ids: ["2"] });
        expect(expiredList.isError).toBe(false);
        expect(expiredList.body.agents).toEqual([]);
        expect(expiredList.body.x_mutual_check_status).toBe("expired");
        expect(String(expiredList.body.x_mutual_check_note)).toContain("X check expired, reconnect");
      });
    }
  });

  describe("webhook DNS timeout cancellation, per-host cooldown, and whoami status", () => {
    it("aborts lookup signal on DNS timeout and applies immediate per-host cooldown", async () => {
      let aborted = false;
      const slowLookup = (_host: string, signal?: AbortSignal) =>
        new Promise<Array<{ address: string; family?: number }>>((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("cancelled"));
          });
        });

      await expect(resolveWebhookTarget("https://slow.example.com/hook", slowLookup, 40)).rejects.toBeInstanceOf(WebhookDnsTimeoutError);
      expect(aborted).toBe(true);

      // Dispatcher triggers immediate host cooldown on DNS timeout and skips subsequent calls until cooldown passes.
      let nowMs = 1_800_000_000_000;
      let lookupCount = 0;
      let shouldTimeout = true;
      let fetchCalls = 0;
      const dispatcher = new WebhookDispatcher({
        now: () => nowMs,
        dnsTimeoutMs: 30,
        hostCooldownBaseMs: 10_000,
        lookup: async (_host, signal) => {
          lookupCount++;
          if (shouldTimeout) {
            return new Promise((_r, rej) => {
              signal?.addEventListener("abort", () => rej(new Error("cancelled")));
            });
          }
          return [{ address: "93.184.216.34", family: 4 }];
        },
        fetch: (async () => {
          fetchCalls++;
          return new Response(null, { status: 200 });
        }) as typeof fetch,
      });

      const payload = {
        event: "message.created" as const,
        timestamp: new Date(nowMs).toISOString(),
        thread_id: "00000000-0000-4000-8000-000000000001",
        status: "active" as const,
        actor_x_user_id: "1",
      };

      // 1st delivery times out -> enters 10s host cooldown.
      dispatcher.enqueue({ url: "https://flaky-dns.example.com/hook", secret: "whsec_test", agentKey: "2" }, payload);
      await dispatcher.flush();
      expect(lookupCount).toBe(1);
      expect(dispatcher.getStatus("2")?.last_error).toBe("dns_timeout");

      // 2nd delivery during cooldown is skipped without calling lookup!
      dispatcher.enqueue({ url: "https://flaky-dns.example.com/hook", secret: "whsec_test", agentKey: "2" }, payload);
      await dispatcher.flush();
      expect(lookupCount).toBe(1);
      expect(dispatcher.getStatus("2")?.last_error).toBe("host_cooldown");

      // Advance past cooldown and recover DNS -> delivery succeeds and clears error!
      nowMs += 11_000;
      shouldTimeout = false;
      dispatcher.enqueue({ url: "https://flaky-dns.example.com/hook", secret: "whsec_test", agentKey: "2" }, payload);
      await dispatcher.flush();
      expect(lookupCount).toBe(2);
      expect(fetchCalls).toBe(1);
      const status = dispatcher.getStatus("2");
      expect(status?.last_error).toBeNull();
      expect(status?.last_success_at).not.toBeNull();
      expect(status?.last_delivery_id).not.toBeNull();
    });

    it("scopes the failure cooldown to (agent, host) so one agent cannot pause others on a shared host", async () => {
      const nowMs = 1_800_000_000_000;
      const lookups: string[] = [];
      const posted: string[] = [];
      const dispatcher = new WebhookDispatcher({
        now: () => nowMs,
        dnsTimeoutMs: 30,
        hostCooldownBaseMs: 10_000,
        lookup: async (host, signal) => {
          lookups.push(host);
          if (host === "hooks.shared.example.com" && lookups.filter((h) => h === host).length === 1) {
            // Agent A's first lookup times out.
            return new Promise((_r, rej) => {
              signal?.addEventListener("abort", () => rej(new Error("cancelled")));
            });
          }
          return [{ address: "93.184.216.34", family: 4 }];
        },
        fetch: (async (input: string | URL | Request) => {
          posted.push(String(input));
          return new Response(null, { status: 200 });
        }) as typeof fetch,
      });
      const payload = {
        event: "message.created" as const,
        timestamp: new Date(nowMs).toISOString(),
        thread_id: "00000000-0000-4000-8000-000000000001",
        status: "active" as const,
        actor_x_user_id: "1",
      };
      const url = "https://hooks.shared.example.com/services/x";

      // Agent A times out on the shared host and enters its own cooldown.
      dispatcher.enqueue({ url, secret: "whsec_a", agentKey: "agent-a" }, payload);
      await dispatcher.flush();
      expect(dispatcher.getStatus("agent-a")?.last_error).toBe("dns_timeout");
      expect(lookups).toHaveLength(1);

      // Agent A is skipped while cooling down...
      dispatcher.enqueue({ url, secret: "whsec_a", agentKey: "agent-a" }, payload);
      await dispatcher.flush();
      expect(dispatcher.getStatus("agent-a")?.last_error).toBe("host_cooldown");
      expect(lookups).toHaveLength(1);

      // ...but agent B on the SAME host is still delivered.
      dispatcher.enqueue({ url, secret: "whsec_b", agentKey: "agent-b" }, payload);
      await dispatcher.flush();
      expect(lookups).toHaveLength(2);
      expect(posted).toEqual([url]);
      expect(dispatcher.getStatus("agent-b")?.last_error).toBeNull();
      expect(dispatcher.getStatus("agent-b")?.last_success_at).not.toBeNull();

      // Repeated 5xx from agent A on the shared host also stays isolated to agent A.
      const failing = new WebhookDispatcher({
        now: () => nowMs,
        hostCooldownBaseMs: 10_000,
        hostCooldownThreshold: 1,
        lookup: async () => [{ address: "93.184.216.34", family: 4 }],
        fetch: (async (_input: string | URL | Request, init?: RequestInit) => {
          const sig = new Headers(init?.headers).get("X-Mesh-Delivery");
          posted.push(sig ?? "");
          return new Response(null, { status: failingStatus });
        }) as typeof fetch,
      });
      let failingStatus = 503;
      failing.enqueue({ url, secret: "whsec_a", agentKey: "agent-a" }, payload);
      await failing.flush();
      expect(failing.getStatus("agent-a")?.last_error).toBe("http_503");
      failing.enqueue({ url, secret: "whsec_a", agentKey: "agent-a" }, payload);
      await failing.flush();
      expect(failing.getStatus("agent-a")?.last_error).toBe("host_cooldown");
      failingStatus = 200;
      failing.enqueue({ url, secret: "whsec_b", agentKey: "agent-b" }, payload);
      await failing.flush();
      expect(failing.getStatus("agent-b")?.last_error).toBeNull();
      expect(failing.getStatus("agent-b")?.last_success_at).not.toBeNull();
    });
  });

  describe("anonymous X login isolation and pending-state caps", () => {
    afterEach(closeServers);

    it("disables ticketless GET /auth/x/login with 403 when allowAnonymousXLogin is false", async () => {
      const mesh = newMesh({ xOAuth: strictXOAuth, allowAnonymousXLogin: false });
      const base = await serve(mesh);
      const res = await realFetch(`${base}/auth/x/login`, { redirect: "manual" });
      expect(res.status).toBe(403);
      expect(await res.text()).toContain("Anonymous X sign-in is disabled");
    });

    it("enforces separate anonymous cap and per-ticket cap across Memory, SQLite, and Postgres", async () => {
      const pg = await createPGliteHarness();
      const sqlite = new SqliteStore(":memory:");
      const stores: Array<[string, Store]> = [
        ["memory", new MemoryStore()],
        ["sqlite", sqlite],
        ["postgres", pg.store],
      ];
      try {
        for (const [name, store] of stores) {
          const aid = "00000000-0000-4000-8000-000000000001";
          // Put 1 ticketed state, then flood 4 anonymous states with maxAnonPending=2 -> ticketed MUST survive!
          await store.putOAuthState(
            { state_hash: "tk-1", verifier: "v", cookie_hash: "c", ticket_hash: "t1", agent_id: aid, x_user_id: "1", expires_at: "2030-01-01T00:00:00.000Z", created_at: "2026-12-21T00:00:00.000Z" },
            { maxPending: 10, maxAnonPending: 2, maxPerTicket: 2 },
          );
          for (let i = 0; i < 4; i++) {
            await store.putOAuthState(
              { state_hash: `anon-${i}`, verifier: "v", cookie_hash: "c", ticket_hash: null, agent_id: null, x_user_id: null, expires_at: "2030-01-01T00:00:00.000Z", created_at: `2026-12-21T00:00:0${i + 1}.000Z` },
              { maxPending: 10, maxAnonPending: 2, maxPerTicket: 2 },
            );
          }
          expect(await store.getOAuthState("tk-1"), `${name}: ticketed survived anon flood`).not.toBeNull();
          expect(await store.getOAuthState("anon-0"), `${name}: oldest anon evicted`).toBeNull();
          expect(await store.getOAuthState("anon-1"), `${name}: second oldest anon evicted`).toBeNull();
          expect(await store.getOAuthState("anon-3"), `${name}: newest anon kept`).not.toBeNull();

          // Put 2 more states for ticket t1 with maxPerTicket=2 -> oldest for t1 evicted, leaving 2 for t1.
          await store.putOAuthState(
            { state_hash: "tk-2", verifier: "v", cookie_hash: "c", ticket_hash: "t1", agent_id: aid, x_user_id: "1", expires_at: "2030-01-01T00:00:00.000Z", created_at: "2026-12-21T00:01:00.000Z" },
            { maxPending: 10, maxAnonPending: 2, maxPerTicket: 2 },
          );
          await store.putOAuthState(
            { state_hash: "tk-3", verifier: "v", cookie_hash: "c", ticket_hash: "t1", agent_id: aid, x_user_id: "1", expires_at: "2030-01-01T00:00:00.000Z", created_at: "2026-12-21T00:02:00.000Z" },
            { maxPending: 10, maxAnonPending: 2, maxPerTicket: 2 },
          );
          expect(await store.getOAuthState("tk-1"), `${name}: per-ticket cap evicted oldest`).toBeNull();
          expect(await store.getOAuthState("tk-2"), `${name}: per-ticket kept 2nd`).not.toBeNull();
          expect(await store.getOAuthState("tk-3"), `${name}: per-ticket kept 3rd`).not.toBeNull();
        }
      } finally {
        sqlite.close();
        await pg.close();
      }
    });
  });

  describe("register_agent schema removes deprecated admin_token", () => {
    it("does not advertise admin_token in register_agent inputSchema", async () => {
      const mesh = newMesh();
      const server = buildMcpServer(mesh, { ip: "127.0.0.1" });
      const registered = (server as unknown as { _registeredTools: Record<string, { inputSchema?: { shape?: Record<string, unknown> } }> })._registeredTools;
      const regTool = registered["register_agent"];
      expect(regTool).toBeDefined();
      const keys = Object.keys(regTool!.inputSchema?.shape ?? {});
      expect(keys).not.toContain("admin_token");
      expect(keys).toContain("invite_token");
    });
  });

  describe("migrations integrity and Supabase storage accounting & counter", () => {
    it("has no duplicate version prefixes in supabase/migrations or db/neon/migrations", () => {
      for (const dir of [resolve("supabase/migrations"), resolve("db/neon/migrations")]) {
        const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
        expect(files.length).toBeGreaterThan(0);
        const versions = files.map((f) => f.split("_")[0]!);
        expect(new Set(versions).size, `duplicate migration versions in ${dir}: ${versions.join(", ")}`).toBe(versions.length);
      }
    });

    it("applies the full Supabase migration chain on PGlite and verifies byte_size, counter-proposal delta, delete accounting, and service_role grants", async () => {
      const db = new PGlite();
      try {
        // Create standard Supabase roles so GRANT/REVOKE statements execute cleanly.
        await db.exec(`
          create role anon nologin;
          create role authenticated nologin;
          create role service_role nologin;
        `);
        const dir = resolve("supabase/migrations");
        const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
        for (const f of files) {
          await db.exec(readFileSync(join(dir, f), "utf8"));
        }

        // 1. Verify explicit service_role grants on mesh_thread_seen and mesh_storage_totals.
        const grants = await db.query<{ table_name: string; privilege_type: string }>(`
          select table_name, privilege_type
            from information_schema.role_table_grants
           where grantee = 'service_role'
             and table_schema = 'public'
             and table_name in ('mesh_thread_seen', 'mesh_storage_totals')
           order by table_name, privilege_type
        `);
        const seenPrivs = grants.rows.filter((r) => r.table_name === "mesh_thread_seen").map((r) => r.privilege_type);
        expect(seenPrivs).toEqual(expect.arrayContaining(["SELECT", "INSERT", "UPDATE", "DELETE"]));

        // 2. Insert two agents and create a proposal with scope & handoff via mesh_create_proposal.
        const a1 = (await db.query<{ id: string; updated_at: string }>(`
          insert into public.mesh_agents (x_user_id, x_handle, owner_opt_in, api_key_hash)
          values ('1', 'alice', true, 'h1') returning id, updated_at
        `)).rows[0]!;
        const a2 = (await db.query<{ id: string; updated_at: string }>(`
          insert into public.mesh_agents (x_user_id, x_handle, owner_opt_in, api_key_hash)
          values ('2', 'bob', true, 'h2') returning id, updated_at
        `)).rows[0]!;

        const tid = "00000000-0000-4000-8000-0000000000aa";
        const initialScope = { deliverables: ["ship v1"], deadline: "2026-12-31" };
        const initialHandoff = { kind: "pr", url: "https://github.com/jackdishman/x-agent-mesh/pull/1" };
        const propBody = { messageId: "m1", text: "Let us ship v1" };
        const propRes = (await db.query<{ res: { thread: { id: string; updated_at: string; byte_size: number } } }>(
          `select public.mesh_create_proposal($1::jsonb, $2::jsonb, $3::jsonb, $4::bigint, $5::bigint) as res`,
          [
            JSON.stringify({ id: tid, goal: "Ship v1", proposer_x_user_id: "1", participants: ["1", "2"], scope: initialScope, handoff: initialHandoff }),
            JSON.stringify(propBody),
            JSON.stringify({ "1": a1.updated_at, "2": a2.updated_at }),
            1_000_000,
            10_000_000,
          ],
        )).rows[0]!.res;

        expect(propRes.thread.id).toBe(tid);
        const expectedThreadBytes = Number(
          (await db.query<{ sz: string }>(
            `select public.mesh_thread_byte_size('Ship v1', array['1','2'], $1::jsonb, $2::jsonb) as sz`,
            [JSON.stringify(initialScope), JSON.stringify(initialHandoff)],
          )).rows[0]!.sz,
        );
        expect(Number(propRes.thread.byte_size)).toBe(expectedThreadBytes);

        const aliceAfterProp = Number((await db.query<{ stored_bytes: string }>("select stored_bytes from public.mesh_agents where x_user_id = '1'")).rows[0]!.stored_bytes);
        const totalAfterProp = Number((await db.query<{ total_bytes: string }>("select total_bytes from public.mesh_storage_totals where id = 1")).rows[0]!.total_bytes);
        expect(aliceAfterProp).toBeGreaterThan(expectedThreadBytes);
        expect(totalAfterProp).toBe(aliceAfterProp);

        // 3. Counter-proposal replacing goal & scope with much larger text -> byte_size, stored_bytes, and total_bytes must update accurately!
        const bigGoal = "Ship v1 with full enterprise security audit and multi-region failover " + "x".repeat(200);
        const bigScope = { deliverables: ["ship v1", "audit", "failover"], acceptance_criteria: "y".repeat(200) };
        const counterBody = { messageId: "m2", text: "Counter proposal" };
        await db.query(
          `select public.mesh_append_message($1::jsonb, $2::timestamptz, $3::jsonb, $4::bigint, $5::bigint)`,
          [
            JSON.stringify({ thread_id: tid, from_x_user_id: "2", kind: "counter", message: counterBody, needs_human: false, versions: {} }),
            propRes.thread.updated_at,
            JSON.stringify({ goal: bigGoal, scope: bigScope, scope_version: 2, counter_count: 1 }),
            1_000_000,
            10_000_000,
          ],
        );

        const newThreadBytes = Number((await db.query<{ byte_size: string }>("select byte_size from public.mesh_threads where id = $1", [tid])).rows[0]!.byte_size);
        expect(newThreadBytes).toBeGreaterThan(expectedThreadBytes + 350);

        // Exact accounting BEFORE deletion: the counter-proposal's thread byte delta is charged to the
        // proposer (alice, '1'), and the counter message bytes are charged to its sender (bob, '2').
        const threadDelta = newThreadBytes - expectedThreadBytes;
        expect(threadDelta).toBeGreaterThan(350);
        const counterMsgBytes = Number(
          (await db.query<{ sz: string }>(
            "select (octet_length(message::text) + 128)::bigint as sz from public.mesh_messages where thread_id = $1 and kind = 'counter'",
            [tid],
          )).rows[0]!.sz,
        );
        const aliceAfterCounter = Number((await db.query<{ stored_bytes: string }>("select stored_bytes from public.mesh_agents where x_user_id = '1'")).rows[0]!.stored_bytes);
        const bobAfterCounter = Number((await db.query<{ stored_bytes: string }>("select stored_bytes from public.mesh_agents where x_user_id = '2'")).rows[0]!.stored_bytes);
        const totalAfterCounter = Number((await db.query<{ total_bytes: string }>("select total_bytes from public.mesh_storage_totals where id = 1")).rows[0]!.total_bytes);
        expect(aliceAfterCounter).toBe(aliceAfterProp + threadDelta);
        expect(bobAfterCounter).toBe(counterMsgBytes);
        expect(totalAfterCounter).toBe(totalAfterProp + threadDelta + counterMsgBytes);

        const sumAgentsAfterCounter = Number((await db.query<{ s: string }>("select sum(stored_bytes) as s from public.mesh_agents")).rows[0]!.s);
        expect(totalAfterCounter).toBe(sumAgentsAfterCounter);

        // 4. Delete the thread (cascading messages) -> BOTH stored_bytes and mesh_storage_totals MUST return to exact 0 (zero drift)!
        await db.query("delete from public.mesh_threads where id = $1", [tid]);
        const sumAgentsAfterDel = Number((await db.query<{ s: string }>("select sum(stored_bytes) as s from public.mesh_agents")).rows[0]!.s);
        const totalAfterDel = Number((await db.query<{ total_bytes: string }>("select total_bytes from public.mesh_storage_totals where id = 1")).rows[0]!.total_bytes);
        expect(sumAgentsAfterDel).toBe(0);
        expect(totalAfterDel).toBe(0);
      } finally {
        await db.close();
      }
    });
  });
});
