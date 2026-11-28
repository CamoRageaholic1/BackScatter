/**
 * Every SQL statement the service runs, in one place (the backbone plan, section G). Values only ever go in as $n
 * parameters: no statement is built from a template string or by concatenation, and test/db-sql.test.ts fails on a template
 * value (a dollar sign and an opening brace) anywhere in this file. Each one is written to the PostgreSQL 15 baseline (RDS 15 or newer), whatever newer server runs the tests.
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

/** This transaction's id (assigned now if it has none): read before and after a file, so a file that ended it is caught. */
export const MIGRATION_XACT = `SELECT pg_current_xact_id()::text AS xid`;

// ── organizations and principals (src/db/pg-trace-repo.ts) ──

export const ORG_BY_SLUG = `SELECT id FROM orgs WHERE slug = $1`;

/** Create the organization when it is not there; its id either way. */
export const ORG_ENSURE = `INSERT INTO orgs (slug) VALUES ($1) ON CONFLICT (slug) DO UPDATE SET slug = EXCLUDED.slug RETURNING id`;

/** A key's or the no-key modes' principal in this organization ($1), by its owner id. */
export const PRINCIPAL_BY_OWNER_KEY = `SELECT id, kind FROM principals WHERE org_id = $1 AND owner_key = $2`;

/** A person in this organization ($1), by the token's issuer and subject. */
export const PRINCIPAL_BY_PERSON = `SELECT id, kind FROM principals WHERE org_id = $1 AND issuer = $2 AND subject = $3`;

/** A first write by a principal the organization has not seen: recorded once, whoever wins a race (either unique key). */
export const PRINCIPAL_INSERT = `INSERT INTO principals (org_id, kind, issuer, subject, owner_key) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`;

/**
 * One principal's uploads one at a time (the quota count and the insert it allows). FOR NO KEY UPDATE, not FOR UPDATE: it
 * still makes a second upload by the same principal wait, but not an insert of a row that names the principal by a
 * foreign key (a statistics row, the terms update), which takes FOR KEY SHARE.
 */
export const PRINCIPAL_LOCK = `SELECT id FROM principals WHERE id = $1 FOR NO KEY UPDATE`;

// ── traces (src/db/pg-trace-repo.ts) ──
// Every statement on traces names the organization and the owner ($2, $3): "absent" and "another owner's" are the same
// empty result (the 404 rule; test/db-sql.test.ts checks it). $1 is the time: null for the database's own clock (now()),
// or a fixed time the tests give. Times are kept to the millisecond, as the memory store keeps them.

export const TRACE_GET = `WITH c AS (SELECT date_trunc('milliseconds', coalesce($1::timestamptz, now())) AS t)
SELECT id, sha256, file_name, size, launch_m, expected_length_m, header, labels, added, last_grade_pass, version, gen, created_at, last_access_at, expires_at,
  (last_access_at < c.t - interval '60 seconds') AS stale_access
FROM traces, c
WHERE org_id = $2 AND owner_id = $3 AND id = $4 AND expires_at > c.t`;

/** Last use, at most once a minute per trace (src/db/pg-trace-repo.ts says why). Not a change: the version stays. */
export const TRACE_TOUCH = `WITH c AS (SELECT date_trunc('milliseconds', coalesce($1::timestamptz, now())) AS t)
UPDATE traces SET last_access_at = c.t FROM c
WHERE org_id = $2 AND owner_id = $3 AND id = $4 AND expires_at > c.t AND last_access_at < c.t - interval '60 seconds'`;

/** The same bytes and launch stored again: a fresh expiry, nothing else. $5 sha256, $6 TTL in ms, $7 launch. */
export const TRACE_REUSE = `WITH c AS (SELECT date_trunc('milliseconds', coalesce($1::timestamptz, now())) AS t)
UPDATE traces SET expires_at = c.t + ($6::bigint * interval '1 millisecond'), last_access_at = c.t FROM c
WHERE org_id = $2 AND owner_id = $3 AND id = $4 AND sha256 = $5 AND launch_m IS NOT DISTINCT FROM $7::float8 AND expires_at > c.t
RETURNING id, sha256, file_name, size, launch_m, expected_length_m, header, labels, added, last_grade_pass, version, gen, created_at, last_access_at, expires_at`;

