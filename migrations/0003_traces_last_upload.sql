-- When each trace was last uploaded, so its expiry can follow TRACE_RETENTION_DAYS after the setting changes (the rule in
-- docs/configuration.md and the Legal text: a stored trace is deleted that many days after it was last uploaded). Every
-- upload sets it (an insert, a replace, and the same file uploaded again); the retention sweep sets expires_at to
-- last_upload_at plus the configured retention wherever the two differ (src/db/pg-trace-repo.ts, sweepExpired).
ALTER TABLE traces ADD COLUMN last_upload_at timestamptz;

-- The backfill, for traces stored before this migration. Their last upload was not recorded; what is known is that it lies
-- between created_at (the upload that stored them) and last_access_at (every upload also sets that), and that expires_at
-- was set at that upload to the upload time plus the retention then in force. The backfill assumes that retention was the
-- default, 365 days (31,536,000 seconds, the same fixed length the service uses, never calendar days), so the time is
-- expires_at minus 365 days, and holds it inside the two known bounds when the retention then was another. With the
-- default it is exact; with another setting it is the nearest known bound, never outside them.
UPDATE traces SET last_upload_at = greatest(created_at, least(last_access_at, expires_at - interval '31536000 seconds'));

ALTER TABLE traces ALTER COLUMN last_upload_at SET NOT NULL;

-- The sweep finds the traces whose expiry does not match the configured retention by this one expression (expires_at
-- minus last_upload_at is the retention each trace was given), so a sweep with nothing to change reads the index only.
CREATE INDEX traces_org_retention ON traces (org_id, (expires_at - last_upload_at));
