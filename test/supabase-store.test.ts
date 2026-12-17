import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";
import { createStore, MemoryStore, SupabaseStore } from "../src/store.js";

/** A stand-in for supabase-js's query builder: records every call, resolves to the next queued result. */
function mockClient(results: { data: unknown; error: { message: string } | null }[]) {
  const queries: { table: string; calls: [string, ...unknown[]][] }[] = [];
  const client = {
    from(table: string) {
      const q = { table, calls: [] as [string, ...unknown[]][] };
      queries.push(q);
      const builder: any = new Proxy({}, {
        get(_t, prop: string) {
          if (prop === "then") {
            const r = results.shift() ?? { data: null, error: null };
            return (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) => Promise.resolve(r).then(ok, bad);
          }
          return (...args: unknown[]) => {
            q.calls.push([prop, ...args]);
            return builder;
          };
        },
      });
      return builder;
    },
  };
  return { db: client as unknown as SupabaseClient, queries };
}
const ok = (data: unknown) => ({ data, error: null });

describe("SupabaseStore (mocked client)", () => {
  it("logs only a database error code even if the provider echoes credentials", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const error = { code: "22023", message: "query contained sensitive-text" };
      const { db } = mockClient([{ data: null, error }]);
      await expect(new SupabaseStore(db).getThread("t")).rejects.toThrow(/database/);
      expect(log.mock.calls).toEqual([["[x-agent-mesh] supabase error: 22023"]]);
    } finally {
      log.mockRestore();
    }
  });

  it("looks agents up by key hash and by handle (escaping LIKE wildcards)", async () => {
    const { db, queries } = mockClient([ok({ id: "a", x_user_id: "1" }), ok([{ x_handle: "jackXd" }, { x_handle: "Jack_D" }])]);
    const store = new SupabaseStore(db);
    expect(await store.getAgentByKeyHash("abc")).toMatchObject({ x_user_id: "1" });
    expect(queries[0]).toEqual({ table: "mesh_agents", calls: [["select", "*"], ["eq", "api_key_hash", "abc"], ["maybeSingle"]] });
    const found = await store.getAgentByHandle("jack_d");
    expect(queries[1]!.calls[1]).toEqual(["ilike", "x_handle", "jack\\_d"]);
    expect(found?.x_handle).toBe("Jack_D"); // the wildcard match "jackXd" is not returned
  });

  it("asks only for opted-in agents, in chunks", async () => {
    const { db, queries } = mockClient([ok([{ x_user_id: "0" }]), ok([{ x_user_id: "200" }]), ok(null)]);
    const store = new SupabaseStore(db);
    const ids = Array.from({ length: 450 }, (_, i) => String(i));
    const agents = await store.getOptedInAgents([...ids, "0"]);
    expect(agents.map((a) => a.x_user_id)).toEqual(["0", "200"]);
    expect(queries).toHaveLength(3);
    expect((queries[0]!.calls[1]![2] as string[]).length).toBe(200);
    expect((queries[2]!.calls[1]![2] as string[]).length).toBe(50);
    for (const q of queries) expect(q.calls[2]).toEqual(["eq", "owner_opt_in", true]);
  });

  it("guards agent writes by version and sends the new hold start on rotation", async () => {
    const { db, queries } = mockClient([ok(null)]);
    const store = new SupabaseStore(db);
    const before = "2026-12-17T10:00:00.000Z";
    const after = "2026-12-18T10:00:00.000Z";
    await expect(store.updateAgent("1", { created_at: after }, before)).rejects.toMatchObject({ code: "stale_agent" });
    expect(queries[0]!.calls).toContainEqual(["eq", "updated_at", before]);
    expect(queries[0]!.calls[0]![1]).toMatchObject({ created_at: after });
  });

  it("updates threads with compare-and-set on updated_at", async () => {
    const { db, queries } = mockClient([ok({ id: "t", status: "active" }), ok(null)]);
    const store = new SupabaseStore(db);
    expect(await store.updateThread("t", { status: "active" }, "2026-11-16T00:00:00+00:00")).toMatchObject({ status: "active" });
    const calls = queries[0]!.calls;
    expect(queries[0]!.table).toBe("mesh_threads");
    expect(calls[0]![0]).toBe("update");
    expect(calls[0]![1]).toMatchObject({ status: "active", updated_at: expect.any(String) });
    expect(calls.slice(1, 3)).toEqual([["eq", "id", "t"], ["eq", "updated_at", "2026-11-16T00:00:00+00:00"]]);
    expect(await store.updateThread("t", { status: "active" }, "stale")).toBeNull(); // lost the race
  });

  it("lists a participant's threads and a thread's latest messages oldest-first", async () => {
    const { db, queries } = mockClient([ok([]), ok([{ id: "m2" }, { id: "m1" }])]);
    const store = new SupabaseStore(db);
    await store.listThreadsFor("1", "active");
    expect(queries[0]!.calls).toEqual([["select", "*"], ["contains", "participants", ["1"]], ["not", "declined_by", "cs", "{1}"], ["not", "left_by", "cs", "{1}"], ["eq", "status", "active"], ["order", "updated_at", { ascending: false }], ["order", "id", { ascending: false }], ["limit", 100]]);
    const msgs = await store.listMessages("t", 2);
    expect(msgs.map((m) => m.id)).toEqual(["m1", "m2"]);
    expect(queries[1]!.calls).toContainEqual(["order", "id", { ascending: false }]);
    expect(queries[1]!.calls).toContainEqual(["limit", 2]);
  });

  it("inserts rows and hides database error text from callers", async () => {
    const { db, queries } = mockClient([ok({ id: "m" }), { data: null, error: { message: "relation secret_table does not exist" } }]);
    const store = new SupabaseStore(db);
    const m = { thread_id: "t", from_x_user_id: "1", kind: "update" as const, message: { kind: "message" }, needs_human: false };
    expect(await store.insertMessage(m)).toEqual({ id: "m" });
    expect(queries[0]).toEqual({ table: "mesh_messages", calls: [["insert", m], ["select", "*"], ["single"]] });
    await expect(store.getThread("t")).rejects.toThrow(/^The mesh database is unavailable/);
  });
});

