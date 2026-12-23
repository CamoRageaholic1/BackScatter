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
import type { AnalyzedTrace, SorFile, TraceEvent } from '../contract.js';
import type { ManualEvent } from '../measure/measure.js';
import { bendCheck, bidirectional, cableSummary, compareBaseline } from '../multi/index.js';
import { shotQuality, worstSeverity, type Finding } from '../quality/quality.js';
import { SCALE_UNKNOWN, SCALE_UNKNOWN_ROW, timeToM } from '../sor/parse.js';
import { moreReasons } from '../report/text.js';
import { cableCsv, cableReportPdf, CONTENT_TYPES, eventsCsv, fiberInputFromTrace, fiberReportPdf, safeDownloadName, sorWithEvents } from '../report/index.js';
import type { CableReportInput, FiberReportInput, ReportEvent, ReportJob } from '../report/index.js';
import { grade, MARKED_END_NOTE, type GradeOptions, type GradeResult } from '../span/grade.js';
import { DEFAULT_PROFILE_ID, listProfiles, ProfileError, resolveProfile, type ConnectorKind, modeForWavelength } from '../span/profiles.js';
import { defineSpan, NoSpanError, SpanError, type Span } from '../span/span.js';
import type { ManualEventRecord, StoredTrace } from '../store.js';
import { continuityAt, endRange, farRangeWords, findFault, noEndSentence, noEventText, pointRange } from './finding.js';
import { endNotShown, lightEndOf, markedPastLightM, markerPastEnd, reachesByLastLight, recordEndsLit, seenToM, shortWithinRecords } from '../trace/continuity.js';
import { cleanList, cleanText } from './sanitize.js';
import { checkTraceId, getStored, launchOf, ServiceError, traceNotFound, viewOf } from './service.js';
import type { ServiceCtx } from './types.js';
import { currentUnits, fmtDist } from '../units.js';
import { MEASURE_TOOLS, runSampleJob, type CallOutcome, type CheckedMeasure, type MeasureArgs, type MeasureTool, type SampleJob, type ThrownError } from './measure-job.js';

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

export { MEASURE_TOOLS, type MeasureArgs, type MeasureTool };

/**
 * Check one measurement's arguments against the trace, on the main thread: every 400 is written here, in the order the
 * arguments were always checked, before any work is sent anywhere. Returns the call the samples job runs (measure-job.ts).
 */
function checkMeasure(sor: SorFile, a: MeasureArgs): CheckedMeasure {
  switch (a.tool) {
    case 'level':
    case 'splice':
    case 'reflectance':
    case 'event':
      return { tool: a.tool, x_m: checkX(sor, a.x_m, 'x_m'), ...(a.left ? { left: a.left } : {}), ...(a.right ? { right: a.right } : {}) };
    case 'two_point':
    case 'orl': {
      const aM = checkX(sor, a.a_m, 'a_m');
      return { tool: a.tool, a_m: aM, b_m: checkX(sor, a.b_m, 'b_m') };
    }
    case 'section': {
      const aM = checkX(sor, a.a_m, 'a_m');
      return { tool: a.tool, a_m: aM, b_m: checkX(sor, a.b_m, 'b_m'), allow_events: !!a.allow_events };
    }
    default:
      throw new ServiceError(400, 'invalid_request', `tool must be one of ${MEASURE_TOOLS.join(', ')}.`);
  }
}

/**
 * Run checked measurements on the entry the caller read: in a measure worker when the service has the pool (deps.sampleJob,
 * the real wiring: a hard timeout, nothing heavy on the main thread), else in process. The job names only what was read
 * here: the entry's samples (by its sha256), its events as positions (or the caller's `neighbors`), the calls and the
 * request's unit. A refusal of the pool (busy, the key's caps or work budget) throws; a tool's own failure is its outcome.
 */
export async function measureCalls(ctx: ServiceCtx, s: StoredTrace, calls: CheckedMeasure[], neighbors: number[] = s.trace.events.filter((e) => e.type !== 'front').map((e) => e.xM), deadlineMs?: number): Promise<CallOutcome[]> {
  const job: SampleJob = { op: 'measure', neighbors, calls };
  const out = ctx.deps.sampleJob ? await ctx.deps.sampleJob(s.sor, s.sha256, job, { owner: ctx.principal.ownerKey, units: currentUnits(), signal: ctx.signal, ...(deadlineMs !== undefined ? { deadlineMs } : {}) }) : runSampleJob(s.sor, job);
  if (out.op !== 'measure' || out.outcomes.length !== calls.length) throw new Error('measure: the job returned a different number of results');
  return out.outcomes;
}

/** A measurement's error as it was thrown (a worker sends it as data): a ServiceError stays one. */
function rethrown(t: ThrownError): Error {
  if (t.status !== undefined && t.code !== undefined) return new ServiceError(t.status, t.code, t.message ?? '');
  const e = new Error(t.message ?? '');
  if (t.name) e.name = t.name;
  return e;
}

const failedEntry = (tool: MeasureTool, e: unknown) => ({ tool, error: { code: e instanceof ServiceError ? e.code : 'measure_failed', message: cleanText((e as Error).message, 200) } });

/** Several cursor measurements in one call (at most 8), in order; a failing one is an error entry, not a failed call. */
export async function measureMany(ctx: ServiceCtx, traceId: string, list: MeasureArgs[]): Promise<{ trace_id: string; results: Array<Record<string, unknown>> }> {
  if (!list.length || list.length > 8) throw new ServiceError(400, 'invalid_request', 'tools: 1 to 8 measurements per call.');
  // each measurement has its own work budget for its tool (src/measure/measure.ts, MEASURE_LIMITS); with at most 8 per call
  // the call's worst case is 8 times the largest tool budget, spent in one measure worker. One read for all of them: every
  // measurement in the answer sees the same events (the 404 comes first, as before).
  const s = await getStored(ctx, traceId);
  const checked = list.map((m): { call: CheckedMeasure } | { failed: Record<string, unknown> } => {
    try {
      return { call: checkMeasure(s.sor, m) };
    } catch (e) {
      return { failed: failedEntry(m.tool, e) };
    }
  });
  const calls = checked.flatMap((c) => ('call' in c ? [c.call] : []));
  const outcomes = calls.length ? await measureCalls(ctx, s, calls) : [];
  let next = 0;
  const results = checked.map((c, i): Record<string, unknown> => {
    if (!('call' in c)) return c.failed;
    const o = outcomes[next++];
    return o.ok ? { trace_id: s.id, tool: list[i].tool, ...o.value } : failedEntry(list[i].tool, rethrown(o.error));
  });
  return { trace_id: s.id, results };
}

