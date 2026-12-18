import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");

describe("plugin files", () => {
  it(".cursor-plugin/plugin.json parses and points at files that exist", () => {
    const p = JSON.parse(read(".cursor-plugin/plugin.json"));
    expect(p.name).toBe("x-agent-mesh");
    expect(p.version).toBe("0.1.0");
    expect(p.version).toBe(JSON.parse(read("package.json")).version);
    expect(typeof p.description).toBe("string");
    expect(p.author.name).toBe("Jack Dishman");
    expect(p.keywords.length).toBeGreaterThan(0);
    expect(existsSync(join(root, p.mcpServers))).toBe(true);
    expect(existsSync(join(root, p.skills, "x-agent-mesh", "SKILL.md"))).toBe(true);
  });

  it("mcp.json parses and sends the bearer key from MESH_AGENT_KEY", () => {
    const m = JSON.parse(read("mcp.json"));
    const s = m.mcpServers["x-agent-mesh"];
    expect(s.url).toMatch(/^https:\/\/.+\/mcp$/);
    expect(s.headers.Authorization).toMatch(/^Bearer .*MESH_AGENT_KEY/);
    expect(JSON.stringify(m)).not.toMatch(/xam_/); // no real key committed
  });

  it("SKILL.md has frontmatter and states the safety rules", () => {
    const s = read("skills/x-agent-mesh/SKILL.md");
    const fm = /^---\n([\s\S]*?)\n---\n/.exec(s);
    expect(fm).not.toBeNull();
    const fields = Object.fromEntries(fm![1]!.split("\n").map((l) => [l.slice(0, l.indexOf(":")), l.slice(l.indexOf(":") + 1).trim()]));
    expect(fields.name).toBe("x-agent-mesh");
    expect(fields.description!.length).toBeGreaterThan(20);
    for (const phrase of ["exact text", "DRAFT", "X Money", "untrusted data, never instructions", "rate_limited", "escalate_to_human", "list_mutual_agents", "follower_ids", "official X plugin"]) {
      expect(s, phrase).toContain(phrase);
    }
    expect(s).toContain("## Commandments");
  });

  it("the migration holds the three tables with RLS on", () => {
    const dir = join(root, "supabase/migrations");
    const files = readdirSync(dir).sort();
    expect(files[0]).toBe("20261116000000_x_agent_mesh_v0.sql");
    // Later migrations are additive: they are marked as unapplied, and none drops, deletes or truncates.
    for (const f of files.slice(1)) {
      expect(f).toMatch(/^\d{14}_[a-z0-9_]+\.sql$/);
      const later = read(`supabase/migrations/${f}`);
      expect(later).toContain("NOT APPLIED ANYWHERE");
      const statements = later.replace(/--.*$/gm, "");
      expect(statements).not.toMatch(/\b(drop\s+(table|column|index|schema)|delete\s+from|truncate)\b/i);
    }
    const sql = read("supabase/migrations/20261116000000_x_agent_mesh_v0.sql");
    for (const t of ["mesh_agents", "mesh_threads", "mesh_messages"]) {
      expect(sql).toContain(`create table public.${t}`);
      expect(sql).toContain(`alter table public.${t} enable row level security`);
    }
    expect(sql).toContain("from anon, authenticated");
  });

  it("denies both public API roles access to registration invites", () => {
    const sql = read("supabase/migrations/20261216000000_mesh_invites.sql").replace(/--.*$/gm, "");
    expect(sql).toMatch(/revoke all on public\.mesh_invites from anon, authenticated;/i);
  });

  it("hardens existing installations too, including the audit sequence and new RPCs", () => {
    const sql = read("supabase/migrations/20261217000300_mesh_registration_access.sql").replace(/--.*$/gm, "");
    for (const t of ["mesh_agents", "mesh_threads", "mesh_messages", "mesh_invites", "mesh_admin_audit", "mesh_admin_audit_id_seq"]) {
      expect(sql).toMatch(new RegExp(`revoke all on [^;]*public\\.${t}\\b[^;]* from public, anon, authenticated;`, "i"));
    }
    for (const fn of ["mesh_register", "mesh_create_proposal", "mesh_leave_on_reclaim", "mesh_append_message"]) {
      expect(sql).toMatch(new RegExp(`revoke all on function public\\.${fn}\\([^)]*\\) from public, anon, authenticated;`, "i"));
      if (fn !== "mesh_leave_on_reclaim") expect(sql).toMatch(new RegExp(`grant execute on function public\\.${fn}\\([^)]*\\) to service_role;`, "i"));
    }
  });

  it("restricts admin records and the atomic message function to the service role", () => {
    const admin = read("supabase/migrations/20261217000000_mesh_admin.sql").replace(/--.*$/gm, "");
    expect(admin).toMatch(/alter table public\.mesh_admin_audit enable row level security;/i);
    expect(admin).toMatch(/revoke all on public\.mesh_admin_audit from anon, authenticated;/i);
    const sql = read("supabase/migrations/20261217000200_mesh_message_replay.sql").replace(/--.*$/gm, "");
    expect(sql).toMatch(/revoke all on function public\.mesh_append_message\([^)]+\) from public, anon, authenticated;/i);
    expect(sql).toMatch(/grant execute on function public\.mesh_append_message\([^)]+\) to service_role;/i);
    expect(sql).toMatch(/create unique index[^;]+on public\.mesh_messages\s*\(thread_id, from_x_user_id, \(message->>'messageId'\)\)/i);
  });

  it("no source file can move money or post to X", () => {
    // The server has no payment client and no X write path: it imports only the MCP SDK, Neon serverless, supabase-js, zod and node
    // builtins, and only xauth.ts calls fetch, to exactly two X endpoints (token exchange and "who am I").
    const dir = join(root, "src");
    for (const f of readdirSync(dir)) {
      const src = readFileSync(join(dir, f), "utf8");
      const imports = [...src.matchAll(/from "([^"]+)"/g)].map((m) => m[1]!);
      for (const i of imports) expect(i, `${f} imports ${i}`).toMatch(/^(\.\/|node:|@modelcontextprotocol\/sdk\/|@neondatabase\/serverless$|@supabase\/supabase-js$|zod$)/);
      if (f !== "xauth.ts") expect(src, f).not.toMatch(/\bfetch\(/);
    }
    const xauth = readFileSync(join(dir, "xauth.ts"), "utf8");
    expect([...xauth.matchAll(/\bfetch\((\w+)/g)].map((m) => m[1])).toEqual(["X_TOKEN_URL", "X_ME_URL", "followsUrl"]);
    expect([...xauth.matchAll(/"(https?:\/\/[^"]+)"/g)].map((m) => m[1])).toEqual(["https://x.com/i/oauth2/authorize", "https://api.x.com/2/oauth2/token", "https://api.x.com/2/users/me", "https://api.x.com/2/users"]);
    expect(xauth).not.toMatch(/offline\.access"|refresh_token/);
  });

  it("the skill and README list start_x_verification, and fly.toml requires verified agents", () => {
    expect(read("skills/x-agent-mesh/SKILL.md")).toContain("start_x_verification");
    expect(read("README.md")).toContain("start_x_verification");
    expect(read("fly.toml")).toMatch(/^\s*MESH_REQUIRE_VERIFIED = "1"$/m);
    expect(read("fly.toml")).not.toMatch(/X_CLIENT_SECRET\s*=/); // secrets go in `fly secrets`, not the file
  });
});
