/**
 * Every SQL statement the service runs, in one place (the backbone plan, section G). Values only ever go in as $n
 * parameters: no statement is built from a template string or by concatenation, and test/db-sql.test.ts fails on a template
 * value (a dollar sign and an opening brace) anywhere in this file. Each one is written to the PostgreSQL 15 baseline (RDS 15 or newer), whatever newer server runs the tests.
 */

// ── transactions (src/db/db.ts) ──

/**
 * How every transaction on a real server opens: READ COMMITTED, whatever the server's or the role's
 * default_transaction_isolation. The locking in src/db/pg-trace-repo.ts and src/db/principals.ts is right only under it.
 */
export const TX_BEGIN = `BEGIN ISOLATION LEVEL READ COMMITTED`;

// ── readiness (GET /healthz?ready=1, src/db/backbone.ts ping) ──

/** The cheapest statement the database can answer: the readiness check runs it, at most once a cache period. */
export const PING = `SELECT 1 AS ok`;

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

/** How long the rest of this migration step may wait for a lock ($1, e.g. '3000ms'): set after the migration lock is held. */
export const MIGRATION_LOCK_WAIT = `SELECT set_config('lock_timeout', $1, true)`;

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
 * One principal's uploads one at a time (the quota count and the insert it allows), and its deletions of all its traces.
 * FOR NO KEY UPDATE, not FOR UPDATE: it still makes a second upload by the same principal wait, but not an insert of a row
 * that names the principal by a foreign key (a statistics row, the terms update), which takes FOR KEY SHARE. The status
 * comes back so an upload admitted just before an administrator turned the account off or erased it stores nothing.
 */
export const PRINCIPAL_LOCK = `SELECT id, status FROM principals WHERE id = $1 FOR NO KEY UPDATE`;

// ── admission: who a request is, recorded on first sight (src/db/principals.ts) ──
// The day is the database's UTC date, so every instance agrees on it. Display fields (email, name) and the role are
// written only when they changed or on a person's first request of the day; status is never written here.

/** A person in this organization ($1) by the token's issuer ($2) and subject ($3), with what admission compares. */
export const ADMIT_PERSON = `SELECT id, kind, status, email, display_name, role, role_source, (last_seen_day IS NOT DISTINCT FROM (now() AT TIME ZONE 'UTC')::date) AS seen_today
FROM principals WHERE org_id = $1 AND issuer = $2 AND subject = $3`;

/** A key or the no-key modes' principal in this organization ($1) by its owner id ($2), with what admission compares. */
export const ADMIT_OWNER_KEY = `SELECT id, kind, status, email, display_name, role, role_source, (last_seen_day IS NOT DISTINCT FROM (now() AT TIME ZONE 'UTC')::date) AS seen_today
FROM principals WHERE org_id = $1 AND owner_key = $2`;

/** One creation of a person at a time in this organization ($1), until the end of the transaction: the PEOPLE_MAX count holds. */
export const PEOPLE_LOCK = `SELECT pg_advisory_xact_lock(hashtextextended('backscatter-api:people:' || $1::text, 0))`;

/** How many people this organization ($1) has recorded, whatever their status (an erased person still counts as a row). */
export const PEOPLE_COUNT = `SELECT count(*)::integer AS n FROM principals WHERE org_id = $1 AND kind = 'person'`;

/**
 * A principal seen for the first time. $1 org, $2 kind, $3 issuer, $4 subject, $5 owner id, $6 email, $7 display name,
 * $8 role, $9 role source. Nothing when either unique key is taken (another instance recorded it first, or the owner id
 * belongs to a principal of another kind): the caller reads again.
 */
export const PRINCIPAL_CREATE = `INSERT INTO principals (org_id, kind, issuer, subject, owner_key, email, display_name, role, role_source, last_seen_day)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, (now() AT TIME ZONE 'UTC')::date)
ON CONFLICT DO NOTHING
RETURNING id`;

/** The display fields, the role and today's date, for an active principal ($1 org, $2 id). Never an erased or disabled one. */
export const PRINCIPAL_SEEN = `UPDATE principals SET email = $3, display_name = $4, role = $5, role_source = $6, last_seen_day = (now() AT TIME ZONE 'UTC')::date
WHERE org_id = $1 AND id = $2 AND status = 'active'`;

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

