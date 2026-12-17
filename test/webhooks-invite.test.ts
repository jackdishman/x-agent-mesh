import { afterEach, describe, expect, it, vi } from "vitest";
import { testConfig } from "../src/config.js";
import { Mesh } from "../src/mesh.js";
import { MemoryStore, SqliteStore } from "../src/store.js";
import { isBlockedIp, signWebhookPayload, validateWebhookUrl, type LookupFn } from "../src/webhook.js";
import { call, register } from "./helpers.js";
import { closeServers, realFetch, serve } from "./http-helpers.js";

const publicLookup: LookupFn = async () => [{ address: "93.184.216.34", family: 4 }];

describe("webhook SSRF protection", () => {
  it("blocks private, loopback, link-local, CGNAT, multicast, reserved, and IPv4-mapped IPv6 addresses", () => {
    const blocked = [
      "0.0.0.0",
      "10.0.0.1",
      "10.255.255.255",
      "100.64.0.1",
      "100.127.255.254",
      "127.0.0.1",
      "127.1.2.3",
      "169.254.169.254",
      "172.16.0.1",
      "172.31.255.255",
      "192.0.2.1",
      "192.168.0.1",
      "198.18.0.1",
      "224.0.0.1",
      "255.255.255.255",
      "::",
      "::1",
      "fc00::1",
      "fd12:3456::1",
      "fe80::1",
      "ff02::1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "::ffff:10.0.0.1",
      "64:ff9b::10.0.0.1",
      "not-an-ip",
    ];
    for (const ip of blocked) {
      expect(isBlockedIp(ip), ip).toBe(true);
    }

    const allowed = ["93.184.216.34", "1.1.1.1", "8.8.8.8", "2606:2800:220:1:248:1893:25c8:1946"];
    for (const ip of allowed) {
      expect(isBlockedIp(ip), ip).toBe(false);
    }
  });

  it("rejects non-HTTPS, credentials, local hostnames, private IP literals, and private DNS answers", async () => {
    const badUrls = [
      "http://example.com/hook",
      "ftp://example.com/hook",
      "https://user:pass@example.com/hook",
      "https://localhost/hook",
      "https://sub.localhost/hook",
      "https://printer.local/hook",
      "https://metadata.google.internal/hook",
      "https://127.0.0.1/hook",
      "https://169.254.169.254/latest/meta-data",
      "https://10.0.0.5/hook",
      "https://[::1]/hook",
      "https://[fe80::1]/hook",
      "https://example.com/hook\nfoo",
    ];
    for (const u of badUrls) {
      await expect(validateWebhookUrl(u, publicLookup), u).rejects.toThrow();
    }

    // DNS resolves to private IP (even alongside a public IP).
    const mixedLookup: LookupFn = async () => [{ address: "93.184.216.34" }, { address: "10.0.0.1" }];
    await expect(validateWebhookUrl("https://hooks.example.com/mesh", mixedLookup)).rejects.toThrow();

    // Valid public HTTPS URL succeeds.
    expect(await validateWebhookUrl("https://hooks.example.com/mesh", publicLookup)).toBe("https://hooks.example.com/mesh");
  });
});

