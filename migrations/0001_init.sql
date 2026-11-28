-- BackScatteR backbone, first schema (the backbone plan, section B and the lead's addendum J). PostgreSQL 15 or newer:
-- nothing here needs a later release (UNIQUE NULLS NOT DISTINCT is the newest feature used, from 15).
-- Applied by src/db/migrate.ts in one transaction, recorded with its sha256 in schema_migrations. Forward only: never edit
-- this file once applied anywhere (the runner refuses a changed checksum); add 0002_... instead.

-- An organization. Its id is what traces, blobs and people hang from; the slug is the configured name (ORG_SLUG).
CREATE TABLE orgs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9_-]{0,39}$'),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Who owns traces: a person signed in through the gate (issuer and subject from the signed token, never an email), an API
-- key, or the no-key modes. owner_key is the owner id the service has always used (src/principal.ts). Both identities are
-- unique within an organization only: the same API key id ('anon' in the no-key modes) or the same person can be a
-- principal in two organizations, as two rows. A row is never deleted: an erase nulls the email and name and sets status
-- 'erased', so the statistics keep an anonymous id.
CREATE TABLE principals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES orgs (id),
  kind text NOT NULL CHECK (kind IN ('person', 'key', 'local')),
  issuer text CHECK (issuer IS NULL OR length(issuer) BETWEEN 1 AND 512),
  subject text CHECK (subject IS NULL OR length(subject) BETWEEN 1 AND 512),
  owner_key text NOT NULL CHECK (owner_key ~ '^[a-z0-9_-]{1,40}$'),
  email text CHECK (email IS NULL OR length(email) <= 320),
  display_name text CHECK (display_name IS NULL OR length(display_name) <= 200),
  role text NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member', 'viewer')),
  role_source text NOT NULL DEFAULT 'default' CHECK (role_source IN ('default', 'config', 'token')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled', 'erased')),
  last_seen_day date,
  -- the terms of use this person agreed to on the page (src/web/terms.ts), and when; API keys are not asked
  terms_version text CHECK (terms_version IS NULL OR terms_version ~ '^[A-Za-z0-9._-]{1,40}$'),
  terms_accepted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, owner_key),
  UNIQUE (org_id, issuer, subject),
  -- (org_id, id) is what a trace's owner and a statistics row point at, so they and their principal are always in one
  -- organization
  UNIQUE (org_id, id),
  CHECK ((kind = 'person') = (issuer IS NOT NULL AND subject IS NOT NULL)),
  CHECK ((terms_version IS NULL) = (terms_accepted_at IS NULL))
);

-- A trace file's bytes are kept in blob storage under their SHA-256 (src/blob-store.ts); this row counts the traces of one
-- organization that use them.
CREATE TABLE blobs (
  org_id uuid NOT NULL REFERENCES orgs (id),
  sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  size bigint NOT NULL CHECK (size > 0),
  refs integer NOT NULL CHECK (refs >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, sha256)
);

-- Every stored trace version and every stored-trace identity comes from this one sequence, so two instances of the service
-- never hand out the same number (src/db/pg-trace-repo.ts). It must keep the default CACHE 1: with a cache, each session
-- takes numbers from its own block, so a later UPDATE on one connection can draw a smaller number than an earlier INSERT
-- on another, and traces' CHECK (version >= gen) would refuse it. test/db-sql.test.ts fails on a CACHE here.
CREATE SEQUENCE trace_version_seq AS bigint;