/** One cursor measurement on a trace. Read-only: nothing is stored. */
export async function measure(ctx: ServiceCtx, traceId: string, a: MeasureArgs): Promise<Record<string, unknown>> {
  const s = await getStored(ctx, traceId);
  const [o] = await measureCalls(ctx, s, [checkMeasure(s.sor, a)]);
  if (!o.ok) throw rethrown(o.error);
  return { trace_id: s.id, tool: a.tool, ...o.value };
}

// ───────────────────────────── hand-added events ─────────────────────────────

/**
 * Add an event at a cursor: measured from the samples (5-point loss, reflectance, dB/km before it) and stored. The
 * measurement runs first, on the entry this key read (in a measure worker when the service has the pool: the hard timeout
 * and the key's work budget, as for the cursor tools), then the events are read again, numbered and written in one step
 * (TraceRepo.mutate), so two adds at once get two different ids. When the trace changed in between (another file, or an
 * event added or labeled, which moves the measurement's neighbors), the write is skipped and the point measured again on
 * what is there now; after a third change the add is refused (409 trace_changed) and nothing is written.
 */
export async function addManualEvent(ctx: ServiceCtx, traceId: string, xM: number): Promise<{ stored: StoredTrace; event: TraceEvent; steps: unknown[]; warnings: string[] }> {
  checkTraceId(traceId);
  const neighborsOf = (v: StoredTrace) => v.trace.events.filter((e) => e.type !== 'front').map((e) => e.xM);
  for (let attempt = 0; attempt < 3; attempt++) {
    const s = await getStored(ctx, traceId);
    if (s.trace.scaleUnknown) throw new ServiceError(422, 'scale_unknown', `No event can be added to this trace. ${SCALE_UNKNOWN}`);
    const x = checkX(s.sor, xM, 'x_m');
    if ((s.added ?? []).length >= 100) throw new ServiceError(400, 'too_many_events', 'At most 100 hand-added events per trace.');
    const measured = neighborsOf(s);
    const [o] = await measureCalls(ctx, s, [{ tool: 'event', x_m: x }]);
    if (!o.ok) throw rethrown(o.error);
    const m = o.value as unknown as ManualEvent;
    const out = await ctx.repo.mutate(ctx.principal, traceId, (raw) => {
      const view = viewOf(raw);
      const now = neighborsOf(view);
      // the measurement is a function of the samples, the point and the neighbors: when they are the ones measured, it
      // is the one this entry would give
      if (raw.sha256 !== s.sha256 || now.length !== measured.length || now.some((v, i) => v !== measured[i])) return { write: null, result: null };
      const added = raw.added ?? [];
      if (added.length >= 100) throw new ServiceError(400, 'too_many_events', 'At most 100 hand-added events per trace.');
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
      const stored = viewOf({ ...raw, added: [...added, rec] });
      const event = stored.trace.events.find((e) => e.id === rec.id)!;
      const near = view.trace.events.find((e) => e.type !== 'front' && Math.abs(e.xM - x) < Math.max(2 * raw.sor.data.spacingM, 1));
      const warnings = cleanList([...(m.warnings ?? []), ...(near ? [`There is already an event (${near.id}) at about this distance; label it instead of adding another if it is the same one.`] : [])], 8, 300);
      return { write: { added: [...added, rec] }, result: { stored, event, steps: m.steps ?? [], warnings } };
    });
    if (out === null) {
      // gone (deleted or expired) since the read, or changed: a read tells which
      if (!(await ctx.repo.get(ctx.principal, traceId))) throw traceNotFound(ctx, traceId);
      continue;
    }
    return out;
  }
  throw new ServiceError(409, 'trace_changed', 'The trace changed while the event was being measured (another change was saved at the same time). Add the event again.');
}

/** Remove a hand-added event (and its label). Events from the file or the engine are not removed: label them "not real". */
export async function removeManualEvent(ctx: ServiceCtx, traceId: string, eventId: string): Promise<StoredTrace> {
  checkTraceId(traceId);
  const out = await ctx.repo.mutate(ctx.principal, traceId, (raw) => {
    const id = eventId.trim().toLowerCase();
    if (!/^man-\d{1,5}$/.test(id)) throw new ServiceError(400, 'invalid_request', 'Only events added by hand (man-1, man-2, ...) can be removed. Label a file or engine event "ghost" (not real) instead.');
    const added = raw.added ?? [];
    if (!added.some((r) => r.id === id)) throw new ServiceError(404, 'event_not_found', `No hand-added event ${id} on trace ${raw.id}.`);
    const keep = added.filter((r) => r.id !== id);
    const labels = { ...(raw.labels ?? {}) };
    delete labels[id];
    return { write: { added: keep, labels }, result: viewOf({ ...raw, added: keep, labels }) };
  });
  if (!out) throw traceNotFound(ctx, traceId);
  return out;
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
  /** true group index of the cable at this wavelength, from its spec sheet (for the span length) */
  group_index?: number;
  /** expected length past the launch cable, m: the grade then also answers continuity (no PASS when the trace does not show it) */
  expected_length_m?: number;
}

export interface GradeOutcome {
  stored: StoredTrace;
  /** null: no stretch of fiber to grade was found on the trace (NOT GRADED, the reason says why) */
  span: Span | null;
  grade: GradeResult;
  quality: { worst: string; findings: Finding[] };
}

/** Said beside a FAIL whose fiber the trace also does not show reaching its expected length: neither is hidden. */
function farEndSentence(expectedM: number, seen: string | null, basis: string): string {
  return `The far end is not confirmed: the trace does not show the fiber reaching its expected length (${fmtDist(expectedM)}${basis})${seen ? `; no light is seen past ${seen}${basis}` : ''}, and that is not proof of a break either.`;
}

/** Define the span and grade the fiber against a limit profile, with the shot-quality findings. */
export async function gradeTrace(ctx: ServiceCtx, traceId: string, a: GradeArgs = {}): Promise<GradeOutcome> {
  return gradeStored(await getStored(ctx, traceId), a);
}

