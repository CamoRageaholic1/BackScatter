/**
 * Every SQL statement the service runs, in one place (the backbone plan, section G). Values only ever go in as $n
 * parameters: no statement is built from a template string or by concatenation, and test/db-sql.test.ts fails on a `${`
 * in any of them. Each one is written to the PostgreSQL 15 baseline (RDS 15 or newer), whatever newer server runs the tests.
 */

// ── migrations (src/db/migrate.ts) ──

/** One lock for every migration step, whichever instance runs it. Held until the end of the step's transaction. */
export const MIGRATE_LOCK = `SELECT pg_advisory_xact_lock(hashtextextended('backscatter-api:migrate', 0))`;

export const MIGRATIONS_TABLE = `CREATE TABLE IF NOT EXISTS schema_migrations (
  version integer PRIMARY KEY CHECK (version > 0),
  name text NOT NULL,
  checksum text NOT NULL CHECK (checksum ~ '^[a-f0-9]{64}$'),
  applied_at timestamptz NOT NULL DEFAULT now()
)`;

/** Whether the migrations table is there yet (a database nothing has been applied to has none). */
export const MIGRATIONS_TABLE_EXISTS = `SELECT to_regclass('schema_migrations') IS NOT NULL AS present`;

export const MIGRATIONS_APPLIED = `SELECT version, name, checksum FROM schema_migrations ORDER BY version`;

export const MIGRATION_ONE = `SELECT checksum FROM schema_migrations WHERE version = $1`;

export const MIGRATION_RECORD = `INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)`;
