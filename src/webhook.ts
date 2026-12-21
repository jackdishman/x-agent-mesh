// Opt-in per-agent webhook delivery: HTTPS-only, SSRF-safe (blocks private, loopback, link-local,
// CGNAT, multicast and reserved IPs both at registration and before delivery; pins the validated
// IP at the socket layer to defeat DNS rebinding; never follows redirects), HMAC-SHA256 signed with
// a per-agent secret, short timeout, single best-effort attempt (no retry storm). Payloads carry
// event metadata for the single thread only — never message bodies of other threads.
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { LIMITS } from "./config.js";
import type { MessageKind, ThreadStatus } from "./store.js";

export type WebhookEventType = "message.created" | "thread.status_changed";

export interface WebhookPayload {
  event: WebhookEventType;
  timestamp: string;
  thread_id: string;
  status: ThreadStatus;
  previous_status?: ThreadStatus;
  actor_x_user_id: string;
  message_id?: string;
  message_kind?: MessageKind;
  needs_human?: boolean;
}

export type LookupFn = (hostname: string, signal?: AbortSignal) => Promise<Array<{ address: string; family?: number }>>;
export type FetchFn = typeof globalThis.fetch;
export type HttpsRequestFn = typeof httpsRequest;

export interface WebhookDeliveryStatus {
  last_success_at: string | null;
  last_failure_at: string | null;
  last_error: string | null;
  last_delivery_id: string | null;
}

export interface WebhookDispatcherOptions {
  /** Optional custom fetch override (primarily for tests). When omitted, production delivery uses IP-pinned node:https. */
  fetch?: FetchFn;
  /** Optional custom node:https request override (primarily for tests of IP-pinned socket delivery). */
  request?: HttpsRequestFn;
  lookup?: LookupFn;
  timeoutMs?: number;
  dnsTimeoutMs?: number;
  maxInflightPerAgent?: number;
  hostCooldownBaseMs?: number;
  hostCooldownMaxMs?: number;
  hostCooldownThreshold?: number;
  now?: () => number;
}

export interface ResolvedWebhookTarget {
  url: URL;
  addresses: Array<{ address: string; family: 4 | 6 }>;
}

const BLOCKED_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa"];
const MAX_INFLIGHT = 200;
const MAX_INFLIGHT_PER_AGENT = 10;
const DNS_LOOKUP_TIMEOUT_MS = 2_000;
const DEFAULT_HOST_COOLDOWN_BASE_MS = 5_000;
const DEFAULT_HOST_COOLDOWN_MAX_MS = 300_000;
const DEFAULT_HOST_COOLDOWN_THRESHOLD = 3;
const MAX_HOST_COOLDOWNS = 2_000;
const MAX_AGENT_STATUS = 10_000;

export class WebhookDnsTimeoutError extends Error {
  constructor() {
    super("Webhook URL hostname could not be resolved (DNS lookup timed out).");
    this.name = "WebhookDnsTimeoutError";
  }
}

function parseIpv4(ip: string): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const parts = m.slice(1).map(Number) as [number, number, number, number];
  if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return parts;
}

function isBlockedIpv4(parts: [number, number, number, number]): boolean {
  const [a, b, c] = parts;
  if (a === 0) return true; // 0.0.0.0/8 unspecified
  if (a === 10) return true; // 10.0.0.0/8 private
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 6to4 relay anycast
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved / broadcast
  return false;
}