/** The same bytes and launch stored again: an upload (its time and a fresh expiry), nothing else. $5 sha256, $6 TTL in ms, $7 launch. */
export const TRACE_REUSE = `WITH c AS (SELECT date_trunc('milliseconds', coalesce($1::timestamptz, now())) AS t)
UPDATE traces SET last_upload_at = c.t, expires_at = c.t + ($6::bigint * interval '1 millisecond'), last_access_at = c.t FROM c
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

/**
 * What this owner holds besides this id (the two quotas): how many traces, and the sum of their file sizes; and whether
 * this id is held itself, and with which bytes (a replace of a held trace by the same bytes is not one more).
 */
export const TRACE_HOLDING = `WITH c AS (SELECT date_trunc('milliseconds', coalesce($1::timestamptz, now())) AS t)
SELECT (count(*) FILTER (WHERE id <> $4))::integer AS n, coalesce(sum(size) FILTER (WHERE id <> $4), 0)::bigint AS bytes, coalesce(bool_or(id = $4), false) AS self, max(sha256) FILTER (WHERE id = $4) AS self_sha256
FROM traces, c
WHERE org_id = $2 AND owner_id = $3 AND expires_at > c.t`;

/**
 * A new stored trace. $5 sha256, $6 file name, $7 size, $8 launch, $9 expected length, $10 header, $11 labels, $12 added,
 * $13 TTL in ms. Its version and its gen are one new number. Nothing when the row appeared meanwhile (the caller retries).
 */
export const TRACE_INSERT = `WITH c AS (SELECT date_trunc('milliseconds', coalesce($1::timestamptz, now())) AS t),
  v AS (SELECT nextval('trace_version_seq') AS n)
INSERT INTO traces (org_id, owner_id, id, sha256, file_name, size, launch_m, expected_length_m, header, labels, added, last_grade_pass, version, gen, created_at, last_access_at, last_upload_at, expires_at)
SELECT $2::uuid, $3::uuid, $4::text, $5::text, $6::text, $7::bigint, $8::float8, $9::float8, $10::jsonb, $11::jsonb, $12::jsonb, NULL::boolean, v.n, v.n, c.t, c.t, c.t, c.t + ($13::bigint * interval '1 millisecond')
FROM c, v
ON CONFLICT (org_id, owner_id, id) DO NOTHING
RETURNING id, sha256, file_name, size, launch_m, expected_length_m, header, labels, added, last_grade_pass, version, gen, created_at, last_access_at, expires_at`;

/** An analysis stored over the row of the same id (another launch, or an expired row): another stored trace. $14 the version read. */
export const TRACE_REPLACE = `WITH c AS (SELECT date_trunc('milliseconds', coalesce($1::timestamptz, now())) AS t),
  v AS (SELECT nextval('trace_version_seq') AS n)
UPDATE traces SET sha256 = $5, file_name = $6, size = $7, launch_m = $8::float8, expected_length_m = $9::float8, header = $10::jsonb,
  labels = $11::jsonb, added = $12::jsonb, last_grade_pass = NULL, version = v.n, gen = v.n,
  created_at = c.t, last_access_at = c.t, last_upload_at = c.t, expires_at = c.t + ($13::bigint * interval '1 millisecond')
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

/**
 * Delete at most $4 of one owner's traces, expired or not (DELETE /v1/me/traces, an administrator's erase), under the
 * owner's lock (PRINCIPAL_LOCK). The bytes they used come back so their blob counts can go down.
 */
export const TRACE_DELETE_ALL = `WITH c AS (SELECT date_trunc('milliseconds', coalesce($1::timestamptz, now())) AS t)
DELETE FROM traces USING c
WHERE org_id = $2 AND owner_id = $3 AND id IN (SELECT id FROM traces WHERE org_id = $2 AND owner_id = $3 ORDER BY id LIMIT $4)
RETURNING sha256, (expires_at > c.t) AS live`;

// ── retention (src/db/pg-trace-repo.ts, sweepExpired) ──

/**
 * The retention sweep's lock, one per organization ($1): one sweeping transaction at a time across the instances of one
 * deployment, while another organization's deployment on the same database sweeps its own. A try, held to the end of the
 * transaction: an instance that does not get it sweeps nothing this time, and one that dies mid-sweep lets go of it.
 */
export const RETENTION_LOCK = `SELECT pg_try_advisory_xact_lock(hashtextextended('backscatter-api:retention:' || $1::text, 0)) AS got`;

