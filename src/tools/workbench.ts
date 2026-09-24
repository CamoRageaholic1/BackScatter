/**
 * The OTDR workbench: what a tech does with a trace beyond "where is the fault". Every function here
 * works on stored traces through the labeled view (viewOf: the engine's analysis, the events added by
 * hand, the labels), and delegates the math to the modules that own it:
 *
 *   src/measure   cursors: level, two-point loss, LSA dB/km, 5-point splice loss, reflectance, ORL, add event
 *   src/span      span (launch / receive cables) and pass/fail against cited limit profiles
 *   src/quality   shot-quality findings (pulse, range, averaging, IOR, wavelength vs fiber type)
 *   src/multi     bidirectional average, two-wavelength bend check, baseline comparison, whole-cable batch
 *   src/report    fiber and cable PDFs, CSVs, the .sor with the labeled / hand-added event table
 *
 * Deterministic: nothing here calls a model. Labels and hand-added events are a person's decisions: they
 * are changed only through the REST API (the page), never through the model's tools.
 */
import type { AnalyzedTrace, PlantRoute, SorFile, TraceEvent } from '../contract.js';
import { levelAt, measureEventAt, orl, reflectance, sectionAttenuation, spliceLoss, twoPointLoss } from '../measure/measure.js';
import { bendCheck, bidirectional, cableSummary, compareBaseline } from '../multi/index.js';
import { shotQuality, worstSeverity, type Finding } from '../quality/quality.js';
import { cableCsv, cableReportPdf, CONTENT_TYPES, eventsCsv, fiberInputFromTrace, fiberReportPdf, safeDownloadName, sorWithEvents } from '../report/index.js';
import type { CableReportInput, FiberReportInput, ReportEvent, ReportJob } from '../report/index.js';
import { grade, type GradeOptions, type GradeResult } from '../span/grade.js';
import { DEFAULT_PROFILE_ID, listProfiles, ProfileError, resolveProfile, type ConnectorKind } from '../span/profiles.js';
import { defineSpan, SpanError, type Span } from '../span/span.js';
import type { ManualEventRecord, StoredTrace } from '../store.js';
import { cleanList, cleanText } from './sanitize.js';
import { findRoutes, getRaw, getRoute, getStored, hintFromTrace, inferDirection, locateEvent, locateFault, ServiceError, viewOf } from './service.js';
import type { ServiceCtx } from './types.js';

/** Locates made on the way (compare, cable, reports) are audited like /v1/locate: who placed what, where. */
function auditLocate(ctx: ServiceCtx, traceId: string, routeId: string, where: { spanFrom: string; spanTo: string | null; offsetFt: number; structure?: string }): void {
  ctx.audit?.({ action: 'locate', trace_id: traceId, route_id: routeId, span: { from: where.spanFrom, to: where.spanTo, offset_ft: Math.round(where.offsetFt), ...(where.structure ? { structure: where.structure } : {}) }, source: 'deterministic' });
}

const round = (v: number | null | undefined, d = 2): number | null => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);

function traceLengthM(sor: SorFile): number {
  const off = (sor.data as SorFile['data'] & { offsetM?: number }).offsetM ?? 0;
  return Math.max(0, sor.data.n * sor.data.spacingM - off);
}

function checkX(sor: SorFile, x: unknown, name: string): number {
  if (typeof x !== 'number' || !Number.isFinite(x)) throw new ServiceError(400, 'invalid_request', `${name} must be a distance in display meters.`);
  const max = traceLengthM(sor);
  if (x < 0 || x > max) throw new ServiceError(400, 'invalid_request', `${name} (${round(x, 1)} m) is off the trace (0 to ${round(max, 1)} m).`);
  return x;
}

// ───────────────────────────── cursors (src/measure) ─────────────────────────────

export type MeasureTool = 'level' | 'two_point' | 'section' | 'splice' | 'reflectance' | 'orl' | 'event';
export const MEASURE_TOOLS: readonly MeasureTool[] = ['level', 'two_point', 'section', 'splice', 'reflectance', 'orl', 'event'];