function expandIpv6(ip: string): number[] | null {
  const [head = "", tail] = ip.split("::") as [string, string | undefined];
  if (ip.indexOf("::") !== ip.lastIndexOf("::")) return null;
  const parsePart = (part: string): number[] | null => {
    if (part === "") return [];
    const out: number[] = [];
    for (const seg of part.split(":")) {
      const v4 = parseIpv4(seg);
      if (v4) {
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else if (/^[0-9a-f]{1,4}$/i.test(seg)) {
        out.push(parseInt(seg, 16));
      } else {
        return null;
      }
    }
    return out;
  };
  const h = parsePart(head);
  const t = tail === undefined ? [] : parsePart(tail);
  if (!h || !t) return null;
  const fill = 8 - h.length - t.length;
  if (tail === undefined ? fill !== 0 : fill < 1) return null;
  return [...h, ...Array<number>(fill).fill(0), ...t];
}

/** True when `raw` is not a public routable unicast IP address (fails closed on malformed input). */
export function isBlockedIp(raw: string): boolean {
  let s = raw.trim().toLowerCase();
  if (s.startsWith("[") && s.endsWith("]")) s = s.slice(1, -1);
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  const v = isIP(s);
  if (v === 4) {
    const parts = parseIpv4(s);
    return !parts || isBlockedIpv4(parts);
  }
  if (v === 6) {
    const g = expandIpv6(s);
    if (!g) return true;
    const isZeroPrefix = (n: number) => g.slice(0, n).every((x) => x === 0);
    // ::ffff:0:0/96 (IPv4-mapped IPv6): allow only if the mapped IPv4 is public unicast.
    if (isZeroPrefix(5) && g[5] === 0xffff) {
      return isBlockedIpv4([g[6]! >> 8, g[6]! & 255, g[7]! >> 8, g[7]! & 255]);
    }
    // Fail closed: only IANA Global Unicast (2000::/3) is globally routable IPv6.
    // This automatically blocks ::/96 (unspecified, ::1 loopback, IPv4-compatible ::a.b.c.d),
    // ::ffff:0:0:0/96 (IPv4-translated), 64:ff9b::/96 & 64:ff9b:1::/48 (NAT64), 100::/64 (discard),
    // fc00::/7 (ULA), fe80::/10 (link-local), fec0::/10 (site-local), ff00::/8 (multicast), and reserved blocks.
    if ((g[0]! & 0xe000) !== 0x2000) return true;
    // Block special-purpose / tunneling / documentation subnets inside 2000::/3:
    // 2001:0000::/32 (Teredo), 2001:0002::/48 (Benchmarking), 2001:0010::/28 & 2001:0020::/28 (ORCHID)
    if (g[0] === 0x2001 && g[1] === 0x0000) return true;
    if (g[0] === 0x2001 && g[1] === 0x0002 && g[2] === 0x0000) return true;
    if (g[0] === 0x2001 && (g[1]! & 0xfff0) === 0x0010) return true;
    if (g[0] === 0x2001 && (g[1]! & 0xfff0) === 0x0020) return true;
    // 2001:db8::/32 (documentation)
    if (g[0] === 0x2001 && g[1] === 0x0db8) return true;
    // 2002::/16 (6to4 — embeds IPv4 addresses and is deprecated)
    if (g[0] === 0x2002) return true;
    // 3fff::/20 (RFC 9637 documentation)
    if (g[0] === 0x3fff && (g[1]! & 0xf000) === 0x0000) return true;
    return false;
  }
  return true;
}

/**
 * Resolves A and AAAA records using a dedicated c-ares `Resolver` with bounded timeout and tries,
 * cancelling in-flight queries when `signal` aborts so slow nameservers cannot exhaust libuv's
 * DNS threadpool.
 */
export const defaultLookup: LookupFn = async (hostname, signal) => {
  if (signal?.aborted) throw new WebhookDnsTimeoutError();
  const resolver = new Resolver({ timeout: 1_000, tries: 1 });
  const onAbort = () => {
    try {
      resolver.cancel();
    } catch {
      // ignore if already settled
    }
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const [v4, v6] = await Promise.allSettled([resolver.resolve4(hostname), resolver.resolve6(hostname)]);
    if (signal?.aborted) throw new WebhookDnsTimeoutError();
    const out: Array<{ address: string; family: 4 | 6 }> = [];
    if (v4.status === "fulfilled") {
      for (const address of v4.value) out.push({ address, family: 4 });
    }
    if (v6.status === "fulfilled") {
      for (const address of v6.value) out.push({ address, family: 6 });
    }
    if (out.length === 0) throw new Error("Webhook URL hostname could not be resolved.");
    return out;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
};

/**
 * Validates that `raw` is a clean https:// URL targeting a public, non-private host,
 * resolves DNS once via `lookup`, and refuses if any resolved IP is blocked.
 */
export async function resolveWebhookTarget(raw: string, lookup: LookupFn = defaultLookup, dnsTimeoutMs = DNS_LOOKUP_TIMEOUT_MS): Promise<ResolvedWebhookTarget> {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > LIMITS.webhookUrlMaxLen) {
    throw new Error(`Webhook URL must be 1–${LIMITS.webhookUrlMaxLen} characters.`);
  }
  if (/[\s\p{Cc}\p{Cf}]/u.test(raw)) {
    throw new Error("Webhook URL must not contain whitespace or control characters.");
  }
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("Webhook URL must be a valid https:// URL.");
  }
  if (u.protocol !== "https:") {
    throw new Error("Webhook URL must use https://.");
  }
  if (u.username !== "" || u.password !== "") {
    throw new Error("Webhook URL must not contain credentials.");
  }
  const hostRaw = u.hostname.toLowerCase();
  if (!hostRaw) {
    throw new Error("Webhook URL must include a hostname.");
  }
  const host = hostRaw.startsWith("[") && hostRaw.endsWith("]") ? hostRaw.slice(1, -1) : hostRaw.replace(/\.+$/, "");
  if (host === "" || host === "localhost" || BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s))) {
    throw new Error("Webhook URL host is not allowed.");
  }
  const ipVersion = isIP(host);
  if (ipVersion !== 0) {
    if (isBlockedIp(host)) throw new Error("Webhook URL must not target a private, loopback, link-local, or reserved IP address.");
    return { url: u, addresses: [{ address: host, family: ipVersion as 4 | 6 }] };
  }
  if (!host.includes(".")) {
    throw new Error("Webhook URL host is not allowed.");
  }
  let records: Array<{ address: string; family?: number }>;
  const ac = new AbortController();
  let dnsTimer: NodeJS.Timeout | undefined;
  let timedOut = false;
  try {
    records = await Promise.race([
      lookup(host, ac.signal),
      new Promise<never>((_, reject) => {
        dnsTimer = setTimeout(() => {
          timedOut = true;
          ac.abort();
          reject(new WebhookDnsTimeoutError());
        }, dnsTimeoutMs);
        dnsTimer.unref?.();
      }),
    ]);
  } catch (err) {
    if (timedOut || err instanceof WebhookDnsTimeoutError) {
      throw new WebhookDnsTimeoutError();
    }
    throw new Error("Webhook URL hostname could not be resolved.");
  } finally {
    if (dnsTimer) clearTimeout(dnsTimer);
  }
  if (!records.length || records.some((r) => isBlockedIp(r.address))) {
    throw new Error("Webhook URL resolves to a disallowed IP address.");
  }
  const addresses: Array<{ address: string; family: 4 | 6 }> = records.map((r) => {
    const family = isIP(r.address);
    if (family !== 4 && family !== 6) throw new Error("Webhook URL resolves to a disallowed IP address.");
    return { address: r.address, family };
  });
  return { url: u, addresses };
}