/**
 * The last upload time of this organization's ($1) traces stored before migrations/0003_traces_last_upload.sql, or by a
 * service older than it: least(expires_at - N, last_access_at), N ($2, ms) the configured retention, and never before
 * created_at. Exact when the trace was stored under N. Always inside the known bounds of the true time: an upload set both
 * created_at (the first) and last_access_at (every one). The floor at created_at supersedes one sentence of that migration's
 * comment (a migration file is never edited once applied): a trace stored under a shorter retention than N now gets
 * created_at + N, a later expiry than it was given, instead of keeping it. Without the floor such a trace's guess could fall
 * so far before created_at that a later, lower N put its expiry before created_at, and CHECK (expires_at > created_at) then
 * failed the whole retention sweep, every time. At most $3 rows, skipping a locked one; no request runs it, it returns
 * nothing, and it finds no row by an id.
 */
export const TRACE_BACKFILL = `WITH todo AS (SELECT traces.org_id, traces.owner_id, traces.id FROM traces WHERE traces.org_id = $1 AND traces.last_upload_at IS NULL LIMIT $3 FOR UPDATE OF traces SKIP LOCKED)
UPDATE traces SET last_upload_at = greatest(least(traces.expires_at - ($2::bigint * interval '1 millisecond'), traces.last_access_at), traces.created_at) FROM todo
WHERE traces.org_id = todo.org_id AND traces.owner_id = todo.owner_id AND traces.id = todo.id`;

/**
 * The retention a setting change asks for (TRACE_RETENTION_DAYS, $2 in ms), on the traces of this organization ($1) that
 * were given another: their expiry becomes their last upload plus it, in both directions, so the rule "deleted that many
 * days after it was last uploaded" holds for every stored trace and not only for later uploads. At most $3 rows, skipping
 * a row another transaction holds (an upload, which writes the new expiry itself). Found by the index on
 * (org_id, expires_at - last_upload_at) (migrations/0003_traces_last_upload.sql): a sweep with nothing to change reads
 * only the index. Never an expiry at or before created_at (CHECK (expires_at > created_at) would fail the whole sweep): a
 * trace whose last upload plus the retention falls there gets created_at plus 1 ms, is past its retention, and the same
 * sweep deletes it. Like the sweep, no request runs it, it returns nothing, and it finds no row by an id.
 */
export const TRACE_RETIME = `WITH off AS (SELECT traces.org_id, traces.owner_id, traces.id FROM traces WHERE traces.org_id = $1 AND ((traces.expires_at - traces.last_upload_at) < $2::bigint * interval '1 millisecond' OR (traces.expires_at - traces.last_upload_at) > $2::bigint * interval '1 millisecond') LIMIT $3 FOR UPDATE OF traces SKIP LOCKED)
UPDATE traces SET expires_at = greatest(traces.last_upload_at + ($2::bigint * interval '1 millisecond'), traces.created_at + interval '1 millisecond') FROM off
WHERE traces.org_id = off.org_id AND traces.owner_id = off.owner_id AND traces.id = off.id`;

/**
 * The one statement on traces that is not one owner's, but it is one organization's ($3): the rows whose retention ended
 * ($1 the time, null for the database's now()), at most $2 of them, oldest expiry first, skipping a row another
 * transaction holds (an upload replacing it). Only this deployment's organization: another's files are in another
 * BLOB_DIR, which only its own sweep can remove. It returns no trace id and nothing a request could read: only which bytes
 * lost a reference. No request runs it; test/db-sql.test.ts holds it to this shape.
 */
export const TRACE_SWEEP_EXPIRED = `WITH c AS (SELECT date_trunc('milliseconds', coalesce($1::timestamptz, now())) AS t),
  gone AS (SELECT traces.org_id, traces.owner_id, traces.id FROM traces, c WHERE traces.org_id = $3 AND traces.expires_at <= c.t ORDER BY traces.expires_at LIMIT $2 FOR UPDATE OF traces SKIP LOCKED)
DELETE FROM traces USING gone
WHERE traces.org_id = gone.org_id AND traces.owner_id = gone.owner_id AND traces.id = gone.id
RETURNING traces.org_id, traces.sha256`;

// ── blobs (src/db/pg-trace-repo.ts; the bytes themselves are in src/blob-store.ts) ──

/** One more trace uses these bytes. $3 size. */
export const BLOB_REF = `INSERT INTO blobs (org_id, sha256, size, refs) VALUES ($1, $2, $3, 1)
ON CONFLICT (org_id, sha256) DO UPDATE SET refs = blobs.refs + 1`;

export const BLOB_UNREF = `UPDATE blobs SET refs = refs - 1 WHERE org_id = $1 AND sha256 = $2 RETURNING refs`;