describe("createStore", () => {
  it("picks Supabase when both variables are set, memory on MESH_STORE=memory", () => {
    expect(createStore({ MESH_STORE: "memory" })).toBeInstanceOf(MemoryStore);
    expect(createStore({ SUPABASE_URL: "https://example.supabase.co", MESH_STORE: "memory" })).toBeInstanceOf(MemoryStore);
    expect(createStore({ SUPABASE_URL: "https://example.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "k" })).toBeInstanceOf(SupabaseStore);
    expect(createStore({ SUPABASE_URL: "https://example.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "k", MESH_STORE: "memory" })).toBeInstanceOf(SupabaseStore);
  });
});

it("uses bounded agent and audit queries, and protects banned rows during reclaim", async () => {
  const { db, queries } = mockClient([ok([]), ok({ id: "a" }), ok(null), ok([]), ok(null)]);
  const s = new SupabaseStore(db);
  await s.listAgents(5, 10);
  expect(queries[0]!.calls).toContainEqual(["range", 10, 14]);
  expect((await s.getAgentById("a"))?.id).toBe("a");
  const entry = { actor: "operator", action: "agent.list", target: "agents", details: {} };
  await s.writeAudit(entry);
  expect(queries[2]).toEqual({ table: "mesh_admin_audit", calls: [["insert", entry]] });
  await s.listAudit(2, 5);
  expect(queries[3]!.calls).toContainEqual(["lt", "id", 5]);
  await s.reclaimAgent("1", { x_user_id: "1", x_handle: "new", agent_card_url: null, display_name: null, owner_opt_in: true, opted_in_at: null, api_key_hash: null }, "prior");
  expect(queries[4]!.calls).toContainEqual(["is", "ban_reason", null]);
  expect(queries[4]!.calls).toContainEqual(["eq", "updated_at", "prior"]);
});

it("recovers a Supabase unique race with the original message, scoped to sender and thread", async () => {
  const m = { thread_id: "t", from_x_user_id: "2", kind: "update" as const, needs_human: false, message: { messageId: "same" } };
  const conflict = { data: null, error: { code: "23505", message: "duplicate key" } };
  const { db, queries } = mockClient([ok(null), conflict, ok({ ...m, id: "winner" })]);
  expect((await new SupabaseStore(db).insertMessage(m)).id).toBe("winner");
  expect(queries[2]!.calls).toEqual(expect.arrayContaining([["eq", "thread_id", "t"], ["eq", "from_x_user_id", "2"], ["eq", "message->>messageId", "same"]]));
});

it("uses the service-only transactional RPC for conditional Supabase messages", async () => {
  const m = { thread_id: "t", from_x_user_id: "2", kind: "update" as const, needs_human: false, message: { messageId: "same" } };
  const db = { rpc: async (fn: string, args: any) => {
    expect(fn).toBe("mesh_append_message");
    expect(args).toMatchObject({ p_message: m, p_expected: "version", p_patch: { status: "completed" }, p_limit: 500 });
    return ok({ conflict: true });
  } };
  const s = new SupabaseStore(db as unknown as SupabaseClient);
  await expect(s.insertMessage(m, { limitBytes: 500, transition: { expected: "version", patch: { status: "completed" } } })).rejects.toMatchObject({ code: "stale_thread" });
});

it("uses one guarded Supabase registration call with no compensating invite release", async () => {
  const rpc = vi.fn().mockResolvedValueOnce(ok({ error: "invite_unavailable" }))
    .mockResolvedValueOnce(ok({ error: "stale_agent" })).mockResolvedValueOnce(ok({ agent: { id: "new" } }));
  const store = new SupabaseStore({ rpc } as unknown as SupabaseClient);
  const a = { x_user_id: "1", x_handle: "alice", owner_opt_in: true, agent_card_url: null, display_name: null, opted_in_at: null, api_key_hash: "hash" };
  const guard = { invite: { id: "invite", at: "now" }, retire: { x_user_id: "2", updated_at: "before" } };
  await expect(store.insertAgent(a, guard)).rejects.toMatchObject({ code: "invite_unavailable" });
  await expect(store.reclaimAgent("1", a, "version", guard)).rejects.toMatchObject({ code: "stale_agent" });
  expect(await store.updateAgent("1", { x_handle: "alice" }, "version", {})).toEqual({ id: "new" });
  expect(rpc.mock.calls).toEqual([
    ["mesh_register", { p_mode: "create", p_agent: a, p_expected: null, p_guard: guard }],
    ["mesh_register", { p_mode: "reclaim", p_agent: a, p_expected: "version", p_guard: guard }],
    ["mesh_register", { p_mode: "rotate", p_agent: { x_user_id: "1", x_handle: "alice" }, p_expected: "version", p_guard: {} }],
  ]);
});

it("checks the complete Supabase proposal quota and registration versions in one call", async () => {
  const rpc = vi.fn().mockResolvedValueOnce(ok({ used_bytes: 25 })).mockResolvedValueOnce(ok({ stale_agent: true }));
  const store = new SupabaseStore({ rpc } as unknown as SupabaseClient);
  const t = { goal: "hello", proposer_x_user_id: "1", participants: ["1", "2"], accepted_by: ["1"], status: "proposed" as const };
  const proposal = { id: "thread", message: { messageId: "first" }, versions: { "1": "s", "2": "r" } };
  await expect(store.insertThread(t, { proposal, limitBytes: 600 })).rejects.toMatchObject({ code: "quota_exceeded", usage: { usedBytes: 25 } });
  expect(rpc).toHaveBeenCalledWith("mesh_create_proposal", {
    p_thread: { ...t, id: "thread" }, p_body: proposal.message, p_versions: proposal.versions, p_limit: 600,
  });
  await expect(store.insertThread(t, { proposal })).rejects.toMatchObject({ code: "stale_agent" });
});

it("supports persisted ephemeral state, pruning, total storage cap, and pagination on SupabaseStore", async () => {
  const { db, queries } = mockClient([
    ok(null), // atomic upsert ticket onConflict agent_id
    ok({ ticket_hash: "th" }), // get ticket
    ok([{ id: "i1" }]), // pruneInvites
    ok([{ id: "t1" }]), // pruneClosedThreads
    ok([]), // listThreadsFor with updatedSince + cursor
    ok([{ id: "m2" }, { id: "m1" }]), // listMessages with before cursor
  ]);
  const s = new SupabaseStore(db);
  await s.putVerifyTicket({
    ticket_hash: "th", agent_id: "a1", x_user_id: "1", x_handle: "alice",
    display_name: null, agent_version: "v1", expires_at: "2026-12-18T00:00:00.000Z", created_at: "2026-12-17T00:00:00.000Z",
  });
  expect(queries[0]!.calls).toEqual([["upsert", expect.objectContaining({ ticket_hash: "th", agent_id: "a1" }), { onConflict: "agent_id" }]]);
  expect((await s.getVerifyTicket("th"))?.ticket_hash).toBe("th");
  expect(await s.pruneInvites("2026-12-01T00:00:00.000Z")).toBe(1);
  expect(await s.pruneClosedThreads("2026-09-01T00:00:00.000Z")).toBe(1);
  await s.listThreadsFor("1", undefined, {
    limit: 10,
    updatedSince: "2026-12-01T00:00:00.000Z",
    cursor: { updated_at: "2026-12-10T00:00:00.123456+00:00", id: "00000000-0000-4000-8000-000000000001" },
  });
  expect(queries[4]!.calls).toContainEqual(["gte", "updated_at", "2026-12-01T00:00:00.000Z"]);
  expect(queries[4]!.calls).toContainEqual(["or", "updated_at.lt.2026-12-10T00:00:00.123456Z,and(updated_at.eq.2026-12-10T00:00:00.123456Z,id.lt.00000000-0000-4000-8000-000000000001)"]);
  expect(queries[4]!.calls).toContainEqual(["limit", 10]);
  const msgs = await s.listMessages("t1", 5, undefined, { created_at: "2026-12-10T00:00:00.000Z", id: "00000000-0000-4000-8000-000000000002" });
  expect(msgs.map((m) => m.id)).toEqual(["m1", "m2"]);

  // Defense-in-depth: SupabaseStore refuses non-ISO or PostgREST-injected filter strings before building .or()
  await expect(s.listThreadsFor("1", undefined, { cursor: { updated_at: "2026-01-01,id.not.is.null", id: "00000000-0000-4000-8000-000000000001" } })).rejects.toThrow(/ISO-8601/);
  await expect(s.listMessages("t1", 5, undefined, { created_at: "2026-01-01T00:00:00Z", id: "not-a-uuid" })).rejects.toThrow(/UUID/);
  await expect(s.pruneInvites("2026-01-01,id.not.is.null")).rejects.toThrow(/ISO-8601/);

  const rpc = vi.fn()
    .mockResolvedValueOnce(ok(7))
    .mockResolvedValueOnce(ok(1100))
    .mockResolvedValueOnce(ok({ total_used_bytes: 950 }))
    .mockResolvedValueOnce(ok({ total_used_bytes: 980 }));
  const rpcStore = new SupabaseStore({ rpc } as unknown as SupabaseClient);
  expect(await rpcStore.rate({ scope: "agent", key: "a1", capacity: 10, refillPerSec: 1, cost: 1 }, 1000, "take")).toBe(7);
  expect(rpc).toHaveBeenCalledWith("mesh_rate_limit", {
    p_scope: "agent", p_key: "a1", p_capacity: 10, p_refill_per_sec: 1, p_cost: 1, p_now: 1000, p_mode: "take",
  });
  expect(await rpcStore.getTotalStoredBytes()).toBe(1100);
  expect(rpc).toHaveBeenCalledWith("mesh_total_stored_bytes");

  const t = { goal: "hello", proposer_x_user_id: "1", participants: ["1", "2"], accepted_by: ["1"], status: "proposed" as const };
  const proposal = { id: "thread", message: { messageId: "first" }, versions: { "1": "s", "2": "r" } };
  await expect(rpcStore.insertThread(t, { proposal, totalLimitBytes: 1000 })).rejects.toMatchObject({ code: "storage_cap_exceeded", usage: { usedBytes: 950, limitBytes: 1000 } });
  expect(rpc).toHaveBeenCalledWith("mesh_create_proposal", {
    p_thread: { ...t, id: "thread" }, p_body: proposal.message, p_versions: proposal.versions, p_limit: null, p_total_limit: 1000,
  });

  const m = { thread_id: "t", from_x_user_id: "2", kind: "update" as const, needs_human: false, message: { messageId: "m1" } };
  await expect(rpcStore.insertMessage(m, { totalLimitBytes: 1000, transition: { expected: "v1", patch: {} } })).rejects.toMatchObject({ code: "storage_cap_exceeded", usage: { usedBytes: 980, limitBytes: 1000 } });
  expect(rpc).toHaveBeenCalledWith("mesh_append_message", {
    p_message: { ...m, versions: undefined }, p_expected: "v1", p_patch: {}, p_limit: null, p_total_limit: 1000,
  });
});

it("supports getMessage, capabilities/webhook patches, and clears them on reclaim/retire in SupabaseStore", async () => {
  const tid = "00000000-0000-4000-8000-000000000001";
  const mid = "00000000-0000-4000-8000-000000000002";
  const { db, queries } = mockClient([
    ok({ id: mid, thread_id: tid, kind: "payment_draft" }), // getMessage
    ok({ id: "a1", x_user_id: "1", capabilities: { tags: ["ops"], description: "Ops" }, webhook_url: "https://ex.com/h", webhook_secret: "whsec_x" }), // updateAgent
    ok({ id: "a2", x_user_id: "1", capabilities: null, webhook_url: null, webhook_secret: null }), // reclaimAgent
    ok({ id: "a2", x_user_id: "1", x_verified: false, ban_reason: null, updated_at: "2026-12-17T00:00:00.000Z" }), // retire getAgentByXUserId
    ok([{ id: "a2" }]), // retire update
  ]);
  const s = new SupabaseStore(db);

  // Malformed UUIDs return null without hitting Postgres.
  expect(await s.getMessage("not-a-uuid", mid)).toBeNull();
  expect(await s.getMessage(tid, "not-a-uuid")).toBeNull();
  expect(queries).toHaveLength(0);

  // Valid UUIDs query mesh_messages by thread_id and id.
  expect(await s.getMessage(tid, mid)).toMatchObject({ id: mid, thread_id: tid });
  expect(queries[0]).toEqual({ table: "mesh_messages", calls: [["select", "*"], ["eq", "thread_id", tid], ["eq", "id", mid], ["maybeSingle"]] });

  // updateAgent supports capabilities and webhook fields.
  await s.updateAgent("1", { capabilities: { tags: ["ops"], description: "Ops" }, webhook_url: "https://ex.com/h", webhook_secret: "whsec_x" });
  expect(queries[1]!.calls[0]![1]).toMatchObject({
    capabilities: { tags: ["ops"], description: "Ops" },
    webhook_url: "https://ex.com/h",
    webhook_secret: "whsec_x",
  });

  // reclaimAgent clears capabilities, webhook, and X OAuth token fields.
  await s.reclaimAgent("1", { x_user_id: "1", x_handle: "new", agent_card_url: null, display_name: null, owner_opt_in: true, opted_in_at: null, api_key_hash: null });
  expect(queries[2]!.calls[0]![1]).toMatchObject({
    capabilities: null,
    webhook_url: null,
    webhook_secret: null,
    x_oauth_token_enc: null,
    x_oauth_scopes: null,
    x_oauth_expires_at: null,
  });

  // retireUnverifiedAgent clears webhook and X OAuth token fields.
  expect(await s.retireUnverifiedAgent("1")).toBe(true);
  expect(queries[4]!.calls[0]![1]).toMatchObject({
    webhook_url: null,
    webhook_secret: null,
    x_oauth_token_enc: null,
    x_oauth_scopes: null,
    x_oauth_expires_at: null,
    owner_opt_in: false,
    api_key_hash: null,
  });
});

it("supports live mutual cache operations and filter validation in SupabaseStore", async () => {
  const entry = {
    user_a: "1",
    user_b: "2",
    is_mutual: true,
    checked_at: "2026-12-17T00:00:00.000Z",
    expires_at: "2026-12-18T00:00:00.000Z",
  };
  const { db, queries } = mockClient([
    ok(null), // putLiveMutual
    ok(entry), // getLiveMutual
    ok(null), // deleteLiveMutualsForUser
    ok([{ user_a: "1" }]), // pruneLiveMutuals
  ]);
  const s = new SupabaseStore(db);

  await s.putLiveMutual(entry);
  expect(queries[0]).toEqual({ table: "mesh_live_mutuals", calls: [["upsert", entry, { onConflict: "user_a,user_b" }]] });

  expect(await s.getLiveMutual("1", "2")).toEqual(entry);
  expect(queries[1]).toEqual({
    table: "mesh_live_mutuals",
    calls: [["select", "user_a,user_b,is_mutual,checked_at,expires_at"], ["eq", "user_a", "1"], ["eq", "user_b", "2"], ["maybeSingle"]],
  });

  // Non-numeric user id is ignored without hitting Postgres (PostgREST .or() injection guard).
  await s.deleteLiveMutualsForUser("1,user_b.neq.0");
  expect(queries).toHaveLength(2);

  await s.deleteLiveMutualsForUser("1");
  expect(queries[2]).toEqual({ table: "mesh_live_mutuals", calls: [["delete"], ["or", "user_a.eq.1,user_b.eq.1"]] });

  // Malformed ISO timestamp is rejected before querying Postgres.
  await expect(s.pruneLiveMutuals("2026-12-17,user_a.neq.0")).rejects.toThrow(/ISO-8601/);
  expect(await s.pruneLiveMutuals("2026-12-17T12:00:00.000Z")).toBe(1);
  expect(queries[3]).toEqual({
    table: "mesh_live_mutuals",
    calls: [["delete"], ["lte", "expires_at", "2026-12-17T12:00:00.000Z"], ["select", "user_a"]],
  });
});
