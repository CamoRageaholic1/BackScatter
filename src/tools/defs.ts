/**
 * The one set of tool definitions shared by the MCP server and the AI agent.
 * Descriptions are written for small models: short, concrete, with when-to-use.
 * Input schemas are zod; JSON Schema for either surface comes from z.toJSONSchema (zod v4).
 */
import { z } from 'zod';
import type { Config } from '../config.js';
import { compactFinding, compactTrace } from './compact.js';
import { describeEvent, findFault } from './finding.js';
import { readSorConfined } from './files.js';
import { cleanList, cleanText, round, untrustedBlock } from './sanitize.js';
import { cable, cablePass, compareTraces, gradeTrace, measure, MEASURE_TOOLS, traceQuality, type MeasureTool } from './workbench.js';
import { analyzeBytes, findEvent, getStored, safePick, ServiceError } from './service.js';
import { PLOT_VIEWS, tracePlot, type PlotView } from './plot.js';
import type { ServiceCtx, Surface } from './types.js';
import { badUnitsMessage, fmtDist, parseUnits, peekUnits, withUnits } from '../units.js';

export interface ToolOutput {
  summary: string;
  data: Record<string, unknown>;
  /** pictures for MCP image content (trace_plot); never sent to the agent */
  images?: Array<{ data: string; mimeType: 'image/png' }>;
}

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  surfaces: Surface[];
  /** Offered only when this is true for the configuration. */
  enabled?(config: Config): boolean;
  /** fileAccess: only MCP over stdio with MCP_FILE_ROOT set may offer file paths */
  schema(surface: Surface, config: Config, fileAccess?: boolean): z.ZodObject<z.ZodRawShape>;
  handler(args: Record<string, unknown>, ctx: ServiceCtx, surface: Surface): Promise<ToolOutput>;
}

const TraceId = z.string().regex(/^[a-f0-9]{16}$/, 'trace_id is 16 hex characters').describe('Trace id returned by the upload (16 hex characters).');

// ───────────────────────────── analyze_trace ─────────────────────────────

const analyzeTrace: ToolDef = {
  name: 'analyze_trace',
  title: 'Analyze OTDR trace',
  description:
    'Read an OTDR trace: settings, events (OTDR and engine), fiber end, and the suggested fault event. ' +
    'Use when you need event ids or distances, or to check the file. find_fault gives the answer.',
  surfaces: ['mcp', 'agent'],
  schema(surface, config, fileAccess) {
    if (surface === 'agent') return z.object({ trace_id: TraceId });
    const b64Max = Math.ceil((config.maxUploadBytes * 4) / 3) + 8;
    const shape: Record<string, z.ZodType> = {
      trace_id: TraceId.optional(),
      sor_base64: z.string().min(16).max(b64Max).optional().describe('The .sor file, base64 encoded. Use when the file is not uploaded yet.'),
      file_name: z.string().max(120).optional().describe('Display name for sor_base64 uploads.'),
      launch_m: z.number().min(0).max(50000).optional().describe('Launch cable length in meters, if the analysis did not detect it.'),
    };
    if (fileAccess && config.mcpFileRoot) {
      shape.file_path = z.string().min(1).max(1024).optional().describe('Path of a .sor file inside the server file root (relative paths resolve from the root).');
    }
    return z.object(shape);
  },
  async handler(args, ctx, surface) {
    const given = ['trace_id', 'file_path', 'sor_base64'].filter((k) => args[k] !== undefined);
    if (given.length !== 1) throw new ServiceError(400, 'invalid_request', 'Give exactly one of trace_id, file_path or sor_base64.');
    const launchM = typeof args.launch_m === 'number' ? args.launch_m : undefined;
    // A stored trace keeps the launch it was read with: launch_m is not silently dropped
    if (args.trace_id && launchM !== undefined) throw new ServiceError(400, 'invalid_request', 'launch_m applies only when a file is read (sor_base64 or file_path): a stored trace keeps the launch cable it was read with. Send the file again with launch_m.');
    if (args.trace_id) {
      const stored = await getStored(ctx, args.trace_id as string);
      return compactTrace(stored, safePick(ctx.deps, stored.trace));
    }
    if (surface === 'agent') throw new ServiceError(400, 'invalid_request', 'Use trace_id.');
    let bytes: Uint8Array;
    let name: string;
    if (args.file_path !== undefined) {
      if (!ctx.fileAccess) throw new ServiceError(403, 'file_path_disabled', 'file_path is not available here. Send sor_base64 or a trace_id instead.');
      ({ bytes, name } = await readSorConfined(ctx.config.mcpFileRoot, args.file_path as string, ctx.config.maxUploadBytes));
    } else {
      const b64 = String(args.sor_base64).replace(/\s+/g, '');
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) throw new ServiceError(400, 'invalid_base64', 'sor_base64 is not valid base64.');
      bytes = new Uint8Array(Buffer.from(b64, 'base64'));
      name = typeof args.file_name === 'string' ? args.file_name : 'upload.sor';
    }
    const { stored, fault } = await analyzeBytes(ctx, bytes, name, { launchM });
    return compactTrace(stored, fault);
  },
};