/** $3 traces fewer use these bytes (the retention sweep). Never below zero: a count that drifted must not stop the sweep. */
export const BLOB_UNREF_BY = `UPDATE blobs SET refs = greatest(refs - $3::integer, 0) WHERE org_id = $1 AND sha256 = $2 RETURNING refs`;

export const BLOB_DROP = `DELETE FROM blobs WHERE org_id = $1 AND sha256 = $2 AND refs = 0`;

/**
 * The retention sweep's drop: the blob row goes only when its count reached zero and no trace of the organization still
 * names the bytes, so a count that drifted low cannot make the drop break the foreign key and stop every later sweep.
 * Returns the row when it went.
 */
export const BLOB_DROP_UNUSED = `DELETE FROM blobs WHERE org_id = $1 AND sha256 = $2 AND refs = 0
  AND NOT EXISTS (SELECT 1 FROM traces WHERE traces.org_id = $1 AND traces.sha256 = $2)
RETURNING sha256`;

/** A count found drifted (zero while a trace still names the bytes): set to the traces that do. Rare; the sweep logs it. */
export const BLOB_RECOUNT = `UPDATE blobs SET refs = (SELECT count(*)::integer FROM traces WHERE traces.org_id = $1 AND traces.sha256 = $2)
WHERE org_id = $1 AND sha256 = $2
RETURNING refs`;

export const BLOB_ROW = `SELECT refs FROM blobs WHERE org_id = $1 AND sha256 = $2`;

/** Which of these digests ($2, the files one orphan pass looks at) the organization ($1) has a blob row for. */
export const BLOB_ROWS_AMONG = `SELECT sha256 FROM blobs WHERE org_id = $1 AND sha256 = ANY($2::text[])`;

/** The lock every change to one blob's file takes, for the rest of its transaction (src/db/pg-trace-repo.ts, the blob rule). */
export const BLOB_LOCK = `SELECT pg_advisory_xact_lock(hashtextextended('backscatter-api:blob:' || $1::text || ':' || $2::text, 0))`;

// ── usage statistics (src/db/usage.ts; the backbone plan, section D) ──
// Fixed words and bounded numbers only (migrations/0005_usage_vocab.sql). No statement here reads or writes a trace.

/**
 * One flush of the statistics queue for organization $1: $2 to $13 are arrays with one element per event (principal id,
 * action, surface, ok, status, source, fallback, outcome, wavelength, pulse width, AI model, duration). The raw events go
 * to usage_events and are added to today's rows of usage_daily (the database's UTC date) in the same statement. A principal
 * id is kept only while its row is in the organization and not erased. It runs in a transaction after USAGE_FLUSH_LOCK, so
 * an erase (USAGE_FORGET_LOCK, then USAGE_EVENTS_FORGET) waits for a flush already under way, whose snapshot may predate
 * the erase, and then deletes its raw events too; a flush that starts later sees the account erased (review finding,
 * 2026-12-15: before, such a flush could leave raw events of an erased person).
 */
/** Taken by every statistics flush (shared, for the rest of its transaction), per organization ($1): see USAGE_FLUSH. */
export const USAGE_FLUSH_LOCK = `SELECT pg_advisory_xact_lock_shared(hashtextextended('backscatter-api:usage:' || $1::text, 0))`;
/** Taken by an erase before it deletes raw usage events (exclusive): it waits for the flushes under way. See USAGE_FLUSH. */
export const USAGE_FORGET_LOCK = `SELECT pg_advisory_xact_lock(hashtextextended('backscatter-api:usage:' || $1::text, 0))`;

