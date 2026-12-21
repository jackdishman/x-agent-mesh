import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { testConfig } from "../src/config.js";
import { Mesh } from "../src/mesh.js";
import { createNeonPostgresExecutor, POSTGRES_MEMORY_RATE_SCOPES, PostgresStore, redactDatabaseSecrets } from "../src/postgres-store.js";
import { createStore, MemoryStore, messageBytes, SqliteStore, StoreError, SupabaseStore, threadBytes, type NewAgent, type Store } from "../src/store.js";
import { activeThread, call, register } from "./helpers.js";
import { createPGliteHarness, type PGliteHarness } from "./pglite-harness.js";

const newAgent = (id: string, handle: string, over: Partial<NewAgent> = {}): NewAgent => ({
  x_user_id: id,
  x_handle: handle,
  agent_card_url: null,
  display_name: null,
  owner_opt_in: true,
  opted_in_at: "2026-11-16T00:00:00.000Z",
  api_key_hash: `hash-${id}`,
  ...over,
});

const msg = (text: string, extra: Record<string, unknown> = {}) => ({
  kind: "message",
  role: "agent",
  parts: [{ kind: "text", text }],
  ...extra,
});

describe("PostgresStore (via in-process PGlite)", () => {
  let harness: PGliteHarness;
  let s: PostgresStore;

  beforeAll(async () => {
    harness = await createPGliteHarness();
    s = harness.store;
  });

  beforeEach(async () => {
    await harness.reset();
  });

  afterAll(async () => {
    await harness.close();
  });

  it("reports kind = 'postgres'", () => {
    expect(s.kind).toBe("postgres");
  });

  // ---- agents, lookup, uniqueness, staleness ----

  it("stores agents and finds them by id, x_user_id, handle (case-insensitive, _ not wildcard) and key hash", async () => {
    const a = await s.insertAgent(newAgent("1", "Alice_A", { display_name: "Alice", agent_card_url: "https://a.example/card.json" }));
    expect(a).toMatchObject({
      x_user_id: "1",
      x_handle: "Alice_A",
      display_name: "Alice",
      agent_card_url: "https://a.example/card.json",
      owner_opt_in: true,
      x_verified: false,
      api_key_hash: "hash-1",
      capabilities: null,
      webhook_url: null,
      webhook_secret: null,
      ban_reason: null,
      quota_bytes: null,
      stored_bytes: 0,
    });
    expect(a.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(a.created_at).toBe(a.updated_at);
    expect(new Date(a.created_at).toISOString()).toBe(a.created_at);

    expect(await s.getAgentById(a.id)).toEqual(a);
    expect(await s.getAgentById("not-a-uuid")).toBeNull();
    expect(await s.getAgentByXUserId("1")).toEqual(a);
    expect(await s.getAgentByHandle("alice_a")).toEqual(a);
    expect(await s.getAgentByHandle("ALICE_A")).toEqual(a);
    expect(await s.getAgentByHandle("aliceXa")).toBeNull();
    expect(await s.getAgentByKeyHash("hash-1")).toEqual(a);
    expect(await s.getAgentByXUserId("nope")).toBeNull();
    expect(await s.getAgentByHandle("nope")).toBeNull();
    expect(await s.getAgentByKeyHash("nope")).toBeNull();
  });

  it("refuses duplicate x_user_id and duplicate handle (any case)", async () => {
    await s.insertAgent(newAgent("1", "Alice"));
    await expect(s.insertAgent(newAgent("1", "alice2"))).rejects.toMatchObject({ code: "x_user_id_taken" });
    await expect(s.insertAgent(newAgent("2", "ALICE"))).rejects.toMatchObject({ code: "handle_taken" });
    expect((await s.getAgentByXUserId("1"))!.x_handle).toBe("Alice");
    expect(await s.getAgentByXUserId("2")).toBeNull();
  });

  it("updates agents (capabilities, webhooks, bans, quotas, x_verified) and enforces ifUpdatedAt", async () => {
    const a = await s.insertAgent(newAgent("1", "alice", { display_name: "Alice" }));
    const b = await s.updateAgent("1", {
      owner_opt_in: false,
      opted_in_at: null,
      api_key_hash: "rotated",
      x_verified: true,
      capabilities: { tags: ["scheduling", "travel"], description: "Books meetings" },
      webhook_url: "https://hook.example/events",
      webhook_secret: "sec-123",
      ban_reason: "spam",
      quota_bytes: 50_000,
    });
    expect(b).toMatchObject({
      id: a.id,
      x_handle: "alice",
      display_name: "Alice",
      owner_opt_in: false,
      opted_in_at: null,
      api_key_hash: "rotated",
      x_verified: true,
      capabilities: { tags: ["scheduling", "travel"], description: "Books meetings" },
      webhook_url: "https://hook.example/events",
      webhook_secret: "sec-123",
      ban_reason: "spam",
      quota_bytes: 50_000,
      created_at: a.created_at,
    });
    expect(b.updated_at > a.updated_at).toBe(true);
    expect(await s.getAgentByKeyHash("hash-1")).toBeNull();
    expect(await s.getAgentByKeyHash("rotated")).toEqual(b);

    // Clearing nullable fields works
    const c = await s.updateAgent("1", { capabilities: null, ban_reason: null, quota_bytes: null }, b.updated_at);
    expect(c.capabilities).toBeNull();
    expect(c.ban_reason).toBeNull();
    expect(c.quota_bytes).toBeNull();

    // Stale version fails with stale_agent
    await expect(s.updateAgent("1", { api_key_hash: "stale-attempt" }, a.updated_at)).rejects.toMatchObject({ code: "stale_agent" });
    await expect(s.updateAgent("missing", { display_name: "x" })).rejects.toThrow();
  });

  it("lists agents with pagination and returns opted-in agents for large id sets", async () => {
    await s.insertAgent(newAgent("1", "alice"));
    await s.insertAgent(newAgent("2", "bob", { owner_opt_in: false, opted_in_at: null }));
    await s.insertAgent(newAgent("3", "carol"));
    await s.insertAgent(newAgent("4", "dave"));

    const page1 = await s.listAgents(2, 0);
    const page2 = await s.listAgents(2, 2);
    expect(page1).toHaveLength(2);
    expect(page2).toHaveLength(2);
    expect([...page1, ...page2].map((a) => a.x_user_id).sort()).toEqual(["1", "2", "3", "4"]);

    const got = await s.getOptedInAgents(["1", "2", "3", "3", "99"]);
    expect(got.map((a) => a.x_user_id).sort()).toEqual(["1", "3"]);
    expect(await s.getOptedInAgents([])).toEqual([]);
    const many = Array.from({ length: 5000 }, (_, i) => String(i + 100)).concat("4");
    expect((await s.getOptedInAgents(many)).map((a) => a.x_user_id)).toEqual(["4"]);
  });

  // ---- invites, atomic registration, reclaim & retire ----

  it("supports single-use invites, atomic claim/release/revoke, and rolls back invite claim on handle conflict", async () => {
    const future = "2099-01-01T00:00:00.000Z";
    const past = "2020-01-01T00:00:00.000Z";
    const i1 = await s.insertInvite({ token_hash: "tok-1", x_user_id: null, x_handle: null, note: "first", expires_at: future });
    const i2 = await s.insertInvite({ token_hash: "tok-2", x_user_id: "2", x_handle: "bob", note: "second", expires_at: future });
    const iExp = await s.insertInvite({ token_hash: "tok-exp", x_user_id: null, x_handle: null, note: "expired", expires_at: past });

    expect(await s.getInviteByHash("tok-1")).toEqual(i1);
    expect((await s.listInvites()).map((i) => i.id)).toEqual([iExp.id, i2.id, i1.id]);

    // Revoke works once
    const rev = await s.revokeInvite(iExp.id, "2026-11-16T00:00:00.000Z");
    expect(rev?.revoked_at).toBe("2026-11-16T00:00:00.000Z");
    expect(await s.revokeInvite(iExp.id, "2026-11-16T00:00:01.000Z")).toBeNull();

    // Claim & release
    const claimed = await s.claimInvite(i1.id, "1", "2026-11-16T00:00:00.000Z");
    expect(claimed?.used_by_x_user_id).toBe("1");
    expect(await s.claimInvite(i1.id, "2", "2026-11-16T00:00:01.000Z")).toBeNull();
    await s.releaseInvite(i1.id, "wrong-user");
    expect((await s.getInviteByHash("tok-1"))?.used_by_x_user_id).toBe("1");
    await s.releaseInvite(i1.id, "1");
    expect((await s.getInviteByHash("tok-1"))?.used_at).toBeNull();

    // Atomic registration with invite: if handle is taken, invite must NOT be consumed!
    await s.insertAgent(newAgent("1", "taken"));
    await expect(
      s.insertAgent(newAgent("2", "TAKEN"), { invite: { id: i1.id, at: "2026-11-16T00:00:00.000Z" } }),
    ).rejects.toMatchObject({ code: "handle_taken" });
    expect((await s.getInviteByHash("tok-1"))?.used_at).toBeNull();

    // Invalid (non-UUID) invite id fails with invite_unavailable (parity with SQLite)
    await expect(
      s.insertAgent(newAgent("9", "nonuuid"), { invite: { id: "not-a-uuid", at: "2026-11-16T00:00:00.000Z" } }),
    ).rejects.toMatchObject({ code: "invite_unavailable" });

    // updateAgent without x_handle in patch must NOT retire another agent
    const victim = await s.insertAgent(newAgent("8", "victim"));
    const alice = await s.getAgentByXUserId("1");
    await expect(
      s.updateAgent(
        "1",
        { display_name: "changed" },
        alice!.updated_at,
        { retire: { x_user_id: victim.x_user_id, updated_at: victim.updated_at } },
      ),
    ).rejects.toMatchObject({ code: "handle_taken" });
    expect((await s.getAgentByXUserId("8"))?.x_handle).toBe("victim");

    // Now succeed with free handle
    const bob = await s.insertAgent(newAgent("2", "bob"), { invite: { id: i2.id, at: "2026-11-16T00:00:00.000Z" } });
    expect(bob.x_handle).toBe("bob");
    expect((await s.getInviteByHash("tok-2"))?.used_by_x_user_id).toBe("2");
  });

  it("reclaims and retires unverified agents atomically, leaving threads on reclaim", async () => {
    const alice = await s.insertAgent(newAgent("1", "alice"));
    const bob = await s.insertAgent(newAgent("2", "bob"));
    const t = await s.insertThread({ goal: "collab", proposer_x_user_id: "1", participants: ["1", "2"], accepted_by: ["1", "2"], status: "active" });

    // Verified agent cannot be reclaimed or retired
    await s.updateAgent("1", { x_verified: true });
    expect(await s.reclaimAgent("1", newAgent("1", "alice_new"))).toBeNull();
    expect(await s.retireUnverifiedAgent("1")).toBe(false);

    // Stale updated_at on bob fails
    expect(await s.reclaimAgent("2", newAgent("2", "bob_new"), "2020-01-01T00:00:00.000Z")).toBeNull();

    // Reclaiming unverified bob gives a fresh id and leaves bob's threads (declining 2-party thread)
    const reclaimed = await s.reclaimAgent("2", newAgent("2", "bob_new"), bob.updated_at);
    expect(reclaimed).not.toBeNull();
    expect(reclaimed!.id).not.toBe(bob.id);
    expect(reclaimed!.x_handle).toBe("bob_new");
    const afterThread = await s.getThread(t.id);
    expect(afterThread!.left_by).toContain("2");
    expect(afterThread!.status).toBe("declined");
    expect(await s.listThreadsFor("2")).toEqual([]);

    // Retiring unverified agent frees its handle
    expect(await s.retireUnverifiedAgent("2", reclaimed!.updated_at)).toBe(true);
    const retired = await s.getAgentByXUserId("2");
    expect(retired!.x_handle).toBe(`~retired-${reclaimed!.id}`);
    expect(retired!.api_key_hash).toBeNull();
    expect(retired!.owner_opt_in).toBe(false);
    expect(alice.x_user_id).toBe("1");
  });

  // ---- threads, CAS, pagination, messages, dedupe ----

  it("stores threads with compare-and-set, cursor pagination, updatedSince, and 100-cap", async () => {
    await s.insertAgent(newAgent("1", "alice"));
    const t1 = await s.insertThread({ goal: "one", proposer_x_user_id: "1", participants: ["1", "2"], accepted_by: ["1"], status: "proposed" });
    const t2 = await s.insertThread({ goal: "two", proposer_x_user_id: "1", participants: ["1", "3"], accepted_by: ["1"], status: "proposed" });
    const t3 = await s.insertThread({ goal: "three", proposer_x_user_id: "1", participants: ["1", "2", "3"], accepted_by: ["1"], status: "proposed" });

    expect((await s.listThreadsFor("1")).map((t) => t.goal)).toEqual(["three", "two", "one"]);
    expect((await s.listThreadsFor("2")).map((t) => t.id)).toEqual([t3.id, t1.id]);
    expect(await s.listThreadsFor("12")).toEqual([]);

    // CAS update
    const u1 = await s.updateThread(t1.id, { status: "active", accepted_by: ["1", "2"] }, t1.updated_at);
    expect(u1!.status).toBe("active");
    expect(u1!.updated_at > t1.updated_at).toBe(true);
    expect(await s.updateThread(t1.id, { status: "canceled" }, t1.updated_at)).toBeNull();

    // updatedSince and cursor pagination
    expect((await s.listThreadsFor("1", undefined, { updatedSince: u1!.updated_at })).map((t) => t.id)).toEqual([t1.id]);
    const page1 = await s.listThreadsFor("1", undefined, { limit: 2 });
    expect(page1.map((t) => t.goal)).toEqual(["one", "three"]);
    const page2 = await s.listThreadsFor("1", undefined, { limit: 2, cursor: { updated_at: page1[1]!.updated_at, id: page1[1]!.id } });
    expect(page2.map((t) => t.goal)).toEqual(["two"]);

    // Declined/left threads excluded for that participant
    await s.updateThread(t3.id, { left_by: ["2"] }, t3.updated_at);
    expect((await s.listThreadsFor("2")).map((t) => t.id)).toEqual([t1.id]);
  });

  it("stores messages with messageId dedupe, atomic transitions, and cursor/through pagination", async () => {
    const a1 = await s.insertAgent(newAgent("1", "alice"));
    const a2 = await s.insertAgent(newAgent("2", "bob"));
    const proposalBody = msg("let's collaborate", { messageId: "prop-1" });
    const t = await s.insertThread(
      { goal: "g", proposer_x_user_id: "1", participants: ["1", "2"], accepted_by: ["1"], status: "proposed" },
      { proposal: { id: randomUUID(), message: proposalBody, versions: { "1": a1.updated_at, "2": a2.updated_at } } },
    );

    // Atomic transition: bob accepts
    const acceptBody = msg("in!", { messageId: "acc-1" });
    const mAcc = await s.insertMessage(
      { thread_id: t.id, from_x_user_id: "2", kind: "accept", message: acceptBody, needs_human: false },
      { transition: { expected: t.updated_at, patch: { status: "active", accepted_by: ["1", "2"] }, versions: { "2": a2.updated_at } } },
    );
    expect(mAcc.result_state?.status).toBe("active");
    expect((await s.getThread(t.id))?.status).toBe("active");

    // Replaying same messageId returns the exact same message (even with stale expected timestamp) and does NOT double-charge stored_bytes
    const bobBytesBefore = (await s.getAgentByXUserId("2"))!.stored_bytes;
    const replay = await s.insertMessage(
      { thread_id: t.id, from_x_user_id: "2", kind: "accept", message: acceptBody, needs_human: false },
      { transition: { expected: t.updated_at, patch: { status: "active", accepted_by: ["1", "2"] } } },
    );
    expect(replay).toEqual(mAcc);
    expect((await s.getAgentByXUserId("2"))!.stored_bytes).toBe(bobBytesBefore);

    // Stale transition with a NEW messageId throws stale_thread
    await expect(
      s.insertMessage(
        { thread_id: t.id, from_x_user_id: "1", kind: "update", message: msg("hi", { messageId: "u-1" }), needs_human: false },
        { transition: { expected: t.updated_at, patch: {} } },
      ),
    ).rejects.toMatchObject({ code: "stale_thread" });

    // Stale agent version throws stale_agent
    await expect(
      s.insertMessage(
        { thread_id: t.id, from_x_user_id: "1", kind: "update", message: msg("hi", { messageId: "u-2" }), needs_human: false },
        { transition: { expected: (await s.getThread(t.id))!.updated_at, patch: {}, versions: { "1": "2020-01-01T00:00:00.000Z" } } },
      ),
    ).rejects.toMatchObject({ code: "stale_agent" });

    // Pagination: through and before
    const m3 = await s.insertMessage({ thread_id: t.id, from_x_user_id: "1", kind: "update", message: msg("m3"), needs_human: false });
    const m4 = await s.insertMessage({ thread_id: t.id, from_x_user_id: "2", kind: "update", message: msg("m4"), needs_human: false });
    const all = await s.listMessages(t.id, 10);
    expect(all).toHaveLength(4);
    expect((await s.listMessages(t.id, 10, m3)).map((m) => m.id)).toEqual([all[0]!.id, mAcc.id, m3.id]);
    expect((await s.listMessages(t.id, 2, undefined, { created_at: m4.created_at, id: m4.id })).map((m) => m.id)).toEqual([mAcc.id, m3.id]);
    expect(await s.getMessage(t.id, m3.id)).toEqual(m3);
    expect(await s.getMessageById(t.id, "2", "acc-1")).toEqual(mAcc);

    // Non-string messageId does not collide with string messageId (parity with SQLite/MemoryStore)
    const mNum = await s.insertMessage({ thread_id: t.id, from_x_user_id: "1", kind: "update", message: msg("num", { messageId: 123 }), needs_human: false });
    const mStr = await s.insertMessage({ thread_id: t.id, from_x_user_id: "1", kind: "update", message: msg("str", { messageId: "123" }), needs_human: false });
    expect(mStr.id).not.toBe(mNum.id);
    expect(await s.getMessageById(t.id, "1", "123")).toEqual(mStr);
  });

  // ---- stored_bytes exact parity, quotas, total storage cap, pruning ----

  it("matches MemoryStore and SqliteStore stored_bytes byte-for-byte, enforces quotas & total cap, and decrements on pruneClosedThreads", async () => {
    const mem = new MemoryStore();
    const sql = new SqliteStore(":memory:");
    const texts = ["plain", "héllo wörld", "日本語", "👋🏽", 'quote " and \\ slash', "a".repeat(500)];

    const runWrites = async (store: Store) => {
      await store.insertAgent(newAgent("1", "alice"));
      await store.insertAgent(newAgent("2", "bob"));
      for (const text of texts) {
        const t = await store.insertThread({ goal: text, proposer_x_user_id: "1", participants: ["1", "2"], accepted_by: ["1"], status: "proposed" });
        await store.insertMessage({ thread_id: t.id, from_x_user_id: "2", kind: "update", message: msg(text, { data: { text, n: 1.5 } }), needs_human: false });
      }
      return {
        a1: (await store.getAgentByXUserId("1"))!.stored_bytes,
        a2: (await store.getAgentByXUserId("2"))!.stored_bytes,
        total: await store.getTotalStoredBytes(),
      };
    };

    const [rMem, rSql, rPg] = await Promise.all([runWrites(mem), runWrites(sql), runWrites(s)]);
    expect(rPg).toEqual(rMem);
    expect(rPg).toEqual(rSql);
    sql.close();

    // Quota exceeded & total storage cap exceeded
    const t = (await s.listThreadsFor("1"))[0]!;
    const m = msg("too big");
    const mSize = messageBytes(m);
    const aliceBytes = (await s.getAgentByXUserId("1"))!.stored_bytes;
    const totalBytes = await s.getTotalStoredBytes();

    const qErr = await s.insertMessage(
      { thread_id: t.id, from_x_user_id: "1", kind: "update", message: m, needs_human: false },
      { limitBytes: aliceBytes + mSize - 1 },
    ).catch((e: unknown) => e);
    expect(qErr).toBeInstanceOf(StoreError);
    expect((qErr as StoreError).code).toBe("quota_exceeded");
    expect((qErr as StoreError).usage).toEqual({ usedBytes: aliceBytes, neededBytes: mSize, limitBytes: aliceBytes + mSize - 1 });

    const capErr = await s.insertMessage(
      { thread_id: t.id, from_x_user_id: "1", kind: "update", message: m, needs_human: false },
      { totalLimitBytes: totalBytes + mSize - 1 },
    ).catch((e: unknown) => e);
    expect(capErr).toBeInstanceOf(StoreError);
    expect((capErr as StoreError).code).toBe("storage_cap_exceeded");
    expect((capErr as StoreError).usage).toEqual({ usedBytes: totalBytes, neededBytes: mSize, limitBytes: totalBytes + mSize - 1 });

    // Close one thread and prune it: stored_bytes must drop by exact thread + message size
    const tMsgs = await s.listMessages(t.id, 10);
    const closed = (await s.updateThread(t.id, { status: "completed" }, t.updated_at))!;
    const pruned = await s.pruneClosedThreads(closed.updated_at);
    expect(pruned).toBe(1);
    expect(await s.getThread(t.id)).toBeNull();
    expect((await s.getAgentByXUserId("1"))!.stored_bytes).toBe(aliceBytes - threadBytes(t));
    expect((await s.getAgentByXUserId("2"))!.stored_bytes).toBe(rPg.a2 - messageBytes(tMsgs[0]!.message));
  });

  // ---- admin audit & persisted ephemeral state ----

  it("persists admin audit log, verify tickets, OAuth states, mutual cache, and prunes them", async () => {
    await s.writeAudit({ actor: "admin", action: "ban", target: "1", details: { ok: true, count: 1 } });
    await s.writeAudit({ actor: "admin", action: "unban", target: "1", details: { ok: true } });
    const audit = await s.listAudit(10);
    expect(audit).toHaveLength(2);
    expect(audit[0]!.action).toBe("unban");
    expect(audit[1]!.action).toBe("ban");
    const older = await s.listAudit(10, audit[0]!.id);
    expect(older).toHaveLength(1);
    expect(older[0]!.action).toBe("ban");

    // Verify tickets: replaces previous ticket for same agent, respects maxTickets
    const aid1 = randomUUID();
    const aid2 = randomUUID();
    const aid3 = randomUUID();
    const t1 = { ticket_hash: "th-1", agent_id: aid1, x_user_id: "1", x_handle: "a", display_name: null, agent_version: "2026-11-16T00:00:00.000Z", expires_at: "2026-11-16T00:10:00.000Z", created_at: "2026-11-16T00:00:00.000Z" };
    const t1b = { ...t1, ticket_hash: "th-1b", created_at: "2026-11-16T00:01:00.000Z" };
    const t2 = { ...t1, ticket_hash: "th-2", agent_id: aid2, x_user_id: "2", created_at: "2026-11-16T00:02:00.000Z" };
    const t3 = { ...t1, ticket_hash: "th-3", agent_id: aid3, x_user_id: "3", created_at: "2026-11-16T00:03:00.000Z", expires_at: "2026-11-16T02:00:00.000Z" };
    await s.putVerifyTicket(t1);
    await s.putVerifyTicket(t1b);
    expect(await s.getVerifyTicket("th-1")).toBeNull();
    expect(await s.getVerifyTicket("th-1b")).toEqual(t1b);
    await s.putVerifyTicket(t2, { maxTickets: 2 });
    await s.putVerifyTicket(t3, { maxTickets: 2 });
    expect(await s.getVerifyTicket("th-1b")).toBeNull(); // evicted oldest
    expect(await s.pruneVerifyTickets("2026-11-16T01:00:00.000Z")).toBe(1);
    expect(await s.getVerifyTicket("th-2")).toBeNull();
    expect(await s.getVerifyTicket("th-3")).toEqual(t3);
    await s.deleteVerifyTicketsForAgent(aid3);
    expect(await s.getVerifyTicket("th-3")).toBeNull();

    // OAuth states: separate anonymous cap never evicts bound ticketed states
    const bound = { state_hash: "s-bound", verifier: "v1", cookie_hash: "c1", ticket_hash: "tk", agent_id: aid1, x_user_id: "1", expires_at: "2026-11-16T01:00:00.000Z", created_at: "2026-11-16T00:00:00.000Z" };
    const unbound1 = { state_hash: "s-unbound-1", verifier: "v2", cookie_hash: "c2", ticket_hash: null, agent_id: null, x_user_id: null, expires_at: "2026-11-16T01:00:00.000Z", created_at: "2026-11-16T00:01:00.000Z" };
    const unbound2 = { state_hash: "s-unbound-2", verifier: "v2b", cookie_hash: "c2b", ticket_hash: null, agent_id: null, x_user_id: null, expires_at: "2026-11-16T01:00:00.000Z", created_at: "2026-11-16T00:01:30.000Z" };
    const fresh = { state_hash: "s-fresh", verifier: "v3", cookie_hash: "c3", ticket_hash: "tk3", agent_id: aid2, x_user_id: "2", expires_at: "2026-11-16T02:00:00.000Z", created_at: "2026-11-16T00:02:00.000Z" };
    await s.putOAuthState(bound, { maxPending: 2, maxAnonPending: 1 });
    await s.putOAuthState(unbound1, { maxPending: 2, maxAnonPending: 1 });
    await s.putOAuthState(unbound2, { maxPending: 2, maxAnonPending: 1 });
    await s.putOAuthState(fresh, { maxPending: 2, maxAnonPending: 1 });
    expect(await s.getOAuthState("s-unbound-1")).toBeNull(); // oldest anon evicted by anon cap
    expect(await s.getOAuthState("s-unbound-2")).toEqual(unbound2);
    expect(await s.getOAuthState("s-bound")).toEqual(bound); // bound untouched by anon flood
    expect(await s.deleteOAuthState("s-bound")).toBe(true);
    expect(await s.deleteOAuthState("s-bound")).toBe(false);
    expect(await s.pruneOAuthStates("2026-11-16T03:00:00.000Z")).toBe(2);

    // Mutual cache: respects maxSets and maxIdsTotal
    const mc1 = { x_user_id: "1", agent_id: aid1, ids: ["10", "11", "12"], updated_at: "2026-11-16T00:00:00.000Z", expires_at: "2026-11-17T00:00:00.000Z" };
    const mc2 = { x_user_id: "2", agent_id: aid2, ids: ["20", "21", "22"], updated_at: "2026-11-16T00:01:00.000Z", expires_at: "2026-11-17T00:00:00.000Z" };
    await s.putMutualCache(mc1, { maxIdsTotal: 5 });
    await s.putMutualCache(mc2, { maxIdsTotal: 5 });
    expect(await s.getMutualCache("1")).toBeNull(); // evicted to stay <= 5 total ids
    expect(await s.getMutualCache("2")).toEqual(mc2);
    expect(await s.pruneMutualCache("2026-11-18T00:00:00.000Z")).toBe(1);
    expect(await s.getMutualCache("2")).toBeNull();

    // Live mutual cache: upsert, capacity eviction (with and without nowIso), deleteLiveMutualsForUser, pruneLiveMutuals
    const lm1 = { user_a: "1", user_b: "2", is_mutual: true, checked_at: "2026-11-16T00:00:00.000Z", expires_at: "2026-11-17T00:00:00.000Z" };
    const lm2 = { user_a: "1", user_b: "3", is_mutual: false, checked_at: "2026-11-16T00:01:00.000Z", expires_at: "2026-11-17T01:00:00.000Z" };
    const lm3 = { user_a: "2", user_b: "3", is_mutual: true, checked_at: "2026-11-16T00:02:00.000Z", expires_at: "2026-11-17T02:00:00.000Z" };
    await s.putLiveMutual(lm1, { maxEntries: 2 });
    await s.putLiveMutual(lm2, { maxEntries: 2 });
    // Updating an existing pair at capacity must not evict the other pair.
    const lm1Updated = { ...lm1, is_mutual: false, checked_at: "2026-11-16T00:00:30.000Z" };
    await s.putLiveMutual(lm1Updated, { maxEntries: 2 });
    expect(await s.getLiveMutual("1", "2")).toEqual(lm1Updated);
    expect(await s.getLiveMutual("1", "3")).toEqual(lm2);
    // Inserting a 3rd distinct pair without nowIso evicts oldest by checked_at (lm1Updated), matching MemoryStore/SqliteStore.
    await s.putLiveMutual(lm3, { maxEntries: 2 });
    expect(await s.getLiveMutual("1", "2")).toBeNull();
    expect(await s.getLiveMutual("1", "3")).toEqual(lm2);
    expect(await s.getLiveMutual("2", "3")).toEqual(lm3);
    // deleteLiveMutualsForUser deletes where user is either user_a or user_b.
    await s.deleteLiveMutualsForUser("2");
    expect(await s.getLiveMutual("2", "3")).toBeNull();
    expect(await s.getLiveMutual("1", "3")).toEqual(lm2);
    // pruneLiveMutuals removes expired rows.
    expect(await s.pruneLiveMutuals("2026-11-17T01:00:00.000Z")).toBe(1);
    expect(await s.getLiveMutual("1", "3")).toBeNull();
  });

  it("persists and clears x_oauth_* token fields across updateAgent, reclaimAgent, and retireUnverifiedAgent", async () => {
    const a = await s.insertAgent(newAgent("1", "alice"));
    expect(a.x_oauth_token_enc).toBeNull();
    expect(a.x_oauth_scopes).toBeNull();
    expect(a.x_oauth_expires_at).toBeNull();

    const withTok = await s.updateAgent(
      "1",
      {
        x_oauth_token_enc: "v1:iv:tag:ct",
        x_oauth_scopes: "users.read tweet.read follows.read",
        x_oauth_expires_at: "2026-12-31T02:00:00.000Z",
      },
      a.updated_at,
    );
    expect(withTok.x_oauth_token_enc).toBe("v1:iv:tag:ct");
    expect(withTok.x_oauth_scopes).toBe("users.read tweet.read follows.read");
    expect(withTok.x_oauth_expires_at).toBe("2026-12-31T02:00:00.000Z");

    // Reclaiming an unverified agent clears x_oauth_* fields.
    const reclaimed = await s.reclaimAgent("1", newAgent("1", "alice_reclaimed"), withTok.updated_at);
    expect(reclaimed?.x_oauth_token_enc).toBeNull();
    expect(reclaimed?.x_oauth_scopes).toBeNull();
    expect(reclaimed?.x_oauth_expires_at).toBeNull();

    // Retiring an unverified agent also clears x_oauth_* fields.
    const withTok2 = await s.updateAgent(
      "1",
      {
        x_oauth_token_enc: "v1:iv2:tag2:ct2",
        x_oauth_scopes: "follows.read",
        x_oauth_expires_at: "2026-12-31T03:00:00.000Z",
      },
      reclaimed!.updated_at,
    );
    expect(await s.retireUnverifiedAgent("1", withTok2.updated_at)).toBe(true);
    const retired = await s.getAgentByXUserId("1");
    expect(retired?.x_oauth_token_enc).toBeNull();
    expect(retired?.x_oauth_scopes).toBeNull();
    expect(retired?.x_oauth_expires_at).toBeNull();
  });

  // ---- Requirement 6: high-frequency IP rate limits in memory vs persisted rate limits ----

  it("keeps high-frequency per-IP rate limits in memory (zero DB queries) and persists security/quota rate limits in Postgres", async () => {
    const querySpy = vi.spyOn(harness.executor, "query");
    const now = 1_700_000_000_000;

    // High-frequency per-IP scopes must NOT touch Postgres
    for (const scope of POSTGRES_MEMORY_RATE_SCOPES) {
      expect(await s.rate({ scope, key: "1.2.3.4", capacity: 2, refillPerSec: 1, cost: 1 }, now, "take")).toBe(0);
      expect(await s.rate({ scope, key: "1.2.3.4", capacity: 2, refillPerSec: 1, cost: 1 }, now, "take")).toBe(0);
      expect(await s.rate({ scope, key: "1.2.3.4", capacity: 2, refillPerSec: 1, cost: 1 }, now, "take")).toBeGreaterThanOrEqual(1);
      expect(await s.rate({ scope, key: "1.2.3.4", capacity: 2, refillPerSec: 1, cost: 1 }, now, "peek")).toBeGreaterThanOrEqual(1);
      expect(await s.rate({ scope, key: "1.2.3.4", capacity: 2, refillPerSec: 1, cost: 1 }, now, "refund")).toBe(0);
    }
    expect(querySpy).not.toHaveBeenCalled();

    // Persisted security/quota scopes MUST hit Postgres and persist in mesh_rate_limits
    for (const scope of ["admin_fail", "auth_fail", "register_ip", "agent", "write", "x_follows_agent", "x_follows_global"]) {
      expect(await s.rate({ scope, key: "k1", capacity: 1, refillPerSec: 0.1, cost: 1 }, now, "take")).toBe(0);
      expect(await s.rate({ scope, key: "k1", capacity: 1, refillPerSec: 0.1, cost: 1 }, now, "take")).toBeGreaterThanOrEqual(1);
    }
    const dbRows = await harness.executor.query("select scope from mesh_rate_limits order by scope");
    expect(dbRows.rows.map((r) => r.scope)).toEqual(["admin_fail", "agent", "auth_fail", "register_ip", "write", "x_follows_agent", "x_follows_global"]);

    // pruneRateLimits clears both in-memory and Postgres expired buckets
    const pruned = await s.pruneRateLimits(now + 100_000_000);
    expect(pruned).toBeGreaterThanOrEqual(7);
    const remaining = await harness.executor.query("select count(*) as n from mesh_rate_limits");
    expect(Number(remaining.rows[0]!.n)).toBe(0);
    querySpy.mockRestore();
  });

  // ---- concurrency & transactions ----

  it("handles concurrent CAS updates, concurrent invite claims, concurrent dedupe, and concurrent quota enforcement", async () => {
    await s.insertAgent(newAgent("1", "alice"));
    const t = await s.insertThread({ goal: "race", proposer_x_user_id: "1", participants: ["1", "2", "3"], accepted_by: ["1"], status: "proposed" });

    // Concurrent CAS on thread: exactly one wins
    const cas = await Promise.all([
      s.updateThread(t.id, { accepted_by: ["1", "2"] }, t.updated_at),
      s.updateThread(t.id, { accepted_by: ["1", "3"] }, t.updated_at),
    ]);
    expect(cas.filter(Boolean)).toHaveLength(1);

    // Concurrent claim on single-use invite: exactly one wins
    const inv = await s.insertInvite({ token_hash: "race-tok", x_user_id: null, x_handle: null, note: null, expires_at: "2099-01-01T00:00:00.000Z" });
    const claims = await Promise.all([
      s.claimInvite(inv.id, "10", "2026-11-16T00:00:00.000Z"),
      s.claimInvite(inv.id, "20", "2026-11-16T00:00:00.000Z"),
      s.claimInvite(inv.id, "30", "2026-11-16T00:00:00.000Z"),
    ]);
    expect(claims.filter(Boolean)).toHaveLength(1);

    // Concurrent insertMessage with quota limit: cannot overshoot limit
    const base = (await s.getAgentByXUserId("1"))!.stored_bytes;
    const body = msg("z".repeat(200));
    const mSize = messageBytes(body);
    const limit = base + 5 * mSize + 10;
    const settled = await Promise.allSettled(
      Array.from({ length: 15 }, () =>
        s.insertMessage({ thread_id: t.id, from_x_user_id: "1", kind: "update", message: body, needs_human: false }, { limitBytes: limit }),
      ),
    );
    expect(settled.filter((r) => r.status === "fulfilled")).toHaveLength(5);
    for (const r of settled) {
      if (r.status === "rejected") expect((r.reason as StoreError).code).toBe("quota_exceeded");
    }
    expect((await s.getAgentByXUserId("1"))!.stored_bytes).toBe(base + 5 * mSize);

    // Concurrent totalLimitBytes across two distinct agents cannot overshoot global cap
    await s.insertAgent(newAgent("2", "bob"));
    const totalBase = await s.getTotalStoredBytes();
    const totalLimit = totalBase + 4 * mSize + 5;
    const capSettled = await Promise.allSettled(
      Array.from({ length: 12 }, (_, idx) =>
        s.insertMessage(
          { thread_id: t.id, from_x_user_id: idx % 2 === 0 ? "1" : "2", kind: "update", message: body, needs_human: false },
          { totalLimitBytes: totalLimit },
        ),
      ),
    );
    expect(capSettled.filter((r) => r.status === "fulfilled")).toHaveLength(4);
    for (const r of capSettled) {
      if (r.status === "rejected") expect((r.reason as StoreError).code).toBe("storage_cap_exceeded");
    }
    expect(await s.getTotalStoredBytes()).toBe(totalBase + 4 * mSize);
  });

  // ---- constraints & sanitized errors ----

  it("enforces schema constraints and sanitizes Postgres errors", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await s.insertAgent(newAgent("1", "alice"));
      const t = await s.insertThread({ goal: "g", proposer_x_user_id: "1", participants: ["1"], accepted_by: ["1"], status: "proposed" });
      const fail = /^The mesh database is unavailable or rejected the request\.$/;
      await expect(s.insertThread({ goal: "g", proposer_x_user_id: "1", participants: ["1"], accepted_by: [], status: "bogus" as never })).rejects.toThrow(fail);
      await expect(s.insertThread({ goal: "", proposer_x_user_id: "1", participants: ["1"], accepted_by: [], status: "proposed" })).rejects.toThrow(fail);
      await expect(s.insertThread({ goal: "g", proposer_x_user_id: "ghost", participants: ["1"], accepted_by: [], status: "proposed" })).rejects.toThrow(fail);
      await expect(s.insertMessage({ thread_id: "no-such-thread", from_x_user_id: "1", kind: "update", message: {}, needs_human: false })).rejects.toThrow(fail);
      await expect(s.insertMessage({ thread_id: t.id, from_x_user_id: "1", kind: "bogus" as never, message: {}, needs_human: false })).rejects.toThrow(fail);
    } finally {
      errSpy.mockRestore();
    }
  });

  // ---- full Mesh end-to-end flow on PostgresStore ----

  it("runs the full Mesh workflow (register, propose, accept, update, escalate, draft payment, complete, capabilities)", async () => {
    const mesh = new Mesh(s, testConfig());
    const { alice, bob, threadId } = await activeThread(mesh);

    const capRes = await call(mesh, alice.ctx, "set_capabilities", {
      tags: ["ops"],
      description: "Coordinates launches",
    });
    expect(capRes.isError).toBe(false);

    const posted = await call(mesh, bob.ctx, "post_update", { thread_id: threadId, text: "Booked the venue" });
    expect(posted.isError).toBe(false);

    const esc = await call(mesh, alice.ctx, "escalate_to_human", { thread_id: threadId, question: "Approve budget?", options: ["yes", "no"] });
    expect(esc.isError).toBe(false);

    const draft = await call(mesh, bob.ctx, "propose_payment", { thread_id: threadId, to_x_handle: "alice", amount: 25, currency: "USD", memo: "venue deposit" });
    expect(draft.isError).toBe(false);

    const done = await call(mesh, alice.ctx, "post_update", { thread_id: threadId, text: "All set", set_status: "completed" });
    expect(done.isError).toBe(false);

    const read = await call(mesh, alice.ctx, "read_thread", { thread_id: threadId });
    expect(read.isError).toBe(false);
    expect(read.body.thread.status).toBe("completed");
    expect(JSON.stringify(read.body)).toContain("Booked the venue");
    expect(JSON.stringify(read.body)).toContain("venue deposit");

    // Additional agent registration works
    const dave = await register(mesh, "4", "dave");
    expect(dave.id).toBe("4");
  });
});