// ───────────────────────────── find_fault ─────────────────────────────

const ExpectedLength = z.number().min(1).max(400000).describe('Expected length of the fiber past the launch cable, in meters, if the tech or the records give it. Copy it; do not compute it.');

/**
 * The expected length a find_fault or describe_event call uses. Inside an ask (the agent surface, with the ask's entry
 * pinned) it is the ask's own length, the one its route resolved (ServiceCtx.pinned), whatever the model passes or leaves
 * out: the model cannot choose or weaken it, and its tool calls answer at the length the deterministic reference uses.
 * Elsewhere it is the caller's argument (MCP), and findFault falls back to the kept length.
 */
function askLength(ctx: ServiceCtx, surface: Surface, args: Record<string, unknown>): number | undefined {
  if (surface === 'agent' && ctx.pinned && ctx.pinned.id === args.trace_id) return ctx.pinned.expectedM;
  return args.expected_length_m as number | undefined;
}

const findFaultTool: ToolDef = {
  name: 'find_fault',
  title: 'Find the fault (one shot)',
  description:
    'One-shot answer: the outcome (break only when the light ends short of the expected length; no_event: nothing found, no distance), the picked event along the fiber (display distance, past the launch cable, +/-), ' +
    'loss, reflectance, verdict, worst shot-quality finding, next steps, alternatives and report_finding_args. Call this first.',
  surfaces: ['mcp', 'agent'],
  schema: () => z.object({ trace_id: TraceId, expected_length_m: ExpectedLength.optional() }),
  async handler(args, ctx, surface) {
    return compactFinding(await findFault(ctx, { traceId: args.trace_id as string, expectedLengthM: askLength(ctx, surface, args) }));
  },
};

// ───────────────────────────── describe_event ─────────────────────────────

const describeEventTool: ToolDef = {
  name: 'describe_event',
  title: 'Describe one event',
  description:
    'The same view as find_fault for one event the tech names: event_id from analyze_trace (e.g. "sor-3"), or "end". ' +
    'Returns its distance along the fiber, loss, reflectance, next steps and report_finding_args.',
  surfaces: ['mcp', 'agent'],
  schema: () => z.object({ trace_id: TraceId, event_id: z.string().min(1).max(40).describe('Event id from analyze_trace, e.g. "sor-3", or "end".'), expected_length_m: ExpectedLength.optional() }),
  async handler(args, ctx, surface) {
    return compactFinding(await describeEvent(ctx, { traceId: args.trace_id as string, eventId: args.event_id as string, expectedLengthM: askLength(ctx, surface, args) }));
  },
};

// ───────────────────────────── report_finding (agent only) ─────────────────────────────

export const ReportFindingSchema = z.object({
  trace_id: TraceId,
  event_id: z.string().min(1).max(40).describe('Event id (copy from report_finding_args).'),
  confidence: z.enum(['high', 'medium', 'low']),
  explanation: z.string().min(1).max(1200).describe('Two or three plain sentences for the tech: what the event is and what to check first. No distances, numbers or verdict words (the answer gives them from the code) and no text copied from the file.'),
});
export type ReportFinding = z.infer<typeof ReportFindingSchema>;

