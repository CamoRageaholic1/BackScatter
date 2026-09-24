/** Request schemas for the REST API (zod). The OpenAPI document is generated from these. */
import { z } from 'zod';

export const TraceIdParam = z.object({ id: z.string().regex(/^[a-f0-9]{16}$/).describe('Trace id (16 hex characters)') });
export const RouteIdParam = z.object({ id: z.string().min(1).max(200).describe('Route id') });

export const SamplesQuery = z.object({
  max: z.coerce.number().int().min(100).max(20000).optional().default(4000).describe('Maximum number of min/max bins'),
});

export const UploadQuery = z.object({
  launch_m: z.coerce.number().min(0).max(50000).optional().describe('Launch cable length in meters (overrides detection)'),
  name: z.string().max(120).optional().describe('File name for application/octet-stream uploads'),
});

export const RoutesQuery = z.object({ q: z.string().max(120).optional().describe('Filter text') });

export const FindRouteBody = z
  .object({
    cable_id: z.string().max(80).optional(),
    fiber_id: z.string().max(80).optional(),
    location_a: z.string().max(120).optional(),
    location_b: z.string().max(120).optional(),
    text: z.string().max(200).optional(),
  })
  .strict();

export const LocateBody = z
  .object({
    trace_id: z.string().regex(/^[a-f0-9]{16}$/),
    route_id: z.string().min(1).max(200),
    event_id: z.string().max(40).optional().describe('Event id, or "end"'),
    display_m: z.number().min(0).max(400000).optional().describe('OTDR display distance in meters'),
    direction: z.enum(['A', 'B']).optional(),
    launch_m: z.number().min(0).max(50000).optional(),
    helix_factor_pct: z.number().min(0).max(5).optional(),
    calibrate: z.enum(['auto', 'off']).optional(),
  })
  .strict();

export const LocateFaultBody = z
  .object({
    trace_id: z.string().regex(/^[a-f0-9]{16}$/),
    route_id: z.string().min(1).max(200).optional(),
  })
  .strict();

export const AskJsonBody = z
  .object({
    trace_id: z.string().regex(/^[a-f0-9]{16}$/),
    note: z.string().max(4000).optional().default(''),
    route_id: z.string().min(1).max(200).optional(),
  })
  .strict();

export const DriveFilesQuery = z
  .object({
    folder: z.string().min(1).max(2048).optional().describe('Drive folder id or link (default: the configured folders)'),
    q: z.string().min(1).max(80).optional().describe('Name search inside the configured folders'),
    page: z.string().min(1).max(2048).optional().describe('next_page from the previous listing'),
  })
  .strict();

export const DriveImportBody = z
  .object({
    file: z.string().min(1).max(2048).describe('Drive file id, drive:<id>, or a drive.google.com link to a .sor file'),
    launch_m: z.number().min(0).max(50000).optional().describe('Launch cable length in meters (overrides detection)'),
  })
  .strict();

export const ErrorBody = z.object({
  error: z.object({ code: z.string(), message: z.string(), request_id: z.string(), issues: z.array(z.object({ path: z.string(), message: z.string() })).optional() }),
});

// ── the OTDR workbench: labels, hand-added events, cursors, pass/fail, several traces, reports ──

const TraceIdStr = z.string().regex(/^[a-f0-9]{16}$/);
const EventIdStr = z.string().regex(/^[a-z]{2,8}-\d{1,5}$/);
const Dist = z.number().min(0).max(400000);
/** An end of the span: an event id or a display distance (m). */
const SpanEndIn = z.union([EventIdStr, Dist]);
const ProfileIn = z.union([z.string().min(1).max(64), z.record(z.string(), z.unknown())]);
const ConnectorKindIn = z.enum(['upc', 'apc', 'multimode']);

export const EventParam = z.object({ id: TraceIdStr, eventId: z.string().regex(/^man-\d{1,5}$/).describe('A hand-added event id (man-1, ...)') });

export const LabelBody = z
  .object({
    event_id: EventIdStr.describe('The event, e.g. sor-3, eng-5 or man-1'),
    role: z.enum(['launch', 'patch', 'splice', 'splitter', 'bend', 'fault', 'end', 'ghost']).nullable().describe('What the event is; null clears the label'),
  })
  .strict();

