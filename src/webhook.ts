// Opt-in per-agent webhook delivery: HTTPS-only, SSRF-safe (blocks private, loopback, link-local,
// CGNAT, multicast and reserved IPs both at registration and before delivery; pins the validated
// IP at the socket layer to defeat DNS rebinding; never follows redirects), HMAC-SHA256 signed with
// a per-agent secret, short timeout, single best-effort attempt (no retry storm). Payloads carry
// event metadata for the single thread only — never message bodies of other threads.
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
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

export type LookupFn = (hostname: string) => Promise<Array<{ address: string; family?: number }>>;
export type FetchFn = typeof globalThis.fetch;
export type HttpsRequestFn = typeof httpsRequest;

export interface WebhookDispatcherOptions {
  /** Optional custom fetch override (primarily for tests). When omitted, production delivery uses IP-pinned node:https. */
  fetch?: FetchFn;
  /** Optional custom node:https request override (primarily for tests of IP-pinned socket delivery). */
  request?: HttpsRequestFn;
  lookup?: LookupFn;
  timeoutMs?: number;
  now?: () => number;
}

export interface ResolvedWebhookTarget {
  url: URL;
  addresses: Array<{ address: string; family: 4 | 6 }>;
}

const BLOCKED_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa"];
const MAX_INFLIGHT = 200;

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

export const defaultLookup: LookupFn = async (hostname) => {
  const res = await dnsLookup(hostname, { all: true });
  return res.map((r) => ({ address: r.address, family: r.family }));
};

/**
 * Validates that `raw` is a clean https:// URL targeting a public, non-private host,
 * resolves DNS once via `lookup`, and refuses if any resolved IP is blocked.
 */
export async function resolveWebhookTarget(raw: string, lookup: LookupFn = defaultLookup): Promise<ResolvedWebhookTarget> {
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
  try {
    records = await lookup(host);
  } catch {
    throw new Error("Webhook URL hostname could not be resolved.");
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
export async function validateWebhookUrl(raw: string, lookup: LookupFn = defaultLookup): Promise<string> {
  return (await resolveWebhookTarget(raw, lookup)).url.toString();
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
  private readonly now: () => number;
  private readonly inflight = new Set<Promise<void>>();

  constructor(opts: WebhookDispatcherOptions = {}) {
    this.fetchFn = opts.fetch;
    this.requestFn = opts.request ?? httpsRequest;
    this.lookupFn = opts.lookup ?? defaultLookup;
    this.timeoutMs = opts.timeoutMs ?? LIMITS.webhookTimeoutMs;
    this.now = opts.now ?? Date.now;
  }

  validateUrl(raw: string): Promise<string> {
    return validateWebhookUrl(raw, this.lookupFn);
  }

  /**
   * Enqueues a single best-effort signed POST (no retries, short timeout, no redirects).
   * Never throws; errors are swallowed so webhook issues cannot affect thread operations.
   */
  enqueue(target: { url: string; secret: string }, payload: WebhookPayload): void {
    if (this.inflight.size >= MAX_INFLIGHT) return;
    const task = this.deliver(target, payload).catch(() => {});
    this.inflight.add(task);
    void task.finally(() => this.inflight.delete(task));
  }

  /** Waits for all in-flight webhook deliveries (useful in tests and graceful shutdown). */
  async flush(): Promise<void> {
    while (this.inflight.size > 0) {
      await Promise.allSettled([...this.inflight]);
    }
  }

  private async deliver(target: { url: string; secret: string }, payload: WebhookPayload): Promise<void> {
    // Resolve and validate URL + DNS once right before delivery, then pin the validated IP(s)
    // at the socket layer so a second DNS lookup cannot rebind to a private/loopback address.
    const resolved = await resolveWebhookTarget(target.url, this.lookupFn);
    const rawBody = JSON.stringify(payload);
    const timestamp = String(Math.floor(this.now() / 1000));
    const signature = signWebhookPayload(target.secret, timestamp, rawBody);
    const deliveryId = randomUUID();
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "Content-Length": String(Buffer.byteLength(rawBody)),
      "User-Agent": "x-agent-mesh-webhook/0.1.0",
      "X-Mesh-Event": payload.event,
      "X-Mesh-Timestamp": timestamp,
      "X-Mesh-Delivery": deliveryId,
      "X-Mesh-Signature": signature,
    };

    if (this.fetchFn) {
      const res = await this.fetchFn(resolved.url.toString(), {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
        headers,
        body: rawBody,
      });
      // Drain/cancel body to avoid leaking sockets; never retry on non-2xx.
      await res.body?.cancel().catch(() => {});
      return;
    }

    await this.deliverPinnedHttps(resolved, headers, rawBody);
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
  ): Promise<void> {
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

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve();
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
          res.destroy();
          done();
        },
      );
      req.on("error", (err) => done(err));
      req.end(rawBody);
    });
  }
}