const reportFinding: ToolDef = {
  name: 'report_finding',
  title: 'Report the finding (final answer)',
  description:
    'Final answer. Call exactly once, at the end. Copy trace_id and event_id from report_finding_args of a find_fault or describe_event result. Add confidence and a short explanation.',
  surfaces: ['agent'],
  schema: () => ReportFindingSchema,
  async handler(args, ctx) {
    const r = args as unknown as ReportFinding;
    const stored = await getStored(ctx, r.trace_id);
    const e = r.event_id.trim().toLowerCase() === 'end' ? null : findEvent(stored.trace, r.event_id);
    if (!e) throw new ServiceError(400, 'unknown_event', `Event ${cleanText(r.event_id, 40)} is not on trace ${stored.id}. Copy event_id from report_finding_args.`);
    return {
      summary: `Recorded: ${e.type} event ${e.id} at ${fmtDist(e.xM, true)} on trace ${stored.id} (${r.confidence} confidence).`,
      data: { recorded: true, trace_id: stored.id, event_id: e.id, display_m: round(e.xM, 1) },
    };
  },
};

// ───────────────────────────── the OTDR workbench (MCP only; read-only) ─────────────────────────────
// Labels and hand-added events are a person's decisions, made on the page or through REST: no tool
// changes them. These tools read and grade what is stored.

const firstLines = (x: unknown, n: number) => (Array.isArray(x) ? x.slice(0, n) : []);

const gradeTool: ToolDef = {
  name: 'grade_trace',
  title: 'Grade a fiber (pass / fail)',
  description:
    'Define the span (launch and receive cables) and grade every event, section and the span loss against a limit profile (TIA-568.3 or ISO/IEC 14763-3 based, see GET /v1/profiles), ' +
    'with the shot-quality findings. Uses the labels a person set on the events.',
  surfaces: ['mcp'],
  schema: () =>
    z.object({
      trace_id: TraceId,
      profile: z.string().min(1).max(64).optional().describe('Profile id, e.g. tia-568.3-e-osp'),
      launch_end: z.union([z.string().regex(/^[a-z]{2,8}-\d{1,5}$/), z.number().min(0)]).optional().describe('Launch cable end: event id or display m'),
      receive_start: z.union([z.string().regex(/^[a-z]{2,8}-\d{1,5}$/), z.number().min(0)]).optional().describe('Receive cable start: event id or display m'),
      connector_kind: z.enum(['upc', 'apc', 'multimode']).optional(),
    }),
  async handler(args, ctx) {
    const g = await gradeTrace(ctx, args.trace_id as string, { profile: args.profile as string | undefined, launch_end: args.launch_end as string | number | undefined, receive_start: args.receive_start as string | number | undefined, connector_kind: args.connector_kind as 'upc' | 'apc' | 'multimode' | undefined });
    const failed = g.grade.checks.filter((c) => c.pass === false).slice(0, 12).map((c) => ({ name: c.name, event_id: c.eventId, value: c.value, limit: c.limit, unit: c.unit, why: cleanText(c.why, 200) }));
    return {
      summary: cleanText(g.grade.summary, 300),
      data: {
        pass: g.grade.notGraded ? null : g.grade.pass,
        ...(g.grade.notGraded ? { not_graded: true } : {}),
        profile: g.grade.profile,
        span: g.span && { start_m: round(g.span.start.xM, 1), end_m: round(g.span.end.xM, 1), length_m: round(g.span.lengthM, 1), loss_db: round(g.span.loss.levelDb ?? g.span.loss.sumDb, 2) },
        failed_checks: failed,
        reasons: cleanList(g.grade.reasons, 8, 240),
        budget: g.grade.budget ? { limit_db: round(g.grade.budget.limitDb, 2), loss_db: round(g.grade.budget.lossDb, 2) } : null,
        quality: { worst: g.quality.worst, findings: g.quality.findings.slice(0, 8).map((f) => ({ code: f.code, severity: f.severity, message: cleanText(f.message, 240) })) },
      },
    };
  },
};