/** The row an upload replaces, expired or not, without a lock (read before the analysis it needs is loaded). */
export const TRACE_PEEK = `WITH c AS (SELECT date_trunc('milliseconds', coalesce($1::timestamptz, now())) AS t)
SELECT id, sha256, file_name, size, launch_m, expected_length_m, header, labels, added, last_grade_pass, version, gen, created_at, last_access_at, expires_at,
  (expires_at > c.t) AS live
FROM traces, c
WHERE org_id = $2 AND owner_id = $3 AND id = $4`;

/** The same row, locked for the rest of the upload's transaction. */
export const TRACE_LOCK = `WITH c AS (SELECT date_trunc('milliseconds', coalesce($1::timestamptz, now())) AS t)
SELECT version, sha256, (expires_at > c.t) AS live
FROM traces, c
WHERE org_id = $2 AND owner_id = $3 AND id = $4
FOR UPDATE OF traces`;

/** This owner's held traces other than this id (the quota). */
export const TRACE_COUNT_OTHERS = `WITH c AS (SELECT date_trunc('milliseconds', coalesce($1::timestamptz, now())) AS t)
SELECT count(*)::integer AS n FROM traces, c
WHERE org_id = $2 AND owner_id = $3 AND id <> $4 AND expires_at > c.t`;

/**
 * A new stored trace. $5 sha256, $6 file name, $7 size, $8 launch, $9 expected length, $10 header, $11 labels, $12 added,
 * $13 TTL in ms. Its version and its gen are one new number. Nothing when the row appeared meanwhile (the caller retries).
 */
export const TRACE_INSERT = `WITH c AS (SELECT date_trunc('milliseconds', coalesce($1::timestamptz, now())) AS t),
  v AS (SELECT nextval('trace_version_seq') AS n)
INSERT INTO traces (org_id, owner_id, id, sha256, file_name, size, launch_m, expected_length_m, header, labels, added, last_grade_pass, version, gen, created_at, last_access_at, expires_at)
SELECT $2::uuid, $3::uuid, $4::text, $5::text, $6::text, $7::bigint, $8::float8, $9::float8, $10::jsonb, $11::jsonb, $12::jsonb, NULL::boolean, v.n, v.n, c.t, c.t, c.t + ($13::bigint * interval '1 millisecond')
FROM c, v
ON CONFLICT (org_id, owner_id, id) DO NOTHING
RETURNING id, sha256, file_name, size, launch_m, expected_length_m, header, labels, added, last_grade_pass, version, gen, created_at, last_access_at, expires_at`;

/** An analysis stored over the row of the same id (another launch, or an expired row): another stored trace. $14 the version read. */
export const TRACE_REPLACE = `WITH c AS (SELECT date_trunc('milliseconds', coalesce($1::timestamptz, now())) AS t),
  v AS (SELECT nextval('trace_version_seq') AS n)
UPDATE traces SET sha256 = $5, file_name = $6, size = $7, launch_m = $8::float8, expected_length_m = $9::float8, header = $10::jsonb,
  labels = $11::jsonb, added = $12::jsonb, last_grade_pass = NULL, version = v.n, gen = v.n,
  created_at = c.t, last_access_at = c.t, expires_at = c.t + ($13::bigint * interval '1 millisecond')
FROM c, v
WHERE org_id = $2 AND owner_id = $3 AND id = $4 AND version = $14
RETURNING id, sha256, file_name, size, launch_m, expected_length_m, header, labels, added, last_grade_pass, version, gen, created_at, last_access_at, expires_at`;