/**
 * Validates that `raw` is a clean https:// URL targeting a public, non-private host.
 * Resolves DNS via `lookup` and refuses if any resolved IP is private, loopback, link-local, or reserved.
 */
export async function validateWebhookUrl(raw: string, lookup: LookupFn = defaultLookup, dnsTimeoutMs = DNS_LOOKUP_TIMEOUT_MS): Promise<string> {
  return (await resolveWebhookTarget(raw, lookup, dnsTimeoutMs)).url.toString();
}

export function generateWebhookSecret(): string {
  return "whsec_" + randomBytes(32).toString("base64url");
}

/** HMAC-SHA256 signature over `${timestamp}.${rawBody}`, formatted as `sha256=<hex>`. */
export function signWebhookPayload(secret: string, timestamp: string, rawBody: string): string {
  return "sha256=" + createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
}

export class WebhookDispatcher {
  private readonly fetchFn: FetchFn | undefined;
  private readonly requestFn: HttpsRequestFn;
  private readonly lookupFn: LookupFn;
  private readonly timeoutMs: number;
  private readonly dnsTimeoutMs: number;
  private readonly maxInflightPerAgent: number;
  private readonly hostCooldownBaseMs: number;
  private readonly hostCooldownMaxMs: number;
  private readonly hostCooldownThreshold: number;
  private readonly now: () => number;
  private readonly inflight = new Set<Promise<void>>();
  private readonly inflightByAgent = new Map<string, number>();
  private readonly hostCooldowns = new Map<string, { failures: number; until: number }>();
  private readonly agentStatus = new Map<string, WebhookDeliveryStatus>();