export interface MeasureArgs {
  tool: MeasureTool;
  x_m?: number;
  a_m?: number;
  b_m?: number;
  /** 5-point splice loss windows [from, to] in display meters (the page's n, N and F, f markers) */
  left?: [number, number];
  right?: [number, number];
  allow_events?: boolean;
}

/** Several cursor measurements in one call (at most 8), in order; a failing one is an error entry, not a failed call. */
export function measureMany(ctx: ServiceCtx, traceId: string, list: MeasureArgs[]): { trace_id: string; results: Array<Record<string, unknown>> } {
  if (!list.length || list.length > 8) throw new ServiceError(400, 'invalid_request', 'tools: 1 to 8 measurements per call.');
  const results = list.map((m) => {
    try {
      return measure(ctx, traceId, m);
    } catch (e) {
      if (e instanceof ServiceError && e.status === 404) throw e;
      return { tool: m.tool, error: { code: e instanceof ServiceError ? e.code : 'measure_failed', message: cleanText((e as Error).message, 200) } };
    }
  });
  return { trace_id: getStored(ctx, traceId).id, results };
}

/** One cursor measurement on a trace. Read-only: nothing is stored. */
export function measure(ctx: ServiceCtx, traceId: string, a: MeasureArgs): Record<string, unknown> {
  const s = getStored(ctx, traceId);
  const sor = s.sor;
  const neighbors = s.trace.events.filter((e) => e.type !== 'front').map((e) => e.xM);
  const win = { ...(a.left ? { left: a.left } : {}), ...(a.right ? { right: a.right } : {}), neighbors };
  let out: unknown;
  switch (a.tool) {
    case 'level':
      out = levelAt(sor, checkX(sor, a.x_m, 'x_m'));
      break;
    case 'two_point':
      out = twoPointLoss(sor, checkX(sor, a.a_m, 'a_m'), checkX(sor, a.b_m, 'b_m'));
      break;
    case 'section':
      out = sectionAttenuation(sor, checkX(sor, a.a_m, 'a_m'), checkX(sor, a.b_m, 'b_m'), { allowEvents: !!a.allow_events });
      break;
    case 'splice':
      out = spliceLoss(sor, checkX(sor, a.x_m, 'x_m'), win);
      break;
    case 'reflectance':
      out = reflectance(sor, checkX(sor, a.x_m, 'x_m'), win);
      break;
    case 'orl':
      out = orl(sor, checkX(sor, a.a_m, 'a_m'), checkX(sor, a.b_m, 'b_m'));
      break;
    case 'event':
      out = measureEventAt(sor, checkX(sor, a.x_m, 'x_m'), win);
      break;
    default:
      throw new ServiceError(400, 'invalid_request', `tool must be one of ${MEASURE_TOOLS.join(', ')}.`);
  }
  return { trace_id: s.id, tool: a.tool, ...(out as Record<string, unknown>) };
}

// ───────────────────────────── hand-added events ─────────────────────────────

/** Add an event at a cursor: measured from the samples (5-point loss, reflectance, dB/km before it) and stored. */
export function addManualEvent(ctx: ServiceCtx, traceId: string, xM: number): { stored: StoredTrace; event: TraceEvent; steps: unknown[]; warnings: string[] } {
  const raw = getRaw(ctx, traceId);
  const x = checkX(raw.sor, xM, 'x_m');
  const view = viewOf(raw);
  const added = raw.added ?? [];
  if (added.length >= 100) throw new ServiceError(400, 'too_many_events', 'At most 100 hand-added events per trace.');
  const m = measureEventAt(raw.sor, x, { neighbors: view.trace.events.filter((e) => e.type !== 'front').map((e) => e.xM) });
  const next = Math.max(0, ...added.map((r) => Number(r.id.slice(4)))) + 1;
  const rec: ManualEventRecord = {
    id: `man-${next}`,
    xM: m.xM,
    type: m.type === 'reflective' ? 'reflective' : 'nonreflective',
    lossDb: round(m.lossDb, 3),
    reflDb: round(m.reflDb, 2),
    saturated: !!m.saturated,
    attBeforeDbPerKm: round(m.attBeforeDbPerKm, 3),
    flags: (m.flags ?? []).filter((f) => /^[a-z0-9-]{1,40}$/.test(f)).slice(0, 6),
  };
  ctx.store.setManual(ctx.owner, raw.id, [...added, rec]);
  const stored = viewOf({ ...raw, added: [...added, rec] });
  const event = stored.trace.events.find((e) => e.id === rec.id)!;
  const near = view.trace.events.find((e) => e.type !== 'front' && Math.abs(e.xM - x) < Math.max(2 * raw.sor.data.spacingM, 1));
  const warnings = cleanList([...(m.warnings ?? []), ...(near ? [`There is already an event (${near.id}) at about this distance; label it instead of adding another if it is the same one.`] : [])], 8, 300);
  return { stored, event, steps: m.steps ?? [], warnings };
}

