/** OpenAPI 3.1 document generated from the zod request schemas. */
import { z } from 'zod';
import type { Config } from '../config.js';
import { UnitsQuery, AskJsonBody, HealthzQuery, PlotQuery, ReviewBody, CableBody, CableReportBody, CompareBody, ErrorBody, ExpectedLengthBody, EventAddBody, EventParam, GradeBody, LabelBody, MeasureBody, QualityQuery, ReportQuery, SamplesQuery, TermsAcceptBody, TraceIdParam, UploadQuery, OutcomeStatsQuery, PeopleQuery, PersonParam, PersonStatusBody, UsageStatsQuery } from './schemas.js';

interface Op {
  method: 'get' | 'post' | 'put' | 'patch' | 'delete';
  path: string;
  summary: string;
  auth: boolean;
  params?: z.ZodObject<z.ZodRawShape>;
  query?: z.ZodObject<z.ZodRawShape>;
  json?: z.ZodTypeAny;
  upload?: 'trace' | 'ask';
  /** takes the optional `units` (ft|m) query parameter or body field: the text and files follow it */
  units?: boolean;
  ok: { status: number; description: string; contentType?: string };
}

const OPS: Op[] = [
  { method: 'get', path: '/healthz', summary: 'Liveness check; with ?ready=1 the readiness check (503 { ready: false } while starting, shutting down, or the configured database cannot be reached)', auth: false, query: HealthzQuery, ok: { status: 200, description: '{ ok: true }, or with ?ready=1 { ready: true }' } },
  { method: 'get', path: '/', summary: 'Web page (drop a .sor file)', auth: false, ok: { status: 200, description: 'HTML page', contentType: 'text/html' } },
  { method: 'get', path: '/v1/status', summary: 'Service and AI status', auth: true, ok: { status: 200, description: 'Status' } },
  { method: 'post', path: '/v1/terms/accept', summary: 'Record that the person at the web page agreed to the terms of use (the current version only; 409 terms_outdated otherwise). Audited as terms_accept. API and MCP clients are not asked', auth: true, json: TermsAcceptBody, ok: { status: 200, description: '{ accepted: true, version, accepted_at }' } },
  { method: 'post', path: '/v1/traces', summary: 'Upload and analyze a .sor file (multipart field "file", or application/octet-stream)', auth: true, units: true, query: UploadQuery, upload: 'trace', ok: { status: 201, description: '{ id, trace, fault, expected_length_m, expires_at, reused? }' } },
  { method: 'get', path: '/v1/traces', summary: 'Your own traces that are still held (never another key\'s): id, file name, wavelength, cable and fiber ids, length, last pass / fail answer', auth: true, ok: { status: 200, description: '{ traces: [{ id, file_name, wavelength_nm, cable_id, fiber_id, location_a, location_b, points, end_m, length_m, graded, expected_length_m, last_used_at, expires_at }], count }' } },
  { method: 'get', path: '/v1/traces/{id}', summary: 'An analyzed trace and its fault pick', auth: true, units: true, params: TraceIdParam, ok: { status: 200, description: '{ id, trace, fault, expected_length_m, expires_at }' } },
  { method: 'get', path: '/v1/traces/{id}/samples', summary: 'Min/max-decimated display samples for plotting', auth: true, params: TraceIdParam, query: SamplesQuery, ok: { status: 200, description: '{ id, n, spacing_m, offset_m, bin_samples, bin_m, min[], max[] } (sample k is at offset_m + k * spacing_m, the events\' display scale)' } },
  { method: 'delete', path: '/v1/traces/{id}', summary: 'Delete a trace now (memory and disk)', auth: true, params: TraceIdParam, ok: { status: 204, description: 'Deleted' } },
  { method: 'delete', path: '/v1/me/traces', summary: 'Delete every trace you keep now, expired or not, and with a database the stored files only you used (another key\'s or person\'s traces, and a file another still uses, stay). Audited as delete with the count', auth: true, ok: { status: 200, description: '{ deleted } (how many traces)' } },
  { method: 'post', path: '/v1/traces/{id}/labels', summary: 'Say what an event is (launch, patch, splice, splitter, bend, fault, end, ghost) or clear it (role null); the analysis uses it', auth: true, params: TraceIdParam, json: LabelBody, ok: { status: 200, description: '{ id, trace, fault, labels }' } },
  { method: 'delete', path: '/v1/traces/{id}/labels', summary: 'Clear every label on a trace', auth: true, params: TraceIdParam, ok: { status: 200, description: '{ id, trace, fault, labels }' } },
  { method: 'post', path: '/v1/traces/{id}/events', summary: 'Add an event at a cursor, measured from the samples (5-point loss, reflectance, dB/km before it) in a measure worker, then written; 409 trace_changed when the trace changed three times meanwhile', auth: true, units: true, params: TraceIdParam, json: EventAddBody, ok: { status: 201, description: '{ id, trace, fault, labels, event, steps, warnings }' } },
  { method: 'delete', path: '/v1/traces/{id}/events/{eventId}', summary: 'Remove a hand-added event (man-N)', auth: true, params: EventParam, ok: { status: 200, description: '{ id, trace, fault, labels }' } },
  { method: 'post', path: '/v1/traces/{id}/measure', summary: 'Cursor measurement: level, two_point, section (LSA dB/km), splice (5-point), reflectance, orl, event', auth: true, units: true, params: TraceIdParam, json: MeasureBody, ok: { status: 200, description: 'The value(s), steps and warnings' } },
  { method: 'post', path: '/v1/traces/{id}/grade', summary: 'Span (launch / receive cables) and pass / fail against a limit profile, with shot-quality findings', auth: true, units: true, params: TraceIdParam, json: GradeBody, ok: { status: 200, description: '{ trace_id, profile, span, grade, quality, expected_length_m }; span is null, and the grade NOT GRADED with its reason, when no stretch of fiber to grade was found on the trace' } },
  { method: 'put', path: '/v1/traces/{id}/expected-length', summary: 'Keep (a number, meters past the launch cable) or forget (null) the expected length a person gave for a trace. Nothing else: no grade, no ask. Audited as expected_length', auth: true, params: TraceIdParam, json: ExpectedLengthBody, ok: { status: 200, description: '{ trace_id, expected_length_m }' } },
  { method: 'get', path: '/v1/traces/{id}/quality', summary: 'Shot-quality findings: pulse, launch cable, range, averaging, far-end signal, IOR, wavelength vs fiber type', auth: true, units: true, params: TraceIdParam, query: QualityQuery, ok: { status: 200, description: '{ worst, findings }' } },
  { method: 'get', path: '/v1/profiles', summary: 'The pass / fail limit profiles and their sources', auth: true, ok: { status: 200, description: '{ default, profiles }' } },
  { method: 'post', path: '/v1/compare', summary: 'Two traces of one fiber: bidirectional average, two-wavelength bend check, or baseline comparison', auth: true, units: true, json: CompareBody, ok: { status: 200, description: '{ kind, a, b, result }' } },
  { method: 'post', path: '/v1/cable', summary: 'Many fibers of one cable: rows with pass / fail, clusters (cable cut or damage), outliers', auth: true, units: true, json: CableBody, ok: { status: 200, description: '{ summary, grades }' } },
  { method: 'get', path: '/v1/traces/{id}/report.pdf', summary: 'Fiber report (PDF)', auth: true, units: true, params: TraceIdParam, query: ReportQuery, ok: { status: 200, description: 'application/pdf attachment', contentType: 'application/pdf' } },
  { method: 'get', path: '/v1/traces/{id}/events.csv', summary: 'The event table with pass / fail (CSV)', auth: true, units: true, params: TraceIdParam, query: ReportQuery, ok: { status: 200, description: 'text/csv attachment', contentType: 'text/csv' } },
  { method: 'get', path: '/v1/traces/{id}/labeled.sor', summary: 'The .sor with the labeled and hand-added event table (same samples and settings)', auth: true, params: TraceIdParam, ok: { status: 200, description: 'application/octet-stream attachment', contentType: 'application/octet-stream' } },
  { method: 'post', path: '/v1/cable/report.pdf', summary: 'Cable report (PDF)', auth: true, units: true, json: CableReportBody, ok: { status: 200, description: 'application/pdf attachment', contentType: 'application/pdf' } },
  { method: 'post', path: '/v1/cable/report.csv', summary: 'Cable summary (CSV)', auth: true, units: true, json: CableReportBody, ok: { status: 200, description: 'text/csv attachment', contentType: 'text/csv' } },
  { method: 'post', path: '/v1/ask', summary: 'Ask where the fault is along the fiber: AI agent when enabled, otherwise deterministic. multipart (file, note, expected_length_m, launch_m) or JSON', auth: true, units: true, json: AskJsonBody, upload: 'ask', ok: { status: 200, description: '{ answer, outcome, headline, finding, fault, nextSteps, grade, toolTrace, model, usage, deterministic, fallback, ... }' } },
  { method: 'post', path: '/v1/traces/{id}/review', summary: 'AI second opinion (advisory, opt-in, Anthropic only; scope ask): notes on the trace pictures, positions snapped and measured by the code. Never changes the fault, verdict or next steps. 409 review_unavailable when off', auth: true, units: true, params: TraceIdParam, json: ReviewBody, ok: { status: 200, description: '{ trace_id, advisory, title, status, model, units, observations[], dropped, images[], usage, latency_ms }' } },
  { method: 'get', path: '/v1/traces/{id}/plot.png', summary: 'The trace picture the AI second opinion sees (deterministic): view=overview (1536x768) or ends (1536x384)', auth: true, params: TraceIdParam, query: PlotQuery, ok: { status: 200, description: 'image/png', contentType: 'image/png' } },
  { method: 'get', path: '/v1/admin/stats/usage', summary: 'Usage counts per day, week or month (scope admin; with a database, else 409 database_required): completed uploads, asks, AI calls, second opinions, exports, grades and MCP tool calls, failed and refused requests. by=person needs STATS_PER_PERSON=true (else 409 per_person_stats_off). Fixed words and numbers only: no file text, file name, trace id, distance, address or key', auth: true, query: UsageStatsQuery, ok: { status: 200, description: '{ from, to, group, by, rows: [{ period, person?, uploads, asks, ai_calls, reviews, exports, grades, mcp_calls, failed, refused }] }' } },
  { method: 'get', path: '/v1/admin/stats/outcomes', summary: 'The answers given (break, reaches, cannot tell; pass, fail, not graded) per wavelength or pulse width (scope admin; with a database, else 409 database_required)', auth: true, query: OutcomeStatsQuery, ok: { status: 200, description: '{ from, to, by, rows: [{ wavelength_nm | pulse_ns, break, reaches, cannot_tell, pass, fail, not_graded }] }' } },
  { method: 'get', path: '/v1/admin/people', summary: 'The people and API keys that have used the service, newest first (scope admin; with a database, else 409 database_required): id, kind, the sign-in\'s issuer and subject or the key id, email, name, role, status, last day seen. No trace, file or count. Audited as people_list', auth: true, query: PeopleQuery, ok: { status: 200, description: '{ people: [{ id, kind, issuer, subject, key_id, email, name, role, role_source, status, last_seen_day, created_at }], count, totals: { active, disabled, erased } }' } },
  { method: 'patch', path: '/v1/admin/people/{personId}', summary: 'Turn an account off (disabled: 403 account_disabled from its next request on) or back on (scope admin; with a database). Not your own (409 cannot_change_self), not an erased one (409 person_erased), not the no-key modes\' shared owner (409 no_key_owner); 404 person_not_found for an id of no account here. Audited as person_status', auth: true, params: PersonParam, json: PersonStatusBody, ok: { status: 200, description: '{ person }' } },
  { method: 'post', path: '/v1/admin/people/{personId}/erase', summary: 'Erase an account (scope admin; with a database): turned off for good, its email, name, last day seen and terms agreement forgotten, every trace it kept and every stored file only it used deleted, its raw usage events deleted (the daily totals stay, under its id alone). Not your own (409 cannot_change_self), not the no-key modes\' shared owner (409 no_key_owner); running it again finishes an erase that stopped half way. Audited as erase', auth: true, params: PersonParam, ok: { status: 200, description: '{ person, deleted: { traces, files, usage_events } }' } },
  { method: 'get', path: '/openapi.json', summary: 'This document', auth: true, ok: { status: 200, description: 'OpenAPI 3.1' } },
  { method: 'post', path: '/mcp', summary: 'MCP Streamable HTTP endpoint (JSON-RPC, stateless)', auth: true, ok: { status: 200, description: 'JSON-RPC response' } },
];

