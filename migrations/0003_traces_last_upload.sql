-- When each trace was last uploaded, so its expiry can follow TRACE_RETENTION_DAYS after the setting changes (the rule in
-- docs/configuration.md and the Legal text: a stored trace is deleted that many days after it was last uploaded). Every
-- upload sets it (an insert, a replace, and the same file uploaded again); the retention sweep sets expires_at to
-- last_upload_at plus the configured retention wherever the two differ (src/db/pg-trace-repo.ts, sweepExpired).
--
-- Left null here, and nullable: a migration cannot know the retention the service is configured with, and a service older
-- than this migration that still runs beside a newer one (a rolling deploy) inserts traces without it.
--
-- The backfill, for those traces, is the retention sweep's (src/db/sql.ts, TRACE_BACKFILL), with the retention N the
-- sweeping instance is configured with: last_upload_at = least(expires_at - N, last_access_at). What it assumes: that the
-- trace was stored under that same N, so expires_at - N is its last upload. When it was, the time is exact and the expiry
-- does not move. When it was not, the guess still never moves the expiry past the one the trace was given (the guess plus N
-- is at most expires_at), and never before its last upload plus N when the retention was lowered (every upload also set
-- last_access_at, so the true time is at most last_access_at). Only a trace stored under a shorter retention than N keeps
-- its old, earlier expiry instead of the longer one.
ALTER TABLE traces ADD COLUMN last_upload_at timestamptz;

-- The sweep finds the traces whose expiry does not match the configured retention by this one expression (expires_at
-- minus last_upload_at is the retention each trace was given), so a sweep with nothing to change reads the index only.
CREATE INDEX traces_org_retention ON traces (org_id, (expires_at - last_upload_at));

-- And the traces still to backfill, by a partial index that is empty once they are done.
CREATE INDEX traces_org_upload_unknown ON traces (org_id) WHERE last_upload_at IS NULL;
