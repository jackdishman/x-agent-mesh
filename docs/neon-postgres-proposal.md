# Proposal: SQLite on Fly Volume + Snapshots vs. Neon Postgres

> **Status: implemented, pending Jack's cutover.** `PostgresStore` (`src/postgres-store.ts`), plain-Postgres Neon migrations (`db/neon/migrations/`), the idempotent migration runner (`scripts/migrate-neon.mjs`), and the SQLite→Neon cutover/verification script (`scripts/cutover-sqlite-to-neon.mjs`) are implemented and tested; no external Neon resources have been created or cut over yet.

## Context

`x-agent-mesh` currently runs on Fly.io (`fly.toml`):

- Single VM: `shared-cpu-1x`, `256mb` RAM, `primary_region = "iad"`, `auto_stop_machines = "stop"`, `min_machines_running = 0`.
- Storage: 1 GB Fly Volume mounted at `/data`, holding `/data/mesh.db` (SQLite via Node's built-in `node:sqlite`, WAL mode, `0600` permissions).
- Ephemeral state (verification tickets, OAuth state/PKCE, 24h mutual cache, rate-limit buckets) is now persisted in the database so `auto_stop_machines` restarts do not lose in-flight flows or reset rate limits.
- Postgres DDL and RPCs already exist under `supabase/migrations/` for the optional `SupabaseStore`, so a Postgres schema is already maintained in parallel.

This document compares **Option A: Staying on SQLite on a Fly Volume with automated snapshots** against **Option B: Migrating to Neon Postgres via Neon's serverless driver over HTTPS**.

---

## Side-by-Side Comparison

| Dimension | Option A: SQLite on Fly Volume + Snapshots | Option B: Neon Postgres (Serverless Driver over HTTPS) |
| --- | --- | --- |
| **Operational model** | Single-node, zero external DB service. Local `VACUUM INTO` snapshots on the same volume (or shipped to object storage later). | Managed serverless Postgres. Compute scales to zero when idle; storage is durable, replicated, and supports point-in-time recovery (PITR). |
| **Multi-machine / HA** | **Single machine only.** Fly Volumes attach to one machine at a time; horizontal scaling is not possible without switching DBs (or LiteFS/Litestream). | **Multi-machine ready.** Multiple Fly machines or regions can talk to Neon concurrently over HTTPS without volume attachment limits. |
| **Durability & backups** | Fly Volume snapshots (daily, 5-day retention by default) + in-app `VACUUM INTO` snapshots (`MESH_SNAPSHOT_DIR`, `0600`, configurable retention). Risk: if the host/volume is lost between snapshots, writes since the last off-volume backup are lost. | Managed storage with continuous WAL archiving and PITR (24h on Free, 7–30 days on paid plans). Survives Fly machine/volume loss with near-zero RPO. |
| **Dependencies** | Zero npm dependencies (`node:sqlite` built into Node >= 22.5). | Adds `@neondatabase/serverless` (or `pg` over pooled TCP/TLS). |
| **Security / secrets** | No network DB credentials; file-level `0600` permissions on `/data/mesh.db`. | Requires `DATABASE_URL` secret in Fly (`fly secrets set`); traffic over HTTPS/TLS. |

---

## Cost Comparison (Free Tier vs. Paid)

*(Pricing reflects published 2025/2026 list rates; verify current pricing before committing.)*

### Option A: Fly Volume + SQLite Snapshots
- **Fly VM (`shared-cpu-1x`, 256 MB, `auto_stop_machines`)**: ~$0–$2/month at low traffic (billed per second running).
- **Fly Volume (1 GB)**: ~$0.15/GB/month (~$0.15/month). Increasing to 3–5 GB for local snapshot headroom costs ~$0.45–$0.75/month.
- **Off-volume backup (optional, e.g., Cloudflare R2 / Tigris)**: Free tier covers 10 GB storage, ~$0/month.
- **Total**: **~$0.15–$3/month** all-in, predictable and flat.

### Option B: Neon Postgres
- **Free Tier**:
  - 0.5 GB storage, 190 compute hours/month (on 0.25 CU), 1 project, 24h PITR.
  - At low/invite-only v0 traffic with scale-to-zero, **$0/month** for DB (plus ~$0–$2/month for Fly VM, and you can drop the Fly Volume).
  - **Caveat**: 0.5 GB storage is smaller than the current 1 GB Fly volume, and 190 compute hours/month can be exceeded if background polling/health checks keep the DB awake (note: `/healthz` currently uses a DB-backed `StoredLimiter` for its per-IP limit, so Fly health checks plus periodic pruning would keep Neon compute awake unless `/healthz` uses an in-memory limiter!).
- **Launch / Paid Tier**:
  - Starts around **$19/month** (10 GB storage, 300 compute hours included, 7-day PITR) or usage-based compute (~$0.16/CU-hour + $0.35/GB-month storage).
  - **Total**: **$0/month on Free** (with storage & compute-hour caps) or **$19+/month on Paid**.

---

## Latency Analysis

### Option A: SQLite on Local NVMe Volume
- **Reads & writes**: **< 0.5 ms** per query (in-process syscall, no network hop, WAL mode).
- **Rate limiting on every HTTP request**: With rate-limit state persisted in SQLite, every request does 1–2 small indexed lookups/updates (`< 0.5 ms` total). No noticeable overhead.
- **Cold start (Fly `auto_stop_machines`)**: Fly machine wake is ~300–600 ms; SQLite opens in < 5 ms (marks in `mesh_meta` avoid full table scans).

### Option B: Neon Postgres over HTTPS (`@neondatabase/serverless`)
- **Warm query (same region, `us-east-1` / `iad`)**: **5–15 ms per HTTP round-trip**.
  - **Important impact**: A single MCP/A2A HTTP request currently performs multiple sequential store calls (`httpRate` take → `getAgentByKeyHash` → `agentRate` take → business query/write). Over HTTPS without pipelining or an in-memory cache, 4–5 sequential round-trips add **25–75 ms per request**.
  - Mitigations if adopting Neon: use WebSocket pooling (`Pool` from `@neondatabase/serverless`) instead of one-shot HTTP fetches, or combine auth + rate-limit checks into fewer RPCs, or keep short-TTL in-memory caching for hot read/rate-limit paths.
- **Neon compute cold start (scale-to-zero)**: **300–800 ms** on the first query after 5 minutes of idle time. Combined with Fly `auto_stop_machines`, the first request after idle could see **600–1400 ms** total wake latency.

---

## Migration Steps (If Choosing Neon Postgres)

1. **Provision & Configure**:
   - Create a Neon project in `aws-us-east-1` (matching Fly's `iad` region).
   - Store the pooled connection string as a Fly secret (`DATABASE_URL`).
2. **Schema Setup**:
   - Apply the existing Postgres DDL from `supabase/migrations/*.sql` (stripping any Supabase-specific `anon`/`authenticated` role grants if those roles do not exist in Neon, or creating least-privilege roles).
   - Verify all tables (`mesh_agents`, `mesh_threads`, `mesh_messages`, `mesh_invites`, `mesh_admin_audit`, `mesh_verify_tickets`, `mesh_oauth_states`, `mesh_mutual_cache`, `mesh_rate_limits`) and RPCs (`mesh_register`, `mesh_create_proposal`, `mesh_append_message`, `mesh_rate_limit`, `mesh_total_stored_bytes`).
3. **Implement `PostgresStore`**:
   - Add a `src/postgres-store.ts` implementing `Store` using `@neondatabase/serverless` (`Pool` or `neon()`), sharing row-mapping and error handling patterns with `SupabaseStore`.
   - Wire `createStore()` in `src/store.ts` to select `PostgresStore` when `DATABASE_URL` is set.
   - Add unit tests and integration tests against a local Postgres instance.
4. **Data Migration (Zero-Loss Cutover)**:
   - Put the Fly app into brief maintenance / stop incoming writes (or scale to 0 after taking a fresh SQLite snapshot via `POST /admin/snapshot`).
   - Run a one-off migration script that reads the snapshot SQLite file and inserts `mesh_agents`, `mesh_threads`, `mesh_messages`, `mesh_invites`, and `mesh_admin_audit` into Neon inside a transaction (ephemeral tables can either be copied or left to repopulate).
   - Verify row counts and `sum(stored_bytes)` match between SQLite and Neon.
5. **Deploy & Verify**:
   - Deploy the new image with `DATABASE_URL` set.
   - Run smoke tests (`/healthz`, `list_threads`, `register_agent`, X OAuth callback, `/admin/audit`).
   - Keep the Fly volume attached and untouched for at least 7 days as a rollback safety net before removing `[[mounts]]`.

---

## Rollback Plan

- **Before removing the Fly volume**: Unset `DATABASE_URL` (`fly secrets unset DATABASE_URL`) and redeploy (or restart). The server immediately falls back to `SqliteStore` at `/data/mesh.db`.
- **Data written during the Neon trial**: If rollback happens after live writes occurred on Neon, run a reverse export script (`pg_dump` / Node script) to merge new rows back into `/data/mesh.db` before reopening traffic, then run `recomputeUsage()` (or `delete from mesh_meta;`) so `stored_bytes` counters stay exact.
- **No destructive changes to SQLite**: Because `SqliteStore` remains the default local/test store, rollback never requires code reversion of the SQLite path.

---

## Recommendation & Decisions for Jack

### Recommendation for v0 (Invite-Only)
**Stay on SQLite on the Fly Volume + automated `VACUUM INTO` snapshots for now**, and optionally ship snapshots to an S3-compatible bucket (Tigris/R2) if off-volume disaster recovery is needed. SQLite gives sub-millisecond latency for persisted rate limits and mutual caches, costs ~$0.15/month, and avoids Neon's free-tier compute-hour cap (which periodic maintenance/rate-limiting would steadily burn).

Revisit Neon Postgres when any of these become true:
1. You want **2+ Fly machines** running concurrently for zero-downtime deploys or HA.
2. You need **point-in-time recovery (PITR)** and managed backups without maintaining snapshot shipping.
3. Database size approaches the Fly volume limit or write concurrency becomes a bottleneck.

### What Jack Needs to Decide
1. **Stay on SQLite vs. move to Neon now?** (If staying: decide whether to enable `MESH_SNAPSHOT_DIR=/data/snapshots` and `MESH_SNAPSHOT_INTERVAL_MIN=360` in `fly.toml`, and whether to bump the Fly volume from 1 GB to 2–3 GB for snapshot headroom.)
2. **Off-volume backup target (if staying on SQLite)**: Are Fly's built-in daily volume snapshots + local `VACUUM INTO` snapshots sufficient for v0, or should a follow-up PR ship snapshots to Tigris/R2?
3. **Budget & availability target (if moving to Neon)**: Free tier (0.5 GB, 190 compute-hrs/mo, scale-to-zero cold starts) vs. Launch ($19+/mo, 10 GB, 7-day PITR)?
4. **Connection mode (if moving to Neon)**: Accept 25–75 ms/request for full DB-backed rate limits over HTTPS, or allow a hybrid in-memory fast path for high-frequency IP rate limits (`http`, `health`, `card`) while keeping auth/mutual/OAuth/tickets strictly in Postgres?