/** Remove a hand-added event (and its label). Events from the file or the engine are not removed: label them "not real". */
export function removeManualEvent(ctx: ServiceCtx, traceId: string, eventId: string): StoredTrace {
  const raw = getRaw(ctx, traceId);
  const id = eventId.trim().toLowerCase();
  if (!/^man-\d{1,5}$/.test(id)) throw new ServiceError(400, 'invalid_request', 'Only events added by hand (man-1, man-2, ...) can be removed. Label a file or engine event "ghost" (not real) instead.');
  const added = raw.added ?? [];
  if (!added.some((r) => r.id === id)) throw new ServiceError(404, 'event_not_found', `No hand-added event ${id} on trace ${raw.id}.`);
  const keep = added.filter((r) => r.id !== id);
  const labels = { ...(raw.labels ?? {}) };
  delete labels[id];
  ctx.store.setManual(ctx.owner, raw.id, keep, labels);
  return viewOf({ ...raw, added: keep, labels });
}

// ───────────────────────────── span, pass/fail, quality ─────────────────────────────

export interface GradeArgs {
  launch_end?: string | number;
  receive_start?: string | number;
  receive_cable_m?: number;
  profile?: string | Record<string, unknown>;
  wavelength_nm?: number;
  connector_kind?: ConnectorKind;
  connector_kind_by_event?: Record<string, ConnectorKind>;
  reference_grade_cords?: boolean;
  budget_counts?: { connectors?: number; splices?: number; splitters?: number };
  route_id?: string;
}

async function routeOrNull(ctx: ServiceCtx, id: string | undefined): Promise<PlantRoute | null> {
  return id ? getRoute(ctx, id) : null;
}

function groupIndexFor(route: PlantRoute | null, nm: number): number | undefined {
  const g = route?.cable?.groupIndex?.[nm];
  return typeof g === 'number' && g > 1 ? g : undefined;
}

export interface GradeOutcome {
  stored: StoredTrace;
  span: Span;
  grade: GradeResult;
  quality: { worst: string; findings: Finding[] };
}

/** Define the span and grade the fiber against a limit profile, with the shot-quality findings. */
export async function gradeTrace(ctx: ServiceCtx, traceId: string, a: GradeArgs = {}): Promise<GradeOutcome> {
  const s = getStored(ctx, traceId);
  const t = s.trace;
  const nm = a.wavelength_nm ?? t.meta.wavelengthNm;
  const route = await routeOrNull(ctx, a.route_id);
  let profile;
  try {
    profile = resolveProfile(a.profile ?? DEFAULT_PROFILE_ID);
  } catch (e) {
    if (e instanceof ProfileError) throw new ServiceError(400, 'invalid_profile', cleanText(e.message, 400));
    throw e;
  }
  let span: Span;
  try {
    span = defineSpan(t, { launchEnd: a.launch_end, receiveStart: a.receive_start, receiveCableM: a.receive_cable_m, groupIndex: groupIndexFor(route, nm), sor: s.sor });
  } catch (e) {
    if (e instanceof SpanError) throw new ServiceError(422, 'span_invalid', cleanText(e.message, 300));
    throw e;
  }
  const opts: GradeOptions = {
    ...(a.connector_kind ? { connectorKind: a.connector_kind } : {}),
    ...(a.connector_kind_by_event ? { connectorKindByEvent: a.connector_kind_by_event } : {}),
    ...(a.reference_grade_cords !== undefined ? { referenceGradeCords: a.reference_grade_cords } : {}),
    ...(a.budget_counts ? { budgetCounts: a.budget_counts } : {}),
    orlDb: s.sor.eventSummary?.orlDb ?? null,
  };
  const g = grade(t, span, profile, nm, opts);
  const findings = shotQuality(t, s.sor, { ...(route ? { route } : {}), span });
  return { stored: s, span, grade: g, quality: { worst: worstSeverity(findings), findings } };
}

