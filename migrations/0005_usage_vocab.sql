-- Statistics hold fixed words and bounded numbers only (the backbone plan, section D; ISC-58): no statistics row can hold
-- file text, a file name, a cable or fiber id, a location, a note, a trace id, a distance, an IP address or a key.
-- 0001 checked usage_events loosely (a status was any lower-case word, so a trace id made only of the letters a to f fitted)
-- and usage_daily not at all. Here every text column of both tables accepts a fixed list of words, except ai_model, which
-- takes 'other' or a tight pattern: an AI model's id as the two providers name them (claude-..., or a vendor's prefix such
-- as openai. or anthropic., with an optional region prefix), in lower case, with no space, no run of 16 hexadecimal
-- characters (a trace id), not ending like a file name (.sor and the other formats the service reads or writes) or like a
-- distance with a unit. The writer keeps only the configured model's name there (AI_MODEL, ANTHROPIC_REVIEW_MODEL), never
-- anything a request or a model sent, and writes 'other' for a name that does not fit. The wavelength and the pulse width are snapped by the writer to the standard OTDR values listed
-- here, and a duration is at most an hour. The writer (src/db/usage.ts) maps anything outside these lists to 'other' or to
-- null; test/db-migrate.test.ts reads the live schema and checks that every list here is the writer's.
-- The tables are empty when this runs (nothing wrote them before this step), so every constraint is checked at once.

ALTER TABLE usage_events
  ADD CONSTRAINT usage_events_surface_vocab CHECK (surface IS NULL OR surface IN ('rest', 'mcp')),
  ADD CONSTRAINT usage_events_status_vocab CHECK (status IS NULL OR status IN (
    'account_disabled', 'account_not_allowed', 'account_not_recorded', 'analysis_failed', 'analysis_timeout', 'analyzer_busy',
    'audit_unavailable', 'auth_unavailable', 'bad_multipart', 'bad_request', 'bad_url', 'body_stalled', 'busy', 'cable_failed',
    'cable_timeout', 'cannot_change_self', 'client_closed', 'cross_site', 'database_required', 'declined', 'empty_file',
    'event_not_found', 'export_failed', 'file_path_disabled', 'file_unavailable', 'forbidden', 'host_not_allowed',
    'internal_error', 'invalid_arguments', 'invalid_base64', 'invalid_json', 'invalid_label', 'invalid_output',
    'invalid_person_id', 'invalid_profile', 'invalid_request', 'invalid_trace_id', 'invalid_units', 'labels_would_be_lost',
    'measure_busy', 'measure_failed', 'measure_timeout', 'missing_file', 'no_end', 'no_fault', 'no_key_owner', 'not_found',
    'not_lan', 'not_local', 'not_same_fiber', 'not_sor', 'nothing_found', 'ok', 'other', 'path_too_long', 'payload_too_large',
    'people_limit_reached', 'per_person_stats_off', 'person_erased', 'person_not_found', 'quota_exceeded', 'rate_limited',
    'review_failed', 'review_timeout', 'review_unavailable', 'shutting_down', 'signin_required', 'span_invalid', 'storage_full',
    'store_unavailable', 'terms_outdated', 'too_many_analyses', 'too_many_asks', 'too_many_events', 'too_many_files',
    'too_many_measurements', 'too_many_parts', 'too_many_uploads', 'trace_changed', 'trace_not_found', 'unauthorized',
    'unknown_event', 'unknown_tool', 'unreadable_sor', 'unsupported_media_type', 'uploads_busy')),
  ADD CONSTRAINT usage_events_wavelength_vocab CHECK (wavelength_nm IS NULL OR wavelength_nm IN (850, 1300, 1310, 1383, 1410, 1490, 1550, 1625, 1650)),
  ADD CONSTRAINT usage_events_pulse_vocab CHECK (pulse_ns IS NULL OR pulse_ns IN (3, 5, 10, 20, 30, 50, 100, 200, 300, 500, 1000, 2000, 3000, 5000, 10000, 20000)),
  ADD CONSTRAINT usage_events_ai_model_shape CHECK (ai_model IS NULL OR ai_model = 'other' OR (
    ai_model ~ '^((us|eu|apac|global|jp|au)\.)?((anthropic\.)?claude-[a-z0-9.-]{1,60}|(openai|meta|mistral|qwen|deepseek|amazon|cohere|google|ai21|writer|moonshotai|minimax|zai|nvidia)\.[a-z0-9.-]{1,60})(:[0-9]{1,3})?$'
    AND ai_model !~ '[0-9a-f]{16}'
    AND ai_model !~ '\.(sor|sr4|trc|msor|csv|pdf|png|json|txt|xml|zip)$'
    AND ai_model !~ '[0-9][.,]?[0-9]* ?(m|ft|km|mi)$')),
  ADD CONSTRAINT usage_events_duration_bound CHECK (duration_ms IS NULL OR duration_ms <= 3600000);