const qualityTool: ToolDef = {
  name: 'trace_quality',
  title: 'Check the shot quality',
  description: 'Is this shot good enough to trust: pulse width vs event spacing, launch cable vs dead zone, range, averaging, signal left at the far end, wavelength vs fiber type. Each finding says what to change.',
  surfaces: ['mcp'],
  schema: () => z.object({ trace_id: TraceId, expected_length_m: z.number().min(1).max(400000).optional().describe('Where the far end should show on the trace, display meters.') }),
  async handler(args, ctx) {
    const q = await traceQuality(ctx, args.trace_id as string, { expected_length_m: args.expected_length_m as number | undefined });
    return {
      summary: q.findings.length ? `${q.findings.length} finding(s), worst: ${q.worst}. ${cleanText(q.findings[0].message, 200)}` : 'No shot-quality findings.',
      data: { worst: q.worst, findings: q.findings.slice(0, 12).map((f) => ({ code: f.code, severity: f.severity, message: cleanText(f.message, 300), suggestion: cleanText(f.suggestion, 300) })) },
    };
  },
};

const measureTool: ToolDef = {
  name: 'measure_trace',
  title: 'Measure at cursors',
  description:
    'OTDR cursor measurements on the trace samples: level (x_m), two_point loss (a_m, b_m), section attenuation dB/km by least squares (a_m, b_m), 5-point splice loss (x_m), reflectance (x_m), ORL (a_m, b_m), or event (x_m: what adding an event there would measure). ' +
    'Returns the value and the worked steps. Read-only: it does not add events.',
  surfaces: ['mcp'],
  schema: () =>
    z.object({
      trace_id: TraceId,
      tool: z.enum(MEASURE_TOOLS as [MeasureTool, ...MeasureTool[]]),
      x_m: z.number().min(0).max(400000).optional(),
      a_m: z.number().min(0).max(400000).optional(),
      b_m: z.number().min(0).max(400000).optional(),
    }),
  async handler(args, ctx) {
    const r = await measure(ctx, args.trace_id as string, { tool: args.tool as MeasureTool, x_m: args.x_m as number | undefined, a_m: args.a_m as number | undefined, b_m: args.b_m as number | undefined });
    const pick = ['lossDb', 'attenuationDbPerKm', 'reflectanceDb', 'reflDb', 'orlDb', 'levelDb', 'distanceM', 'lossSeDb', 'saturated', 'bound', 'reason'];
    const key: Record<string, unknown> = {};
    for (const k of pick) if (r[k] !== undefined) key[k] = r[k];
    return {
      summary: `${args.tool}: ${Object.entries(key).map(([k, v]) => `${k} ${typeof v === 'number' ? round(v, 3) : v}`).join(', ') || 'no value'}.`,
      data: { ...key, steps: firstLines(r.steps, 12), warnings: cleanList(r.warnings, 6, 240) },
    };
  },
};

const compareTool: ToolDef = {
  name: 'compare_traces',
  title: 'Compare two traces of one fiber',
  description:
    'kind bidirectional: a = shot from the A end, b = from the B end: averaged event losses (no gainers) and both lengths. ' +
    'kind wavelengths: two wavelengths of one fiber (1310 / 1550 / 1625, or 850 / 1300 multimode): bends and crushes. ' +
    'kind baseline: a = the acceptance or last good trace, b = today: what changed, the top change is the likely fault.',
  surfaces: ['mcp'],
  schema: () => z.object({ kind: z.enum(['bidirectional', 'wavelengths', 'baseline']), a: TraceId, b: TraceId }),
  async handler(args, ctx) {
    const r = await compareTraces(ctx, args.kind as 'bidirectional' | 'wavelengths' | 'baseline', args.a as string, args.b as string);
    const res = (r.result ?? {}) as Record<string, unknown>;
    const data: Record<string, unknown> = { kind: r.kind, a: r.a, b: r.b };
    // (the comparison's own summary is figures, not a sentence: kept as summary_figures, so the tool's summary stays the
    // sentence below on every surface, MCP's structuredContent included)
    for (const k of ['valid', 'comparable', 'lengthM', 'length', 'topChange', 'likelyBends', 'verdict']) if (res[k] !== undefined) data[k] = res[k];
    if (res.summary !== undefined && typeof res.summary !== 'string') data.summary_figures = res.summary;
    data.events = firstLines(res.events ?? res.changes, 20);
    data.warnings = cleanList(res.warnings, 6, 240);
    const sum = typeof res.summary === 'string' ? cleanText(res.summary, 300) : `${r.kind} comparison of ${r.a} and ${r.b}.`;
    return { summary: sum, data };
  },
};