export async function traceQuality(ctx: ServiceCtx, traceId: string, a: { route_id?: string; expected_length_m?: number; other_wavelengths_nm?: number[] } = {}): Promise<{ stored: StoredTrace; worst: string; findings: Finding[] }> {
  const s = getStored(ctx, traceId);
  const route = await routeOrNull(ctx, a.route_id);
  const findings = shotQuality(s.trace, s.sor, {
    ...(route ? { route } : {}),
    ...(a.expected_length_m !== undefined ? { expectedLengthM: a.expected_length_m } : {}),
    ...(a.other_wavelengths_nm?.length ? { otherWavelengthsNm: a.other_wavelengths_nm } : {}),
  });
  return { stored: s, worst: worstSeverity(findings), findings };
}

export { listProfiles };

// ───────────────────────────── several traces (src/multi) ─────────────────────────────

export type CompareKind = 'bidirectional' | 'wavelengths' | 'baseline';

async function routeFor(ctx: ServiceCtx, t: AnalyzedTrace, routeId?: string): Promise<string | null> {
  if (routeId) return routeId;
  const hint = hintFromTrace(t);
  if (!hint.cableId && !hint.fiberId && !hint.locationA && !hint.locationB) return null;
  try {
    const c = await findRoutes(ctx, hint);
    return c[0]?.id ?? null;
  } catch {
    return null;
  }
}

/**
 * Compare two traces of the same fiber: from both ends (a = shot from the A end, b = from the B end),
 * at two wavelengths (either order), or against a baseline (a = baseline, b = today's shot). With
 * `locate`, the result is also placed on the route: both ends' fault answers (and how far apart they
 * are), or today's shot at the top baseline change.
 */
export async function compareTraces(ctx: ServiceCtx, kind: CompareKind, aId: string, bId: string, o: { locate?: boolean; route_id?: string } = {}): Promise<Record<string, unknown>> {
  if (aId === bId) throw new ServiceError(400, 'invalid_request', 'Pick two different traces.');
  const A = getStored(ctx, aId);
  const B = getStored(ctx, bId);
  const out: Record<string, unknown> = { kind, a: A.id, b: B.id };
  if (kind === 'bidirectional') {
    // Which shot is from the route's A end: from the as-built when a route is known, else as given.
    let [ab, ba] = [A, B];
    const routeId = o.route_id ?? (await routeFor(ctx, A.trace));
    if (routeId) {
      try {
        const route = await getRoute(ctx, routeId);
        const da = inferDirection(A.trace, route).direction;
        const db = inferDirection(B.trace, route).direction;
        if (da === 'B' && db === 'A') {
          [ab, ba] = [B, A];
          out.swapped = true;
          out.swap_note = `The first trace was shot from the B end of ${cleanText(route.name, 80)} (its A/B locations match the route reversed), so the two were swapped: ${B.id} is the A to B shot.`;
        }
      } catch {
        /* keep the given order */
      }
    }
    out.a = ab.id;
    out.b = ba.id;
    const r = bidirectional(ab.trace, ba.trace, { sor: { ab: ab.sor, ba: ba.sor } });
    out.result = r;
    if (o.locate) {
      const loc: Record<string, unknown> = {};
      for (const [k, s] of [['from_a', ab], ['from_b', ba]] as const) {
        try {
          const f = await locateFault(ctx, { traceId: s.id, routeId: o.route_id });
          auditLocate(ctx, s.id, f.route.id, f.result.where);
          loc[k] = { route_id: f.route.id, direction: f.input.direction, ground_ft: round(f.result.groundFt, 0), summary: cleanText(f.result.summary, 240), event_id: f.fault.event.id };
        } catch (e) {
          loc[k] = { error: cleanText((e as Error).message, 200) };
        }
      }
      const ga = (loc.from_a as { ground_ft?: number })?.ground_ft;
      const gb = (loc.from_b as { ground_ft?: number })?.ground_ft;
      if (typeof ga === 'number' && typeof gb === 'number') {
        loc.agreement_ft = Math.abs(ga - gb);
        loc.note = `Located from both ends: ${Math.round(Math.abs(ga - gb))} ft apart along the route. Close agreement confirms the distance; a large gap points at the as-built (slack, helix) or at two different faults.`;
      }
      out.locate = loc;
    }
  } else if (kind === 'wavelengths') {
    const [s, l] = A.trace.meta.wavelengthNm <= B.trace.meta.wavelengthNm ? [A, B] : [B, A];
    if (s.trace.meta.wavelengthNm === l.trace.meta.wavelengthNm) throw new ServiceError(400, 'invalid_request', `Both traces are at ${s.trace.meta.wavelengthNm} nm; the bend check needs two wavelengths of the same fiber.`);
    out.short = s.id;
    out.long = l.id;
    out.result = bendCheck(s.trace, l.trace, { sor: { short: s.sor, long: l.sor } });
  } else if (kind === 'baseline') {
    const r = compareBaseline(A.trace, B.trace, { sor: { baseline: A.sor, current: B.sor } });
    out.result = r;
    const top = r.topChange;
    if (o.locate && top && Number.isFinite(top.xM)) {
      const routeId = await routeFor(ctx, B.trace, o.route_id);
      if (!routeId) out.locate = { error: 'No route matches today\'s trace; pass route_id to place the change on the as-built.' };
      else {
        try {
          const l = await locateEvent(ctx, { traceId: B.id, routeId, displayM: top.xM });
          auditLocate(ctx, B.id, routeId, l.result.where);
          out.locate = { route_id: routeId, display_m: round(top.xM, 1), ground_ft: round(l.result.groundFt, 0), summary: cleanText(l.result.summary, 240), where: l.result.where };
        } catch (e) {
          out.locate = { error: cleanText((e as Error).message, 200) };
        }
      }
    }
  } else {
    throw new ServiceError(400, 'invalid_request', 'kind must be bidirectional, wavelengths or baseline.');
  }
  return out;
}

