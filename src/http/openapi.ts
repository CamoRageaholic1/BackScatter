/** OpenAPI 3.1 document generated from the zod request schemas. */
import { z } from 'zod';
import type { Config } from '../config.js';
import { AskJsonBody, CableBody, CableReportBody, CompareBody, DriveFilesQuery, DriveImportBody, ErrorBody, EventAddBody, EventParam, FindRouteBody, GradeBody, LabelBody, LocateBody, LocateFaultBody, MeasureBody, QualityQuery, ReportQuery, RouteIdParam, RoutesQuery, SamplesQuery, TraceIdParam, UploadQuery } from './schemas.js';

interface Op {
  method: 'get' | 'post' | 'delete';
  path: string;
  summary: string;
  auth: boolean;
  params?: z.ZodObject<z.ZodRawShape>;
  query?: z.ZodObject<z.ZodRawShape>;
  json?: z.ZodTypeAny;
  upload?: 'trace' | 'ask';
  ok: { status: number; description: string; contentType?: string };
}

const OPS: Op[] = [
  { method: 'get', path: '/healthz', summary: 'Liveness check', auth: false, ok: { status: 200, description: '{ ok: true }' } },
  { method: 'get', path: '/', summary: 'Web page (drop a .sor file)', auth: false, ok: { status: 200, description: 'HTML page', contentType: 'text/html' } },
  { method: 'get', path: '/v1/status', summary: 'Service, plant provider and AI status', auth: true, ok: { status: 200, description: 'Status' } },
  { method: 'post', path: '/v1/traces', summary: 'Upload and analyze a .sor file (multipart field "file", or application/octet-stream)', auth: true, query: UploadQuery, upload: 'trace', ok: { status: 201, description: '{ id, trace, fault }' } },
  { method: 'get', path: '/v1/traces/{id}', summary: 'An analyzed trace and its fault pick', auth: true, params: TraceIdParam, ok: { status: 200, description: '{ id, trace, fault, expires_at }' } },
  { method: 'get', path: '/v1/traces/{id}/samples', summary: 'Min/max-decimated display samples for plotting', auth: true, params: TraceIdParam, query: SamplesQuery, ok: { status: 200, description: '{ n, spacing_m, bin_samples, bin_m, min[], max[] }' } },
  { method: 'delete', path: '/v1/traces/{id}', summary: 'Delete a trace now (memory and disk)', auth: true, params: TraceIdParam, ok: { status: 204, description: 'Deleted' } },
  { method: 'post', path: '/v1/traces/{id}/labels', summary: 'Say what an event is (launch, patch, splice, splitter, bend, fault, end, ghost) or clear it (role null); the analysis uses it', auth: true, params: TraceIdParam, json: LabelBody, ok: { status: 200, description: '{ id, trace, fault, labels }' } },
  { method: 'delete', path: '/v1/traces/{id}/labels', summary: 'Clear every label on a trace', auth: true, params: TraceIdParam, ok: { status: 200, description: '{ id, trace, fault, labels }' } },
  { method: 'post', path: '/v1/traces/{id}/events', summary: 'Add an event at a cursor, measured from the samples (5-point loss, reflectance, dB/km before it)', auth: true, params: TraceIdParam, json: EventAddBody, ok: { status: 201, description: '{ id, trace, fault, labels, event, steps, warnings }' } },
  { method: 'delete', path: '/v1/traces/{id}/events/{eventId}', summary: 'Remove a hand-added event (man-N)', auth: true, params: EventParam, ok: { status: 200, description: '{ id, trace, fault, labels }' } },
  { method: 'post', path: '/v1/traces/{id}/measure', summary: 'Cursor measurement: level, two_point, section (LSA dB/km), splice (5-point), reflectance, orl, event', auth: true, params: TraceIdParam, json: MeasureBody, ok: { status: 200, description: 'The value(s), steps and warnings' } },
  { method: 'post', path: '/v1/traces/{id}/grade', summary: 'Span (launch / receive cables) and pass / fail against a limit profile, with shot-quality findings', auth: true, params: TraceIdParam, json: GradeBody, ok: { status: 200, description: '{ profile, span, grade, quality }' } },
  { method: 'get', path: '/v1/traces/{id}/quality', summary: 'Shot-quality findings: pulse, launch cable, range, averaging, far-end signal, IOR, wavelength vs fiber type', auth: true, params: TraceIdParam, query: QualityQuery, ok: { status: 200, description: '{ worst, findings }' } },
  { method: 'get', path: '/v1/profiles', summary: 'The pass / fail limit profiles and their sources', auth: true, ok: { status: 200, description: '{ default, profiles }' } },
  { method: 'post', path: '/v1/compare', summary: 'Two traces of one fiber: bidirectional average, two-wavelength bend check, or baseline comparison', auth: true, json: CompareBody, ok: { status: 200, description: '{ kind, a, b, result, locate? }' } },
  { method: 'post', path: '/v1/cable', summary: 'Many fibers of one cable: rows with pass / fail, clusters (cable cut or damage), outliers', auth: true, json: CableBody, ok: { status: 200, description: '{ summary, grades, locate? }' } },
  { method: 'get', path: '/v1/traces/{id}/report.pdf', summary: 'Fiber report (PDF)', auth: true, params: TraceIdParam, query: ReportQuery, ok: { status: 200, description: 'application/pdf attachment', contentType: 'application/pdf' } },
  { method: 'get', path: '/v1/traces/{id}/events.csv', summary: 'The event table with pass / fail (CSV)', auth: true, params: TraceIdParam, query: ReportQuery, ok: { status: 200, description: 'text/csv attachment', contentType: 'text/csv' } },
  { method: 'get', path: '/v1/traces/{id}/labeled.sor', summary: 'The .sor with the labeled and hand-added event table (same samples and settings)', auth: true, params: TraceIdParam, ok: { status: 200, description: 'application/octet-stream attachment', contentType: 'application/octet-stream' } },
  { method: 'post', path: '/v1/cable/report.pdf', summary: 'Cable report (PDF)', auth: true, json: CableReportBody, ok: { status: 200, description: 'application/pdf attachment', contentType: 'application/pdf' } },
  { method: 'post', path: '/v1/cable/report.csv', summary: 'Cable summary (CSV)', auth: true, json: CableReportBody, ok: { status: 200, description: 'text/csv attachment', contentType: 'text/csv' } },
  { method: 'get', path: '/v1/drive', summary: 'Google Drive status: mode, account, the configured folders and shared drives', auth: true, ok: { status: 200, description: '{ ready, status, mode, account, roots }' } },
  { method: 'get', path: '/v1/drive/files', summary: 'List a Drive folder (folders and .sor files) or search by name, inside the configured folders only', auth: true, query: DriveFilesQuery, ok: { status: 200, description: '{ folder, items, other_files, next_page }' } },
  { method: 'post', path: '/v1/drive/import', summary: 'Load a .sor file from Google Drive and analyze it like an upload', auth: true, json: DriveImportBody, ok: { status: 201, description: '{ id, trace, fault, expires_at, drive }' } },
  { method: 'get', path: '/v1/routes', summary: 'List routes from the ready plant providers', auth: true, query: RoutesQuery, ok: { status: 200, description: '{ routes: RouteSummary[] }' } },
  { method: 'get', path: '/v1/routes/{id}', summary: 'One as-built route', auth: true, params: RouteIdParam, ok: { status: 200, description: '{ route: PlantRoute }' } },
  { method: 'post', path: '/v1/routes/find', summary: 'Rank routes against cable ID, fiber ID, locations or free text', auth: true, json: FindRouteBody, ok: { status: 200, description: '{ candidates: RouteSummary[] }' } },
  { method: 'post', path: '/v1/locate', summary: 'Place one event or display distance on a route', auth: true, json: LocateBody, ok: { status: 200, description: '{ result: LocateResult, ... }' } },
  { method: 'post', path: '/v1/locate-fault', summary: 'One shot: pick the fault, match the route, calibrate, locate', auth: true, json: LocateFaultBody, ok: { status: 200, description: '{ result: LocateResult, fault, route_choice, alternatives, answer, ... }' } },
  { method: 'post', path: '/v1/ask', summary: 'Ask for the location: AI agent when enabled, otherwise deterministic. multipart (file, note, route_id) or JSON', auth: true, json: AskJsonBody, upload: 'ask', ok: { status: 200, description: '{ answer, location, toolTrace, model, usage, deterministic, fallback, ... }' } },
  { method: 'get', path: '/openapi.json', summary: 'This document', auth: true, ok: { status: 200, description: 'OpenAPI 3.1' } },
  { method: 'post', path: '/mcp', summary: 'MCP Streamable HTTP endpoint (JSON-RPC, stateless)', auth: true, ok: { status: 200, description: 'JSON-RPC response' } },
];

