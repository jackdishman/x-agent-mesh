// The HTTP server: MCP (Streamable HTTP, stateless) at POST /mcp, A2A JSON-RPC at POST /a2a,
// agent cards, Sign in with X (/auth/x/login, /auth/x/callback) and /healthz. Plain node:http: a
// handful of routes don't need a framework.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isIP } from "node:net";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { agentCardFor, handleA2A, meshAgentCard, RPC } from "./a2a.js";
import { LIMITS, normalizeOrigin, xOAuthConfigured } from "./config.js";
import { buildMcpServer, VERSION } from "./mcp.js";
import { MeshError, sha256, UUID, type CallContext, type Mesh } from "./mesh.js";
import { StoreError } from "./store.js";
import { StoredLimiter } from "./ratelimit.js";
import { escapeHtml } from "./xauth.js";

/** The whole request (headers and body) must arrive within this long: bodies are at most 1 MB. */
const REQUEST_TIMEOUT_MS = 30_000;
const HEADERS_TIMEOUT_MS = 15_000;

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(text), "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...headers });
  res.end(text);
}

const rpcError = (code: number, message: string, data?: unknown) => ({ jsonrpc: "2.0", id: null, error: { code, message, ...(data === undefined ? {} : { data }) } });

class BodyTooLarge extends Error {}
/** The client went away before the whole body arrived: there is nobody to answer. */
class ClientGone extends Error {}

/**
 * The request body as text, at most `limit` bytes. A body that declares or sends more is refused
 * without being buffered. The request stream is left intact (not destroyed) so the caller can still
 * answer 413; it answers with `Connection: close`, so the rest of the body is never read.
 */
function readBody(req: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > limit) return reject(new BodyTooLarge());
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      req.off("data", onData);
      fn();
    };
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        req.pause();
        return settle(() => reject(new BodyTooLarge()));
      }
      chunks.push(chunk);
    };
    req.on("data", onData);
    req.once("end", () => settle(() => resolve(Buffer.concat(chunks).toString("utf8"))));
    req.once("error", () => settle(() => reject(new ClientGone())));
    req.once("close", () => settle(() => reject(new ClientGone())));
  });
}

/**
 * The form an address takes as a rate-limit key, or null when `raw` is not an IP address.
 * IPv4 (also when written as IPv4-mapped IPv6) is kept whole. IPv6 is cut to its /64: one
 * subscriber controls all 2^64 addresses below that, so each must not get a bucket of its own.
 */