export interface CableArgs {
  trace_ids: string[];
  expected_length_m?: number;
  profile?: string | Record<string, unknown>;
  route_id?: string;
  /** place the clusters on the route (the caller must hold the locate scope) */
  locate?: boolean;
}

/** Many fibers of one cable: a row per fiber (graded against the profile), clusters where several fibers break or lose light at the same place, and outliers. */
export async function cable(ctx: ServiceCtx, a: CableArgs): Promise<{ summary: ReturnType<typeof cableSummary>; grades: Record<string, { pass: boolean; summary: string; reasons: string[] } | { error: string }>; locate?: unknown[]; stored: StoredTrace[] }> {
  const ids = [...new Set(a.trace_ids)];
  if (ids.length < 2) throw new ServiceError(400, 'invalid_request', 'Give at least two trace ids of the same cable.');
  if (ids.length > 432) throw new ServiceError(400, 'invalid_request', 'At most 432 traces at once.');
  try {
    resolveProfile(a.profile ?? DEFAULT_PROFILE_ID);
  } catch (e) {
    if (e instanceof ProfileError) throw new ServiceError(400, 'invalid_profile', cleanText(e.message, 400));
    throw e;
  }
  const stored = ids.map((id) => getStored(ctx, id));
  const summary = cableSummary(stored.map((s) => s.trace), a.expected_length_m !== undefined ? { expectedLengthM: a.expected_length_m } : {});
  const grades: Record<string, { pass: boolean; summary: string; reasons: string[] } | { error: string }> = {};
  for (const s of stored) {
    try {
      const g = await gradeTrace(ctx, s.id, { profile: a.profile, route_id: a.route_id });
      grades[s.id] = { pass: g.grade.pass, summary: g.grade.summary, reasons: g.grade.reasons.slice(0, 5) };
    } catch (e) {
      grades[s.id] = { error: cleanText((e as Error).message, 200) };
    }
  }
  // A fiber that ends short of the rest has no continuity, whatever its events grade as.
  for (const r of summary.rows) {
    if (r.status !== 'short') continue;
    const g = grades[r.traceId];
    const why = `Ends at ${round(r.endM, 0)} m, short of the other fibers${summary.expected.lengthM ? ` (about ${round(summary.expected.lengthM, 0)} m)` : ''}: no continuity to the far end.`;
    grades[r.traceId] = { pass: false, summary: 'FAIL: the fiber ends short (break).', reasons: [why, ...(g && 'reasons' in g ? g.reasons : [])].slice(0, 5) };
  }
  let locate: unknown[] | undefined;
  if (a.locate && summary.clusters.length) {
    const routeId = await routeFor(ctx, stored[0].trace, a.route_id);
    if (routeId) {
      locate = [];
      for (const c of summary.clusters.slice(0, 5)) {
        const f = c.fibers[0];
        try {
          const l = await locateEvent(ctx, { traceId: f.traceId, routeId, displayM: f.displayM });
          auditLocate(ctx, f.traceId, routeId, l.result.where);
          locate.push({ fiber_m: round(c.fiberM, 1), kind: c.kind, fibers: c.fiberCount, route_id: routeId, ground_ft: round(l.result.groundFt, 0), summary: cleanText(l.result.summary, 240), where: l.result.where });
        } catch (e) {
          locate.push({ fiber_m: round(c.fiberM, 1), error: cleanText((e as Error).message, 200) });
        }
      }
    }
  }
  return { summary, grades, ...(locate ? { locate } : {}), stored };
}

