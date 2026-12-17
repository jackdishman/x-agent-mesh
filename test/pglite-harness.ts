import { PGlite } from "@electric-sql/pglite";
import { PostgresStore, type PostgresExecutor, type PostgresQueryResult, type PostgresStoreOptions } from "../src/postgres-store.js";
// @ts-expect-error ESM script without .d.ts
import { applyNeonMigrations } from "../scripts/migrate-neon.mjs";

export interface PGliteHarness {
  db: PGlite;
  executor: PostgresExecutor;
  store: PostgresStore;
  reset(): Promise<void>;
  close(): Promise<void>;
}

/** Wraps an in-process PGlite instance in the same PostgresExecutor interface used by Neon HTTPS. */
export function createPGliteExecutor(db: PGlite): PostgresExecutor {
  return {
    async query(sql: string, params: unknown[] = []): Promise<PostgresQueryResult> {
      const res = await db.query(sql, params);
      return {
        rows: res.rows as Record<string, unknown>[],
        rowCount: res.affectedRows ?? res.rows.length,
      };
    },
    async transaction(queries: Array<{ sql: string; params?: unknown[] }>): Promise<PostgresQueryResult[]> {
      return db.transaction(async (tx) => {
        const out: PostgresQueryResult[] = [];
        for (const q of queries) {
          const res = await tx.query(q.sql, q.params ?? []);
          out.push({
            rows: res.rows as Record<string, unknown>[],
            rowCount: res.affectedRows ?? res.rows.length,
          });
        }
        return out;
      });
    },
    async close() {
      await db.close();
    },
  };
}

/** Creates an in-process PGlite database, applies all Neon migrations, and returns a PostgresStore. */
export async function createPGliteHarness(opts?: PostgresStoreOptions): Promise<PGliteHarness> {
  const db = new PGlite();
  const executor = createPGliteExecutor(db);
  await applyNeonMigrations(executor);
  const store = new PostgresStore(executor, opts);
  return {
    db,
    executor,
    store,
    async reset() {
      await executor.query(
        `truncate table
          mesh_messages,
          mesh_threads,
          mesh_agents,
          mesh_invites,
          mesh_admin_audit,
          mesh_verify_tickets,
          mesh_oauth_states,
          mesh_mutual_cache,
          mesh_live_mutuals,
          mesh_rate_limits
         restart identity cascade`,
      );
      await store.pruneRateLimits(Number.MAX_SAFE_INTEGER);
    },
    async close() {
      await store.close();
    },
  };
}