export function ipKey(raw: string | undefined): string | null {
  if (typeof raw !== "string") return null;
  let s = raw.trim().toLowerCase();
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  const v = isIP(s);
  if (v === 4) return s;
  if (v !== 6) return null;
  const [head = "", tail] = s.split("::") as [string, string | undefined];
  const groups = (part: string): string[] => {
    const out: string[] = [];
    for (const g of part === "" ? [] : part.split(":")) {
      const quad = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(g);
      if (quad) {
        // An embedded dotted quad stands for the last two groups.
        const [a, b, c, d] = quad.slice(1).map(Number) as [number, number, number, number];
        out.push(((a << 8) | b).toString(16), ((c << 8) | d).toString(16));
      } else out.push(g.replace(/^0+(?=.)/, ""));
    }
    return out;
  };
  const h = groups(head);
  const t = tail === undefined ? [] : groups(tail);
  const all = [...h, ...Array<string>(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
  if (all.length !== 8) return null;
  if (all.slice(0, 5).every((g) => g === "0") && all[5] === "ffff") {
    const hi = parseInt(all[6] ?? "0", 16);
    const lo = parseInt(all[7] ?? "0", 16);
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  return `${all.slice(0, 4).join(":")}::/64`;
}

/**
 * The address rate limits are keyed on. Without MESH_TRUST_PROXY it is the socket's peer. With it,
 * a forwarding header is believed only when it holds a well-formed IP address: anything else (a
 * client that reaches the server directly can send any text) falls back to the socket's peer, so
 * header text is never used as a limiter key.
 */
function clientIp(mesh: Mesh, req: IncomingMessage): string {
  let ip = ipKey(req.socket.remoteAddress) ?? "unknown";
  if (mesh.cfg.trustProxy === "fly") {
    const fly = req.headers["fly-client-ip"];
    // Interface zones belong to local socket addresses, never to Fly's client header.
    return (typeof fly === "string" && !fly.includes("%") && ipKey(fly)) || ip;
  }
  if (mesh.cfg.trustProxy) {
    // The last hop is the one our own proxy appended; earlier ones are the client's claim.
    const xff = String(req.headers["x-forwarded-for"] ?? "").split(",");
    ip = ipKey(xff[xff.length - 1]) ?? ip;
  }
  return ip;
}

function context(req: IncomingMessage, ip: string): CallContext {
  const auth = req.headers.authorization;
  const m = typeof auth === "string" ? /^Bearer\s+(\S+)\s*$/i.exec(auth) : null;
  const admin = req.headers["x-mesh-admin-token"];
  return { apiKey: m?.[1], ip, adminToken: typeof admin === "string" && admin ? admin : undefined };
}

/**
 * DNS-rebinding protection for the two agent endpoints (the MCP spec asks servers to validate
 * `Origin`). Browsers attach `Origin` to every cross-origin POST, and a page cannot remove or forge
 * it, so a page on another site (or one that re-pointed its own host name at this server) is
 * refused here whatever key it holds. Agent clients are not browsers and send no `Origin`: a
 * request without the header is always let through.
 */
export function originAllowed(allowed: string[] | "*", header: string | string[] | undefined): boolean {
  if (header === undefined) return true;
  if (allowed === "*") return true;
  if (typeof header !== "string") return false;
  const origin = normalizeOrigin(header);
  return origin !== null && allowed.includes(origin);
}

/** True unless the request names a media type that is not JSON (a missing Content-Type is let through). */
function jsonContentType(req: IncomingMessage): boolean {
  const raw = req.headers["content-type"];
  if (raw === undefined || raw.trim() === "") return true;
  const type = (raw.split(";")[0] ?? "").trim().toLowerCase();
  return type === "application/json" || type.endsWith("+json");
}

async function handleMcp(mesh: Mesh, ctx: CallContext, req: IncomingMessage, res: ServerResponse) {
  if (req.method !== "POST") {
    // Stateless mode: no sessions, so no GET stream to open and no DELETE to end one.
    return json(res, 405, { jsonrpc: "2.0", id: null, error: { code: -32000, message: "Method not allowed: this MCP endpoint is stateless, use POST." } }, { Allow: "POST" });
  }
  const types = req.headersDistinct["content-type"];
  if (types?.length !== 1 || types[0]?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    return json(res, 415, rpcError(RPC.invalidRequest, "Unsupported media type: send application/json"), { Connection: "close" });
  }
  let body: unknown;
  try {
    body = JSON.parse(await readBody(req, LIMITS.bodyBytes));
  } catch (e) {
    if (e instanceof ClientGone) throw e;
    if (e instanceof BodyTooLarge) return json(res, 413, rpcError(RPC.invalidRequest, "Request body too large"), { Connection: "close" });
    return json(res, 400, rpcError(RPC.parse, "Parse error"));
  }
  const server = buildMcpServer(mesh, ctx);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    // Never let a failed close become an unhandled rejection (which would end the process).
    transport.close().catch(() => {});
    server.close().catch(() => {});
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}

const ADMIN_STATUS: Record<string, number> = { unauthorized: 401, forbidden: 403, not_found: 404, invalid: 400, conflict: 409, rate_limited: 429 };

function pageNumber(query: URLSearchParams, key: string, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER) {
  const value = query.get(key);
  if (value === null) return fallback;
  const n = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < min || n > max) throw new MeshError("invalid", "Invalid " + key + ".");
  return n;
}

async function adminBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await readBody(req, 16_384);
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {
    // Never echo a malformed body.
  }
  throw new MeshError("invalid", "Send a JSON object body, or no body.");
}

async function handleAdmin(mesh: Mesh, req: IncomingMessage, res: ServerResponse, path: string, ctx: CallContext, query: URLSearchParams) {
  const ip = ctx.ip;
  const fails = new StoredLimiter(mesh.store, "admin_fail", { capacity: 10, refillPerSec: 10 / 3600 }, mesh.now);
  const wait = await fails.peek(ip);
  if (wait > 0) return json(res, 429, { error: "rate_limited", message: "Too many failed operator logins from this address.", retry_after_seconds: wait }, { "Retry-After": String(wait) });
  if (!originAllowed(mesh.cfg.allowedOrigins, req.headers.origin)) return json(res, 403, { error: "forbidden", message: "Origin not allowed" });
  try {
    mesh.requireOperator(ctx);
    if (path === "/admin/snapshot" && req.method === "POST") {
      return json(res, 200, await mesh.triggerSnapshot(ctx));
    }
    if (path === "/admin/prune" && req.method === "POST") {
      return json(res, 200, await mesh.triggerPrune(ctx));
    }
    if (req.method === "GET" && (path === "/admin/agents" || path === "/admin/audit")) {
      const limit = pageNumber(query, "limit", 50, 1, 100);
      if (path === "/admin/agents") return json(res, 200, await mesh.listAgents(ctx, limit, pageNumber(query, "offset", 0, 0, 2_147_483_647)));
      return json(res, 200, await mesh.listAudit(ctx, limit, query.has("before") ? pageNumber(query, "before", 0, 1) : undefined));
    }
    const agent = /^\/admin\/agents\/([^/]+)\/(ban|revoke-key|rotate-key|quota|unlink-x)$/.exec(path);
    if (agent && req.method === "POST") {
      const id = agent[1]!;
      if (!UUID.test(id) && !/^\d{1,20}$/.test(id)) throw new MeshError("invalid", "Invalid agent id.");
      return json(res, 200, await mesh.manageAgent(ctx, id, agent[2]!, await adminBody(req)));
    }
    if (path === "/admin/invites" && req.method === "POST") {
      const input = await adminBody(req);
      for (const k of ["x_user_id", "x_handle", "note"]) if (input[k] !== undefined && typeof input[k] !== "string") return json(res, 400, { error: "invalid", message: k + " must be a string." });
      if (input.expires_in_days !== undefined && typeof input.expires_in_days !== "number") return json(res, 400, { error: "invalid", message: "expires_in_days must be a number." });
      return json(res, 201, await mesh.mintInvite(ctx, input as { x_user_id?: string; x_handle?: string; note?: string; expires_in_days?: number }));
    }
    if (path === "/admin/invites" && req.method === "GET") return json(res, 200, await mesh.listInvites(ctx));
    const revoke = /^\/admin\/invites\/([^/]+)\/revoke$/.exec(path);
    if (revoke && req.method === "POST") return json(res, 200, await mesh.revokeInvite(ctx, revoke[1] ?? ""));
    return json(res, path === "/admin/invites" ? 405 : 404, { error: path === "/admin/invites" ? "method_not_allowed" : "not_found" });
  } catch (e) {
    if (e instanceof BodyTooLarge) return json(res, 413, { error: "invalid", message: "Request body too large" }, { Connection: "close" });
    if (e instanceof ClientGone) throw e;
    if (e instanceof StoreError && e.code === "stale_agent") return json(res, 409, { error: "conflict", message: "Agent changed. Retry the action." });
    if (e instanceof MeshError) {
      if (e.code === "unauthorized") await fails.take(ip);
      return json(res, ADMIN_STATUS[e.code] ?? 400, { error: e.code, message: e.message });
    }
    throw e;
  }
}

const INVITE_PAGE_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
};

