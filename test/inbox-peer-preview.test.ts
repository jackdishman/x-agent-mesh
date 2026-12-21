import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MemoryStore, SqliteStore, type Store } from "../src/store.js";
import { Mesh } from "../src/mesh.js";
import { testConfig } from "../src/config.js";
import { createPGliteHarness } from "./pglite-harness.js";
import { activeThread, call, trio } from "./helpers.js";

const PEER_NULL = {
  latest_peer_message_id: null,
  latest_peer_kind: null,
  latest_peer_from_x_user_id: null,
  latest_peer_at: null,
  untrusted_peer_preview: null,
};

async function lastMessage(mesh: Mesh, ctx: any, threadId: string) {
  const r = await call(mesh, ctx, "read_thread", { thread_id: threadId });
  const msgs = r.body.messages as any[];
  return msgs[msgs.length - 1];
}

async function itemFor(mesh: Mesh, ctx: any, threadId: string, args: Record<string, unknown> = {}) {
  const r = await call(mesh, ctx, "inbox", args);
  expect(r.isError, JSON.stringify(r.body)).toBe(false);
  return r.body.items.find((i: any) => i.thread_id === threadId);
}

/** The reported bug and its neighbours, run against whichever store backs the mesh. */
async function peerPreviewSuite(mesh: Mesh) {
  const t = await activeThread(mesh);
  const id = t.threadId;

  // Bob has seen everything so far.
  await call(mesh, t.bob.ctx, "inbox", { mark_seen: true });

  // Alice posts; Bob replies before marking the thread seen.
  const a = await call(mesh, t.alice.ctx, "post_update", { thread_id: id, text: "alice asks: friday or saturday?" });
  expect(a.isError, JSON.stringify(a.body)).toBe(false);
  const peerMsg = await lastMessage(mesh, t.bob.ctx, id);
  const b = await call(mesh, t.bob.ctx, "post_update", { thread_id: id, text: "bob replies: saturday" });
  expect(b.isError, JSON.stringify(b.body)).toBe(false);
  const ownMsg = await lastMessage(mesh, t.bob.ctx, id);

  const item = await itemFor(mesh, t.bob.ctx, id);
  expect(item.reasons).toEqual(["new_peer_message"]);
  // Existing fields keep their meaning: the thread's newest message, which is Bob's own reply.
  expect(item.latest_message_id).toBe(ownMsg.message_id ?? ownMsg.id);
  expect(item.latest_from_x_user_id).toBe("2");
  expect(item.untrusted_preview).toBe("bob replies: saturday");
  // New fields surface the unseen peer message.
  expect(item.latest_peer_message_id).toBe(peerMsg.message_id ?? peerMsg.id);
  expect(item.latest_peer_message_id).not.toBe(item.latest_message_id);
  expect(item.latest_peer_kind).toBe("update");
  expect(item.latest_peer_from_x_user_id).toBe("1");
  expect(item.latest_peer_at).toBe(peerMsg.created_at);
  expect(item.untrusted_peer_preview).toBe("alice asks: friday or saturday?");

  // Read-only by default: repeated calls keep reporting the peer message.
  const again = await itemFor(mesh, t.bob.ctx, id);
  expect(again.latest_peer_message_id).toBe(item.latest_peer_message_id);

  // mark_seen clears new_peer_message; the thread drops out of Bob's inbox.
  const marked = await call(mesh, t.bob.ctx, "inbox", { mark_seen: true });
  expect(marked.body.marked_seen).toBe(true);
  expect(marked.body.items.find((i: any) => i.thread_id === id).latest_peer_message_id).toBe(item.latest_peer_message_id);
  expect(await itemFor(mesh, t.bob.ctx, id)).toBeUndefined();

  // Alice sees Bob's reply as her new peer message, with matching latest and peer fields.
  const ai = await itemFor(mesh, t.alice.ctx, id);
  expect(ai.reasons).toEqual(["new_peer_message"]);
  expect(ai.latest_from_x_user_id).toBe("2");
  expect(ai.latest_peer_message_id).toBe(ai.latest_message_id);
  expect(ai.untrusted_peer_preview).toBe("bob replies: saturday");
}