/** Listed only when VETRO_WEBHOOK_SECRET is set; the secret is a path segment, never shown here. */
const WEBHOOK_OP: Op = {
  method: 'post', path: '/v1/vetro/webhook/{secret}', summary: 'VETRO webhook receiver: an array of events; drops cached VETRO features. No API key: the secret in the path (VETRO_WEBHOOK_SECRET) is the credential', auth: false,
  ok: { status: 200, description: '{ ok, received, events: {type: count}, invalidated }' },
};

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
  for (const op of config.vetroWebhook.secretHash ? [...OPS, WEBHOOK_OP] : OPS) {
    const o: Record<string, unknown> = { summary: op.summary, operationId: op.method + op.path.replace(/[^a-zA-Z0-9]+/g, '_') };
    const parameters = [...(op.params ? paramsOf(op.params, 'path') : []), ...(op.query ? paramsOf(op.query, 'query') : [])];
    if (parameters.length) o.parameters = parameters;
    const content: Record<string, unknown> = {};
    if (op.json) content['application/json'] = { schema: schema(op.json) };
    if (op.upload === 'trace') {
      content['multipart/form-data'] = { schema: { type: 'object', required: ['file'], properties: { file: { type: 'string', format: 'binary' }, launch_m: { type: 'number' } } } };
      content['application/octet-stream'] = { schema: { type: 'string', format: 'binary' } };
    }
    if (op.upload === 'ask') {
      content['multipart/form-data'] = { schema: { type: 'object', required: ['file'], properties: { file: { type: 'string', format: 'binary' }, note: { type: 'string', maxLength: 4000 }, route_id: { type: 'string' } } } };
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
      description: 'Upload an OTDR .sor file, get the pole and span of the break. Deterministic math; the AI is optional and non-authoritative.',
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