// ───────────────────────────── reports and exports (src/report) ─────────────────────────────

export type FiberFormat = 'pdf' | 'csv' | 'sor';

export interface ReportArgs {
  profile?: string | Record<string, unknown>;
  route_id?: string;
  launch_end?: string | number;
  receive_start?: string | number;
  receive_cable_m?: number;
  connector_kind?: ConnectorKind;
  /** include the located fault (matches the route when route_id is not given) */
  fault?: boolean;
  job?: ReportJob;
  bom?: boolean;
}

export interface FileOut {
  bytes: Uint8Array;
  contentType: string;
  fileName: string;
}

function reportEvents(t: AnalyzedTrace, g: GradeResult | null): ReportEvent[] {
  const byId = new Map((g?.events ?? []).map((e) => [e.eventId, e]));
  return t.events
    .filter((e) => e.type !== 'front')
    .map((e) => {
      const eg = byId.get(e.id);
      const checks = eg?.checks.map((c) => ({ name: c.name, value: c.value, limit: c.limit, unit: c.unit, pass: c.pass })) ?? undefined;
      const graded = checks?.filter((c) => c.pass !== null) ?? [];
      return {
        id: e.id, xM: e.xM, type: e.type, role: e.role ?? null, lossDb: e.lossDb, reflDb: e.reflDb, attBeforeDbPerKm: e.attBeforeDbPerKm,
        source: e.source, flags: e.flags,
        ...(checks ? { checks } : {}),
        ...(graded.length ? { pass: graded.every((c) => c.pass === true) } : {}),
      };
    });
}