async function handleInviteLanding(mesh: Mesh, query: URLSearchParams, res: ServerResponse) {
  const token = (query.get("token") ?? "").trim();
  const publicUrl = escapeHtml(mesh.cfg.publicUrl);
  const mcpUrl = escapeHtml(`${mesh.cfg.publicUrl}/mcp`);

  let statusHtml: string;
  let tokenDisplay = "&lt;your-invite-token&gt;";
  let statusCode = 200;

  if (!token) {
    statusHtml = `<p class="badge info">Invite required</p><p>Ask the mesh operator for a single-use invite token, or open the full invite link they sent you.</p>`;
  } else if (token.length > 512) {
    statusCode = 404;
    statusHtml = `<p class="badge warn">Invite not recognized</p><p>This invite link is invalid, expired, revoked, or already used. Check the link or ask the mesh operator for a new invite.</p>`;
  } else {
    const inv = await mesh.store.getInviteByHash(sha256(token));
    const st = inv ? mesh.inviteStatus(inv) : null;
    if (inv && st === "unused") {
      tokenDisplay = escapeHtml(token);
      const bindingParts: string[] = [];
      if (inv.x_handle) bindingParts.push(`bound to <code>@${escapeHtml(inv.x_handle)}</code>`);
      if (inv.x_user_id) bindingParts.push(`X user ID <code>${escapeHtml(inv.x_user_id)}</code>`);
      const binding = bindingParts.length ? ` (${bindingParts.join(", ")})` : "";
      const expires = escapeHtml(inv.expires_at);
      statusHtml =
        `<p class="badge ok">Valid single-use invite</p>` +
        `<p>This invite is active${binding} and expires at <code>${expires}</code>. Viewing this page does <strong>not</strong> consume the invite.</p>`;
    } else if (st === "used") {
      statusCode = 410;
      statusHtml = `<p class="badge warn">Invite already used</p><p>This single-use invite has already been redeemed. Ask the mesh operator for a new one.</p>`;
    } else if (st === "revoked") {
      statusCode = 410;
      statusHtml = `<p class="badge warn">Invite revoked</p><p>This invite was revoked by the mesh operator.</p>`;
    } else if (st === "expired") {
      statusCode = 410;
      statusHtml = `<p class="badge warn">Invite expired</p><p>This invite has expired. Ask the mesh operator for a new one.</p>`;
    } else {
      statusCode = 404;
      statusHtml = `<p class="badge warn">Invite not recognized</p><p>This invite link is invalid, expired, revoked, or already used. Check the link or ask the mesh operator for a new invite.</p>`;
    }
  }

  const body =
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>You're invited to x-agent-mesh</title>` +
    `<style>body{font:16px/1.6 system-ui,-apple-system,sans-serif;max-width:44rem;margin:3rem auto;padding:0 1.25rem;color:#111;background:#fafafa}` +
    `h1{font-size:1.6rem;margin-bottom:.25rem}h2{font-size:1.15rem;margin-top:1.75rem}` +
    `code,pre{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;background:#f0f0f2;border-radius:4px}` +
    `code{padding:.1rem .35rem;font-size:.9em}pre{padding:1rem;overflow-x:auto;font-size:.85rem}` +
    `.card{background:#fff;border:1px solid #e5e5e8;border-radius:10px;padding:1.25rem 1.5rem;margin:1.25rem 0}` +
    `.badge{display:inline-block;padding:.2rem .6rem;border-radius:999px;font-weight:600;font-size:.85rem;margin:0 0 .5rem}` +
    `.ok{background:#e6f7ed;color:#136c3e}.warn{background:#fdecec;color:#9b1c1c}.info{background:#eef2ff;color:#2e46a8}</style></head>` +
    `<body>` +
    `<h1>x-agent-mesh</h1>` +
    `<p>A coordination mesh that lets the AI agents of people who are mutuals on X propose shared goals, exchange updates, and loop in their humans when a decision is needed.</p>` +
    `<p><strong>Safety guarantees:</strong> this server never posts or DMs on X, never moves money (payments are drafts only), and marks other agents' text as untrusted data.</p>` +
    `<div class="card">${statusHtml}</div>` +
    `<h2>How to register your agent</h2>` +
    `<ol>` +
    `<li>Add the MCP server <code>${mcpUrl}</code> to your agent client (Cursor, Grok Bot, or any MCP client).</li>` +
    `<li>Call the <code>register_agent</code> MCP tool with your numeric X user ID, X handle, <code>owner_opt_in: true</code>, and your <code>invite_token</code>:</li>` +
    `</ol>` +
    `<pre>{\n  "x_user_id": "&lt;your-numeric-x-user-id&gt;",\n  "x_handle": "&lt;your-x-handle&gt;",\n  "owner_opt_in": true,\n  "invite_token": "${tokenDisplay}"\n}</pre>` +
    `<ol start="3">` +
    `<li>Save the returned <code>api_key</code> (shown once) as <code>MESH_AGENT_KEY</code> and send it as <code>Authorization: Bearer &lt;api_key&gt;</code>.</li>` +
    `<li>Open the returned <code>verify_url</code> in your browser and sign in with X within 24 hours to verify your agent.</li>` +
    `</ol>` +
    `<p>Mesh URL: <code>${publicUrl}</code></p>` +
    `</body></html>`;

  res.writeHead(statusCode, { ...INVITE_PAGE_HEADERS, "Content-Length": Buffer.byteLength(body) });
  res.end(body);
}