ALTER TABLE usage_daily
  ADD CONSTRAINT usage_daily_action_vocab CHECK (action IN ('upload', 'ask', 'review', 'delete', 'mcp_tool', 'label', 'event_add', 'event_remove', 'expected_length', 'export', 'compare', 'cable', 'grade', 'terms_accept', 'refused')),
  ADD CONSTRAINT usage_daily_surface_vocab CHECK (surface IS NULL OR surface IN ('rest', 'mcp')),
  ADD CONSTRAINT usage_daily_status_vocab CHECK (status IS NULL OR status IN (
    'account_disabled', 'account_not_allowed', 'account_not_recorded', 'analysis_failed', 'analysis_timeout', 'analyzer_busy',
    'audit_unavailable', 'auth_unavailable', 'bad_multipart', 'bad_request', 'bad_url', 'body_stalled', 'busy', 'cable_failed',
    'cable_timeout', 'cannot_change_self', 'client_closed', 'cross_site', 'database_required', 'declined', 'empty_file',
    'event_not_found', 'export_failed', 'file_path_disabled', 'file_unavailable', 'forbidden', 'host_not_allowed',
    'internal_error', 'invalid_arguments', 'invalid_base64', 'invalid_json', 'invalid_label', 'invalid_output',
    'invalid_person_id', 'invalid_profile', 'invalid_request', 'invalid_trace_id', 'invalid_units', 'labels_would_be_lost',
    'measure_busy', 'measure_failed', 'measure_timeout', 'missing_file', 'no_end', 'no_fault', 'no_key_owner', 'not_found',
    'not_lan', 'not_local', 'not_same_fiber', 'not_sor', 'nothing_found', 'ok', 'other', 'path_too_long', 'payload_too_large',
    'people_limit_reached', 'per_person_stats_off', 'person_erased', 'person_not_found', 'quota_exceeded', 'rate_limited',
    'review_failed', 'review_timeout', 'review_unavailable', 'shutting_down', 'signin_required', 'span_invalid', 'storage_full',
    'store_unavailable', 'terms_outdated', 'too_many_analyses', 'too_many_asks', 'too_many_events', 'too_many_files',
    'too_many_measurements', 'too_many_parts', 'too_many_uploads', 'trace_changed', 'trace_not_found', 'unauthorized',
    'unknown_event', 'unknown_tool', 'unreadable_sor', 'unsupported_media_type', 'uploads_busy')),
  ADD CONSTRAINT usage_daily_source_vocab CHECK (source IS NULL OR source IN ('deterministic', 'model')),
  ADD CONSTRAINT usage_daily_outcome_vocab CHECK (outcome IS NULL OR outcome IN ('break', 'reaches', 'cannot_tell', 'pass', 'fail', 'not_graded')),
  ADD CONSTRAINT usage_daily_wavelength_vocab CHECK (wavelength_nm IS NULL OR wavelength_nm IN (850, 1300, 1310, 1383, 1410, 1490, 1550, 1625, 1650)),
  ADD CONSTRAINT usage_daily_pulse_vocab CHECK (pulse_ns IS NULL OR pulse_ns IN (3, 5, 10, 20, 30, 50, 100, 200, 300, 500, 1000, 2000, 3000, 5000, 10000, 20000)),
  ADD CONSTRAINT usage_daily_ai_model_shape CHECK (ai_model IS NULL OR ai_model = 'other' OR (
    ai_model ~ '^((us|eu|apac|global|jp|au)\.)?((anthropic\.)?claude-[a-z0-9.-]{1,60}|(openai|meta|mistral|qwen|deepseek|amazon|cohere|google|ai21|writer|moonshotai|minimax|zai|nvidia)\.[a-z0-9.-]{1,60})(:[0-9]{1,3})?$'
    AND ai_model !~ '[0-9a-f]{16}'
    AND ai_model !~ '\.(sor|sr4|trc|msor|csv|pdf|png|json|txt|xml|zip)$'
    AND ai_model !~ '[0-9][.,]?[0-9]* ?(m|ft|km|mi)$'));

-- The retention of raw events (STATS_RAW_DAYS) deletes them by organization and age.
-- (usage_events_org_ts from 0001 serves it.)
-- Reading or deleting one principal's raw events (STATS_PER_PERSON, and the erase of backbone step I9) uses this index.
CREATE INDEX usage_events_org_principal ON usage_events (org_id, principal_id) WHERE principal_id IS NOT NULL;