/**
 * gradeTrace on an entry the caller already read (a labeled view, getStored or viewOf). A route that records the grade
 * grades the very entry it records against (its `rev`), so a change made by another request in between is never
 * graded under this request's length and recorded as if it were current.
 */
export async function gradeStored(s: StoredTrace, a: GradeArgs = {}): Promise<GradeOutcome> {
  const t = s.trace;
  const nm = a.wavelength_nm ?? t.meta.wavelengthNm;
  let profile;
  try {
    profile = resolveProfile(a.profile ?? DEFAULT_PROFILE_ID);
  } catch (e) {
    if (e instanceof ProfileError) throw new ServiceError(400, 'invalid_profile', cleanText(e.message, 400));
    throw e;
  }
  let span: Span | null = null;
  let noSpan = '';
  try {
    span = defineSpan(t, { launchEnd: a.launch_end, receiveStart: a.receive_start, receiveCableM: a.receive_cable_m, groupIndex: a.group_index !== undefined && a.group_index > 1 ? a.group_index : undefined, sor: s.sor });
  } catch (e) {
    if (e instanceof NoSpanError) noSpan = cleanText(e.message, 400);
    else if (e instanceof SpanError) throw new ServiceError(422, 'span_invalid', cleanText(e.message, 300));
    else throw e;
  }
  const opts: GradeOptions = {
    ...(a.connector_kind ? { connectorKind: a.connector_kind } : {}),
    ...(a.connector_kind_by_event ? { connectorKindByEvent: a.connector_kind_by_event } : {}),
    ...(a.reference_grade_cords !== undefined ? { referenceGradeCords: a.reference_grade_cords } : {}),
    ...(a.budget_counts ? { budgetCounts: a.budget_counts } : {}),
    orlDb: s.sor.eventSummary?.orlDb ?? null,
  };
  // (the trace does not show where the fiber ends: the event at the OTDR's end marker is not graded as a connector)
  const askedM = a.expected_length_m ?? s.expectedM;
  opts.endUnconfirmed = askedM !== undefined && Number.isFinite(askedM) ? continuityAt(t, launchOf(t) + askedM) === 'cannot_tell' : recordEndsLit(t);
  let g: GradeResult = span ? grade(t, span, profile, nm, opts) : {
    profile: { id: profile.id, name: profile.name }, wavelengthNm: nm, fiberMode: modeForWavelength(nm), connectorKind: a.connector_kind ?? (modeForWavelength(nm) === 'multimode' ? 'multimode' : 'upc'),
    pass: false, notGraded: true, summary: t.scaleUnknown ? 'NOT GRADED: the scale of this trace is not known.' : 'NOT GRADED: no stretch of fiber to grade was found on this trace.', reasons: [t.scaleUnknown ? SCALE_UNKNOWN : noSpan], notes: [], checks: [], events: [], budget: null,
  };
  // With an expected length (the caller's, else the one a person last gave for this trace) the grade also answers
  // continuity (src/trace/continuity.ts): a fiber the trace does not show reaching it is never a PASS. Cannot tell:
  // not graded, unless checks fail, which stay a FAIL and say the far end is not confirmed; a break: FAIL.
  const expectedM = askedM;
  if (expectedM !== undefined) {
    if (!(Number.isFinite(expectedM) && expectedM >= 1 && expectedM <= 400000)) throw new ServiceError(400, 'invalid_request', 'expected_length_m must be 1 to 400000 meters.');
    const launchM = launchOf(t);
    const c = continuityAt(t, launchM + expectedM);
    if (c) g = { ...g, continuity: c };
    const short = c === 'reaches' ? shortWithinRecords(t, launchM + expectedM, launchM) : null;
    const endAt = short ? `${fmtDist(short.endM - launchM)}${launchM > 0 ? ' past the end of the launch cable' : ''}` : '';
    const seen = reachesByLastLight(t, launchM + expectedM, launchM) ? `What looks like the last light is at ${endAt}, but it can also be the instrument recovering from a reflection: confirm it from the far end before you rely on it. That is ` : `The light ends at ${endAt}, `;
    if (short) g = { ...g, notes: [...g.notes, `${seen}${fmtDist(short.shortM)} short of the expected length (${fmtDist(expectedM)}): inside the ${fmtDist(short.allowedM)} allowed for records that are a little off.`] };
    const noEnd = noEndSentence(t, launchM + expectedM);
    if (c === 'cannot_tell' && !g.pass && !g.notGraded) {
      const end = lightEndOf(t);
      const seen = end ? fmtDist(seenToM(t, end) - launchM) : null;
      const basis = launchM > 0 ? ' past the end of the launch cable' : '';
      g = { ...g, reasons: [...g.reasons, noEnd ?? farEndSentence(expectedM, seen, basis)].slice(0, 8) };
    }
    // (a break fails the fiber however noisy its losses read, and with no stretch found to grade)
    if ((c !== 'reaches' && g.pass) || (c === 'break' && (!span || g.endUnclear || (g.notGraded && g.checks.some((k) => k.tooNoisy || k.onTail))))) {
      const end = lightEndOf(t);
      const seen = end ? fmtDist(seenToM(t, end) - launchM) : null;
      const basis = launchM > 0 ? ' past the end of the launch cable' : '';
      const why = c === 'cannot_tell'
        ? noEnd ?? `The trace does not show the fiber reaching its expected length (${fmtDist(expectedM)}${basis}): no light is seen past ${seen}${basis}, and that is not proof of a break either. The far end is not confirmed, so the fiber is not graded.${recordEndsLit(t) ? ' The record ends before the trace reaches the noise floor: shoot again with a longer range (1.5 to 2 times the fiber length).' : ''}`
        : `The fiber ends at ${seen}${basis}, short of its expected length (${fmtDist(expectedM)}${basis}): no continuity (break).`;
      g = c === 'cannot_tell'
        ? { ...g, pass: false, notGraded: true, summary: 'NOT GRADED: the far end is not confirmed on this trace.', reasons: [why, ...g.notes.filter((x) => x.startsWith(MARKED_END_NOTE))].slice(0, 8) }
        : { ...g, pass: false, notGraded: undefined, endUnclear: undefined, summary: 'FAIL: the fiber ends short of its expected length (break).', reasons: [why, ...g.reasons].slice(0, 8) };
    }
  } else if (recordEndsLit(t)) {
    // With no expected length, a record that ends before the trace reaches the noise floor shows no end of the fiber at
    // all (src/trace/analyze.ts): the span runs to the end of the record, which is not the fiber's far end. Cannot tell:
    // not graded, unless checks fail, which stay a FAIL and say the end is not seen.
    const end = lightEndOf(t);
    const launchM = launchOf(t);
    const at = end ? fmtDist(seenToM(t, end) - launchM) : null;
    const basis = launchM > 0 ? ' past the end of the launch cable' : '';
    const why = `The record ends${at ? ` at ${at}${basis}` : ''} before the trace reaches the noise floor: the end of the fiber is not seen on this trace. Shoot again with a longer range (1.5 to 2 times the fiber length).`;
    g = g.pass
      ? { ...g, continuity: 'cannot_tell', pass: false, notGraded: true, summary: 'NOT GRADED: the end of the fiber is not seen on this trace.', reasons: [why, ...g.notes.filter((x) => x.startsWith(MARKED_END_NOTE))].slice(0, 8) }
      : { ...g, continuity: 'cannot_tell', reasons: [...g.reasons, why].slice(0, 8) };
  } else if (g.pass && span?.end.source === 'far-end' && endNotShown(t)) {
    // With no expected length nothing says where the fiber should end, so the trace has to: an end that the rules for an
    // expected length would not accept (none found, doubted by the samples, or past the proof of light) carries no PASS. A fiber with a splitter is left as it is.
    const past = t.reflectionPastEndM, marker = markerPastEnd(t), le = lightEndOf(t);
    const why = past !== undefined ? `The trace shows a reflection at ${fmtDist(past - launchOf(t))}${launchOf(t) > 0 ? ' past the end of the launch cable' : ''}, past the place taken for the end of the fiber: light gets past it, so that place can be a connector and not the end. It is not graded. Enter the expected length first; if the fiber is still not graded, add the event by hand at the real end, then label it as the end.`
      : marker !== null && le ? `The OTDR marks the end at ${fmtDist(marker - launchOf(t))}${launchOf(t) > 0 ? ' past the end of the launch cable' : ''}, but this trace shows light only to ${fmtDist(seenToM(t, le) - launchOf(t))}: the fiber can go on past the place graded up to, or be broken there. It is not graded. Enter the expected length.`
      : 'The trace does not show where the fiber ends, so what is graded may not be the whole fiber: it is not graded. Enter the expected length, and shoot again with a longer range or more averaging if the end is still not shown.';
    g = { ...g, continuity: 'cannot_tell', pass: false, notGraded: true, summary: 'NOT GRADED: the trace does not show where the fiber ends.', reasons: [why] };
  }
  const findings = shotQuality(t, s.sor, { ...(span ? { span } : {}), ...(a.group_index !== undefined ? { cableGroupIndex: a.group_index } : {}) });
  return { stored: s, span, grade: g, quality: { worst: worstSeverity(findings), findings } };
}

