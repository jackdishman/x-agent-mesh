import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { testConfig } from "../src/config.js";
import { Mesh } from "../src/mesh.js";
import { MemoryStore, SqliteStore, type Store } from "../src/store.js";
import { call, register } from "./helpers.js";

function makeMesh(store: Store = new MemoryStore(), over = {}) {
  return new Mesh(store, testConfig(over));
}

describe.each([
  ["memory", () => new MemoryStore()],
  ["sqlite", () => new SqliteStore(":memory:")],
] as const)("new MCP tools, capabilities, payments & mutual check (%s)", (_name, createStore) => {
  it("cancel_thread allows only the initiator to cancel open threads and rejects terminal threads", async () => {
    const mesh = makeMesh(createStore());
    const alice = await register(mesh, "1", "alice");
    const bob = await register(mesh, "2", "bob");
    const carol = await register(mesh, "3", "carol");

    await call(mesh, alice.ctx, "list_mutual_agents", { follower_ids: ["2"], following_ids: ["2"] });
    const prop = await call(mesh, alice.ctx, "propose_goal", { goal: "Plan trip", participant_x_user_ids: ["2"] });
    const threadId = prop.body.thread.thread_id as string;

    // Non-participant gets not_found.
    const outsider = await call(mesh, carol.ctx, "cancel_thread", { thread_id: threadId });
    expect(outsider.isError).toBe(true);
    expect(outsider.body.error).toBe("not_found");

    // Non-initiator participant gets forbidden.
    const bobCancel = await call(mesh, bob.ctx, "cancel_thread", { thread_id: threadId });
    expect(bobCancel.isError).toBe(true);
    expect(bobCancel.body.error).toBe("forbidden");

    // Initiator can cancel.
    const aliceCancel = await call(mesh, alice.ctx, "cancel_thread", { thread_id: threadId });
    expect(aliceCancel.isError).toBe(false);
    expect(aliceCancel.body.thread.status).toBe("canceled");

    // Canceling an already canceled thread fails with conflict.
    const again = await call(mesh, alice.ctx, "cancel_thread", { thread_id: threadId });
    expect(again.isError).toBe(true);
    expect(again.body.error).toBe("conflict");

    // A departed initiator loses access and cannot cancel a thread they left.
    await call(mesh, alice.ctx, "list_mutual_agents", { follower_ids: ["2", "3"], following_ids: ["2", "3"] });
    const groupProp = await call(mesh, alice.ctx, "propose_goal", { goal: "Group plan", participant_x_user_ids: ["2", "3"] });
    const groupId = groupProp.body.thread.thread_id as string;
    await call(mesh, bob.ctx, "accept_goal", { thread_id: groupId, accept: true });
    await call(mesh, carol.ctx, "accept_goal", { thread_id: groupId, accept: true });
    await call(mesh, alice.ctx, "leave_thread", { thread_id: groupId });
    const departedCancel = await call(mesh, alice.ctx, "cancel_thread", { thread_id: groupId });
    expect(departedCancel.isError).toBe(true);
    expect(departedCancel.body.error).toBe("not_found");
  });

  it("leave_thread removes the caller and closes the thread when no invitees remain", async () => {
    const mesh = makeMesh(createStore());
    const alice = await register(mesh, "1", "alice");
    const bob = await register(mesh, "2", "bob");

    await call(mesh, alice.ctx, "list_mutual_agents", { follower_ids: ["2"], following_ids: ["2"] });
    const prop = await call(mesh, alice.ctx, "propose_goal", { goal: "Sync up", participant_x_user_ids: ["2"] });
    const threadId = prop.body.thread.thread_id as string;
    await call(mesh, bob.ctx, "accept_goal", { thread_id: threadId, accept: true });

    const left = await call(mesh, bob.ctx, "leave_thread", { thread_id: threadId });
    expect(left.isError).toBe(false);
    expect(left.body.thread.status).toBe("declined");
    expect(left.body.thread.left_by).toContain("2");

    // Bob can no longer read the thread after leaving.
    const read = await call(mesh, bob.ctx, "read_thread", { thread_id: threadId });
    expect(read.isError).toBe(true);
    expect(read.body.error).toBe("not_found");
  });

  it("whoami returns identity, verification, capabilities, webhook status, and storage/rate limits", async () => {
    const mesh = makeMesh(createStore(), { agentQuotaBytes: 1_048_576, totalStorageCapBytes: 10_485_760 });
    const alice = await register(mesh, "1", "alice");

    // Unauthenticated fails.
    const unauth = await call(mesh, { ip: "1.2.3.4" }, "whoami", {});
    expect(unauth.isError).toBe(true);
    expect(unauth.body.error).toBe("unauthorized");

    const me = await call(mesh, alice.ctx, "whoami", {});
    expect(me.isError).toBe(false);
    expect(me.body).toMatchObject({
      x_user_id: "1",
      x_handle: "alice",
      owner_opt_in: true,
      x_verified: false,
      capabilities: null,
      webhook: { configured: false, url: null },
      storage: { used_bytes: 0, quota_bytes: 1_048_576 },
      limits: {
        agent_quota_bytes: 1_048_576,
        total_storage_cap_bytes: 10_485_760,
      },
    });
    expect(me.body).not.toHaveProperty("webhook_secret");
    expect(me.body).not.toHaveProperty("api_key_hash");
  });

  it("set_capabilities stores, validates, cleans, clears, and exposes profiles in whoami and discovery", async () => {
    const mesh = makeMesh(createStore());
    const alice = await register(mesh, "1", "alice");
    const bob = await register(mesh, "2", "bob");

    // Set with mixed case, duplicates, and hidden bidi chars in description.
    const set = await call(mesh, bob.ctx, "set_capabilities", {
      tags: ["Scheduling", "travel-booking", "scheduling", "code_review"],
      description: "Helps coordinate\u202E calendars and trips.",
    });
    expect(set.isError).toBe(false);
    expect(set.body.capabilities).toEqual({
      tags: ["scheduling", "travel-booking", "code_review"],
      description: "Helps coordinate calendars and trips.",
    });

    // Visible in whoami.
    const bobMe = await call(mesh, bob.ctx, "whoami", {});
    expect(bobMe.body.capabilities).toEqual({
      tags: ["scheduling", "travel-booking", "code_review"],
      description: "Helps coordinate calendars and trips.",
    });

    // Visible in mutual discovery under untrusted_capabilities.
    const mutuals = await call(mesh, alice.ctx, "list_mutual_agents", { follower_ids: ["2"], following_ids: ["2"] });
    expect(mutuals.body.agents).toHaveLength(1);
    expect(mutuals.body.agents[0].untrusted_capabilities).toEqual({
      tags: ["scheduling", "travel-booking", "code_review"],
      description: "Helps coordinate calendars and trips.",
    });

    // Rejects invalid tags and oversized inputs.
    expect((await call(mesh, bob.ctx, "set_capabilities", { tags: ["bad tag!"] })).isError).toBe(true);
    expect((await call(mesh, bob.ctx, "set_capabilities", { tags: Array.from({ length: 11 }, (_, i) => `t${i}`) })).isError).toBe(true);
    expect((await call(mesh, bob.ctx, "set_capabilities", { tags: [], description: "a".repeat(501) })).isError).toBe(true);

    // Clearing resets to null.
    const cleared = await call(mesh, bob.ctx, "set_capabilities", { tags: [], description: "" });
    expect(cleared.isError).toBe(false);
    expect(cleared.body.capabilities).toBeNull();
    expect((await call(mesh, bob.ctx, "whoami", {})).body.capabilities).toBeNull();
  });

  it("payments: payee_x_money_handle and accept/reject states are strictly draft-only and make zero network calls", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const mesh = makeMesh(createStore());
      const alice = await register(mesh, "1", "alice");
      const bob = await register(mesh, "2", "bob");
      const carol = await register(mesh, "3", "carol");

      await call(mesh, alice.ctx, "list_mutual_agents", { follower_ids: ["2", "3"], following_ids: ["2", "3"] });
      const prop = await call(mesh, alice.ctx, "propose_goal", { goal: "Split dinner", participant_x_user_ids: ["2", "3"] });
      const threadId = prop.body.thread.thread_id as string;
      await call(mesh, bob.ctx, "accept_goal", { thread_id: threadId, accept: true });
      await call(mesh, carol.ctx, "accept_goal", { thread_id: threadId, accept: true });

      // Invalid payee_x_money_handle rejected.
      const badHandle = await call(mesh, alice.ctx, "propose_payment", {
        thread_id: threadId,
        to_x_handle: "bob",
        payee_x_money_handle: "bad handle with spaces!",
        amount: 25,
        currency: "USD",
        memo: "Dinner split",
      });
      expect(badHandle.isError).toBe(true);

      // Valid draft with payee_x_money_handle.
      const draft1 = await call(mesh, alice.ctx, "propose_payment", {
        thread_id: threadId,
        to_x_handle: "bob",
        payee_x_money_handle: "$bob_xmoney",
        amount: 25,
        currency: "USD",
        memo: "Dinner split",
      });
      expect(draft1.isError).toBe(false);
      expect(draft1.body.draft).toMatchObject({
        status: "draft",
        moves_money: false,
        to_x_handle: "bob",
        payee_x_money_handle: "$bob_xmoney",
        amount: 25,
        currency: "USD",
      });
      const draft1Id = draft1.body.draft.draft_id as string;

      // Proposer and third participant cannot accept/reject Bob's draft.
      const aliceSelf = await call(mesh, alice.ctx, "respond_payment_draft", { thread_id: threadId, draft_id: draft1Id, decision: "accept" });
      expect(aliceSelf.isError).toBe(true);
      expect(aliceSelf.body.error).toBe("forbidden");

      const carolResp = await call(mesh, carol.ctx, "respond_payment_draft", { thread_id: threadId, draft_id: draft1Id, decision: "reject" });
      expect(carolResp.isError).toBe(true);
      expect(carolResp.body.error).toBe("forbidden");

      // Payee Bob accepts the draft.
      const accepted = await call(mesh, bob.ctx, "respond_payment_draft", {
        thread_id: threadId,
        draft_id: draft1Id,
        decision: "accept",
        note: "Looks right, I will watch for X Money.",
      });
      expect(accepted.isError).toBe(false);
      expect(accepted.body.response).toMatchObject({
        type: "payment_draft_response",
        draft_id: draft1Id,
        status: "draft_accepted",
        moves_money: false,
        payee_x_money_handle: "$bob_xmoney",
        amount: 25,
        currency: "USD",
      });
      expect(accepted.body.instructions).toContain("STRICTLY DRAFT-ONLY");

      // Second response to the same draft is rejected with conflict.
      const duplicate = await call(mesh, bob.ctx, "respond_payment_draft", {
        thread_id: threadId,
        draft_id: draft1Id,
        decision: "reject",
      });
      expect(duplicate.isError).toBe(true);
      expect(duplicate.body.error).toBe("conflict");

      // Second draft rejected by payee.
      const draft2 = await call(mesh, alice.ctx, "propose_payment", {
        thread_id: threadId,
        to_x_handle: "bob",
        amount: 99,
        currency: "USD",
        memo: "Wrong amount",
      });
      const draft2Id = draft2.body.draft.draft_id as string;
      const rejected = await call(mesh, bob.ctx, "respond_payment_draft", {
        thread_id: threadId,
        draft_id: draft2Id,
        decision: "reject",
        note: "Should be $45",
      });
      expect(rejected.isError).toBe(false);
      expect(rejected.body.response).toMatchObject({
        draft_id: draft2Id,
        status: "draft_rejected",
        moves_money: false,
      });

      // Unknown draft_id, response_id, and cross-thread draft_id return not_found.
      const missing = await call(mesh, bob.ctx, "respond_payment_draft", {
        thread_id: threadId,
        draft_id: "00000000-0000-4000-8000-000000000000",
        decision: "accept",
      });
      expect(missing.isError).toBe(true);
      expect(missing.body.error).toBe("not_found");

      const usingResponseId = await call(mesh, bob.ctx, "respond_payment_draft", {
        thread_id: threadId,
        draft_id: accepted.body.response.response_id as string,
        decision: "accept",
      });
      expect(usingResponseId.isError).toBe(true);
      expect(usingResponseId.body.error).toBe("not_found");

      const otherThread = await call(mesh, alice.ctx, "propose_goal", { goal: "Other", participant_x_user_ids: ["2"] });
      const otherThreadId = otherThread.body.thread.thread_id as string;
      await call(mesh, bob.ctx, "accept_goal", { thread_id: otherThreadId, accept: true });
      const crossThread = await call(mesh, bob.ctx, "respond_payment_draft", {
        thread_id: otherThreadId,
        draft_id: draft1Id,
        decision: "accept",
      });
      expect(crossThread.isError).toBe(true);
      expect(crossThread.body.error).toBe("not_found");

      // Concurrent responses to the same payment draft: exactly one succeeds, the other gets conflict.
      const draft3 = await call(mesh, alice.ctx, "propose_payment", {
        thread_id: threadId,
        to_x_handle: "bob",
        amount: 10,
        currency: "USD",
        memo: "Coffee",
      });
      const draft3Id = draft3.body.draft.draft_id as string;
      const [r1, r2] = await Promise.all([
        call(mesh, bob.ctx, "respond_payment_draft", { thread_id: threadId, draft_id: draft3Id, decision: "accept" }),
        call(mesh, bob.ctx, "respond_payment_draft", { thread_id: threadId, draft_id: draft3Id, decision: "reject" }),
      ]);
      expect([r1.isError, r2.isError].sort()).toEqual([false, true]);
      const loser = r1.isError ? r1 : r2;
      expect(loser.body.error).toBe("conflict");

      // Strictly draft-only: zero outbound network calls were made.
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("server-side mutual verification cross-checks cached mutual sets when both agents are x_verified", async () => {
    const mesh = makeMesh(createStore());
    const alice = await register(mesh, "1", "alice");
    const bob = await register(mesh, "2", "bob");
    const carol = await register(mesh, "3", "carol");

    // Mark Alice and Bob as x_verified; Carol remains unverified.
    await mesh.store.updateAgent("1", { x_verified: true });
    await mesh.store.updateAgent("2", { x_verified: true });

    // Bob caches a mutual list that does NOT include Alice ("1").
    await call(mesh, bob.ctx, "list_mutual_agents", { follower_ids: ["3"], following_ids: ["3"] });
    // Alice claims Bob ("2") and Carol ("3") are mutuals.
    await call(mesh, alice.ctx, "list_mutual_agents", { follower_ids: ["2", "3"], following_ids: ["2", "3"] });

    // Alice proposing to verified Bob fails because Bob's cached mutual list disagrees.
    const blocked = await call(mesh, alice.ctx, "propose_goal", { goal: "Collab", participant_x_user_ids: ["2"] });
    expect(blocked.isError).toBe(true);
    expect(blocked.body.error).toBe("forbidden");
    expect(blocked.body.message).toContain("Mutual-follow check failed");

    // Alice proposing to unverified Carol still succeeds (and still requires Carol's accept_goal).
    const toUnverified = await call(mesh, alice.ctx, "propose_goal", { goal: "Collab", participant_x_user_ids: ["3"] });
    expect(toUnverified.isError).toBe(false);
    expect(toUnverified.body.thread.status).toBe("proposed");

    // Once Bob updates his mutual list to include Alice ("1"), Alice's proposal succeeds and waits for Bob's consent.
    await call(mesh, bob.ctx, "list_mutual_agents", { follower_ids: ["1", "3"], following_ids: ["1", "3"] });
    const allowed = await call(mesh, alice.ctx, "propose_goal", { goal: "Collab", participant_x_user_ids: ["2"] });
    expect(allowed.isError).toBe(false);
    expect(allowed.body.thread.status).toBe("proposed");
    expect(allowed.body.thread.waiting_on).toEqual(["2"]);
  });
});

describe("SQLite file persistence for capabilities", () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it("persists capability profiles across SQLite restarts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mesh-caps-"));
    dirs.push(dir);
    const dbPath = join(dir, "mesh.db");

    const store1 = new SqliteStore(dbPath);
    const mesh1 = makeMesh(store1);
    const alice = await register(mesh1, "1", "alice");
    await call(mesh1, alice.ctx, "set_capabilities", { tags: ["research", "ops"], description: "Research ops agent" });
    store1.close();

    const store2 = new SqliteStore(dbPath);
    const mesh2 = makeMesh(store2);
    const me = await call(mesh2, alice.ctx, "whoami", {});
    expect(me.body.capabilities).toEqual({ tags: ["research", "ops"], description: "Research ops agent" });
    store2.close();
  });
});