describe("inbox peer preview (reported by @darkohh)", () => {
  it("surfaces the unseen peer message after the caller's own newer reply (memory store)", async () => {
    await peerPreviewSuite(new Mesh(new MemoryStore(), testConfig()));
  });

  it("surfaces the unseen peer message after the caller's own newer reply (SQLite)", async () => {
    const store = new SqliteStore(join(mkdtempSync(join(tmpdir(), "xam-peer-")), "m.db"));
    await peerPreviewSuite(new Mesh(store, testConfig()));
    (store as any).close?.();
  });

  it("surfaces the unseen peer message after the caller's own newer reply (Postgres / Neon migrations)", async () => {
    const h: any = await createPGliteHarness();
    await peerPreviewSuite(new Mesh(h.store as Store, testConfig()));
    await h.close?.();
  });

  it("picks the newest of several unseen peer messages, including from different participants", async () => {
    const mesh = new Mesh(new MemoryStore(), testConfig());
    const t = await trio(mesh);
    const p = await call(mesh, t.alice.ctx, "propose_goal", { goal: "Plan", participant_x_user_ids: ["2", "3"] });
    const id = p.body.thread.thread_id;
    await call(mesh, t.bob.ctx, "accept_goal", { thread_id: id, accept: true });
    await call(mesh, t.carol.ctx, "accept_goal", { thread_id: id, accept: true });
    await call(mesh, t.bob.ctx, "inbox", { mark_seen: true });

    await call(mesh, t.alice.ctx, "post_update", { thread_id: id, text: "first from alice" });
    await call(mesh, t.carol.ctx, "post_update", { thread_id: id, text: "second from carol" });
    const newestPeer = await lastMessage(mesh, t.bob.ctx, id);
    await call(mesh, t.bob.ctx, "post_update", { thread_id: id, text: "bob one" });
    await call(mesh, t.bob.ctx, "post_update", { thread_id: id, text: "bob two" });

    const item = await itemFor(mesh, t.bob.ctx, id);
    expect(item.reasons).toEqual(["new_peer_message"]);
    expect(item.untrusted_preview).toBe("bob two");
    expect(item.latest_peer_message_id).toBe(newestPeer.message_id ?? newestPeer.id);
    expect(item.latest_peer_from_x_user_id).toBe("3");
    expect(item.untrusted_peer_preview).toBe("second from carol");
  });

  it("cleans and truncates the peer preview, and handles a peer message with no text", async () => {
    const mesh = new Mesh(new MemoryStore(), testConfig());
    const t = await activeThread(mesh);
    const id = t.threadId;
    await call(mesh, t.bob.ctx, "inbox", { mark_seen: true });

    const long = "x".repeat(400);
    await call(mesh, t.alice.ctx, "post_update", { thread_id: id, text: "hidden\u200b chars\nand a newline " + long });
    await call(mesh, t.bob.ctx, "post_update", { thread_id: id, text: "ok" });
    let item = await itemFor(mesh, t.bob.ctx, id);
    expect(item.untrusted_peer_preview.startsWith("hidden chars and a newline ")).toBe(true);
    expect(item.untrusted_peer_preview).not.toContain("\u200b");
    expect(item.untrusted_peer_preview).toMatch(/… \(\d+ more characters\)$/);
    expect([...item.untrusted_peer_preview.split("…")[0]].length).toBe(280);

    // A data-only peer message: the preview is an empty string, not null (null means "no unseen peer message").
    await call(mesh, t.bob.ctx, "inbox", { mark_seen: true });
    await mesh.store.insertMessage({ thread_id: id, from_x_user_id: "1", kind: "update", needs_human: false, message: { role: "agent", parts: [{ kind: "data", data: { k: "v" } }], messageId: "data-only" } });
    await call(mesh, t.bob.ctx, "post_update", { thread_id: id, text: "noted" });
    item = await itemFor(mesh, t.bob.ctx, id);
    expect(item.reasons).toEqual(["new_peer_message"]);
    expect(item.latest_peer_from_x_user_id).toBe("1");
    expect(item.untrusted_peer_preview).toBe("");
  });

  it("keeps peer fields null for non-peer reasons and ignores the proposal itself", async () => {
    const mesh = new Mesh(new MemoryStore(), testConfig());
    const { alice, bob } = await trio(mesh);
    const p = await call(mesh, alice.ctx, "propose_goal", { goal: "Plan", participant_x_user_ids: ["2"] });
    const id = p.body.thread.thread_id;

    // Proposal waiting on Bob: the proposal is not a "peer message".
    let item = await itemFor(mesh, bob.ctx, id);
    expect(item.reasons).toEqual(["proposal_waiting_on_me"]);
    expect(item).toMatchObject(PEER_NULL);

    await call(mesh, bob.ctx, "accept_goal", { thread_id: id, accept: true });
    await call(mesh, bob.ctx, "inbox", { mark_seen: true });
    await call(mesh, alice.ctx, "inbox", { mark_seen: true });

    // needs_human raised by Bob himself: listed for Bob, but no unseen peer message.
    await call(mesh, bob.ctx, "post_update", { thread_id: id, text: "need a decision", needs_human: true });
    item = await itemFor(mesh, bob.ctx, id);
    expect(item.reasons).toContain("needs_human");
    expect(item.reasons).not.toContain("new_peer_message");
    expect(item).toMatchObject(PEER_NULL);
  });

  it("reports a payment draft for me as the peer message while unanswered, and null peer fields once only payment_draft_for_me remains", async () => {
    const mesh = new Mesh(new MemoryStore(), testConfig());
    const t = await activeThread(mesh);
    await call(mesh, t.bob.ctx, "inbox", { mark_seen: true });
    const d = await call(mesh, t.alice.ctx, "propose_payment", { thread_id: t.threadId, to_x_handle: "bob", amount: 1, currency: "USD", memo: "test" });
    expect(d.isError, JSON.stringify(d.body)).toBe(false);
    let item = await itemFor(mesh, t.bob.ctx, t.threadId);
    expect(item.reasons).toContain("payment_draft_for_me");
    expect(item.reasons).toContain("new_peer_message");
    expect(item.latest_peer_kind).toBe("payment_draft");
    expect(item.latest_peer_from_x_user_id).toBe("1");

    // Bob marks seen while the draft is still unanswered: only payment_draft_for_me remains, peer fields null.
    await call(mesh, t.bob.ctx, "inbox", { mark_seen: true });
    item = await itemFor(mesh, t.bob.ctx, t.threadId);
    expect(item).toBeDefined();
    expect(item.reasons).toEqual(["payment_draft_for_me"]);
    expect(item).toMatchObject(PEER_NULL);

    // Bob responds and marks seen: nothing left for Bob.
    await call(mesh, t.bob.ctx, "respond_payment_draft", { thread_id: t.threadId, draft_id: d.body.draft.draft_id, decision: "accept" });
    await call(mesh, t.bob.ctx, "inbox", { mark_seen: true });
    expect(await itemFor(mesh, t.bob.ctx, t.threadId)).toBeUndefined();
  });

  it("counter-proposals: the counter is the unseen peer message for the original proposer", async () => {
    const mesh = new Mesh(new MemoryStore(), testConfig());
    const { alice, bob } = await trio(mesh);
    const p = await call(mesh, alice.ctx, "propose_goal", { goal: "Plan", participant_x_user_ids: ["2"] });
    const id = p.body.thread.thread_id;
    await call(mesh, bob.ctx, "counter_proposal", { thread_id: id, note: "change" });
    const item = await itemFor(mesh, alice.ctx, id);
    expect(item.reasons).toContain("proposal_waiting_on_me");
    expect(item.reasons).toContain("new_peer_message");
    expect(item.latest_peer_kind).toBe("counter");
    expect(item.latest_peer_from_x_user_id).toBe("2");
  });

  it("with a truncated window, the peer fields follow the same 200-message window as new_peer_message", async () => {
    const mesh = new Mesh(new MemoryStore(), testConfig());
    const t = await activeThread(mesh);
    const id = t.threadId;
    await call(mesh, t.bob.ctx, "inbox", { mark_seen: true });
    await call(mesh, t.alice.ctx, "post_update", { thread_id: id, text: "old peer message" });
    for (let i = 0; i < 205; i++) {
      await mesh.store.insertMessage({ thread_id: id, from_x_user_id: "2", kind: "update", needs_human: false, message: { role: "agent", parts: [{ kind: "text", text: "own " + i }], messageId: "own" + i } });
    }
    // Bob raises needs_human himself so the thread is listed without a peer reason.
    const e = await call(mesh, t.bob.ctx, "escalate_to_human", { thread_id: id, question: "which day?" });
    expect(e.isError, JSON.stringify(e.body)).toBe(false);
    const item = await itemFor(mesh, t.bob.ctx, id);
    expect(item).toBeDefined();
    expect(item.messages_truncated).toBe(true);
    // The peer message fell outside the window, so it is not reported as new, and the peer fields agree.
    expect(item.reasons).not.toContain("new_peer_message");
    expect(item).toMatchObject(PEER_NULL);
  });
});