export const EventAddBody = z.object({ x_m: Dist.describe('Display distance of the cursor (m)') }).strict();

const MeasureOne = z
  .object({
    tool: z.enum(['level', 'two_point', 'section', 'splice', 'reflectance', 'orl', 'event']),
    x_m: Dist.optional(),
    a_m: Dist.optional(),
    b_m: Dist.optional(),
    left: z.tuple([Dist, Dist]).optional().describe('5-point splice loss: left LSA window [from, to] (m)'),
    right: z.tuple([Dist, Dist]).optional().describe('5-point splice loss: right LSA window [from, to] (m)'),
    allow_events: z.boolean().optional(),
  })
  .strict();
/** One measurement, or { tools: [...] } for up to 8 in one call (a cursor readout). */
export const MeasureBody = z.union([MeasureOne, z.object({ tools: z.array(MeasureOne).min(1).max(8) }).strict()]);

export const GradeBody = z
  .object({
    launch_end: SpanEndIn.optional().describe('End of the launch cable: event id or display m (default: the labeled or detected launch)'),
    receive_start: SpanEndIn.optional().describe('Start of the receive cable: event id or display m'),
    receive_cable_m: z.number().min(0).max(50000).optional(),
    profile: ProfileIn.optional().describe('A profile id from GET /v1/profiles, or a custom profile object'),
    wavelength_nm: z.number().int().min(600).max(1700).optional(),
    connector_kind: ConnectorKindIn.optional(),
    connector_kind_by_event: z.record(EventIdStr, ConnectorKindIn).optional(),
    reference_grade_cords: z.boolean().optional(),
    budget_counts: z.object({ connectors: z.number().int().min(0).max(1000).optional(), splices: z.number().int().min(0).max(5000).optional(), splitters: z.number().int().min(0).max(50).optional() }).strict().optional(),
    route_id: z.string().min(1).max(200).optional(),
  })
  .strict();

export const QualityQuery = z.object({
  route_id: z.string().min(1).max(200).optional(),
  expected_length_m: z.coerce.number().min(1).max(400000).optional(),
  other_wavelengths_nm: z
    .string()
    .regex(/^\d{3,4}(,\d{3,4}){0,5}$/)
    .optional()
    .describe('Other wavelengths shot on this fiber, comma separated (nm)'),
});

export const CompareBody = z
  .object({
    kind: z.enum(['bidirectional', 'wavelengths', 'baseline']),
    a: TraceIdStr.describe('bidirectional: the shot from the A end; baseline: the baseline; wavelengths: either'),
    b: TraceIdStr.describe('bidirectional: the shot from the B end; baseline: today\'s shot; wavelengths: the other'),
    locate: z.boolean().optional().describe('Also place the result on the route'),
    route_id: z.string().min(1).max(200).optional(),
  })
  .strict();

export const CableBody = z
  .object({
    trace_ids: z.array(TraceIdStr).min(2).max(432),
    expected_length_m: z.number().min(1).max(400000).optional(),
    profile: ProfileIn.optional(),
    route_id: z.string().min(1).max(200).optional(),
    locate: z.boolean().optional().describe('Place the clusters on the route (needs the locate scope)'),
  })
  .strict();

const JobIn = z
  .object({
    title: z.string().max(120).optional(),
    company: z.string().max(120).optional(),
    tech: z.string().max(120).optional(),
    date: z.string().max(40).optional(),
  })
  .strict();

export const CableReportBody = CableBody.extend({ job: JobIn.optional(), bom: z.boolean().optional() }).strict();

export const ReportQuery = z.object({
  profile: z.string().min(1).max(64).optional(),
  route_id: z.string().min(1).max(200).optional(),
  launch_end: z.string().max(20).optional(),
  receive_start: z.string().max(20).optional(),
  receive_cable_m: z.coerce.number().min(0).max(50000).optional(),
  connector_kind: ConnectorKindIn.optional(),
  fault: z.enum(['0', '1']).optional().describe('1: include the located fault'),
  title: z.string().max(120).optional(),
  company: z.string().max(120).optional(),
  tech: z.string().max(120).optional(),
  bom: z.enum(['0', '1']).optional().describe('CSV: 1 adds a UTF-8 byte order mark for Excel'),
});
