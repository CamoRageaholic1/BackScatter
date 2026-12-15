/**
 * The fixed words and numbers a usage statistics row may hold (the backbone plan, section D; ISC-58). Migration
 * 0005_usage_vocab.sql checks the same lists in the database, and test/db-migrate.test.ts checks that they are these.
 * They live outside src/db/ because one of the actions is the word 'delete', and no file there but sql.ts may quote a
 * SQL verb (test/db-sql.test.ts). The writer is src/db/usage.ts.
 */

/** The actions (migrations/0001_init.sql and 0005). */
export const USAGE_ACTIONS = ['upload', 'ask', 'review', 'delete', 'mcp_tool', 'label', 'event_add', 'event_remove', 'expected_length', 'export', 'compare', 'cable', 'grade', 'terms_accept', 'refused'] as const;
export type UsageAction = (typeof USAGE_ACTIONS)[number];
export const USAGE_SURFACES = ['rest', 'mcp'] as const;
export const USAGE_SOURCES = ['deterministic', 'model'] as const;
export const USAGE_OUTCOMES = ['break', 'reaches', 'cannot_tell', 'pass', 'fail', 'not_graded'] as const;
export type UsageOutcome = (typeof USAGE_OUTCOMES)[number];
/** The standard OTDR wavelengths (nm) a trace's wavelength is snapped to (within 20 nm), else none. */
export const USAGE_WAVELENGTHS = [850, 1300, 1310, 1383, 1410, 1490, 1550, 1625, 1650] as const;
/** The standard OTDR pulse widths (ns) a trace's pulse width is snapped to (the nearest by ratio). */
export const USAGE_PULSES = [3, 5, 10, 20, 30, 50, 100, 200, 300, 500, 1000, 2000, 3000, 5000, 10000, 20000] as const;
/**
 * The error codes and result words an event's status may be (migrations/0005_usage_vocab.sql): the service's own codes.
 * Anything else is written as 'other'. test/db-migrate.test.ts checks that the database's list is this one.
 */
export const USAGE_STATUSES = [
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
  'unknown_event', 'unknown_tool', 'unreadable_sor', 'unsupported_media_type', 'uploads_busy',
] as const;
/** The longest duration recorded (ms); a longer one is written as this. */
export const DURATION_MAX_MS = 3_600_000;
/**
 * The shape of a model id the statistics keep (migration 0005 checks the same): claude-..., or a vendor's prefix (openai.,
 * anthropic. and the other Bedrock vendors) with an optional region prefix. Anything else is written as 'other'.
 */
export const MODEL_RE = /^((us|eu|apac|global|jp|au)\.)?((anthropic\.)?claude-[a-z0-9.-]{1,60}|(openai|meta|mistral|qwen|deepseek|amazon|cohere|google|ai21|writer|moonshotai|minimax|zai|nvidia)\.[a-z0-9.-]{1,60})(:[0-9]{1,3})?$/;