export async function traceQuality(ctx: ServiceCtx, traceId: string, a: { expected_length_m?: number; other_wavelengths_nm?: number[] } = {}): Promise<{ stored: StoredTrace; worst: string; findings: Finding[] }> {
  return qualityOf(await getStored(ctx, traceId), a);
}

/** traceQuality on an entry the caller already read. */
export function qualityOf(s: StoredTrace, a: { expected_length_m?: number; other_wavelengths_nm?: number[] } = {}): { stored: StoredTrace; worst: string; findings: Finding[] } {
  const findings = shotQuality(s.trace, s.sor, {
    ...(a.expected_length_m !== undefined ? { expectedLengthM: a.expected_length_m } : {}),
    ...(a.other_wavelengths_nm?.length ? { otherWavelengthsNm: a.other_wavelengths_nm } : {}),
  });
  return { stored: s, worst: worstSeverity(findings), findings };
}

export { listProfiles };

// ───────────────────────────── several traces (src/multi) ─────────────────────────────

export type CompareKind = 'bidirectional' | 'wavelengths' | 'baseline';

/**
 * Compare two traces of the same fiber: from both ends (a = shot from the A end, b = from the B end),
 * at two wavelengths (either order), or against a baseline (a = baseline, b = today's shot).
 */
export async function compareTraces(ctx: ServiceCtx, kind: CompareKind, aId: string, bId: string): Promise<Record<string, unknown>> {
  if (aId === bId) throw new ServiceError(400, 'invalid_request', 'Pick two different traces.');
  const A = await getStored(ctx, aId);
  const B = await getStored(ctx, bId);
  if (A.trace.scaleUnknown || B.trace.scaleUnknown) throw new ServiceError(422, 'scale_unknown', `Trace ${A.trace.scaleUnknown ? A.id : B.id} cannot be compared. ${SCALE_UNKNOWN}`);
  const out: Record<string, unknown> = { kind, a: A.id, b: B.id };
  if (kind === 'bidirectional') {
    const r = bidirectional(A.trace, B.trace, { sor: { ab: A.sor, ba: B.sor } });
    // Two shots of one fiber measure about the same length from each end. When they do not, the pairing of events
    // (and every distance from the other end) is nonsense: say so instead of printing it.
    if (r.length.agree === false && r.length.differenceM !== null) {
      throw new ServiceError(422, 'not_same_fiber', `These traces are not the same fiber: their lengths differ by ${fmtDist(Math.abs(r.length.differenceM), true)}. Pick the shot taken from the other end of this fiber. If one shot has no launch cable detected, set or label the launch cable end on that trace, then compare again.`);
    }
    out.result = r;
  } else if (kind === 'wavelengths') {
    const [s, l] = A.trace.meta.wavelengthNm <= B.trace.meta.wavelengthNm ? [A, B] : [B, A];
    if (s.trace.meta.wavelengthNm === l.trace.meta.wavelengthNm) throw new ServiceError(400, 'invalid_request', `Both traces are at ${s.trace.meta.wavelengthNm} nm; the bend check needs two wavelengths of the same fiber.`);
    out.short = s.id;
    out.long = l.id;
    out.result = bendCheck(s.trace, l.trace, { sor: { short: s.sor, long: l.sor } });
  } else if (kind === 'baseline') {
    const r = compareBaseline(A.trace, B.trace, { sor: { baseline: A.sor, current: B.sor } });
    out.result = r;
  } else {
    throw new ServiceError(400, 'invalid_request', 'kind must be bidirectional, wavelengths or baseline.');
  }
  return out;
}

