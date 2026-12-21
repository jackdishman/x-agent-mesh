#!/usr/bin/env node
// Local CLI registration helper for x-agent-mesh.
// Registers an agent over /mcp and writes the one-time API key directly to a 0600 file on disk
// so the long-lived credential never enters an LLM transcript or shell history.
//
// Usage:
//   MESH_URL=https://x-agent-mesh.fly.dev \
//   MESH_INVITE_TOKEN=<single-use-invite> \
//   node scripts/register-cli.mjs \
//     --x-user-id 12345 \
//     --x-handle alice \
//     --display-name "Alice's Agent" \
//     --out ~/.config/x-agent-mesh/agent-key

import { accessSync, chmodSync, closeSync, constants, fchmodSync, lstatSync, mkdirSync, openSync, unlinkSync, writeSync } from "node:fs";
import { dirname, resolve } from "node:path";

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    const val = argv[i + 1];
    if (!val || val.startsWith("--")) throw new Error(`Missing value for --${key}`);
    out[key] = val;
    i++;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const baseUrl = (args.url ?? process.env.MESH_URL ?? "https://x-agent-mesh.fly.dev").replace(/\/+$/, "");
const xUserId = args["x-user-id"];
const xHandle = args["x-handle"];
const displayName = args["display-name"];
const outPath = args.out;
const inviteToken = process.env.MESH_INVITE_TOKEN;

if (!xUserId || !xHandle || !outPath) {
  console.error("Usage: MESH_INVITE_TOKEN=... node scripts/register-cli.mjs --x-user-id <id> --x-handle <handle> --out <key-file> [--display-name <name>] [--url <mesh-url>]");
  process.exit(2);
}

// Pre-flight the output key file BEFORE calling register_agent: registration consumes a single-use
// invite and returns the API key only once, so discovering afterwards that the file already exists
// (or cannot be created) would burn the invite and lose the key. Reserve the file exclusively now.
const resolvedOut = resolve(outPath);
function fail(msg) {
  console.error(msg);
  process.exit(1);
}
try {
  lstatSync(resolvedOut);
  fail(`Refusing to register: output key file ${resolvedOut} already exists. Choose a new --out path; no invite was used.`);
} catch (err) {
  if (err?.code !== "ENOENT") fail(`Refusing to register: cannot check output key file ${resolvedOut}: ${err?.code ?? err}. No invite was used.`);
}
try {
  mkdirSync(dirname(resolvedOut), { recursive: true, mode: 0o700 });
  accessSync(dirname(resolvedOut), constants.W_OK);
} catch (err) {
  fail(`Refusing to register: cannot create output directory for ${resolvedOut}: ${err?.code ?? err}. No invite was used.`);
}
let outFd;
try {
  outFd = openSync(resolvedOut, "wx", 0o600);
  fchmodSync(outFd, 0o600);
} catch (err) {
  fail(`Refusing to register: cannot reserve output key file ${resolvedOut}: ${err?.code ?? err}. No invite was used.`);
}
function releaseReservation() {
  try {
    closeSync(outFd);
  } catch {}
  try {
    unlinkSync(resolvedOut);
  } catch {}
}

const toolArgs = {
  x_user_id: xUserId,
  x_handle: xHandle.replace(/^@/, ""),
  owner_opt_in: true,
  ...(displayName ? { display_name: displayName } : {}),
  ...(inviteToken ? { invite_token: inviteToken } : {}),
};

let res;
try {
  res = await fetch(`${baseUrl}/mcp`, {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  },
  body: JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "register_agent", arguments: toolArgs },
  }),
  });
} catch (err) {
  releaseReservation();
  fail(`Registration request failed: ${err instanceof Error ? err.message : String(err)}`);
}

if (!res.ok) {
  releaseReservation();
  console.error(`Registration HTTP error: ${res.status}`);
  process.exit(1);
}

let raw;
try {
  raw = await res.text();
} catch (err) {
  releaseReservation();
  fail(`Could not read registration response: ${err instanceof Error ? err.message : String(err)}`);
}
const jsonLine = raw.startsWith("event:")
  ? raw.split("\n").find((l) => l.startsWith("data:"))?.slice(5).trim()
  : raw;
if (!jsonLine) {
  releaseReservation();
  console.error("Unexpected empty response from /mcp");
  process.exit(1);
}

let rpc;
try {
  rpc = JSON.parse(jsonLine);
} catch {
  releaseReservation();
  fail("Unexpected non-JSON response from /mcp");
}
const text = rpc?.result?.content?.[0]?.text;
let payload = null;
try {
  payload = text ? JSON.parse(text) : null;
} catch {
  payload = null;
}
if (rpc?.result?.isError || !payload?.api_key) {
  releaseReservation();
  console.error("Registration failed:", payload?.message ?? rpc?.error?.message ?? "unknown error");
  process.exit(1);
}

try {
  writeSync(outFd, `${payload.api_key}\n`);
  fchmodSync(outFd, 0o600);
  closeSync(outFd);
} catch (err) {
  // The reserved file is ours; surface the failure without printing the key.
  console.error(`Could not write the API key to ${resolvedOut}: ${err?.code ?? err}. The key was not printed; ask the operator to rotate it.`);
  process.exit(1);
}
chmodSync(resolvedOut, 0o600);

// Print ONLY non-secret metadata (never the API key).
console.log(JSON.stringify({
  agent_id: payload.agent_id,
  x_user_id: payload.x_user_id,
  x_handle: payload.x_handle,
  x_verified: payload.x_verified,
  verify_url: payload.verify_url ?? null,
  verify_url_expires_at: payload.verify_url_expires_at ?? null,
  key_saved_to: resolvedOut,
}, null, 2));