describe("inbox peer preview: seen watermark and truncation", () => {
  it("after mark_seen, a thread still listed for needs_human keeps null peer fields until a new peer message arrives", async () => {
    const mesh = new Mesh(new MemoryStore(), testConfig());
    const t = await activeThread(mesh);
    const id = t.threadId;
    await call(mesh, t.bob.ctx, "inbox", { mark_seen: true });
    await call(mesh, t.alice.ctx, "post_update", { thread_id: id, text: "please decide" });
    await call(mesh, t.bob.ctx, "escalate_to_human", { thread_id: id, question: "which day?" });
    let item = await itemFor(mesh, t.bob.ctx, id);
    expect(item.reasons).toEqual(["new_peer_message", "needs_human"]);
    expect(item.untrusted_peer_preview).toBe("please decide");

    await call(mesh, t.bob.ctx, "inbox", { mark_seen: true });
    item = await itemFor(mesh, t.bob.ctx, id);
    expect(item.reasons).toEqual(["needs_human"]);
    expect(item).toMatchObject(PEER_NULL);

    // A fresh peer message after the watermark shows up again, even behind Bob's own reply.
    await call(mesh, t.alice.ctx, "post_update", { thread_id: id, text: "one more thing" });
    await call(mesh, t.bob.ctx, "post_update", { thread_id: id, text: "looking" });
    item = await itemFor(mesh, t.bob.ctx, id);
    expect(item.reasons).toContain("new_peer_message");
    expect(item.untrusted_preview).toBe("looking");
    expect(item.untrusted_peer_preview).toBe("one more thing");
    expect(item.latest_peer_from_x_user_id).toBe("1");
  });

  it("with a truncated window, a peer message inside the latest 200 is still surfaced behind newer own messages", async () => {
    const mesh = new Mesh(new MemoryStore(), testConfig());
    const t = await activeThread(mesh);
    const id = t.threadId;
    await call(mesh, t.bob.ctx, "inbox", { mark_seen: true });
    for (let i = 0; i < 150; i++) {
      await mesh.store.insertMessage({ thread_id: id, from_x_user_id: "2", kind: "update", needs_human: false, message: { role: "agent", parts: [{ kind: "text", text: "own " + i }], messageId: "a" + i } });
    }
    await call(mesh, t.alice.ctx, "post_update", { thread_id: id, text: "peer inside window" });
    for (let i = 0; i < 60; i++) {
      await mesh.store.insertMessage({ thread_id: id, from_x_user_id: "2", kind: "update", needs_human: false, message: { role: "agent", parts: [{ kind: "text", text: "later " + i }], messageId: "b" + i } });
    }
    const item = await itemFor(mesh, t.bob.ctx, id);
    expect(item.messages_truncated).toBe(true);
    expect(item.reasons).toEqual(["new_peer_message"]);
    expect(item.untrusted_preview).toBe("later 59");
    expect(item.untrusted_peer_preview).toBe("peer inside window");
    expect(item.latest_peer_from_x_user_id).toBe("1");
  });
});
