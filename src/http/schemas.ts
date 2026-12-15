/** Request schemas for the REST API (zod). The OpenAPI document is generated from these. */
import { z } from 'zod';
import { TERMS_VERSION_RE } from '../web/terms.js';

/** feet or meters for the text and files in the response; numbers stay in meters. Default: DEFAULT_UNITS (ft). Anything else is a 400. */
export const UnitsField = z.string().describe('ft (feet) or m (meters): the unit of the distances written in the text and files. JSON numbers stay in meters (*_m). Default: the server setting DEFAULT_UNITS (ft).');
export const UnitsQuery = z.object({ units: UnitsField.optional() });

export const TraceIdParam = z.object({ id: z.string().regex(/^[a-f0-9]{16}$/).describe('Trace id (16 hex characters)') });

/** GET /healthz: liveness with no query, readiness with ?ready=1 (one public path for both, non-negotiable 6). */
export const HealthzQuery = z.object({
  ready: z
    .literal('1')
    .optional()
    .describe('1: the readiness check, 200 { ready: true }, or 503 { ready: false } while the service is starting, shutting down, or cannot reach its configured database. Leave it out for the liveness check: 200 { ok: true } while the process answers.'),
});

export const SamplesQuery = z.object({
  max: z.coerce.number().int().min(100).max(20000).optional().default(4000).describe('Maximum number of min/max bins'),
});

export const UploadQuery = z.object({
  launch_m: z.coerce.number().min(0).max(50000).optional().describe('Launch cable length in meters (overrides detection)'),
  name: z.string().max(120).optional().describe('File name for application/octet-stream uploads'),
  units: UnitsField.optional(),
});

export const AskJsonBody = z
  .object({
    trace_id: z.string().regex(/^[a-f0-9]{16}$/),
    note: z.string().max(4000).optional().default(''),
    expected_length_m: z.number().min(1).max(400000).nullable().optional().describe('Expected length of the fiber past the launch cable (m). A number replaces the length kept for the trace, null clears it, and without the field the kept one is used.'),
    units: UnitsField.optional(),
    deterministic_only: z.boolean().optional().describe('Skip the AI: return only the deterministic answer (for re-reading it in another unit). Costs no model call.'),
  })
  .strict();

/** The AI second opinion (advisory): POST /v1/traces/:id/review. */
export const ReviewBody = z
  .object({
    units: UnitsField.optional(),
    expected_length_m: z.number().min(1).max(400000).optional().describe("Expected length of the fiber past the launch cable (m): context for the code's own answer only"),
    include_image: z.boolean().optional().describe('Also return the two pictures as base64 PNG'),
  })
  .strict();

export const PlotQuery = z.object({
  view: z.enum(['overview', 'ends']).optional().default('overview').describe('overview: the whole trace; ends: the launch and far end zoomed'),
  expected_length_m: z.coerce.number().min(1).max(400000).optional().describe('Expected length past the launch cable (m), for the fault line'),
  units: UnitsField.optional(),
});

export const ErrorBody = z.object({
  error: z.object({ code: z.string(), message: z.string(), request_id: z.string(), client_request_id: z.string().optional(), issues: z.array(z.object({ path: z.string(), message: z.string() })).optional() }),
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
    group_index: z.number().min(1.3).max(1.7).optional().describe('True group index of the cable at this wavelength, from its spec sheet'),
    expected_length_m: z.number().min(1).max(400000).nullable().optional().describe('Expected length past the launch cable (records): the grade then also answers continuity, and a fiber the trace does not show reaching it is never a PASS. A number replaces the length kept for the trace, null clears it, and without the field the kept one is used.'),
    units: UnitsField.optional(),
  })
  .strict();

export const QualityQuery = z.object({
  expected_length_m: z.coerce.number().min(1).max(400000).optional(),
  other_wavelengths_nm: z
    .string()
    .regex(/^\d{3,4}(,\d{3,4}){0,5}$/)
    .optional()
    .describe('Other wavelengths shot on this fiber, comma separated (nm)'),
  units: UnitsField.optional(),
});