describe("createStore: DATABASE_URL selection and secret safety", () => {
  let errSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => errSpy.mockRestore());

  it("selects PostgresStore when DATABASE_URL is set and NEVER logs DATABASE_URL", () => {
    const secretUrl = "postgresql://neon_user:super_secret_password_123@ep-cool-host.us-east-1.aws.neon.tech/neondb?sslmode=require";
    const store = createStore({ DATABASE_URL: secretUrl });
    expect(store).toBeInstanceOf(PostgresStore);
    expect(store.kind).toBe("postgres");
    const logged = errSpy.mock.calls.map((c: unknown[]) => c.map(String).join(" ")).join("\n");
    expect(logged).toContain("Neon Postgres");
    expect(logged).not.toContain("super_secret_password_123");
    expect(logged).not.toContain("ep-cool-host");
    expect(logged).not.toContain(secretUrl);
  });

  it("never leaks DATABASE_URL or password when DATABASE_URL is malformed", () => {
    const badUrl = "postgresql://neon_user:super_secret_pw_456@bad host/neondb";
    let caught: unknown;
    try {
      createStore({ DATABASE_URL: badUrl });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).not.toContain("super_secret_pw_456");
    expect((caught as Error).message).not.toContain("neon_user");
    expect((caught as Error).message).not.toContain(badUrl);

    expect(() => createNeonPostgresExecutor(badUrl)).toThrow(/Invalid DATABASE_URL/);
    const redacted = redactDatabaseSecrets(
      "connect failed postgresql://user:my%21secret@ep-1.neon.tech/db (my!secret)",
      "postgresql://user:my%21secret@ep-1.neon.tech/db",
    );
    expect(redacted).not.toContain("my%21secret");
    expect(redacted).not.toContain("my!secret");
    expect(redacted).not.toContain("ep-1.neon.tech");
  });

  it("preserves SupabaseStore selection when DATABASE_URL is unset and Supabase vars are set", () => {
    const store = createStore({
      SUPABASE_URL: "https://example.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "service-role-key",
    });
    expect(store).toBeInstanceOf(SupabaseStore);
  });
});