/** Labels and hand-added events, written only over the version they were decided on. $5 labels, $6 added, $7 the version read. */
export const TRACE_SET_MARKS = `WITH c AS (SELECT date_trunc('milliseconds', coalesce($1::timestamptz, now())) AS t)
UPDATE traces SET labels = $5::jsonb, added = $6::jsonb, last_grade_pass = NULL, version = nextval('trace_version_seq') FROM c
WHERE org_id = $2 AND owner_id = $3 AND id = $4 AND version = $7 AND expires_at > c.t
RETURNING version`;

/** The expected length (null: none), written only over the version it was decided on. $5 length, $6 the version read. */
export const TRACE_SET_EXPECTED = `WITH c AS (SELECT date_trunc('milliseconds', coalesce($1::timestamptz, now())) AS t)
UPDATE traces SET expected_length_m = $5::float8, last_grade_pass = NULL, version = nextval('trace_version_seq') FROM c
WHERE org_id = $2 AND owner_id = $3 AND id = $4 AND version = $6 AND expires_at > c.t
RETURNING id, sha256, file_name, size, launch_m, expected_length_m, header, labels, added, last_grade_pass, version, gen, created_at, last_access_at, expires_at`;

/** The latest pass / fail ($5, null clears it), only on the version the grade was computed from ($6). Not a change. */
export const TRACE_SET_GRADE = `WITH c AS (SELECT date_trunc('milliseconds', coalesce($1::timestamptz, now())) AS t)
UPDATE traces SET last_grade_pass = $5::boolean FROM c
WHERE org_id = $2 AND owner_id = $3 AND id = $4 AND version = $6 AND expires_at > c.t`;

/** This owner's held traces for the list, newest first ($4 at most); the driver turns them oldest first. */
export const TRACE_LIST = `WITH c AS (SELECT date_trunc('milliseconds', coalesce($1::timestamptz, now())) AS t)
SELECT id, file_name, header, last_grade_pass, expected_length_m, last_access_at, expires_at
FROM traces, c
WHERE org_id = $2 AND owner_id = $3 AND expires_at > c.t
ORDER BY created_at DESC, id DESC
LIMIT $4`;

export const TRACE_HELD = `WITH c AS (SELECT date_trunc('milliseconds', coalesce($1::timestamptz, now())) AS t)
SELECT count(*)::integer AS n FROM traces, c
WHERE org_id = $2 AND owner_id = $3 AND expires_at > c.t`;

/** Delete, expired or not; says whether it was still held. */
export const TRACE_DELETE = `WITH c AS (SELECT date_trunc('milliseconds', coalesce($1::timestamptz, now())) AS t)
DELETE FROM traces USING c
WHERE org_id = $2 AND owner_id = $3 AND id = $4
RETURNING sha256, (expires_at > c.t) AS live`;

// ── blobs (src/db/pg-trace-repo.ts; the bytes themselves are in src/blob-store.ts) ──

/** One more trace uses these bytes. $3 size. */
export const BLOB_REF = `INSERT INTO blobs (org_id, sha256, size, refs) VALUES ($1, $2, $3, 1)
ON CONFLICT (org_id, sha256) DO UPDATE SET refs = blobs.refs + 1`;

export const BLOB_UNREF = `UPDATE blobs SET refs = refs - 1 WHERE org_id = $1 AND sha256 = $2 RETURNING refs`;

export const BLOB_DROP = `DELETE FROM blobs WHERE org_id = $1 AND sha256 = $2 AND refs = 0`;

export const BLOB_ROW = `SELECT refs FROM blobs WHERE org_id = $1 AND sha256 = $2`;

/** The lock every change to one blob's file takes, for the rest of its transaction (src/db/pg-trace-repo.ts, the blob rule). */
export const BLOB_LOCK = `SELECT pg_advisory_xact_lock(hashtextextended('backscatter-api:blob:' || $1::text || ':' || $2::text, 0))`;