const cableTool: ToolDef = {
  name: 'cable_summary',
  title: 'Whole-cable summary',
  description: 'Many fibers of one cable (trace_ids): a row per fiber with pass / fail, clusters where several fibers break or lose light at the same distance (a cable cut or damage), and outliers.',
  surfaces: ['mcp'],
  schema: () => z.object({ trace_ids: z.array(TraceId).min(2).max(432), expected_length_m: z.number().min(1).max(400000).optional(), profile: z.string().min(1).max(64).optional() }),
  async handler(args, ctx) {
    const c = await cable(ctx, { trace_ids: args.trace_ids as string[], expected_length_m: args.expected_length_m as number | undefined, profile: args.profile as string | undefined });
    const rows = c.summary.rows.map((r) => ({ trace_id: r.traceId, wavelength_nm: r.wavelengthNm, length_m: round(r.lengthM, 1), loss_db: round(r.totalLossDb, 2), status: r.status, worst: r.worstEvent ? { event_id: r.worstEvent.eventId, x_m: round(r.worstEvent.xM, 1), loss_db: round(r.worstEvent.lossDb, 2) } : null, pass: cablePass(c.grades[r.traceId]) }));
    const fiberIds: Record<string, string> = {};
    for (const r of c.summary.rows) fiberIds[r.traceId] = r.fiberId;
    const clusters = c.summary.clusters.map((k) => ({ kind: k.kind, fiber_m: round(k.fiberM, 1), fibers: k.fiberCount, trace_ids: k.fibers.map((f) => f.traceId) }));
    return {
      summary: `${rows.length} fibers, ${rows.filter((r) => r.pass === false).length} failing, ${clusters.length} cluster(s)${clusters[0] ? `: ${clusters[0].fibers} fibers at about ${fmtDist(clusters[0].fiber_m, true)} (${clusters[0].kind})` : ''}.`,
      data: { rows, clusters, untrusted_file_text: untrustedBlock(fiberIds, 60) },
    };
  },
};

const plotTool: ToolDef = {
  name: 'trace_plot',
  title: 'Trace picture',
  description:
    'The trace as a PNG picture drawn by the code: view "overview" (the whole trace, the event markers with their ids and the fault as a heavy line) or "ends" (the launch end and the far end zoomed). ' +
    'Deterministic and read-only. Distances on the picture are in meters; the numbers in find_fault and the other tools are the ones to quote.',
  surfaces: ['mcp'],
  schema: () => z.object({ trace_id: TraceId, view: z.enum(PLOT_VIEWS as [PlotView, ...PlotView[]]).optional().describe('overview (default) or ends') }),
  async handler(args, ctx) {
    const view = (args.view as PlotView | undefined) ?? 'overview';
    const { stored, image } = await tracePlot(ctx, args.trace_id as string, view);
    const panels = image.panels.map((p) => ({ panel: p.name, x_left_m: round(p.x0M, 1), x_right_m: round(p.x1M, 1), m_per_px: round(p.mPerPx, 3) }));
    return {
      summary: `The ${view} picture of trace ${stored.id}: a ${image.w} x ${image.h} PNG, ${panels.map((p) => `${p.panel} ${fmtDist(p.x_left_m)} to ${fmtDist(p.x_right_m)}`).join(', ')}.`,
      data: { trace_id: stored.id, view, w: image.w, h: image.h, sha256: image.sha256, panels },
      images: [{ data: Buffer.from(image.png).toString('base64'), mimeType: 'image/png' }],
    };
  },
};