export const CompareBody = z
  .object({
    kind: z.enum(['bidirectional', 'wavelengths', 'baseline']),
    a: TraceIdStr.describe('bidirectional: the shot from the A end; baseline: the baseline; wavelengths: either'),
    b: TraceIdStr.describe('bidirectional: the shot from the B end; baseline: today\'s shot; wavelengths: the other'),
    units: UnitsField.optional(),
  })
  .strict();

export const CableBody = z
  .object({
    trace_ids: z.array(TraceIdStr).min(2).max(432),
    expected_length_m: z.number().min(1).max(400000).nullable().optional().describe('Expected length past the launch cable for every fiber of the batch (m). A number replaces the length kept for each fiber, null clears it, and without the field each fiber is graded at its own kept length.'),
    profile: ProfileIn.optional(),
    units: UnitsField.optional(),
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

/** PUT /v1/traces/:id/expected-length: keep (a number) or forget (null) the expected length a person gave for a trace. */
export const ExpectedLengthBody = z
  .object({
    expected_length_m: z.number().min(1).max(400000).nullable().describe('Expected length of the fiber past the launch cable (m), or null to forget the kept one'),
  })
  .strict();

export const CableReportBody = CableBody.extend({ job: JobIn.optional(), bom: z.boolean().optional() }).strict();

export const ReportQuery = z.object({
  profile: z.string().min(1).max(64).optional(),
  launch_end: z.string().max(20).optional(),
  receive_start: z.string().max(20).optional(),
  receive_cable_m: z.coerce.number().min(0).max(50000).optional(),
  connector_kind: ConnectorKindIn.optional(),
  expected_length_m: z.coerce.number().min(1).max(400000).optional().describe('Expected length of the fiber past the launch cable (m), as for /v1/ask: a fiber that ends short of it reads as a break with the no-continuity verdict (PDF and CSV)'),
  title: z.string().max(120).optional(),
  company: z.string().max(120).optional(),
  tech: z.string().max(120).optional(),
  bom: z.enum(['0', '1']).optional().describe('CSV: 1 adds a UTF-8 byte order mark for Excel'),
  units: UnitsField.optional(),
});

/** POST /v1/terms/accept: the terms version the page showed and the person agreed to (src/web/terms.ts). */
export const TermsAcceptBody = z
  .object({
    version: z.string().max(32).regex(TERMS_VERSION_RE).describe('The terms version shown on the page, e.g. 2026-12-15+a1b2c3d4'),
  })
  .strict();

// ── administrators (scope admin; with a database only) ──

const StatsDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const UsageStatsQuery = z
  .object({
    from: StatsDay.optional().describe('First day (UTC), YYYY-MM-DD, inclusive. Default: 29 days before to'),
    to: StatsDay.optional().describe('Last day (UTC), YYYY-MM-DD, inclusive. Default: today'),
    group: z.enum(['day', 'week', 'month']).optional().default('day').describe('One row per day, per week (from Monday) or per month'),
    by: z.enum(['org', 'person']).optional().default('org').describe('org: counts for the organization; person: per person or key as well (needs STATS_PER_PERSON=true, else 409 per_person_stats_off)'),
  })
  .strict();

export const OutcomeStatsQuery = z
  .object({
    from: StatsDay.optional().describe('First day (UTC), YYYY-MM-DD, inclusive. Default: 29 days before to'),
    to: StatsDay.optional().describe('Last day (UTC), YYYY-MM-DD, inclusive. Default: today'),
    by: z.enum(['wavelength', 'pulse']).optional().default('wavelength').describe('One row per wavelength or per pulse width (snapped to the standard OTDR values)'),
  })
  .strict();

export const PeopleQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(10000).optional().default(1000).describe('At most this many rows, newest first'),
    status: z.enum(['active', 'disabled', 'erased']).optional().describe('Only the accounts with this status'),
  })
  .strict();

export const PersonParam = z.object({ personId: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/).describe('The account id from GET /v1/admin/people (a lower-case UUID)') });

export const PersonStatusBody = z
  .object({
    status: z.enum(['active', 'disabled']).describe('disabled: refused on every request from the next one on (403 account_disabled); active: let in again. An erased account stays erased'),
  })
  .strict();