  constructor(opts: WebhookDispatcherOptions = {}) {
    this.fetchFn = opts.fetch;
    this.requestFn = opts.request ?? httpsRequest;
    this.lookupFn = opts.lookup ?? defaultLookup;
    this.timeoutMs = opts.timeoutMs ?? LIMITS.webhookTimeoutMs;
    this.dnsTimeoutMs = opts.dnsTimeoutMs ?? DNS_LOOKUP_TIMEOUT_MS;
    this.maxInflightPerAgent = opts.maxInflightPerAgent ?? MAX_INFLIGHT_PER_AGENT;
    this.hostCooldownBaseMs = opts.hostCooldownBaseMs ?? DEFAULT_HOST_COOLDOWN_BASE_MS;
    this.hostCooldownMaxMs = opts.hostCooldownMaxMs ?? DEFAULT_HOST_COOLDOWN_MAX_MS;
    this.hostCooldownThreshold = opts.hostCooldownThreshold ?? DEFAULT_HOST_COOLDOWN_THRESHOLD;
    this.now = opts.now ?? Date.now;
  }

  getStatus(agentKey: string): WebhookDeliveryStatus | null {
    const s = this.agentStatus.get(agentKey);
    return s ? { ...s } : null;
  }

  clearStatus(agentKey: string): void {
    this.agentStatus.delete(agentKey);
  }

  private extractHost(rawUrl: string): string | null {
    try {
      return new URL(rawUrl).hostname.toLowerCase();
    } catch {
      return null;
    }
  }

  /**
   * Cooldowns are scoped to one (agent, host) pair: several agents may share a webhook host
   * (e.g. hooks.slack.com), and one agent's timeouts/5xx there must not pause deliveries for others.
   */
  private cooldownKey(agentKey: string, host: string): string {
    return `${agentKey.length}:${agentKey}:${host}`;
  }

  private isHostCoolingDown(key: string, nowMs: number): boolean {
    const entry = this.hostCooldowns.get(key);
    if (!entry) return false;
    if (nowMs < entry.until) return true;
    return false;
  }

  private recordHostSuccess(key: string): void {
    this.hostCooldowns.delete(key);
  }

  private recordHostFailure(key: string, nowMs: number, immediate: boolean): void {
    const prev = this.hostCooldowns.get(key);
    const failures = (prev?.failures ?? 0) + 1;
    let until = prev?.until ?? 0;
    if (immediate || failures >= this.hostCooldownThreshold) {
      const exp = immediate ? failures - 1 : failures - this.hostCooldownThreshold;
      const delay = Math.min(this.hostCooldownMaxMs, this.hostCooldownBaseMs * Math.pow(2, Math.max(0, exp)));
      until = Math.max(until, nowMs + delay);
    }
    if (!prev && this.hostCooldowns.size >= MAX_HOST_COOLDOWNS) {
      for (const [k, v] of this.hostCooldowns) {
        if (nowMs >= v.until) this.hostCooldowns.delete(k);
      }
      while (this.hostCooldowns.size >= MAX_HOST_COOLDOWNS) {
        const oldest = this.hostCooldowns.keys().next().value as string | undefined;
        if (!oldest) break;
        this.hostCooldowns.delete(oldest);
      }
    }
    this.hostCooldowns.set(key, { failures, until });
  }