function schema(s: z.ZodTypeAny): Record<string, unknown> {
  const js = z.toJSONSchema(s, { target: 'draft-2020-12', io: 'input' }) as Record<string, unknown>;
  delete js.$schema;
  return js;
}

function paramsOf(obj: z.ZodObject<z.ZodRawShape>, where: 'path' | 'query'): Array<Record<string, unknown>> {
  const js = schema(obj) as { properties?: Record<string, Record<string, unknown>>; required?: string[] };
  return Object.entries(js.properties ?? {}).map(([name, s]) => ({
    name,
    in: where,
    required: where === 'path' ? true : (js.required ?? []).includes(name),
    ...(s.description ? { description: s.description } : {}),
    schema: s,
  }));
}

export function buildOpenApi(config: Config): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  const error = { description: 'Error', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } };
  for (const op of OPS) {
    const o: Record<string, unknown> = { summary: op.summary, operationId: op.method + op.path.replace(/[^a-zA-Z0-9]+/g, '_') };
    const parameters = [...(op.params ? paramsOf(op.params, 'path') : []), ...(op.query ? paramsOf(op.query, 'query') : [])];
    if (op.units && !parameters.some((p) => p.name === 'units')) parameters.push(...paramsOf(UnitsQuery, 'query'));
    if (parameters.length) o.parameters = parameters;
    const content: Record<string, unknown> = {};
    if (op.json) content['application/json'] = { schema: schema(op.json) };
    if (op.upload === 'trace') {
      content['multipart/form-data'] = { schema: { type: 'object', required: ['file'], properties: { file: { type: 'string', format: 'binary' }, launch_m: { type: 'number' } } } };
      content['application/octet-stream'] = { schema: { type: 'string', format: 'binary' } };
    }
    if (op.upload === 'ask') {
      content['multipart/form-data'] = { schema: { type: 'object', required: ['file'], properties: { file: { type: 'string', format: 'binary' }, note: { type: 'string', maxLength: 4000 }, expected_length_m: { type: 'number' }, launch_m: { type: 'number' } } } };
    }
    if (Object.keys(content).length) o.requestBody = { required: true, content };
    o.responses = {
      [String(op.ok.status)]: { description: op.ok.description, ...(op.ok.status !== 204 ? { content: { [op.ok.contentType ?? 'application/json']: { schema: {} } } } : {}) },
      '4XX': error,
      '5XX': error,
    };
    o.security = op.auth ? [{ bearer: [] }, { apiKey: [] }] : [];
    (paths[op.path] ??= {})[op.method] = o;
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'backscatter-api',
      version: config.version,
      description: 'Upload an OTDR .sor file, get where along the fiber the fault is. Deterministic math; the AI is optional and non-authoritative.',
    },
    servers: [{ url: '/' }],
    components: {
      securitySchemes: {
        bearer: { type: 'http', scheme: 'bearer', description: 'An API key from API_KEYS. Behind a sign-in gate (AUTH_MODE=proxy) the gate adds its own signed token instead; with AUTH_MODE=local no key is needed from this computer. See docs/auth.md.' },
        apiKey: { type: 'apiKey', in: 'header', name: 'X-API-Key' },
      },
      schemas: { Error: schema(ErrorBody) },
    },
    paths,
  };
}