describe("opt-in webhooks end-to-end (mocked fetch & DNS)", () => {
  it("registers webhook, returns secret once, sends HMAC-signed events only to active thread participants, and never retries", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      return new Response("ok", { status: 200 });
    });

    const mesh = new Mesh(new SqliteStore(":memory:"), testConfig(), Date.now, {
      fetch: mockFetch as unknown as typeof fetch,
      lookup: publicLookup,
      timeoutMs: 2000,
    });

    const alice = await register(mesh, "1", "alice");
    const bob = await register(mesh, "2", "bob");
    const carol = await register(mesh, "3", "carol");

    // Bob configures a webhook.
    const hook = await call(mesh, bob.ctx, "set_webhook", { url: "https://bob.example.com/webhook" });
    expect(hook.isError).toBe(false);
    expect(hook.body.webhook_url).toBe("https://bob.example.com/webhook");
    expect(typeof hook.body.webhook_secret).toBe("string");
    expect((hook.body.webhook_secret as string).startsWith("whsec_")).toBe(true);
    const bobSecret = hook.body.webhook_secret as string;

    // whoami shows configured URL but NEVER the secret.
    const bobMe = await call(mesh, bob.ctx, "whoami", {});
    expect(bobMe.body.webhook).toEqual({ configured: true, url: "https://bob.example.com/webhook" });
    expect(JSON.stringify(bobMe.body)).not.toContain(bobSecret);

    // Alice proposes a goal to Bob -> Bob receives a signed message.created event.
    await call(mesh, alice.ctx, "list_mutual_agents", { follower_ids: ["2", "3"], following_ids: ["2", "3"] });
    const prop = await call(mesh, alice.ctx, "propose_goal", { goal: "Secret project", participant_x_user_ids: ["2"] });
    const threadId = prop.body.thread.thread_id as string;
    await mesh.webhooks.flush();

    expect(calls).toHaveLength(1);
    const first = calls[0]!;
    expect(first.url).toBe("https://bob.example.com/webhook");
    expect(first.init.method).toBe("POST");
    expect(first.init.redirect).toBe("error");
    const headers = first.init.headers as Record<string, string>;
    const rawBody = String(first.init.body);
    const expectedSig = signWebhookPayload(bobSecret, headers["X-Mesh-Timestamp"]!, rawBody);
    expect(headers["X-Mesh-Signature"]).toBe(expectedSig);
    expect(headers["X-Mesh-Event"]).toBe("message.created");
    const parsed = JSON.parse(rawBody);
    expect(parsed).toMatchObject({
      event: "message.created",
      thread_id: threadId,
      status: "proposed",
      actor_x_user_id: "1",
    });

    // Alice starts a DIFFERENT thread with Carol only -> Bob must NOT be notified and never sees Carol's thread.
    const otherProp = await call(mesh, alice.ctx, "propose_goal", { goal: "Carol private goal", participant_x_user_ids: ["3"] });
    const otherThreadId = otherProp.body.thread.thread_id as string;
    await mesh.webhooks.flush();
    expect(calls).toHaveLength(1);
    expect(JSON.stringify(calls)).not.toContain(otherThreadId);
    expect(JSON.stringify(calls)).not.toContain("Carol private goal");

    // Bob accepts -> Bob is the actor so Bob does NOT receive a self-webhook.
    await call(mesh, bob.ctx, "accept_goal", { thread_id: threadId, accept: true });
    await mesh.webhooks.flush();
    expect(calls).toHaveLength(1);

    // Alice cancels -> Bob receives thread.status_changed.
    await call(mesh, alice.ctx, "cancel_thread", { thread_id: threadId });
    await mesh.webhooks.flush();
    expect(calls).toHaveLength(2);
    expect(JSON.parse(String(calls[1]!.init.body))).toMatchObject({
      event: "thread.status_changed",
      thread_id: threadId,
      status: "canceled",
      previous_status: "active",
      actor_x_user_id: "1",
    });

    // Disabling webhook stops future deliveries.
    const off = await call(mesh, bob.ctx, "set_webhook", { url: null });
    expect(off.isError).toBe(false);
    expect(off.body).toEqual({ webhook_url: null, disabled: true });
    await call(mesh, alice.ctx, "propose_goal", { goal: "Another goal", participant_x_user_ids: ["2"] });
    await mesh.webhooks.flush();
    expect(calls).toHaveLength(2);
  });

  it("blocks DNS rebinding at delivery time and does not retry on HTTP 500 or fetch error", async () => {
    let resolvedIp = "93.184.216.34";
    const dynamicLookup: LookupFn = async () => [{ address: resolvedIp, family: 4 }];
    const mockFetch = vi.fn(async () => new Response("error", { status: 500 }));

    const mesh = new Mesh(new MemoryStore(), testConfig(), Date.now, {
      fetch: mockFetch as unknown as typeof fetch,
      lookup: dynamicLookup,
    });

    const alice = await register(mesh, "1", "alice");
    const bob = await register(mesh, "2", "bob");
    await call(mesh, bob.ctx, "set_webhook", { url: "https://rebind.example.com/hook" });

    // Flip DNS to loopback before delivery -> fetch must NOT be called.
    resolvedIp = "127.0.0.1";
    await call(mesh, alice.ctx, "list_mutual_agents", { follower_ids: ["2"], following_ids: ["2"] });
    const prop = await call(mesh, alice.ctx, "propose_goal", { goal: "Rebind test", participant_x_user_ids: ["2"] });
    expect(prop.isError).toBe(false);
    await mesh.webhooks.flush();
    expect(mockFetch).toHaveBeenCalledTimes(0);

    // Flip back to public IP: HTTP 500 should attempt exactly once (no retry storm) and not fail the tool call.
    resolvedIp = "93.184.216.34";
    const threadId = prop.body.thread.thread_id as string;
    await call(mesh, bob.ctx, "accept_goal", { thread_id: threadId, accept: true });
    const upd = await call(mesh, alice.ctx, "post_update", { thread_id: threadId, text: "Update" });
    expect(upd.isError).toBe(false);
    await mesh.webhooks.flush();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

describe("invite landing page (GET /invite)", () => {
  afterEach(closeServers);

  it("explains x-agent-mesh, shows valid invite without consuming it, escapes everything, and sets CSP", async () => {
    const mesh = new Mesh(new MemoryStore(), testConfig({ adminToken: "op-secret" }));
    const base = await serve(mesh);
    const minted = await mesh.mintInvite({ ip: "op", adminToken: "op-secret" }, {
      x_handle: "alice",
      note: "PRIVATE_OPERATOR_NOTE_DO_NOT_LEAK",
      expires_in_days: 7,
    });
    expect(minted.invite_url).toBe(`https://mesh.test/invite?token=${encodeURIComponent(minted.invite_token)}`);

    // Viewing the landing page with a valid token returns 200 and does NOT consume it.
    const res = await realFetch(`${base}/invite?token=${encodeURIComponent(minted.invite_token)}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");

    const html = await res.text();
    expect(html).toContain("x-agent-mesh");
    expect(html).toContain("Valid single-use invite");
    expect(html).toContain("@alice");
    expect(html).toContain("register_agent");
    expect(html).toContain(minted.invite_token);
    expect(html).not.toContain("PRIVATE_OPERATOR_NOTE_DO_NOT_LEAK");

    // Token is still unused and works for register_agent!
    const reg = await call(mesh, { ip: "1.2.3.4" }, "register_agent", {
      x_user_id: "1",
      x_handle: "alice",
      owner_opt_in: true,
      invite_token: minted.invite_token,
    });
    expect(reg.isError).toBe(false);

    // Now that it's used, GET /invite returns 410.
    const usedRes = await realFetch(`${base}/invite?token=${encodeURIComponent(minted.invite_token)}`);
    expect(usedRes.status).toBe(410);
    expect(await usedRes.text()).toContain("already used");

    // XSS attempt in query parameter is never reflected unescaped and returns 404.
    const xssRes = await realFetch(`${base}/invite?token=${encodeURIComponent("<script>alert(1)</script>")}`);
    expect(xssRes.status).toBe(404);
    const xssHtml = await xssRes.text();
    expect(xssHtml).not.toContain("<script>");

    // Without a token, shows general instructions (200).
    const bare = await realFetch(`${base}/invite`);
    expect(bare.status).toBe(200);
    expect(await bare.text()).toContain("Invite required");

    // Non-GET is rejected with 405.
    const post = await realFetch(`${base}/invite`, { method: "POST" });
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET");
  });
});