export interface CableArgs {
  trace_ids: string[];
  expected_length_m?: number;
  profile?: string | Record<string, unknown>;
}

/** One fiber's grade in the cable batch. `notGraded`: no check could be graded, so `pass` is false but it is not a failure. */
export interface CableGrade { pass: boolean; notGraded?: true; continuity?: 'reaches' | 'break' | 'cannot_tell'; summary: string; reasons: string[]; /** the expected length this fiber was graded at (m), or null */ expected_length_m?: number | null }

/**
 * A fiber's reasons for the cable PDF and CSV. A FAIL whose far end is not confirmed starts with those words, so the PDF's
 * one reason line says it beside the FAIL; the full sentence stays among the reasons (the CSV has them all).
 */
function fileReasons(g: CableGrade): string[] {
  if (g.pass || g.notGraded || g.continuity !== 'cannot_tell') return g.reasons;
  return ['Far end not confirmed', ...g.reasons];
}

/** The cable batch's pass / fail for one fiber: true, false, or null for an error or a fiber with nothing graded. */
export function cablePass(g: CableGrade | { error: string } | undefined): boolean | null {
  return g && 'pass' in g && !g.notGraded ? g.pass : null;
}

/**
 * The cable batch's own refusals, in the order cable() always gave them: the count of distinct ids (2 to 432), then the
 * profile. Returns the distinct ids in order. A route checks these (and that every id is the caller's) before it changes
 * anything, so a refused batch leaves every trace as it was.
 */
export function checkCableArgs(a: Pick<CableArgs, 'trace_ids' | 'profile'>): string[] {
  const ids = [...new Set(a.trace_ids)];
  if (ids.length < 2) throw new ServiceError(400, 'invalid_request', 'Give at least two trace ids of the same cable.');
  if (ids.length > 432) throw new ServiceError(400, 'invalid_request', 'At most 432 traces at once.');
  try {
    resolveProfile(a.profile ?? DEFAULT_PROFILE_ID);
  } catch (e) {
    if (e instanceof ProfileError) throw new ServiceError(400, 'invalid_profile', cleanText(e.message, 400));
    throw e;
  }
  return ids;
}

/**
 * The grade's refusals that do not depend on the expected length, checked on the entry as read: the profile (400
 * invalid_profile) and the span (422 span_invalid), with the words gradeStored gives them. The grade route runs it before it
 * keeps a new length, so a refused grade leaves the trace as it was.
 */
export function checkGradeArgs(s: StoredTrace, a: GradeArgs): void {
  try {
    resolveProfile(a.profile ?? DEFAULT_PROFILE_ID);
  } catch (e) {
    if (e instanceof ProfileError) throw new ServiceError(400, 'invalid_profile', cleanText(e.message, 400));
    throw e;
  }
  try {
    defineSpan(s.trace, { launchEnd: a.launch_end, receiveStart: a.receive_start, receiveCableM: a.receive_cable_m, groupIndex: a.group_index !== undefined && a.group_index > 1 ? a.group_index : undefined, sor: s.sor });
  } catch (e) {
    if (e instanceof NoSpanError) return;
    if (e instanceof SpanError) throw new ServiceError(422, 'span_invalid', cleanText(e.message, 300));
    throw e;
  }
}

/**
 * What the cable batch's work reads of one fiber's entry (a labeled view): its id, its analysis and parsed file, and its kept
 * expected length. Plain data, so it can cross to a worker thread (deps.cableJob); the file's bytes, the owner and the
 * entry's version stay on the main thread.
 */
export type CableEntry = Pick<StoredTrace, 'id' | 'sha256' | 'fileName' | 'trace' | 'sor' | 'expectedM'>;

/** The batch's own arguments for the work: the batch's expected length, when it gives one, and the profile. */
export type CableWorkArgs = Pick<CableArgs, 'expected_length_m' | 'profile'>;

/** What the batch's work gives back: the summary, a grade per fiber, and the range sentence of the fibers that need one. */
export interface CableComputed {
  summary: ReturnType<typeof cableSummary>;
  grades: Record<string, CableGrade | { error: string }>;
  rangeWords: Record<string, string>;
}

export function cableEntryOf(s: StoredTrace): CableEntry {
  return { id: s.id, sha256: s.sha256, fileName: s.fileName, trace: s.trace, sor: s.sor, ...(s.expectedM !== undefined ? { expectedM: s.expectedM } : {}) };
}

/**
 * Many fibers of one cable: a row per fiber (graded against the profile), clusters where several fibers break or lose
 * light at the same place, and outliers. `read` holds entries the caller already read (labeled views, by id), such as the
 * ones its own expected length change returned: those are graded as read, the others are read here. Every fiber is graded
 * on the one entry the batch holds for it, so the grade it records rests on that entry's `rev`.
 * The work (cableWork: the summary and every fiber's grade and shot quality) runs in an analysis worker when the service
 * has one (deps.cableJob: a hard timeout, the per-key cap), so a large batch cannot hold the event loop; in process
 * otherwise (the test doubles). Both give the same bytes.
 */
export async function cable(ctx: ServiceCtx, a: CableArgs, read: ReadonlyMap<string, StoredTrace> = new Map()): Promise<CableComputed & { stored: StoredTrace[] }> {
  const ids = checkCableArgs(a);
  // One at a time, in order, as before: the first id that is not there stops the batch before the rest are read.
  const stored: StoredTrace[] = [];
  for (const id of ids) stored.push(read.get(id) ?? (await getStored(ctx, id)));
  const args: CableWorkArgs = { ...(a.expected_length_m !== undefined ? { expected_length_m: a.expected_length_m } : {}), ...(a.profile !== undefined ? { profile: a.profile } : {}) };
  const out = ctx.deps.cableJob ? await ctx.deps.cableJob(stored.map(cableEntryOf), args, { owner: ctx.principal.ownerKey, units: currentUnits() }) : await cableWork(stored.map(cableEntryOf), args);
  return { ...out, stored };
}