/** A fiber report (PDF), the event table (CSV) or the .sor with the labeled and hand-added events. */
export async function fiberFile(ctx: ServiceCtx, traceId: string, format: FiberFormat, a: ReportArgs = {}): Promise<FileOut> {
  const s = getStored(ctx, traceId);
  const t = s.trace;
  const m = t.meta;
  const nameParts = [m.cableId, m.fiberId, `${m.wavelengthNm}nm`];
  if (format === 'sor') {
    const events = t.events.filter((e) => e.type !== 'front' && e.role !== 'ghost').map((e) => ({ ...e, role: e.role ?? null }));
    let bytes: Uint8Array;
    try {
      bytes = sorWithEvents(s.sor, events);
    } catch (e) {
      throw new ServiceError(422, 'export_failed', `This trace cannot be written back as a .sor file: ${cleanText((e as Error).message, 200)}`);
    }
    return { bytes, contentType: CONTENT_TYPES.sor, fileName: safeDownloadName([...nameParts, 'labeled'], 'sor', 'trace') };
  }
  let g: GradeOutcome | null = null;
  try {
    g = await gradeTrace(ctx, traceId, { profile: a.profile, route_id: a.route_id, launch_end: a.launch_end, receive_start: a.receive_start, receive_cable_m: a.receive_cable_m, connector_kind: a.connector_kind });
  } catch (e) {
    if (!(e instanceof ServiceError) || e.code === 'invalid_profile') throw e;
  }
  const base = fiberInputFromTrace(t, s.sor);
  const input: FiberReportInput = {
    ...base,
    job: { ...(a.job ?? {}), ...(g ? { profileName: g.grade.profile.name } : {}) },
    events: reportEvents(t, g?.grade ?? null),
    ...(g ? { span: { startM: g.span.start.xM, endM: g.span.end.xM, lengthM: g.span.lengthM, lossDb: g.span.loss.levelDb ?? g.span.loss.sumDb } } : {}),
    ...(g ? { verdict: { pass: g.grade.pass, reasons: g.grade.reasons } } : {}),
    notes: cleanList([...(t.labels?.length ? [labelLine(t)] : []), ...(g ? g.quality.findings.filter((f) => f.severity !== 'info').map((f) => f.message) : [])], 12, 300),
  };
  if (a.fault) {
    try {
      const f = await locateFault(ctx, { traceId, routeId: a.route_id });
      auditLocate(ctx, traceId, f.route.id, f.result.where);
      input.fault = { summary: cleanText(f.result.summary, 300), eventId: f.fault.event.id, xM: f.fault.event.xM, where: `${f.route.name}` };
    } catch (e) {
      input.notes = [...(input.notes ?? []), `Fault not located: ${cleanText((e as Error).message, 200)}`];
    }
  }
  if (format === 'csv') return { bytes: eventsCsv(input, { bom: !!a.bom }), contentType: CONTENT_TYPES.csv, fileName: safeDownloadName([...nameParts, 'events'], 'csv', 'events') };
  return { bytes: fiberReportPdf(input), contentType: CONTENT_TYPES.pdf, fileName: safeDownloadName([...nameParts, 'report'], 'pdf', 'report') };
}

function labelLine(t: AnalyzedTrace): string {
  return `Marked by hand: ${(t.labels ?? []).map((l) => `${l.eventId} as ${l.role}`).join(', ')}.`;
}

/** A cable report (PDF) or its summary table (CSV). */
export async function cableFile(ctx: ServiceCtx, a: CableArgs & { format: 'pdf' | 'csv'; job?: ReportJob; bom?: boolean }): Promise<FileOut> {
  // The cable files list the clusters as OTDR distances; they do not locate on the route.
  const c = await cable(ctx, a);
  const byId = new Map(c.stored.map((s) => [s.id, s]));
  const input: CableReportInput = {
    job: a.job ?? {},
    cable: { id: c.summary.cableIds[0] ?? 'cable' },
    fibers: c.summary.rows.map((r) => {
      const g = c.grades[r.traceId];
      const s = byId.get(r.traceId);
      return {
        fiberId: r.fiberId,
        fileName: s?.fileName,
        wavelengthNm: r.wavelengthNm,
        lengthM: r.lengthM,
        lossDb: r.totalLossDb,
        events: r.eventCount,
        worst: r.worstEvent ? { id: r.worstEvent.eventId, xM: r.worstEvent.xM, lossDb: r.worstEvent.lossDb, what: r.worstEvent.type } : null,
        faultM: r.status === 'short' ? r.endM : null,
        pass: g && 'pass' in g ? g.pass : null,
        reasons: g && 'reasons' in g ? g.reasons : g && 'error' in g ? [g.error] : [],
      };
    }),
    clusters: c.summary.clusters.map((k) => ({ distanceM: k.fiberM, fibers: k.fibers.map((f) => f.fiberId), note: k.note })),
    notes: cleanList(c.summary.warnings, 10, 300),
  };
  const parts = [input.cable.id, 'cable'];
  if (a.format === 'csv') return { bytes: cableCsv(input, { bom: !!a.bom }), contentType: CONTENT_TYPES.csv, fileName: safeDownloadName(parts, 'csv', 'cable') };
  return { bytes: cableReportPdf(input), contentType: CONTENT_TYPES.pdf, fileName: safeDownloadName(parts, 'pdf', 'cable') };
}