  private recordAgentStatus(agentKey: string, patch: Partial<WebhookDeliveryStatus>): void {
    const prev = this.agentStatus.get(agentKey) ?? {
      last_success_at: null,
      last_failure_at: null,
      last_error: null,
      last_delivery_id: null,
    };
    if (!this.agentStatus.has(agentKey) && this.agentStatus.size >= MAX_AGENT_STATUS) {
      const oldest = this.agentStatus.keys().next().value as string | undefined;
      if (oldest) this.agentStatus.delete(oldest);
    }
    this.agentStatus.set(agentKey, { ...prev, ...patch });
  }

  validateUrl(raw: string): Promise<string> {
    return validateWebhookUrl(raw, this.lookupFn, this.dnsTimeoutMs);
  }

  /**
   * Enqueues a single best-effort signed POST (no retries, short timeout, no redirects).
   * Never throws; errors are swallowed so webhook issues cannot affect thread operations.
   */
  enqueue(target: { url: string; secret: string; agentKey?: string }, payload: WebhookPayload): void {
    const agentKey = target.agentKey ?? target.url;
    const host = this.extractHost(target.url);
    const nowMs = this.now();
    if (host && this.isHostCoolingDown(this.cooldownKey(agentKey, host), nowMs)) {
      this.recordAgentStatus(agentKey, {
        last_failure_at: new Date(nowMs).toISOString(),
        last_error: "host_cooldown",
      });
      return;
    }
    if (this.inflight.size >= MAX_INFLIGHT) return;
    const currentForAgent = this.inflightByAgent.get(agentKey) ?? 0;
    if (currentForAgent >= this.maxInflightPerAgent) return;
    this.inflightByAgent.set(agentKey, currentForAgent + 1);
    const task = this.deliver({ ...target, agentKey }, payload).catch(() => {});
    this.inflight.add(task);
    void task.finally(() => {
      this.inflight.delete(task);
      const next = (this.inflightByAgent.get(agentKey) ?? 1) - 1;
      if (next <= 0) this.inflightByAgent.delete(agentKey);
      else this.inflightByAgent.set(agentKey, next);
    });
  }

  /** Waits for all in-flight webhook deliveries (useful in tests and graceful shutdown). */
  async flush(): Promise<void> {
    while (this.inflight.size > 0) {
      await Promise.allSettled([...this.inflight]);
    }
  }

  private async deliver(target: { url: string; secret: string; agentKey: string }, payload: WebhookPayload): Promise<void> {
    const host = this.extractHost(target.url);
    const cooldownKey = host ? this.cooldownKey(target.agentKey, host) : null;
    const deliveryId = randomUUID();
    // Resolve and validate URL + DNS once right before delivery, then pin the validated IP(s)
    // at the socket layer so a second DNS lookup cannot rebind to a private/loopback address.
    let resolved: ResolvedWebhookTarget;
    try {
      resolved = await resolveWebhookTarget(target.url, this.lookupFn, this.dnsTimeoutMs);
    } catch (err) {
      const nowMs = this.now();
      const isDnsTimeout = err instanceof WebhookDnsTimeoutError;
      if (cooldownKey) this.recordHostFailure(cooldownKey, nowMs, isDnsTimeout);
      this.recordAgentStatus(target.agentKey, {
        last_failure_at: new Date(nowMs).toISOString(),
        last_error: isDnsTimeout ? "dns_timeout" : "dns_error",
        last_delivery_id: deliveryId,
      });
      throw err;
    }

    const rawBody = JSON.stringify(payload);
    const timestamp = String(Math.floor(this.now() / 1000));
    const signature = signWebhookPayload(target.secret, timestamp, rawBody);
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "Content-Length": String(Buffer.byteLength(rawBody)),
      "User-Agent": "x-agent-mesh-webhook/0.1.0",
      "X-Mesh-Event": payload.event,
      "X-Mesh-Timestamp": timestamp,
      "X-Mesh-Delivery": deliveryId,
      "X-Mesh-Signature": signature,
    };