/**
 * The cable batch's work on entries already read and checked (cable): no store, no owner, no request. The same code runs
 * in an analysis worker (analyze-worker.ts) and in process. It reads only what CableEntry carries.
 */
export async function cableWork(stored: readonly CableEntry[], a: CableWorkArgs): Promise<CableComputed> {
  const summary = cableSummary(stored.map((s) => s.trace), a.expected_length_m !== undefined ? { expectedLengthM: a.expected_length_m } : {});
  const grades: Record<string, CableGrade | { error: string }> = {};
  /** by trace id: why each of its checks failed, all of them (the reasons below are the first few) */
  const failed = new Map<string, string[]>();
  for (const s of stored) {
    try {
      // Each fiber at the batch's length when it gives one, else at the one a person last gave for that fiber. A fiber shot at
      // another IOR setting shows other distances, so the batch's length is graded on that fiber's own scale (its row's expected end
      // less its launch cable end): the length /v1/ask is given for it, and the one the grade records.
      const row = summary.rows.find((q) => q.traceId === s.id);
      const atM = a.expected_length_m === undefined ? undefined : row?.expectedEndM !== undefined ? Math.round((row.expectedEndM - launchOf(s.trace)) * 1000) / 1000 : a.expected_length_m;
      // (gradeStored and endRange read only the entry's id, trace, sor and expectedM, which CableEntry carries)
      const g = await gradeStored(s as StoredTrace, { profile: a.profile, ...(atM !== undefined ? { expected_length_m: atM } : {}) });
      grades[s.id] = { pass: g.grade.pass, ...(g.grade.notGraded ? { notGraded: true as const } : {}), ...(g.grade.continuity ? { continuity: g.grade.continuity } : {}), summary: g.grade.summary, reasons: g.grade.reasons.slice(0, 5), expected_length_m: atM ?? s.expectedM ?? null };
      failed.set(s.id, g.grade.checks.filter((c) => c.pass === false).map((c) => c.why));
    } catch (e) {
      grades[s.id] = { error: cleanText((e as Error).message, 200) };
    }
  }
  // The range sentence of a fiber that is short or cannot be told, by trace id: the report lines it up on its own, so it is never cut off a long reason.
  const rangeWords: Record<string, string> = {};
  // A fiber that ends short of the rest has no continuity, whatever its events grade as.
  for (const r of summary.rows) {
    if (r.status !== 'short') continue;
    // the stretch the break can be in, as the finding states it (absent when it is the plain +/-)
    const s = stored.find((x) => x.id === r.traceId);
    const range = s ? endRange(s as StoredTrace, r.expectedEndM ?? null) : null;
    if (range) { r.rangeFromM = range.fromM; r.rangeToM = range.toM; rangeWords[r.traceId] = range.words; }
    const g = grades[r.traceId];
    // Fiber lengths and the expected length are past the launch cable; the OTDR's own reading is labeled.
    const launched = r.startM > 0.5 && r.endM !== null;
    const ends = r.lengthM !== null ? fmtDist(r.lengthM, true) : fmtDist(r.endM, true);
    const why = `Ends at ${ends}${launched ? ` past the end of the launch cable (the OTDR reads ${fmtDist(r.endM, true)})` : ''}, short of the other fibers${summary.expected.lengthM ? ` (about ${fmtDist(summary.expected.lengthM, true)}${launched ? ' past the end of the launch cable' : ''})` : ''}: no continuity to the far end.`;
    grades[r.traceId] = { pass: false, summary: 'FAIL: the fiber ends short (break).', reasons: [why, ...(range ? [range.words] : []), ...(g && 'reasons' in g ? g.reasons : [])].slice(0, 5), ...(g && 'pass' in g ? { expected_length_m: g.expected_length_m } : {}) };
  }
  // Cannot tell (src/trace/continuity.ts, flagged by cableSummary): the light is seen short of the far end at
  // an end that is not proof of a break. Not graded: never a PASS, never counted as failing.
  for (const r of summary.rows) {
    if (!r.flags.includes('far-end-not-confirmed')) continue;
    const g = grades[r.traceId];
    // The far side of the stretch the end can be in, as /v1/ask says it for the same fiber (never a break's near side).
    const s = stored.find((x) => x.id === r.traceId);
    const range = s && r.expectedEndM !== undefined ? endRange(s as StoredTrace, r.expectedEndM, true) : null;
    if (range) { r.rangeFromM = range.fromM; r.rangeToM = range.toM; if (range.words) rangeWords[r.traceId] = range.words; }
    const far = range?.words ? [range.words] : [];
    // (the row's length is the OTDR's own mark there: said as one, with how far the trace shows light)
    const le = s ? lightEndOf(s.trace) : null, lit = s && le ? markedPastLightM(s.trace, le) : null;
    if (lit !== null) r.lightToM = lit - r.startM;
    const markedWhy = lit === null || r.lengthM === null ? null : `The OTDR marks the end at ${fmtDist(r.lengthM, true)}, but this trace shows light only to ${fmtDist(lit - r.startM, true)}${r.startM > 0.5 ? ' (both past the end of the launch cable)' : ''}: the far end is not confirmed, and it is not a break either. Shoot it from the far end or with a wider pulse.`;
    const why = (s && r.expectedEndM !== undefined ? noEndSentence(s.trace, r.expectedEndM) : null) ?? markedWhy ?? 'The trace does not show this fiber reaching the far end of the cable, and it is not a break either (the light fades into the noise, or the OTDR\'s end is not seen on the trace): the far end is not confirmed. Shoot it from the far end or with a wider pulse.';
    // A fiber whose checks fail stays a FAIL (never hidden as not graded), with the far end said beside it; one with
    // nothing failing is not graded ("all checks pass" does not stand, since the far end is not confirmed).
    if (g && 'pass' in g && !g.pass && !g.notGraded) grades[r.traceId] = { ...g, continuity: 'cannot_tell', reasons: (g.reasons.some((x) => /^The far end is not confirmed/.test(x)) ? [...g.reasons, ...far] : [...g.reasons, why, ...far]).slice(0, 6) };
    else grades[r.traceId] = { pass: false, notGraded: true, continuity: 'cannot_tell', summary: 'NOT GRADED: the far end is not confirmed on this trace.', reasons: [why, ...far], ...(g && 'pass' in g ? { expected_length_m: g.expected_length_m } : {}) };
  }
  // (nothing said about such a fiber rests on its trace: not "shoot with a longer range" either)
  for (const s of stored) if (s.trace.scaleUnknown) {
    const g = grades[s.id];
    grades[s.id] = { pass: false, notGraded: true, continuity: 'cannot_tell', summary: 'NOT GRADED: the scale of this trace is not known.', reasons: [SCALE_UNKNOWN_ROW], ...(g && 'pass' in g ? { expected_length_m: g.expected_length_m } : {}) };
    delete rangeWords[s.id];
  }
  // (a fiber with more failing places than its reasons name says so, last: the list, the CSV and the PDF show them as they stand here)
  for (const [id, whys] of failed) {
    const g = grades[id];
    if (!g || !('reasons' in g) || g.pass || g.notGraded) continue;
    const left = whys.filter((w) => !g.reasons.includes(w)).length;
    if (left) grades[id] = { ...g, reasons: [...g.reasons, moreReasons(left)] };
  }
  return { summary, grades, rangeWords };
}

