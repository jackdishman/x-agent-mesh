import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, describe, expect, it } from "vitest";
import { PostgresStore } from "../src/postgres-store.js";
import { SqliteStore, type NewAgent } from "../src/store.js";
import { createPGliteExecutor, createPGliteHarness } from "./pglite-harness.js";
// @ts-expect-error ESM script without .d.ts
import { applyNeonMigrations, createNeonExecutor, redactDatabaseSecrets, splitSqlStatements } from "../scripts/migrate-neon.mjs";
// @ts-expect-error ESM script without .d.ts
import { applyCutover, canonicalizeValue, checksumTable, CUTOVER_TABLES, dryRunCutover, verifyCutover } from "../scripts/cutover-sqlite-to-neon.mjs";

const tmp = mkdtempSync(join(tmpdir(), "x-agent-mesh-neon-cutover-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const newAgent = (id: string, handle: string, over: Partial<NewAgent> = {}): NewAgent => ({
  x_user_id: id,
  x_handle: handle,
  agent_card_url: `https://${handle}.example/card.json`,
  display_name: handle.toUpperCase(),
  owner_opt_in: true,
  opted_in_at: "2026-11-16T00:00:00.000Z",
  api_key_hash: `hash-${id}`,
  ...over,
});

describe("Neon migration runner (scripts/migrate-neon.mjs)", () => {
  it("applies migrations in order idempotently and tracks them in schema_migrations", async () => {
    const db = new PGlite();
    const exec = createPGliteExecutor(db);
    try {
      const first = await applyNeonMigrations(exec);
      expect(first.applied).toEqual(["0001_initial_schema.sql", "0002_functions.sql", "0003_x_live_mutuals.sql", "0004_audit_indexes.sql", "0005_inbox_handoff_scope.sql", "0006_oauth_state_caps.sql"]);
      expect(first.skipped).toEqual([]);

      const second = await applyNeonMigrations(exec);
      expect(second.applied).toEqual([]);
      expect(second.skipped).toEqual(["0001_initial_schema.sql", "0002_functions.sql", "0003_x_live_mutuals.sql", "0004_audit_indexes.sql", "0005_inbox_handoff_scope.sql", "0006_oauth_state_caps.sql"]);

      const tracked = await exec.query("select version from schema_migrations order by version");
      expect(tracked.rows.map((r) => r.version)).toEqual(["0001_initial_schema.sql", "0002_functions.sql", "0003_x_live_mutuals.sql", "0004_audit_indexes.sql", "0005_inbox_handoff_scope.sql", "0006_oauth_state_caps.sql"]);
    } finally {
      await db.close();
    }
  });

  it("safely applies 0003_x_live_mutuals.sql incrementally onto a Neon DB that already has 0001 and 0002 with existing data", async () => {
    const srcDir = resolve(import.meta.dirname, "..", "db", "neon", "migrations");
    const stageDir = mkdtempSync(join(tmp, "mig-upgrade-"));
    writeFileSync(join(stageDir, "0001_initial_schema.sql"), readFileSync(join(srcDir, "0001_initial_schema.sql"), "utf8"));
    writeFileSync(join(stageDir, "0002_functions.sql"), readFileSync(join(srcDir, "0002_functions.sql"), "utf8"));

    const db = new PGlite();
    const exec = createPGliteExecutor(db);
    try {
      // Phase 1: DB already migrated through 0001 + 0002 with existing rows.
      const before = await applyNeonMigrations(exec, stageDir);
      expect(before.applied).toEqual(["0001_initial_schema.sql", "0002_functions.sql"]);

      const store = new PostgresStore(exec);
      const alice = await store.insertAgent(newAgent("1", "alice"));
      const bob = await store.insertAgent(newAgent("2", "bob"));
      const t = await store.insertThread({
        goal: "Existing pre-0003 thread",
        proposer_x_user_id: "1",
        participants: ["1", "2"],
        accepted_by: ["1"],
        status: "proposed",
      });

      // Phase 2: Add 0003_x_live_mutuals.sql and migrate in place.
      writeFileSync(join(stageDir, "0003_x_live_mutuals.sql"), readFileSync(join(srcDir, "0003_x_live_mutuals.sql"), "utf8"));
      const after = await applyNeonMigrations(exec, stageDir);
      expect(after.applied).toEqual(["0003_x_live_mutuals.sql"]);
      expect(after.skipped).toEqual(["0001_initial_schema.sql", "0002_functions.sql"]);

      // Existing rows are preserved with null x_oauth_* fields.
      const aliceAfter = await store.getAgentByXUserId("1");
      expect(aliceAfter?.id).toBe(alice.id);
      expect(aliceAfter?.x_oauth_token_enc).toBeNull();
      expect(aliceAfter?.x_oauth_scopes).toBeNull();
      expect(aliceAfter?.x_oauth_expires_at).toBeNull();
      expect((await store.getThread(t.id))?.goal).toBe("Existing pre-0003 thread");

      // New x_oauth_* token persistence/clearing and mesh_live_mutuals work on the upgraded DB.
      const withTok = await store.updateAgent(
        "1",
        { x_verified: true, x_oauth_token_enc: "v1:iv:tag:ct", x_oauth_scopes: "users.read follows.read", x_oauth_expires_at: "2027-01-01T00:00:00.000Z" },
        aliceAfter!.updated_at,
      );
      expect(withTok.x_oauth_token_enc).toBe("v1:iv:tag:ct");
      expect(withTok.x_oauth_scopes).toBe("users.read follows.read");
      expect(withTok.x_oauth_expires_at).toBe("2027-01-01T00:00:00.000Z");

      await store.putLiveMutual({
        user_a: "1",
        user_b: "2",
        is_mutual: true,
        checked_at: "2026-12-17T00:00:00.000Z",
        expires_at: "2026-12-18T00:00:00.000Z",
      });
      expect(await store.getLiveMutual("1", "2")).toEqual({
        user_a: "1",
        user_b: "2",
        is_mutual: true,
        checked_at: "2026-12-17T00:00:00.000Z",
        expires_at: "2026-12-18T00:00:00.000Z",
      });
      expect(bob.x_user_id).toBe("2");
    } finally {
      await db.close();
    }
  });

  it("detects checksum mismatch if an already-applied migration file is modified", async () => {
    const dir = mkdtempSync(join(tmp, "mig-"));
    writeFileSync(join(dir, "0001_test.sql"), "create table t_mig (id int primary key);\n");
    const db = new PGlite();
    const exec = createPGliteExecutor(db);
    try {
      const first = await applyNeonMigrations(exec, dir);
      expect(first.applied).toEqual(["0001_test.sql"]);

      writeFileSync(join(dir, "0001_test.sql"), "create table t_mig (id int primary key, extra text);\n");
      await expect(applyNeonMigrations(exec, dir)).rejects.toThrow(/checksum mismatch/);
    } finally {
      await db.close();
    }
  });

  it("splits SQL statements cleanly across dollar-quoted functions, E'...' escapes, and nested comments", () => {
    const stmts = splitSqlStatements(`
      -- leading comment
      create table a (id int);
      /* block /* nested */ comment */
      create function f() returns text language plpgsql as $$
      begin
        return E'it\\'s; fine';
      end;
      $$;
    `);
    expect(stmts).toHaveLength(2);
    expect(stmts[0]).toContain("create table a");
    expect(stmts[1]).toContain("E'it\\'s; fine';");
  });

  it("never leaks DATABASE_URL or passwords in createNeonExecutor errors or redactDatabaseSecrets", () => {
    const malformed = "postgresql://neon_user:ultra_secret_pw_999@bad host/neondb";
    let caught: unknown;
    try {
      createNeonExecutor(malformed);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(Error);
    const msg = (caught as Error).message;
    expect(msg).not.toContain("ultra_secret_pw_999");
    expect(msg).not.toContain("neon_user");
    expect(msg).not.toContain(malformed);

    const scrubbed = redactDatabaseSecrets(
      "failed connecting to postgresql://u:p%40ss@ep-host.neon.tech/db with p@ss",
      "postgresql://u:p%40ss@ep-host.neon.tech/db",
    );
    expect(scrubbed).not.toContain("p%40ss");
    expect(scrubbed).not.toContain("p@ss");
    expect(scrubbed).not.toContain("ep-host.neon.tech");
  });
});

describe("SQLite -> Neon Postgres cutover script (scripts/cutover-sqlite-to-neon.mjs)", () => {
  it("supports dry-run (no writes), transactional --apply in FK-safe order, --verify, and mismatch detection", async () => {
    const sqliteFile = join(tmp, "source.db");
    const sqlite = new SqliteStore(sqliteFile);

    // Populate all 10 tables in SQLite (including x_oauth_* columns and mesh_live_mutuals)
    const a1 = await sqlite.insertAgent(newAgent("1", "alice"));
    const a2 = await sqlite.insertAgent(newAgent("2", "bob"));
    await sqlite.updateAgent("1", {
      x_verified: true,
      x_oauth_token_enc: "v1:cutover-iv:cutover-tag:cutover-ct",
      x_oauth_scopes: "users.read tweet.read follows.read",
      x_oauth_expires_at: "2026-12-31T02:00:00.000Z",
      capabilities: { tags: ["travel", "ops"], description: "Travel coordinator" },
      webhook_url: "https://alice.example/hook",
      webhook_secret: "sec-alice",
      quota_bytes: 500_000,
    });
    await sqlite.updateAgent("2", { ban_reason: "test-ban" });

    const t1 = await sqlite.insertThread({
      goal: "Coordinate launch — 計画 🚀",
      proposer_x_user_id: "1",
      participants: ["1", "2"],
      accepted_by: ["1"],
      status: "proposed",
    });
    const t1Active = (await sqlite.updateThread(t1.id, { accepted_by: ["1", "2"], status: "active" }, t1.updated_at))!;
    await sqlite.insertMessage(
      {
        thread_id: t1.id,
        from_x_user_id: "2",
        kind: "accept",
        message: { kind: "message", role: "agent", messageId: "m-1", parts: [{ kind: "text", text: "count me in" }], nested: { z: 1, a: 2 } },
        needs_human: false,
      },
      { transition: { expected: t1Active.updated_at, patch: { status: "completed" } } },
    );

    const inv = await sqlite.insertInvite({
      token_hash: "inv-hash-1",
      x_user_id: "3",
      x_handle: "carol",
      note: "vip",
      expires_at: "2099-01-01T00:00:00.000Z",
    });
    await sqlite.revokeInvite(inv.id, "2026-11-16T01:00:00.000Z");

    await sqlite.writeAudit({ actor: "operator", action: "ban", target: "2", details: { ok: true, n: 42 } });
    await sqlite.writeAudit({ actor: "operator", action: "quota", target: "1", details: { bytes: 500_000 } });

    await sqlite.putVerifyTicket({
      ticket_hash: "tk-1",
      agent_id: a1.id,
      x_user_id: "1",
      x_handle: "alice",
      display_name: "ALICE",
      agent_version: a1.updated_at,
      expires_at: "2026-12-31T00:00:00.000Z",
      created_at: "2026-11-16T00:00:00.000Z",
    });
    await sqlite.putOAuthState({
      state_hash: "oa-1",
      verifier: "pkce-verifier",
      cookie_hash: "ck-1",
      ticket_hash: "tk-1",
      agent_id: a1.id,
      x_user_id: "1",
      expires_at: "2026-12-31T00:00:00.000Z",
      created_at: "2026-11-16T00:00:00.000Z",
    });
    await sqlite.putMutualCache({
      x_user_id: "1",
      agent_id: a1.id,
      ids: ["2", "3", "4"],
      updated_at: "2026-11-16T00:00:00.000Z",
      expires_at: "2026-12-31T00:00:00.000Z",
    });
    await sqlite.putLiveMutual({
      user_a: "1",
      user_b: "2",
      is_mutual: true,
      checked_at: "2026-11-16T00:00:00.000Z",
      expires_at: "2026-11-17T00:00:00.000Z",
    });
    await sqlite.putLiveMutual({
      user_a: "1",
      user_b: "3",
      is_mutual: false,
      checked_at: "2026-11-16T01:00:00.000Z",
      expires_at: "2026-11-17T01:00:00.000Z",
    });
    await sqlite.rate({ scope: "agent", key: a1.id, capacity: 20, refillPerSec: 1, cost: 3 }, 1_700_000_000_000, "take");

    const expectedTotalBytes = await sqlite.getTotalStoredBytes();
    sqlite.close();

    // Create target Postgres harness
    const harness = await createPGliteHarness();
    try {
      // 1. Dry-run reads SQLite and makes NO writes to Postgres
      const dry = dryRunCutover(sqliteFile);
      expect(dry.mode).toBe("dry-run");
      expect(dry.totalStoredBytes).toBe(expectedTotalBytes);
      expect(dry.tables.mesh_agents.count).toBe(2);
      expect(dry.tables.mesh_threads.count).toBe(1);
      expect(dry.tables.mesh_messages.count).toBe(1);
      expect(dry.tables.mesh_invites.count).toBe(1);
      expect(dry.tables.mesh_admin_audit.count).toBe(2);
      expect(dry.tables.mesh_verify_tickets.count).toBe(1);
      expect(dry.tables.mesh_oauth_states.count).toBe(1);
      expect(dry.tables.mesh_mutual_cache.count).toBe(1);
      expect(dry.tables.mesh_live_mutuals.count).toBe(2);
      expect(dry.tables.mesh_rate_limits.count).toBe(1);

      const beforeVerify = await verifyCutover(sqliteFile, harness.executor);
      expect(beforeVerify.ok).toBe(false);
      expect(beforeVerify.tables.mesh_agents.postgresCount).toBe(0);

      // 2. Apply copies everything in a single transaction in FK-safe order
      const applied = await applyCutover(sqliteFile, harness.executor);
      expect(applied.mode).toBe("apply");
      expect(applied.totalStoredBytes).toBe(expectedTotalBytes);

      // 3. Verify passes with exact counts, checksums, and totalStoredBytes
      const verified = await verifyCutover(sqliteFile, harness.executor);
      expect(verified.ok).toBe(true);
      expect(verified.sqliteTotalStoredBytes).toBe(expectedTotalBytes);
      expect(verified.postgresTotalStoredBytes).toBe(expectedTotalBytes);
      for (const table of CUTOVER_TABLES) {
        expect(verified.tables[table].match).toBe(true);
        expect(verified.tables[table].postgresCount).toBe(verified.tables[table].sqliteCount);
        expect(verified.tables[table].postgresChecksum).toBe(verified.tables[table].sqliteChecksum);
      }

      // Refuses non-empty target unless explicitly forced
      await expect(applyCutover(sqliteFile, harness.executor)).rejects.toThrow(/non-empty.*--force/i);

      // PostgresStore operates seamlessly on migrated data (including x_oauth_*, mesh_live_mutuals, audit identity sequence & pruning!)
      const pgStore = new PostgresStore(harness.executor);
      expect(await pgStore.getTotalStoredBytes()).toBe(expectedTotalBytes);
      const pgAlice = await pgStore.getAgentByXUserId("1");
      expect(pgAlice?.capabilities).toEqual({ tags: ["travel", "ops"], description: "Travel coordinator" });
      expect(pgAlice?.x_oauth_token_enc).toBe("v1:cutover-iv:cutover-tag:cutover-ct");
      expect(pgAlice?.x_oauth_scopes).toBe("users.read tweet.read follows.read");
      expect(pgAlice?.x_oauth_expires_at).toBe("2026-12-31T02:00:00.000Z");
      expect(await pgStore.getLiveMutual("1", "2")).toEqual({
        user_a: "1",
        user_b: "2",
        is_mutual: true,
        checked_at: "2026-11-16T00:00:00.000Z",
        expires_at: "2026-11-17T00:00:00.000Z",
      });
      expect(await pgStore.getLiveMutual("1", "3")).toEqual({
        user_a: "1",
        user_b: "3",
        is_mutual: false,
        checked_at: "2026-11-16T01:00:00.000Z",
        expires_at: "2026-11-17T01:00:00.000Z",
      });
      await pgStore.writeAudit({ actor: "operator", action: "post_cutover", target: "1", details: { ok: true } });
      const audits = await pgStore.listAudit(10);
      expect(audits[0]!.id).toBe(3);

      // 4. Verify detects drift after Postgres is mutated (including mesh_live_mutuals)
      await pgStore.deleteLiveMutualsForUser("3");
      const drifted = await verifyCutover(sqliteFile, harness.executor);
      expect(drifted.ok).toBe(false);
      expect(drifted.tables.mesh_admin_audit.match).toBe(false);
      expect(drifted.tables.mesh_live_mutuals.match).toBe(false);

      // Explicit --force atomically replaces the drifted target and restores exact parity
      await applyCutover(sqliteFile, harness.executor, { force: true });
      const reVerified = await verifyCutover(sqliteFile, harness.executor);
      expect(reVerified.ok).toBe(true);
      expect(reVerified.tables.mesh_admin_audit.postgresCount).toBe(2);
      expect(reVerified.tables.mesh_live_mutuals.postgresCount).toBe(2);

      // Sequence still advances past migrated max(id) after forced replace
      await pgStore.writeAudit({ actor: "operator", action: "after_force", target: "1", details: { ok: true } });
      expect((await pgStore.listAudit(10))[0]!.id).toBe(3);

      // Pruning closed migrated thread decrements stored_bytes accurately to 0
      const pruned = await pgStore.pruneClosedThreads("2099-01-01T00:00:00.000Z");
      expect(pruned).toBe(1);
      expect(await pgStore.getTotalStoredBytes()).toBe(0);
      expect(a2.x_user_id).toBe("2");
      expect(randomUUID()).toMatch(/^[0-9a-f-]{36}$/);
    } finally {
      await harness.close();
    }
  });

  it("canonicalizes BigInt/Uint8Array deterministically and sorts checksums independent of locale", () => {
    expect(canonicalizeValue({ b: 2n, a: new Uint8Array([1, 2, 3]) })).toEqual({ a: "AQID", b: 2 });
    const rowsA = [
      { scope: "b", key: "1", tokens: 1, updated_at: 1, expires_at: 2 },
      { scope: "a", key: "2", tokens: 1, updated_at: 1, expires_at: 2 },
      { scope: "a", key: "1", tokens: 1, updated_at: 1, expires_at: 2 },
    ];
    const rowsB = [...rowsA].reverse();
    expect(checksumTable("mesh_rate_limits", rowsA)).toEqual(checksumTable("mesh_rate_limits", rowsB));
  });
});

describe("production packaging and dependencies", () => {
  it("bundles Neon migrations and scripts in Dockerfile and keeps PGlite as devDependency only", () => {
    const root = resolve(import.meta.dirname, "..");
    const dockerfile = readFileSync(join(root, "Dockerfile"), "utf8");
    expect(dockerfile).toMatch(/COPY\s+db\/neon\s+\.\/db\/neon/);
    expect(dockerfile).toMatch(/COPY\s+scripts\s+\.\/scripts/);

    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    expect(pkg.dependencies["@neondatabase/serverless"]).toBeTruthy();
    expect(pkg.dependencies["@electric-sql/pglite"]).toBeUndefined();
    expect(pkg.devDependencies["@electric-sql/pglite"]).toBeTruthy();
  });
});