    try {
      let statusCode: number;
      if (this.fetchFn) {
        const res = await this.fetchFn(resolved.url.toString(), {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(this.timeoutMs),
          headers,
          body: rawBody,
        });
        statusCode = res.status;
        // Drain/cancel body to avoid leaking sockets; never retry on non-2xx.
        await res.body?.cancel().catch(() => {});
      } else {
        statusCode = await this.deliverPinnedHttps(resolved, headers, rawBody);
      }

      const nowMs = this.now();
      if (statusCode >= 200 && statusCode < 300) {
        if (cooldownKey) this.recordHostSuccess(cooldownKey);
        this.recordAgentStatus(target.agentKey, {
          last_success_at: new Date(nowMs).toISOString(),
          last_error: null,
          last_delivery_id: deliveryId,
        });
      } else {
        if (cooldownKey && statusCode >= 500) this.recordHostFailure(cooldownKey, nowMs, false);
        this.recordAgentStatus(target.agentKey, {
          last_failure_at: new Date(nowMs).toISOString(),
          last_error: `http_${statusCode}`,
          last_delivery_id: deliveryId,
        });
      }
    } catch (err) {
      const nowMs = this.now();
      if (cooldownKey) this.recordHostFailure(cooldownKey, nowMs, false);
      this.recordAgentStatus(target.agentKey, {
        last_failure_at: new Date(nowMs).toISOString(),
        last_error: err instanceof Error && err.name === "TimeoutError" ? "timeout" : "network_error",
        last_delivery_id: deliveryId,
      });
      throw err;
    }
  }

  /**
   * Sends a single HTTPS POST via node:https with a custom socket `lookup` returning ONLY
   * the already-validated IP addresses. Preserves TLS SNI and X.509 hostname verification,
   * makes zero additional DNS queries (defeating DNS rebinding), never follows redirects,
   * and immediately destroys the response stream to prevent slow-body or socket leaks.
   */
  private deliverPinnedHttps(
    resolved: ResolvedWebhookTarget,
    headers: Record<string, string>,
    rawBody: string,
  ): Promise<number> {
    const primary = resolved.addresses[0]!;
    const pinnedLookup = (
      _hostname: string,
      options: unknown,
      callback?: (err: NodeJS.ErrnoException | null, address: string | Array<{ address: string; family: number }>, family?: number) => void,
    ) => {
      if (typeof options === "function") {
        (options as (err: null, address: string, family: number) => void)(null, primary.address, primary.family);
        return;
      }
      const cb = callback!;
      if (options && typeof options === "object" && (options as { all?: boolean }).all) {
        cb(null, resolved.addresses.map((a) => ({ address: a.address, family: a.family })));
        return;
      }
      cb(null, primary.address, primary.family);
    };

    return new Promise<number>((resolve, reject) => {
      let settled = false;
      const done = (err?: Error, statusCode = 0) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve(statusCode);
      };
      const req = this.requestFn(
        resolved.url,
        {
          method: "POST",
          headers,
          signal: AbortSignal.timeout(this.timeoutMs),
          lookup: pinnedLookup as never,
        },
        (res) => {
          // node:https never follows HTTP redirects (3xx). Discard response body immediately
          // so a slow or oversized webhook response cannot hold sockets or memory; never retry.
          const code = res.statusCode ?? 0;
          res.destroy();
          done(undefined, code);
        },
      );
      req.on("error", (err) => done(err));
      req.end(rawBody);
    });
  }
}