// ───────────────────────────── reports and exports (src/report) ─────────────────────────────

export type FiberFormat = 'pdf' | 'csv' | 'sor';

export interface ReportArgs {
  profile?: string | Record<string, unknown>;
  launch_end?: string | number;
  receive_start?: string | number;
  receive_cable_m?: number;
  connector_kind?: ConnectorKind;
  /** Expected fiber length past the launch cable (m), as for /v1/ask: a fiber that ends short of it is a break (FAIL, no continuity). */
  expected_length_m?: number;
  job?: ReportJob;
  bom?: boolean;
}

export interface FileOut {
  bytes: Uint8Array;
  contentType: string;
  fileName: string;
  /** A fiber file: the expected length it used (the query's, else the kept one), or null for none. */
  expectedLengthM?: number | null;
}

/** The zero point set on the OTDR (a user offset in the file), m past its port, by the rule the analysis reads it with; 0: none. */
function zeroPoint(sor: SorFile): number {
  const n = sor.fixed.groupIndex, m = timeToM(sor.general.userOffset, n >= 1.3 && n <= 1.7 ? n : 1.4682);
  return m > 1 ? m : 0;
}

function reportEvents(t: AnalyzedTrace, g: GradeResult | null): ReportEvent[] {
  const byId = new Map((g?.events ?? []).map((e) => [e.eventId, e]));
  return t.events
    .filter((e) => e.type !== 'front')
    .map((e) => {
      const eg = byId.get(e.id);
      const checks = eg?.checks.map((c) => ({ name: c.name, value: c.value, limit: c.limit, unit: c.unit, pass: c.pass })) ?? undefined;
      return {
        id: e.id, xM: e.xM, type: e.type, role: e.role ?? null, lossDb: e.lossDb, reflDb: e.reflDb, attBeforeDbPerKm: e.attBeforeDbPerKm,
        source: e.source, flags: e.flags,
        ...(checks ? { checks } : {}),
      };
    });
}