export const USAGE_FLUSH = `WITH u AS (
  SELECT p.id AS principal_id, e.action, e.surface, e.ok, e.status, e.source, e.fallback, e.outcome, e.wavelength_nm, e.pulse_ns, e.ai_model, e.duration_ms
  FROM unnest($2::uuid[], $3::text[], $4::text[], $5::boolean[], $6::text[], $7::text[], $8::boolean[], $9::text[], $10::integer[], $11::integer[], $12::text[], $13::integer[])
    AS e (principal_id, action, surface, ok, status, source, fallback, outcome, wavelength_nm, pulse_ns, ai_model, duration_ms)
  LEFT JOIN principals p ON p.org_id = $1::uuid AND p.id = e.principal_id AND p.status <> 'erased'
),
raw AS (
  INSERT INTO usage_events (org_id, principal_id, action, surface, ok, status, source, fallback, outcome, wavelength_nm, pulse_ns, ai_model, duration_ms)
  SELECT $1::uuid, principal_id, action, surface, ok, status, source, fallback, outcome, wavelength_nm, pulse_ns, ai_model, duration_ms FROM u
)
INSERT INTO usage_daily (org_id, principal_id, day, action, surface, ok, status, source, fallback, outcome, wavelength_nm, pulse_ns, ai_model, n, ok_n, ms_sum)
SELECT $1::uuid, principal_id, (now() AT TIME ZONE 'UTC')::date, action, surface, ok, status, source, fallback, outcome, wavelength_nm, pulse_ns, ai_model,
  count(*), count(*) FILTER (WHERE ok), coalesce(sum(duration_ms), 0)
FROM u
GROUP BY principal_id, action, surface, ok, status, source, fallback, outcome, wavelength_nm, pulse_ns, ai_model
ORDER BY principal_id, action, surface, ok, status, source, fallback, outcome, wavelength_nm, pulse_ns, ai_model
ON CONFLICT ON CONSTRAINT usage_daily_dims DO UPDATE SET n = usage_daily.n + EXCLUDED.n, ok_n = usage_daily.ok_n + EXCLUDED.ok_n, ms_sum = usage_daily.ms_sum + EXCLUDED.ms_sum`;

/**
 * The organization's ($1) counts per period from $2 to $3 (dates, inclusive), the period being $4 (day, week or month; a week
 * starts on Monday). Completed requests by kind, AI calls (events that name a model), failed requests and refused ones.
 */
export const USAGE_BY_PERIOD = `SELECT to_char(date_trunc($4::text, d.day::timestamp), 'YYYY-MM-DD') AS period,
  coalesce(sum(d.ok_n) FILTER (WHERE d.action = 'upload'), 0) AS uploads,
  coalesce(sum(d.ok_n) FILTER (WHERE d.action = 'ask'), 0) AS asks,
  coalesce(sum(d.n) FILTER (WHERE d.ai_model IS NOT NULL), 0) AS ai_calls,
  coalesce(sum(d.ok_n) FILTER (WHERE d.action = 'review'), 0) AS reviews,
  coalesce(sum(d.ok_n) FILTER (WHERE d.action = 'export'), 0) AS exports,
  coalesce(sum(d.ok_n) FILTER (WHERE d.action = 'grade'), 0) AS grades,
  coalesce(sum(d.ok_n) FILTER (WHERE d.action = 'mcp_tool'), 0) AS mcp_calls,
  coalesce(sum(d.n - d.ok_n) FILTER (WHERE d.action <> 'refused'), 0) AS failed,
  coalesce(sum(d.n) FILTER (WHERE d.action = 'refused'), 0) AS refused
FROM usage_daily d
WHERE d.org_id = $1 AND d.day >= $2::date AND d.day <= $3::date
GROUP BY 1 ORDER BY 1`;

/** As USAGE_BY_PERIOD, per principal as well (STATS_PER_PERSON): who, by the person or key's row in principals. */
export const USAGE_BY_PERSON = `SELECT to_char(date_trunc($4::text, d.day::timestamp), 'YYYY-MM-DD') AS period,
  d.principal_id AS person_id, p.kind, p.owner_key, p.email, p.display_name, p.status,
  coalesce(sum(d.ok_n) FILTER (WHERE d.action = 'upload'), 0) AS uploads,
  coalesce(sum(d.ok_n) FILTER (WHERE d.action = 'ask'), 0) AS asks,
  coalesce(sum(d.n) FILTER (WHERE d.ai_model IS NOT NULL), 0) AS ai_calls,
  coalesce(sum(d.ok_n) FILTER (WHERE d.action = 'review'), 0) AS reviews,
  coalesce(sum(d.ok_n) FILTER (WHERE d.action = 'export'), 0) AS exports,
  coalesce(sum(d.ok_n) FILTER (WHERE d.action = 'grade'), 0) AS grades,
  coalesce(sum(d.ok_n) FILTER (WHERE d.action = 'mcp_tool'), 0) AS mcp_calls,
  coalesce(sum(d.n - d.ok_n) FILTER (WHERE d.action <> 'refused'), 0) AS failed,
  coalesce(sum(d.n) FILTER (WHERE d.action = 'refused'), 0) AS refused
FROM usage_daily d LEFT JOIN principals p ON p.org_id = d.org_id AND p.id = d.principal_id
WHERE d.org_id = $1 AND d.day >= $2::date AND d.day <= $3::date
GROUP BY 1, d.principal_id, p.kind, p.owner_key, p.email, p.display_name, p.status
ORDER BY 1, p.email NULLS LAST, d.principal_id NULLS LAST`;