-- One person's (or key's) stored trace. The owner is in the primary key and in every lookup: "absent" and "another
-- owner's" are the same empty result from the same statement (the 404 rule). The analysis is not stored: it depends only
-- on the bytes and the launch length, and each instance keeps its own cache of it.
CREATE TABLE traces (
  org_id uuid NOT NULL,
  owner_id uuid NOT NULL,
  id text NOT NULL CHECK (id ~ '^[a-f0-9]{16}$'),
  sha256 text NOT NULL,
  file_name text NOT NULL CHECK (length(file_name) BETWEEN 1 AND 255),
  size bigint NOT NULL CHECK (size > 0),
  launch_m double precision CHECK (launch_m IS NULL OR (launch_m >= 0 AND launch_m <= 50000)),
  -- the expected fiber length past the launch cable a person gave for this trace (set only through REST), or none
  expected_length_m double precision CHECK (expected_length_m IS NULL OR (expected_length_m >= 1 AND expected_length_m <= 400000)),
  -- the list row's header fields, cleaned at write time (src/store.ts, RowHeader)
  header jsonb NOT NULL CHECK (jsonb_typeof(header) = 'object'),
  labels jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(labels) = 'object'),
  added jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(added) = 'array' AND jsonb_array_length(added) <= 200),
  -- the latest pass / fail, cleared in the same UPDATE as any change to labels, hand-added events or the expected length
  last_grade_pass boolean,
  -- this row's version (StoredTrace.rev): a new value from trace_version_seq in every UPDATE that changes what an answer
  -- rests on. A grade is recorded only against the version it read.
  version bigint NOT NULL,
  -- which stored trace this is: set when an analysis is stored (an upload or a replace), kept by every other change. The
  -- same bytes stored again after a delete are another stored trace, with another gen.
  gen bigint NOT NULL,
  created_at timestamptz NOT NULL,
  last_access_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (org_id, owner_id, id),
  FOREIGN KEY (org_id, owner_id) REFERENCES principals (org_id, id),
  FOREIGN KEY (org_id, sha256) REFERENCES blobs (org_id, sha256),
  CHECK (id = left(sha256, 16)),
  CHECK (expires_at > created_at),
  CHECK (version >= gen)
);
CREATE INDEX traces_owner_created ON traces (org_id, owner_id, created_at);
CREATE INDEX traces_expires ON traces (expires_at);

-- Statistics (the backbone plan, section D). Created here, written by a later step. Enumerated fields only: never file
-- text or names, cable or fiber ids, locations, notes, model text, trace ids or hashes, distances, addresses, user agents
-- or keys. principal_id stays null unless the customer switches per-person statistics on (STATS_PER_PERSON).
CREATE TABLE usage_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES orgs (id),
  principal_id uuid,
  ts timestamptz NOT NULL DEFAULT now(),
  action text NOT NULL CHECK (action IN ('upload', 'ask', 'review', 'delete', 'mcp_tool', 'label', 'event_add', 'event_remove', 'expected_length', 'export', 'compare', 'cable', 'grade', 'terms_accept', 'refused')),
  surface text CHECK (surface IS NULL OR surface ~ '^[a-z_]{1,20}$'),
  ok boolean NOT NULL,
  status text CHECK (status IS NULL OR status ~ '^[a-z0-9_]{1,40}$'),
  source text CHECK (source IS NULL OR source IN ('deterministic', 'model')),
  fallback boolean,
  outcome text CHECK (outcome IS NULL OR outcome IN ('break', 'reaches', 'cannot_tell', 'pass', 'fail', 'not_graded')),
  wavelength_nm integer CHECK (wavelength_nm IS NULL OR wavelength_nm BETWEEN 600 AND 1700),
  pulse_ns integer CHECK (pulse_ns IS NULL OR pulse_ns BETWEEN 1 AND 100000),
  ai_model text CHECK (ai_model IS NULL OR ai_model ~ '^[A-Za-z0-9._:/-]{1,128}$'),
  duration_ms integer CHECK (duration_ms IS NULL OR duration_ms >= 0),
  FOREIGN KEY (org_id, principal_id) REFERENCES principals (org_id, id)
);
CREATE INDEX usage_events_org_ts ON usage_events (org_id, ts);

CREATE TABLE usage_daily (
  org_id uuid NOT NULL REFERENCES orgs (id),
  principal_id uuid,
  day date NOT NULL,
  action text NOT NULL,
  surface text,
  ok boolean NOT NULL,
  status text,
  source text,
  fallback boolean,
  outcome text,
  wavelength_nm integer,
  pulse_ns integer,
  ai_model text,
  n bigint NOT NULL CHECK (n >= 0),
  ok_n bigint NOT NULL CHECK (ok_n >= 0 AND ok_n <= n),
  ms_sum bigint NOT NULL CHECK (ms_sum >= 0),
  FOREIGN KEY (org_id, principal_id) REFERENCES principals (org_id, id),
  CONSTRAINT usage_daily_dims UNIQUE NULLS NOT DISTINCT (org_id, principal_id, day, action, surface, ok, status, source, fallback, outcome, wavelength_nm, pulse_ns, ai_model)
);