/** A fiber report (PDF), the event table (CSV) or the .sor with the labeled and hand-added events. */
export async function fiberFile(ctx: ServiceCtx, traceId: string, format: FiberFormat, a: ReportArgs = {}): Promise<FileOut> {
  const s = await getStored(ctx, traceId);
  const t = s.trace;
  const m = t.meta;
  const nameParts = [m.cableId, m.fiberId, `${m.wavelengthNm}nm`];
  if (format === 'sor') {
    // (the analysis's marker at the end of a record that ends lit is not an event on the fiber: it is not written back)
    const events = t.events.filter((e) => e.type !== 'front' && e.role !== 'ghost' && !(e.source === 'engine' && e.flags.includes('end-of-record'))).map((e) => ({ ...e, role: e.role ?? null }));
    let bytes: Uint8Array;
    try {
      bytes = sorWithEvents(s.sor, events);
    } catch (e) {
      throw new ServiceError(422, 'export_failed', `This trace cannot be written back as a .sor file: ${cleanText((e as Error).message, 200)}`);
    }
    return { bytes, contentType: CONTENT_TYPES.sor, fileName: safeDownloadName([...nameParts, 'labeled'], 'sor', 'trace') };
  }
  // The query's length, else the one a person last gave for this trace: the file says what the page and the list say.
  const expectedM = a.expected_length_m ?? s.expectedM;
  let g: GradeOutcome | null = null;
  try {
    // The grade and the finding rest on the read above, so the file says one version of the trace.
    g = await gradeStored(s, { profile: a.profile, launch_end: a.launch_end, receive_start: a.receive_start, receive_cable_m: a.receive_cable_m, connector_kind: a.connector_kind, ...(expectedM !== undefined ? { expected_length_m: expectedM } : {}) });
  } catch (e) {
    if (!(e instanceof ServiceError) || e.code === 'invalid_profile') throw e;
  }
  // With an expected length the file reflects the same deterministic finding and grade as /v1/ask: a fiber
  // that ends short of it is a break, and the verdict is FAIL (no continuity) whatever its events grade as.
  let noFaultNote: string | null = null;
  let brk: { eventId: string; xM: number; summary: string; pastLaunchM: number; range: { fromM: number; toM: number } | null } | null = null;
  // Cannot tell (src/trace/continuity.ts): the same stretch /v1/ask carries in range_from_m and range_to_m, and its far side in words.
  let unsure: { eventId: string; range: { fromM: number; toM: number }; words: string } | null = null;
  if (expectedM !== undefined) {
    let f: Awaited<ReturnType<typeof findFault>> | null = null;
    try {
      f = await findFault(ctx, { traceId, expectedLengthM: expectedM, stored: s });
    } catch (e) {
      // No events and no end: nothing to check the expected length against. Export anyway, with a plain note.
      if (!(e instanceof ServiceError) || e.code !== 'no_fault') throw e;
      noFaultNote = 'No end of the light was found, so the expected length could not be checked.';
    }
    if (f?.outcome === 'no_event') noFaultNote = noEventText(t, f.continuity === 'reaches' ? f.expectedLengthM : null);
    const stretch = f && f.outcome !== 'no_event' && f.continuity === 'cannot_tell' ? pointRange(f.point) : null;
    if (f && stretch) unsure = { eventId: f.fault.event.id, range: stretch, words: farRangeWords(f.point) };
    if (f && f.outcome === 'break' && f.grade && !f.grade.pass) brk = { eventId: f.fault.event.id, xM: f.fault.event.xM, summary: f.grade.summary, pastLaunchM: f.point.pastLaunchM, range: pointRange(f.point) };
  }
  const events = reportEvents(t, g?.grade ?? null);
  if (brk) {
    // The break shows in the event table (and the CSV result column) as a failed length check on the end event.
    const row = events.find((e) => e.id === brk.eventId);
    const check = { name: 'length past launch', value: brk.pastLaunchM, limit: expectedM ?? null, unit: 'm', pass: false };
    if (row) {
      row.checks = [...(row.checks ?? []), check];
      row.pass = false;
      // the stretch the break can be in, appended in the CSV (range_from_*, range_to_*); plus_minus stays the shot's own
      if (brk.range) { row.rangeFromM = brk.range.fromM; row.rangeToM = brk.range.toM; }
    }
  }
  if (!brk && expectedM !== undefined && g?.grade.continuity === 'cannot_tell') {
    // The far end not confirmed shows in the event table (and the CSV checks column) on the last end event: not graded,
    // so it neither fails the row nor passes it; the verdict and the notes say the sentence.
    const end = [...events].reverse().find((e) => e.type === 'end');
    if (end) end.checks = [...(end.checks ?? []), { name: 'far end not confirmed', value: end.xM - launchOf(t), limit: expectedM, unit: 'm', pass: null }];
    // the stretch the end can be in is on the row of the end the answer names (else the last end row), as for a break
    const named = unsure ? events.find((e) => e.id === unsure!.eventId && e.type === 'end') ?? end : undefined;
    if (unsure && named) { named.rangeFromM = unsure.range.fromM; named.rangeToM = unsure.range.toM; }
  }
  const base = fiberInputFromTrace(t, s.sor);
  const input: FiberReportInput = {
    ...base,
    job: { ...(a.job ?? {}), ...(g ? { profileName: g.grade.profile.name } : {}) },
    events,
    launchM: launchOf(t),
    ...(zeroPoint(s.sor) ? { zeroPointM: zeroPoint(s.sor) } : {}),
    ...(g?.span ? { span: { startM: g.span.start.xM, endM: g.span.end.xM, lengthM: g.span.lengthM, lossDb: g.span.loss.levelDb ?? g.span.loss.sumDb } } : {}),
    ...(brk ? { verdict: { pass: false, reasons: [brk.summary, ...(g?.grade.reasons ?? [])] }, fault: { eventId: brk.eventId, xM: brk.xM } } : g && !g.grade.notGraded ? { verdict: { pass: g.grade.pass, reasons: g.grade.reasons } } : g ? { notGraded: cleanText(g.grade.reasons[0] ?? g.grade.summary, 700) } : {}),
    notes: cleanList([...(noFaultNote ? [noFaultNote] : []), ...(unsure && unsure.words ? [unsure.words] : []),
      // a FAIL whose far end is not confirmed says both, in the notes as well as the verdict's reasons
      ...(g && !g.grade.notGraded && !g.grade.pass && g.grade.continuity === 'cannot_tell' ? g.grade.reasons.filter((x) => /^The far end is not confirmed/.test(x)) : []), ...(g ? g.grade.notes.filter((x) => /^The light ends at |^What looks like the last light is at |^The fiber is taken to end at /.test(x)) : []), ...(t.labels?.length ? [labelLine(t)] : []), ...(g ? g.quality.findings.filter((f) => f.severity !== 'info').map((f) => f.message) : [])], 12, 400),
  };
  if (format === 'csv') return { bytes: eventsCsv(input, { bom: !!a.bom }), contentType: CONTENT_TYPES.csv, fileName: safeDownloadName([...nameParts, 'events'], 'csv', 'events'), expectedLengthM: expectedM ?? null };
  return { bytes: fiberReportPdf(input), contentType: CONTENT_TYPES.pdf, fileName: safeDownloadName([...nameParts, 'report'], 'pdf', 'report'), expectedLengthM: expectedM ?? null };
}

function labelLine(t: AnalyzedTrace): string {
  return `Marked by hand: ${(t.labels ?? []).map((l) => `${l.eventId} as ${l.role}`).join(', ')}.`;
}

/** A cable report (PDF) or its summary table (CSV). */
export async function cableFile(ctx: ServiceCtx, a: CableArgs & { format: 'pdf' | 'csv'; job?: ReportJob; bom?: boolean }): Promise<FileOut> {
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
        ...(s && zeroPoint(s.sor) ? { zeroPointM: zeroPoint(s.sor) } : {}),
        ...(r.startM > 0.5 ? {} : { lengthFromOtdrZero: true }),
        lossDb: r.totalLossDb,
        events: r.eventCount,
        worst: r.worstEvent ? { id: r.worstEvent.eventId, xM: r.worstEvent.xM, lossDb: r.worstEvent.lossDb, what: r.worstEvent.type } : null,
        faultM: r.status === 'short' ? r.endM : null,
        ...(r.rangeFromM !== undefined ? { rangeFromM: r.rangeFromM, rangeToM: r.rangeToM } : {}),
        ...(c.rangeWords[r.traceId] ? { rangeWords: c.rangeWords[r.traceId] } : {}),
        pass: cablePass(g),
        reasons: g && 'reasons' in g ? fileReasons(g) : g && 'error' in g ? [g.error] : [],
      };
    }),
    clusters: c.summary.clusters.map((k) => ({ distanceM: k.fiberM, fibers: k.fibers.map((f) => f.fiberId), note: k.note })),
    notes: cleanList(c.summary.warnings, 10, 300),
  };
  const parts = [input.cable.id, 'cable'];
  if (a.format === 'csv') return { bytes: cableCsv(input, { bom: !!a.bom }), contentType: CONTENT_TYPES.csv, fileName: safeDownloadName(parts, 'csv', 'cable') };
  return { bytes: cableReportPdf(input), contentType: CONTENT_TYPES.pdf, fileName: safeDownloadName(parts, 'pdf', 'cable') };
}