export const TOOLS: ToolDef[] = [findFaultTool, describeEventTool, analyzeTrace, reportFinding, gradeTool, qualityTool, measureTool, compareTool, cableTool, plotTool];

/** The tools on a surface; with a configuration, only those enabled for it. */
export function toolsFor(surface: Surface, config?: Config): ToolDef[] {
  return TOOLS.filter((t) => t.surfaces.includes(surface) && (!config || !t.enabled || t.enabled(config)));
}

export function getTool(name: string): ToolDef | undefined {
  return TOOLS.find((t) => t.name === name);
}

/** The optional `units` argument every tool takes: which unit the display strings in the result use. */
export const UnitsArg = z.string().optional().describe('Distance unit for the text in the result: "ft" (feet) or "m" (meters). Default: the unit the user chose. Numbers stay in meters.');

/** A tool's input schema plus the optional `units` argument (what callTool accepts). */
export function withUnitsArg(schema: z.ZodObject<z.ZodRawShape>): z.ZodObject<z.ZodRawShape> {
  return schema.extend({ units: UnitsArg });
}

/** JSON Schema for a tool's input on one surface (no $schema key; small models do better with plain schemas). The agent is not told about `units`: it follows the user's choice. */
export function jsonSchemaFor(tool: ToolDef, surface: Surface, config: Config, fileAccess = false): Record<string, unknown> {
  const base = tool.schema(surface, config, fileAccess);
  const js = z.toJSONSchema(surface === 'mcp' ? withUnitsArg(base) : base, { target: 'draft-7', io: 'input' }) as Record<string, unknown>;
  delete js.$schema;
  return js;
}

export type ToolCallResult = { ok: true; output: ToolOutput; args: Record<string, unknown> } | { ok: false; error: string; code: string; invalidArgs: boolean };

/** Validate and run a tool. Never throws: errors come back as data (for the model, as tool output). */
export async function callTool(name: string, rawArgs: unknown, ctx: ServiceCtx, surface: Surface): Promise<ToolCallResult> {
  const tool = getTool(name);
  if (!tool || !tool.surfaces.includes(surface) || (tool.enabled && !tool.enabled(ctx.config))) {
    return { ok: false, code: 'unknown_tool', invalidArgs: true, error: `Unknown tool ${cleanText(name, 40)}. Tools: ${toolsFor(surface, ctx.config).map((t) => t.name).join(', ')}.` };
  }
  const parsed = withUnitsArg(tool.schema(surface, ctx.config, !!ctx.fileAccess)).strict().safeParse(rawArgs ?? {});
  if (!parsed.success) {
    const msg = parsed.error.issues
      .slice(0, 5)
      .map((i) => `${i.path.join('.') || 'arguments'}: ${i.message}`)
      .join('; ');
    return { ok: false, code: 'invalid_arguments', invalidArgs: true, error: cleanText(`Invalid arguments for ${name}: ${msg}`, 400) };
  }
  const { units: unitsArg, ...args } = parsed.data as Record<string, unknown>;
  // The unit of the display strings: the user's (the request's, or the configured default). A model cannot pick it.
  const asked = surface === 'agent' || unitsArg === undefined ? undefined : parseUnits(unitsArg);
  if (surface !== 'agent' && unitsArg !== undefined && !asked) return { ok: false, code: 'invalid_arguments', invalidArgs: true, error: badUnitsMessage(unitsArg) };
  try {
    const output = await withUnits(asked ?? peekUnits() ?? ctx.config.defaultUnits, () => tool.handler(args, ctx, surface));
    return { ok: true, output, args };
  } catch (err) {
    if (err instanceof ServiceError) return { ok: false, code: err.code, invalidArgs: err.status === 400, error: cleanText(err.message, 400) };
    return { ok: false, code: 'internal_error', invalidArgs: false, error: 'The tool failed unexpectedly. Try find_fault, or report what you have.' };
  }
}

/** The model-facing text of a tool result: compact JSON with the summary first. */
export function toolResultText(r: ToolCallResult): string {
  if (r.ok) return JSON.stringify({ ok: true, summary: r.output.summary, ...r.output.data });
  return JSON.stringify({ ok: false, error: r.error });
}