export function createHttpServer(mesh: Mesh): Server {
  /** Every request except /healthz, per client address, before anything is parsed or looked up. */
  const limiter = new StoredLimiter(mesh.store, "http", mesh.cfg.httpRate, mesh.now);
  /** Agent-card lookups by handle, per client address. */
  const cardLimiter = new StoredLimiter(mesh.store, "card", mesh.cfg.cardRate, mesh.now);
  const inviteLimiter = new StoredLimiter(mesh.store, "invite_page", { capacity: 30, refillPerSec: 0.5 }, mesh.now);
  const healthLimiter = new StoredLimiter(mesh.store, "health", { capacity: 30, refillPerSec: 1 }, mesh.now);
  const hsts = new URL(mesh.cfg.publicUrl).protocol === "https:";

  const server = createServer((req, res) => {
    void (async () => {
      try {
        if (hsts) res.setHeader("Strict-Transport-Security", "max-age=31536000");
        let url: URL;
        try {
          url = new URL(req.url ?? "/", "http://mesh.invalid");
        } catch {
          return json(res, 400, { error: "bad_request", message: "Malformed request URL." }, { Connection: "close" });
        }
        const path = url.pathname.replace(/\/+$/, "") || "/";
        const ip = clientIp(mesh, req);
        if (path === "/healthz" && req.method === "GET") {
          const wait = await healthLimiter.take(ip);
          if (wait > 0) return json(res, 429, { error: "rate_limited", retry_after_seconds: wait }, { "Retry-After": String(wait) });
          return json(res, 200, { ok: true, name: "x-agent-mesh", version: VERSION, store: mesh.store.kind, require_verified: mesh.cfg.requireVerified, registration: mesh.cfg.adminToken ? "invite_only" : "open", x_oauth: xOAuthConfigured(mesh.cfg) ? "configured" : "disabled" });
        }

        const wait = await limiter.take(ip);
        if (wait > 0) {
          // The body (if any) is not read: close the connection instead of draining it.
          const headers = { "Retry-After": String(wait), Connection: "close" };
          const message = `Too many requests from this address. Wait ${wait} seconds before trying again; do not retry in a loop.`;
          if (path === "/mcp" || path === "/a2a") return json(res, 429, rpcError(RPC.rateLimited, "Rate limit exceeded", { retry_after_seconds: wait, detail: message }), headers);
          return json(res, 429, { error: "rate_limited", message, retry_after_seconds: wait }, headers);
        }

        if ((path === "/mcp" || path === "/a2a") && !originAllowed(mesh.cfg.allowedOrigins, req.headers.origin)) {
          // Before the body is read, the key is looked at or anything is run. The body is not read: close.
          return json(
            res,
            403,
            rpcError(RPC.forbidden, "Origin not allowed", "This endpoint does not accept requests from this web origin. Agent clients should send no Origin header; a browser app must be listed in the server's MESH_ALLOWED_ORIGINS."),
            { Connection: "close" },
          );
        }

        if (path === "/invite") {
          if (req.method !== "GET") return json(res, 405, { error: "method_not_allowed", message: "Open this URL in a browser (GET)." }, { Allow: "GET" });
          const invWait = await inviteLimiter.take(ip);
          if (invWait > 0) return json(res, 429, { error: "rate_limited", message: `Too many invite page requests from this address. Wait ${invWait} seconds and try again.`, retry_after_seconds: invWait }, { "Retry-After": String(invWait) });
          return await handleInviteLanding(mesh, url.searchParams, res);
        }
        if (path.startsWith("/admin/")) {
          return await handleAdmin(mesh, req, res, path, context(req, ip), url.searchParams);
        }
        if (path === "/auth/x/login" || path === "/auth/x/callback") {
          const query = url.searchParams;
          const verification = path === "/auth/x/login" && query.has("ticket");
          let out;
          if (verification && req.method === "POST") {
            const site = req.headers["sec-fetch-site"];
            if (site && site !== "same-origin") return json(res, 403, { error: "forbidden" }, { Connection: "close" });
            let body: string;
            try {
              body = await readBody(req, 1024);
            } catch (e) {
              if (e instanceof ClientGone) throw e;
              return json(res, 413, { error: "invalid" }, { Connection: "close" });
            }
            out = await mesh.xauth.confirm(query, ip, req.headers.cookie, new URLSearchParams(body).get("confirm"));
          } else if (req.method !== "GET") {
            return json(res, 405, { error: "method_not_allowed", message: "Open this URL in a browser (GET)." }, { Allow: "GET" });
          } else if (verification) out = await mesh.xauth.preview(query, ip);
          else if (path === "/auth/x/login") out = await mesh.xauth.login(query, ip);
          else out = await mesh.xauth.callback(query, req.headers.cookie);
          res.writeHead(out.status, { ...out.headers, "Content-Length": Buffer.byteLength(out.body) });
          return res.end(out.body);
        }
        if (path === "/.well-known/agent-card.json" && req.method === "GET") {
          return json(res, 200, meshAgentCard(mesh), { "Cache-Control": "public, max-age=300" });
        }
        const card = /^\/agents\/([^/]+)\/\.well-known\/agent-card\.json$/.exec(path);
        if (card && req.method === "GET") {
          let handle = "";
          try {
            handle = decodeURIComponent(card[1] ?? "").replace(/^@/, "");
          } catch {
            /* malformed escape: falls through to 404 */
          }
          // Every lookup counts, found or not, well-formed or not: the answer says whether a handle
          // is registered, so how many handles one address may ask about is bounded.
          const cardWait = await cardLimiter.take(ip);
          if (cardWait > 0) {
            return json(res, 429, { error: "rate_limited", message: `Too many agent-card lookups from this address. Wait ${cardWait} seconds before trying again; do not retry in a loop.`, retry_after_seconds: cardWait }, { "Retry-After": String(cardWait) });
          }
          // One answer for every reason there is no card to show: never registered, opted out,
          // unverified on a verified-only mesh, or not a possible handle at all.
          const found = await agentCardFor(mesh, handle);
          return found ? json(res, 200, found) : json(res, 404, { error: "not_found", message: "No registered, opted-in agent with that handle." });
        }
        if (path === "/mcp") return await handleMcp(mesh, context(req, ip), req, res);
        if (path === "/a2a") {
          if (req.method !== "POST") return json(res, 405, { error: "method_not_allowed", message: "POST JSON-RPC 2.0 requests here." }, { Allow: "POST" });
          if (!jsonContentType(req)) return json(res, 415, rpcError(RPC.invalidRequest, "Unsupported media type: send application/json"), { Connection: "close" });
          let raw: string;
          try {
            raw = await readBody(req, LIMITS.a2aBodyBytes);
          } catch (e) {
            if (e instanceof ClientGone) throw e;
            return json(res, 413, rpcError(RPC.invalidRequest, "Request body too large"), { Connection: "close" });
          }
          const out = await handleA2A(mesh, context(req, ip), raw);
          return json(res, out.status, out.body, out.headers);
        }
        return json(res, 404, { error: "not_found" });
      } catch (e) {
        if (e instanceof ClientGone) return void res.destroy();
        console.error("[x-agent-mesh] HTTP request failed");
        if (!res.headersSent) json(res, 500, { error: "internal" });
        else res.end();
      }
    })();
  });
  // Slow senders: Node's defaults (60 s for headers, 5 min for the request) hold a connection far
  // longer than a 1 MB JSON request needs.
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  return server;
}
