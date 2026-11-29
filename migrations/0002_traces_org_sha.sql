-- The traces that use one organization's bytes, found by an index instead of a scan of the organization's traces. Every
-- removal of a blob row looks for them: the foreign key from traces (org_id, sha256) checks on each DELETE FROM blobs, and
-- the retention sweep's drop and recount (src/db/sql.ts, BLOB_DROP_UNUSED and BLOB_RECOUNT) ask the same thing. Without it,
-- each of those reads every trace of the organization (measured on PGlite at 300,000 traces: 31 ms for the key check
-- alone, 0.17 ms with the index), and the cost grows with the table until it passes DB_STATEMENT_TIMEOUT_MS.
-- A plain CREATE INDEX: the runner applies each file in one transaction (no CONCURRENTLY), which holds writes to traces
-- while the index is built. Added now, on a table still small, for that reason.
CREATE INDEX traces_org_sha ON traces (org_id, sha256);