/** The organization's ($1) outcomes from $2 to $3 (dates, inclusive) per wavelength, or per pulse width when $4 is 'pulse'. */
export const USAGE_OUTCOMES = `SELECT (CASE WHEN $4::text = 'pulse' THEN d.pulse_ns ELSE d.wavelength_nm END) AS v,
  coalesce(sum(d.n) FILTER (WHERE d.outcome = 'break'), 0) AS "break",
  coalesce(sum(d.n) FILTER (WHERE d.outcome = 'reaches'), 0) AS reaches,
  coalesce(sum(d.n) FILTER (WHERE d.outcome = 'cannot_tell'), 0) AS cannot_tell,
  coalesce(sum(d.n) FILTER (WHERE d.outcome = 'pass'), 0) AS pass,
  coalesce(sum(d.n) FILTER (WHERE d.outcome = 'fail'), 0) AS fail,
  coalesce(sum(d.n) FILTER (WHERE d.outcome = 'not_graded'), 0) AS not_graded
FROM usage_daily d
WHERE d.org_id = $1 AND d.day >= $2::date AND d.day <= $3::date AND d.outcome IS NOT NULL
GROUP BY 1 ORDER BY 1 NULLS LAST`;

/** STATS_RAW_DAYS: at most $3 of the organization's ($1) raw events older than $2 days. */
export const USAGE_EVENTS_PRUNE = `DELETE FROM usage_events WHERE id IN (SELECT id FROM usage_events WHERE org_id = $1 AND ts < now() - $2::integer * interval '1 day' LIMIT $3)`;

/** STATS_DAILY_DAYS: at most $3 of the organization's ($1) daily rows for days more than $2 days before today (UTC). */
export const USAGE_DAILY_PRUNE = `DELETE FROM usage_daily WHERE ctid IN (SELECT ctid FROM usage_daily WHERE org_id = $1 AND day < (now() AT TIME ZONE 'UTC')::date - $2::integer LIMIT $3)`;

// ── the administrator's people list and account changes (src/db/people.ts) ──
// One organization's rows ($1) only. No statement here reads a trace, a file or a statistics count.

/** The organization's people and keys, newest first, at most $2; only those with status $3 when it is given. */
export const PEOPLE_LIST = `SELECT id, kind, issuer, subject, owner_key, email, display_name, role, role_source, status, last_seen_day::text AS last_seen_day, created_at
FROM principals
WHERE org_id = $1 AND ($3::text IS NULL OR status = $3::text)
ORDER BY created_at DESC, id DESC
LIMIT $2`;

/** How many people and keys the organization has, per status (the list's totals). */
export const PEOPLE_TOTALS = `SELECT status, count(*)::integer AS n FROM principals WHERE org_id = $1 GROUP BY status`;

/**
 * One principal of the organization by id ($2), locked for an account change: the same lock an upload takes
 * (PRINCIPAL_LOCK), so a change waits for an upload in progress and the next upload sees the new status.
 */
export const PERSON_LOCK = `SELECT id, kind, issuer, subject, owner_key, email, display_name, role, role_source, status, last_seen_day::text AS last_seen_day, created_at
FROM principals WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE`;

/** Turn an account on or off ($3: active or disabled). An erased account stays erased. */
export const PERSON_STATUS = `UPDATE principals SET status = $3 WHERE org_id = $1 AND id = $2 AND status <> 'erased' AND $3::text IN ('active', 'disabled')`;

/**
 * Erase an account: refused from now on (status erased, which nothing turns back), and the email, name, last sign-in day
 * and terms agreement from sign-in forgotten. The issuer and subject (or the key's id) stay, so the same sign-in is
 * still refused and is not recorded again as a new person.
 */
export const PERSON_ERASE = `UPDATE principals SET status = 'erased', email = NULL, display_name = NULL, last_seen_day = NULL, terms_version = NULL, terms_accepted_at = NULL
WHERE org_id = $1 AND id = $2`;

/** An erased principal's raw usage events (STATS_PER_PERSON). The daily totals stay, under the principal's id alone. */
export const USAGE_EVENTS_FORGET = `DELETE FROM usage_events WHERE org_id = $1 AND principal_id = $2`;
