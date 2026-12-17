#!/usr/bin/env node
// Idempotent Neon Postgres migration runner.
// Applies db/neon/migrations/*.sql in lexicographical order, tracked in schema_migrations.
// Reads DATABASE_URL from the environment and NEVER logs it.
//
// Usage:
//   DATABASE_URL="postgresql://..." npm run db:migrate:neon
//   DATABASE_URL="postgresql://..." node scripts/migrate-neon.mjs [--dir path/to/migrations]
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { neon } from "@neondatabase/serverless";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_MIGRATIONS_DIR = resolve(__dirname, "..", "db", "neon", "migrations");

/** Scrubs connection strings, passwords, and Postgres URIs from error text before logging. */
export function redactDatabaseSecrets(text, databaseUrl) {
  let out = String(text ?? "");
  if (databaseUrl) {
    const trimmed = String(databaseUrl).trim();
    if (trimmed) out = out.split(trimmed).join("[REDACTED]");
    try {
      const parsed = new URL(trimmed);
      if (parsed.password) {
        out = out.split(parsed.password).join("[REDACTED]");
        const decoded = decodeURIComponent(parsed.password);
        if (decoded) out = out.split(decoded).join("[REDACTED]");
      }
    } catch {
      /* ignore unparseable URL; regex fallback below still redacts */
    }
  }
  return out.replace(/postgres(?:ql)?:\/\/[^\s'")]+/gi, "[REDACTED]");
}

/**
 * Splits a Postgres SQL script into individual top-level statements, respecting
 * single/double quotes (including E'...' escapes), dollar-quoted blocks ($tag$...$tag$),
 * and SQL comments.
 */
export function splitSqlStatements(sql) {
  const statements = [];
  let cur = "";
  let i = 0;
  const n = sql.length;

  while (i < n) {
    const ch = sql[i];
    const next = sql[i + 1];

    // Line comment: -- ...\n
    if (ch === "-" && next === "-") {
      const end = sql.indexOf("\n", i + 2);
      if (end === -1) {
        cur += sql.slice(i);
        break;
      }
      cur += sql.slice(i, end + 1);
      i = end + 1;
      continue;
    }

    // Block comment: /* ... */ (supports nesting)
    if (ch === "/" && next === "*") {
      let depth = 1;
      let j = i + 2;
      while (j < n && depth > 0) {
        if (sql[j] === "/" && sql[j + 1] === "*") {
          depth++;
          j += 2;
        } else if (sql[j] === "*" && sql[j + 1] === "/") {
          depth--;
          j += 2;
        } else {
          j++;
        }
      }
      cur += sql.slice(i, j);
      i = j;
      continue;
    }

    // Single-quoted string literal (supporting both '' and E'...' backslash escapes)
    if (ch === "'") {
      const prev = i > 0 ? sql[i - 1] : "";
      const prevPrev = i > 1 ? sql[i - 2] : "";
      const isEscapeString = (prev === "E" || prev === "e") && !/[A-Za-z0-9_$]/.test(prevPrev);
      let j = i + 1;
      while (j < n) {
        if (isEscapeString && sql[j] === "\\" && j + 1 < n) {
          j += 2;
          continue;
        }
        if (sql[j] === "'") {
          if (sql[j + 1] === "'") {
            j += 2;
            continue;
          }
          j++;
          break;
        }
        j++;
      }
      cur += sql.slice(i, j);
      i = j;
      continue;
    }

    // Double-quoted identifier
    if (ch === '"') {
      let j = i + 1;
      while (j < n) {
        if (sql[j] === '"') {
          if (sql[j + 1] === '"') {
            j += 2;
            continue;
          }
          j++;
          break;
        }
        j++;
      }
      cur += sql.slice(i, j);
      i = j;
      continue;
    }

    // Dollar-quoted string: $tag$ ... $tag$
    if (ch === "$") {
      const m = sql.slice(i).match(/^\$([A-Za-z_][A-Za-z0-9_]*)?\$/);
      if (m) {
        const tag = m[0];
        const end = sql.indexOf(tag, i + tag.length);
        if (end !== -1) {
          cur += sql.slice(i, end + tag.length);
          i = end + tag.length;
          continue;
        }
      }
    }

    // Statement terminator
    if (ch === ";") {
      const trimmed = stripLeadingComments(cur).trim();
      if (trimmed.length > 0) statements.push(trimmed);
      cur = "";
      i++;
      continue;
    }

    cur += ch;
    i++;
  }

  const tail = stripLeadingComments(cur).trim();
  if (tail.length > 0) statements.push(tail);
  return statements;
}

function stripLeadingComments(sql) {
  let s = sql;
  for (;;) {
    s = s.trimStart();
    if (s.startsWith("--")) {
      const nl = s.indexOf("\n");
      if (nl === -1) return "";
      s = s.slice(nl + 1);
      continue;
    }
    if (s.startsWith("/*")) {
      let depth = 1;
      let j = 2;
      while (j < s.length && depth > 0) {
        if (s[j] === "/" && s[j + 1] === "*") {
          depth++;
          j += 2;
        } else if (s[j] === "*" && s[j + 1] === "/") {
          depth--;
          j += 2;
        } else {
          j++;
        }
      }
      if (depth > 0) return "";
      s = s.slice(j);
      continue;
    }
    return s;
  }
}

function assertValidPostgresUrl(databaseUrl) {
  let parsed;
  try {
    parsed = new URL(databaseUrl);
  } catch {
    throw new Error("Invalid DATABASE_URL: expected a valid postgres:// or postgresql:// connection string.");
  }
  if ((parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") || !parsed.hostname) {
    throw new Error("Invalid DATABASE_URL: expected a valid postgres:// or postgresql:// connection string.");
  }
}

export function createNeonExecutor(databaseUrl) {
  assertValidPostgresUrl(databaseUrl);
  let sql;
  try {
    sql = neon(databaseUrl, { fullResults: true });
  } catch {
    throw new Error("Invalid DATABASE_URL: expected a valid postgres:// or postgresql:// connection string.");
  }
  return {
    async query(text, params = []) {
      try {
        const res = await sql.query(text, params);
        return { rows: res.rows ?? [], rowCount: res.rowCount ?? (res.rows?.length ?? 0) };
      } catch (err) {
        const safe = new Error(redactDatabaseSecrets(err instanceof Error ? err.message : String(err), databaseUrl));
        if (err && typeof err === "object" && typeof err.code === "string") safe.code = err.code;
        throw safe;
      }
    },
    async transaction(queries) {
      try {
        const results = await sql.transaction(
          queries.map((q) => sql.query(q.sql, q.params ?? [])),
        );
        return results.map((res) => ({ rows: res.rows ?? [], rowCount: res.rowCount ?? (res.rows?.length ?? 0) }));
      } catch (err) {
        const safe = new Error(redactDatabaseSecrets(err instanceof Error ? err.message : String(err), databaseUrl));
        if (err && typeof err === "object" && typeof err.code === "string") safe.code = err.code;
        throw safe;
      }
    },
  };
}

/**
 * Applies all *.sql migrations in `migrationsDir` in lexicographical order.
 * Idempotent: tracks applied files in `schema_migrations`.
 */
export async function applyNeonMigrations(executor, migrationsDir = DEFAULT_MIGRATIONS_DIR) {
  await executor.query(`
    create table if not exists schema_migrations (
      version text primary key,
      checksum text not null,
      applied_at timestamptz not null default clock_timestamp()
    )
  `);

  const files = readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();

  const existingRes = await executor.query("select version, checksum from schema_migrations");
  const appliedMap = new Map(existingRes.rows.map((r) => [String(r.version), String(r.checksum)]));

  const applied = [];
  const skipped = [];

  for (const file of files) {
    const content = readFileSync(join(migrationsDir, file), "utf8");
    const checksum = createHash("sha256").update(content).digest("hex");
    const prevChecksum = appliedMap.get(file);
    if (prevChecksum !== undefined) {
      if (prevChecksum !== checksum) {
        throw new Error(`Migration ${file} checksum mismatch: already applied with ${prevChecksum}, current file is ${checksum}`);
      }
      skipped.push(file);
      continue;
    }

    const statements = splitSqlStatements(content);
    const txQueries = statements.map((stmt) => ({ sql: stmt, params: [] }));
    txQueries.push({
      sql: "insert into schema_migrations (version, checksum) values ($1, $2)",
      params: [file, checksum],
    });
    await executor.transaction(txQueries);
    applied.push(file);
  }

  return { applied, skipped, total: files.length };
}

async function main() {
  const args = process.argv.slice(2);
  let dir = DEFAULT_MIGRATIONS_DIR;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--dir" && args[i + 1]) {
      dir = resolve(args[++i]);
    } else if (args[i] === "--help" || args[i] === "-h") {
      console.log("Usage: DATABASE_URL=... node scripts/migrate-neon.mjs [--dir path/to/migrations]");
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${args[i]}`);
      process.exit(1);
    }
  }

  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    console.error("Error: DATABASE_URL environment variable is required.");
    process.exit(1);
  }

  const executor = createNeonExecutor(databaseUrl);
  const { applied, skipped, total } = await applyNeonMigrations(executor, dir);
  console.log(`Neon migrations complete: ${applied.length} applied, ${skipped.length} already up-to-date (${total} total).`);
  for (const f of applied) console.log(`  + ${f}`);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  main().catch((err) => {
    // Never print DATABASE_URL or full connection strings in error output.
    const msg = redactDatabaseSecrets(err instanceof Error ? err.message : String(err), process.env.DATABASE_URL);
    console.error(`Migration failed: ${msg}`);
    process.exit(1);
  });
}
