/**
 * Service layer shared by the tools (MCP + agent), the REST API, the CLI and the eval.
 * Deterministic: parsing, event picking and all distance math happen here (via the SOR and trace
 * modules). Nothing in this file calls a model.
 */
import type { AnalyzedTrace, EventRole, FaultPick, TraceEvent } from '../contract.js';
import { createHash } from 'node:crypto';
import type { Analysis, AnalyzeFn, PutOptions, StoredTrace } from '../store.js';
import { isTraceId } from '../store.js';
import { cleanFileName, cleanList, cleanText } from './sanitize.js';
import type { AuditEvent, Deps, ServiceCtx } from './types.js';
import { fmtDist, reunitText, withUnits } from '../units.js';
import { applyLabels, EVENT_ID_RE, EVENT_ROLES, isRole, ROLE_LABEL, validateLabels, type Labels } from '../trace/labels.js';
import { isReflective } from '../trace/reflection.js';
import { atEndOfRecord, endAllowance, hiddenShortfall, lightEndOf, noEndShortfall, proofShortfall, reachesByLastLight, seenToM, unresolvedShortfall } from '../trace/continuity.js';

export class ServiceError extends Error {
  readonly status: number;
  readonly code: string;
  /**
   * What the service log records about this error beside its code (src/http/app.ts, the error handler), never sent to
   * the client: fixed field names with values of a fixed shape (an error's name or code), never a message or file text.
   */
  logFields?: Record<string, string>;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ServiceError';
    this.status = status;
    this.code = code;
  }
}

const C_M_PER_NS = 0.299792458;

// ───────────────────────────── traces ─────────────────────────────

/** The store's analyze function: parse + analyze, with parser failures mapped to a clean 422. */
export function makeAnalyzer(deps: Pick<Deps, 'parseSor' | 'analyzeTrace'>): AnalyzeFn {
  return (bytes, info) => {
    let sor;
    try {
      sor = deps.parseSor(bytes);
    } catch (err) {
      throw new ServiceError(422, 'unreadable_sor', 'This file could not be read as an OTDR trace file (.sor): ' + cleanText((err as Error)?.message ?? err, 160));
    }
    let trace: AnalyzedTrace;
    try {
      // The words stored with a trace are written in meters; reunitText re-writes them in the reader's unit.
      trace = withUnits('m', () => deps.analyzeTrace(sor, { fileName: info.fileName, sha256: info.sha256, launchM: info.launchM, keepResult: false }));
    } catch (err) {
      throw new ServiceError(422, 'analysis_failed', 'The trace was read but could not be analyzed: ' + cleanText((err as Error)?.message ?? err, 160));
    }
    return { trace, sor };
  };
}

export function looksLikeSor(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 16) return false;
  // v2 files start with the "Map" block name; v1 files start with the map revision and block count.
  const head = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  if (head === 'Map\0') return true;
  const rev = bytes[0] | (bytes[1] << 8);
  return rev >= 100 && rev <= 299;
}

/** What a replace of the same file kept from the earlier entry, and what it could not (ids and roles only, no file text). */
export interface CarriedReport {
  labels_kept: Array<{ event_id: string; role: EventRole }>;
  labels_dropped: Array<{ event_id: string; role: EventRole; reason: string }>;
  /** Hand-added events (man-N) kept. They are measured from the samples, and the same bytes have the same samples, so none is dropped. */
  events_kept: string[];
}

/**
 * Which of the earlier entry's labels and hand-added events the new analysis of the same bytes can hold. A label is
 * kept only when all of this holds:
 *  - its event is on the new analysis, at the position it had (within two sample spacings): an id that now names a
 *    different place is not the same event, whatever the id says;
 *  - a launch label matches the launch length given with the replace (within a pulse width), when one is given;
 *  - it is valid with the labels already kept (validateLabels, the same rules as setting one by hand, which include
 *    "the fault and the far end are past the end of the launch cable" for the new analysis's launch).
 * The launch label is decided first, then the far end, then the fault, so those checks see the launch the answer will
 * use. Nothing is set here: this only decides what of a person's earlier work still applies.
 */
export function carryOver(prev: StoredTrace, analysis: Analysis, given: { launchM?: number } = {}): { labels: Labels; added: NonNullable<StoredTrace['added']>; report: CarriedReport } {
  const added = prev.added ?? [];
  const merged = withManual({ ...prev, trace: analysis.trace, added });
  const was = new Map(allEvents(withManual(prev)).map((e) => [e.id, e.xM]));
  const now = new Map(allEvents(merged).map((e) => [e.id, e.xM]));
  const tol = Math.max(2 * (analysis.trace.meta?.spacingM || 0), 1);
  const launchTol = Math.max(tol, resolutionM(analysis.trace) ?? 0);
  const rank = (r: EventRole) => (r === 'launch' ? 1 : r === 'end' ? 2 : r === 'fault' ? 3 : 0);
  const entries = Object.entries(prev.labels ?? {}).sort((x, y) => rank(x[1]) - rank(y[1]));
  const kept: Labels = {};
  const report: CarriedReport = { labels_kept: [], labels_dropped: [], events_kept: added.map((r) => r.id) };
  const drop = (id: string, role: EventRole, reason: string) => report.labels_dropped.push({ event_id: id, role, reason });
  for (const [id, role] of entries) {
    const x0 = was.get(id);
    const x1 = now.get(id);
    if (x0 !== undefined && x1 !== undefined && Math.abs(x1 - x0) > tol) {
      drop(id, role, `${id} is at a different place on the new analysis than it was, so it may not be the same event.`);
      continue;
    }
    if (role === 'launch' && given.launchM !== undefined && x1 !== undefined && Math.abs(x1 - given.launchM) > launchTol) {
      drop(id, role, `${id} is labeled as the end of the launch cable, but the launch length given does not match it.`);
      continue;
    }
    const problems = validateLabels(merged, { ...kept, [id]: role });
    if (problems.length) drop(id, role, problems.join(' '));
    else {
      kept[id] = role;
      report.labels_kept.push({ event_id: id, role });
    }
  }
  return { labels: kept, added, report };
}

function droppedText(r: CarriedReport): string {
  return r.labels_dropped.map((d) => `${d.event_id} (${ROLE_LABEL[d.role] ?? d.role}): ${d.reason}`).join(' ');
}

/** The audit fields for a replace that carried or dropped something: counts and ids, never the reason text. */
export function carriedAudit(r: CarriedReport, launchM: number | undefined): Pick<AuditEvent, 'launch_m' | 'labels_kept' | 'events_kept' | 'labels_dropped'> {
  return {
    ...(launchM !== undefined ? { launch_m: launchM } : {}),
    labels_kept: r.labels_kept.length,
    events_kept: r.events_kept,
    labels_dropped: r.labels_dropped.map((d) => ({ event_id: d.event_id, role: d.role })),
  };
}

export interface AnalyzeOptions {
  launchM?: number;
  /**
   * Storing the same file again with another launch length replaces its analysis. The labels and hand-added events
   * that are still valid always come along. When some cannot, the replace is refused (409 labels_would_be_lost, nothing
   * changed) unless the caller passes this, which only a person's own upload route should: the dropped ones are then
   * returned in `carried` and written into the returned trace's warnings. The MCP tools and /v1/ask never pass it.
   */
  allowLabelLoss?: boolean;
}

export async function analyzeBytes(ctx: ServiceCtx, bytes: Uint8Array, fileName: string, opts: AnalyzeOptions = {}): Promise<{ stored: StoredTrace; fault: FaultPick | null; reused: boolean; carried?: CarriedReport }> {
  if (bytes.byteLength === 0) throw new ServiceError(400, 'empty_file', 'The upload is empty.');
  if (bytes.byteLength > ctx.config.maxUploadBytes) throw new ServiceError(413, 'payload_too_large', `The file is over the ${ctx.config.maxUploadMb} MB limit.`);
  if (!looksLikeSor(bytes)) throw new ServiceError(415, 'not_sor', 'This does not look like an OTDR trace file (.sor). Choose a file saved by the OTDR.');
  if (opts.launchM !== undefined && !(Number.isFinite(opts.launchM) && opts.launchM >= 0 && opts.launchM <= 50000)) {
    throw new ServiceError(400, 'invalid_request', 'launch_m must be 0 to 50000 meters.');
  }
  const name = cleanFileName(fileName);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  // Same bytes from the same key: no second analysis.
  const found = await ctx.repo.reuse(ctx.principal, sha256, opts.launchM);
  if (found) {
    const again = viewOf(found);
    return { stored: again, fault: safePick(ctx.deps, again.trace), reused: true };
  }
  // A replace keeps what a person said about this file. The store calls this with the entry being replaced, after the
  // new analysis exists and before anything is written, against the entry the write then replaces (src/trace-repo.ts), so a label
  // set meanwhile is not missed and a refusal changes nothing.
  let carried: CarriedReport | undefined;
  const putOpts: PutOptions = { launchM: opts.launchM };
  putOpts.inherit = (prev, analysis) => {
    const c = carryOver(prev, analysis, { launchM: opts.launchM });
    if (c.report.labels_dropped.length && !opts.allowLabelLoss) {
      // The refusal is on the record with the same ids as a carried upload (ids and roles, never the reason text).
      ctx.audit?.({ action: 'upload', ok: false, status: 'labels_would_be_lost', trace_id: prev.id, trace_sha: sha256, ...carriedAudit(c.report, opts.launchM) });
      throw new ServiceError(
        409,
        'labels_would_be_lost',
        `This file is already stored with labels, and analyzing it again with this launch length would remove some: ${droppedText(c.report)} Nothing was changed. Change those labels first, then upload again.`,
      );
    }
    carried = c.report;
    return { labels: c.labels, added: c.added };
  };
  let stored: StoredTrace;
  if (ctx.deps.analyzeAsync) {
    const analysis = await ctx.deps.analyzeAsync(bytes, { fileName: name, sha256, launchM: opts.launchM, owner: ctx.principal.ownerKey });
    stored = await ctx.repo.putAnalyzed(ctx.principal, bytes, name, sha256, analysis, putOpts);
  } else {
    stored = await ctx.repo.put(ctx.principal, bytes, name, putOpts);
  }
  let view = viewOf(stored);
  if (carried?.labels_dropped.length) {
    const note = `Labels from the earlier upload of this file that could not be kept: ${droppedText(carried)}`;
    view = { ...view, trace: { ...view.trace, warnings: [...(view.trace.warnings ?? []), note] } };
  }
  return { stored: view, fault: safePick(ctx.deps, view.trace), reused: false, ...(carried ? { carried } : {}) };
}

/** The engine's analysis plus the events a person added at a cursor (source 'manual'), before labels. */
export function withManual(e: StoredTrace): AnalyzedTrace {
  const t = e.trace;
  if (!e.added?.length) return t;
  const man: TraceEvent[] = e.added.map((r, i) => ({
    id: r.id, source: 'manual', index: i + 1, xM: r.xM, type: r.type, lossDb: r.lossDb, reflDb: r.reflDb,
    saturated: r.saturated, attBeforeDbPerKm: r.attBeforeDbPerKm, flags: [...new Set([...r.flags, 'manual'])],
  }));
  return { ...t, events: [...(t.events ?? []), ...man].sort((a, b) => a.xM - b.xM) };
}

/** The stored trace as everything downstream sees it: the engine's analysis, the hand-added events, and the person's labels applied. */
export function viewOf(e: StoredTrace): StoredTrace {
  // (its distances can be ten times off: an event or label a person set before that was known counts for nothing, but is kept)
  if (e.trace.scaleUnknown) return e;
  const hasLabels = !!e.labels && Object.keys(e.labels).length > 0;
  if (!hasLabels && !e.added?.length) return e;
  const merged = withManual(e);
  return { ...e, trace: hasLabels ? applyLabels(merged, e.labels) : merged };
}

/** A trace id the caller gave: 400 unless it has the upload's shape. */
export function checkTraceId(id: string): void {
  if (!isTraceId(id)) throw new ServiceError(400, 'invalid_trace_id', 'trace_id must be the 16 hex character id returned by the upload.');
}

/** The 404 for a trace that is not there: absent, expired, or another key's (never a 403, which would say it exists). */
export function traceNotFound(ctx: ServiceCtx, id: string): ServiceError {
  const kept = ctx.config.traceStore === 'database' ? `Traces are kept ${Math.round(ctx.config.traceTtlMs / 86_400_000)} days after their last upload` : `Traces expire after ${Math.round(ctx.config.traceTtlMs / 60000)} minutes`;
  return new ServiceError(404, 'trace_not_found', `No trace ${id}. ${kept}; upload the file again.`);
}

export async function getStored(ctx: ServiceCtx, id: string): Promise<StoredTrace> {
  // Inside an ask or a review, its own trace is the entry the request pinned (ServiceCtx.pinned), never a later read: one
  // version and one length. But only while the trace is still there: once it is deleted or has expired, nothing of it is
  // handed out again (SECURITY.md: a delete removes the trace at once), so a running ask cannot send it to the AI service.
  if (ctx.pinned && isTraceId(id) && ctx.pinned.id === id) {
    if (!sameStoredTrace(ctx.pinned, await ctx.repo.get(ctx.principal, id))) throw traceNotFound(ctx, id);
    return ctx.pinned;
  }
  return viewOf(await getRaw(ctx, id));
}

/**
 * Say what one event is (role), or clear it (role null) so the engine's reading applies again. A person
 * decides this, never the model: the tools do not expose it. Returns the trace with the labels applied.
 * The labels are read, checked and written in one step (TraceRepo.mutate), so two changes at once cannot lose one.
 */
export async function setEventLabel(ctx: ServiceCtx, traceId: string, eventId: string, role: EventRole | null): Promise<StoredTrace> {
  checkTraceId(traceId);
  const out = await ctx.repo.mutate(ctx.principal, traceId, (raw) => {
    const id = eventId.trim().toLowerCase();
    if (!EVENT_ID_RE.test(id)) throw new ServiceError(400, 'invalid_label', 'event_id must be an event id from the trace, e.g. sor-3 or eng-5.');
    if (role !== null && !isRole(role)) throw new ServiceError(400, 'invalid_label', `role must be one of ${EVENT_ROLES.join(', ')}, or null to clear it.`);
    const next: Labels = { ...(raw.labels ?? {}) };
    if (role === null) delete next[id];
    else {
      // One launch end, one far end, one fault: setting one moves it.
      if (role === 'launch' || role === 'end' || role === 'fault') for (const [k, v] of Object.entries(next)) if (v === role) delete next[k];
      next[id] = role;
    }
    // Clearing a label always works. Setting one is refused only for a problem the change itself adds: a label saved earlier
    // that a rule now objects to (a fault inside the launch cable, say) must not block every other change.
    if (role !== null) {
      const view = withManual(raw);
      const had = new Set(validateLabels(view, raw.labels ?? {}));
      const added = validateLabels(view, next).filter((p) => !had.has(p));
      if (added.length) throw new ServiceError(400, 'invalid_label', added.join(' '));
    }
    return { write: { labels: next }, result: viewOf({ ...raw, labels: next }) };
  });
  if (!out) throw traceNotFound(ctx, traceId);
  return out;
}

/** Clear every label on a trace. */
export async function clearLabels(ctx: ServiceCtx, traceId: string): Promise<StoredTrace> {
  checkTraceId(traceId);
  const out = await ctx.repo.mutate(ctx.principal, traceId, (raw) => ({ write: { labels: {} }, result: viewOf({ ...raw, labels: undefined }) }));
  if (!out) throw traceNotFound(ctx, traceId);
  return out;
}

/**
 * Is `now` still the stored trace `pinned` was read from, and not one stored again under the same id since (the same bytes
 * uploaded after a delete, or a replace with another launch)? A trace id is the file's sha256, so it comes back; createdAt
 * does not: the store sets it only when it stores an analysis (an upload or a replace), keeps it on every change of the
 * labels, events or length and on a same-bytes reuse, and reloads it from the metadata file after an eviction or a restart
 * on the same PERSIST_DIR (src/store.ts). The database driver also sets `gen`, a number its row gets whenever an analysis
 * is stored, so a delete and a re-upload within one millisecond are told apart too; the memory store leaves it unset on
 * both sides. Null `now` (deleted or expired) is never the same.
 */
export function sameStoredTrace(pinned: StoredTrace, now: StoredTrace | null): now is StoredTrace {
  return !!now && now.id === pinned.id && now.sha256 === pinned.sha256 && now.createdAt === pinned.createdAt && now.gen === pinned.gen;
}

/**
 * What an ask or a review says when its trace changed or went away while it ran, or null when it did not. The answer
 * stays the one for the trace as it was when asked (ServiceCtx.pinned); this says so, in code's words. `now` is the
 * route's read after the answer (null: deleted or expired). A change is any of what the answer rests on: the file and
 * its launch, the labels, the hand-added events, the expected length (a reload after an eviction is not a change).
 */
export function changedWhileAnswering(pinned: StoredTrace, now: StoredTrace | null): string | null {
  if (!sameStoredTrace(pinned, now)) return 'The trace was deleted or expired while this answer was prepared, or stored again since. Nothing more about it was sent to the AI service.';
  const basis = (e: StoredTrace) => JSON.stringify([e.sha256, e.launchM ?? null, e.createdAt, e.expectedM ?? null, e.labels ?? {}, e.added ?? []]);
  return basis(pinned) === basis(now) ? null : 'The trace changed while this answer was prepared (a label, an event, the expected length or the file). This answer is for the trace as it was when asked. Ask again.';
}

/** The stored entry as the engine left it (no labels applied), or the 400 / 404. A snapshot: see src/trace-repo.ts. */
export async function getRaw(ctx: ServiceCtx, id: string): Promise<StoredTrace> {
  checkTraceId(id);
  const e = await ctx.repo.get(ctx.principal, id);
  if (!e) throw traceNotFound(ctx, id);
  return e;
}

export function safePick(deps: Pick<Deps, 'pickFaultEvent'>, trace: AnalyzedTrace, prefer?: 'auto' | 'end' | 'largest-loss' | number): FaultPick | null {
  try {
    const pick = deps.pickFaultEvent(trace, { prefer: prefer ?? 'auto' });
    // (the port is where the shot starts, never a fault: with no event past it there is no pick)
    return pick.event.type === 'front' ? null : pick;
  } catch {
    return null;
  }
}

/** Event flags are stored with distances in meters ("ghost-at 2 x 3,739.2 m - 100.0 m"); write them in the reader's unit. */
function reunitFlags(list: TraceEvent[] | undefined): TraceEvent[] | undefined {
  if (!list) return list;
  return list.map((e) => (e.flags?.some((f) => f.startsWith('ghost-at ')) ? { ...e, flags: e.flags.map((f) => (f.startsWith('ghost-at ') ? reunitText(f) : f)) } : e));
}

/** AnalyzedTrace for clients: no engine result, file text cleaned. */
export function publicTrace(t: AnalyzedTrace): Omit<AnalyzedTrace, 'result'> {
  const { result: _drop, ...rest } = t;
  void _drop;
  const m = t.meta;
  return {
    ...rest,
    events: reunitFlags(t.events) as TraceEvent[],
    sorEvents: reunitFlags(t.sorEvents) as TraceEvent[],
    engineEvents: reunitFlags(t.engineEvents) as TraceEvent[],
    fileName: cleanFileName(t.fileName),
    meta: {
      ...m,
      cableId: cleanText(m.cableId, 80),
      fiberId: cleanText(m.fiberId, 80),
      locationA: cleanText(m.locationA, 120),
      locationB: cleanText(m.locationB, 120),
      operator: cleanText(m.operator, 80),
      comment: cleanText(m.comment, 500),
      supplier: cleanText(m.supplier, 80),
      mainframe: cleanText(m.mainframe, 80),
      softwareRev: cleanText(m.softwareRev, 40),
      dateIso: cleanText(m.dateIso, 40),
    },
    warnings: cleanList((t.warnings ?? []).map(reunitText), 30, 300),
    launch: { ...t.launch, note: cleanText(t.launch?.note ? reunitText(t.launch.note) : t.launch?.note, 400) },
  };
}

export function allEvents(t: AnalyzedTrace): TraceEvent[] {
  const seen = new Set<string>();
  const out: TraceEvent[] = [];
  for (const e of [...(t.events ?? []), ...(t.sorEvents ?? []), ...(t.engineEvents ?? [])]) {
    if (!e || seen.has(e.id)) continue;
    seen.add(e.id);
    out.push(e);
  }
  return out;
}

export function findEvent(t: AnalyzedTrace, eventId: string): TraceEvent | null {
  const want = eventId.trim().toLowerCase();
  return allEvents(t).find((e) => e.id.toLowerCase() === want) ?? null;
}

/** Min/max decimation of the display samples for plotting. */
export function decimate(samples: ArrayLike<number>, n: number, max: number): { binSamples: number; min: number[]; max: number[] } {
  const count = Math.min(n, samples.length);
  const bins = Math.max(1, Math.min(max, count));
  const binSamples = Math.max(1, Math.ceil(count / bins));
  const mn: number[] = [];
  const mx: number[] = [];
  const r = (v: number) => Math.round(v * 1000) / 1000;
  for (let i = 0; i < count; i += binSamples) {
    let lo = Infinity;
    let hi = -Infinity;
    const end = Math.min(count, i + binSamples);
    for (let j = i; j < end; j++) {
      const v = samples[j];
      if (!Number.isFinite(v)) continue;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    if (lo === Infinity) {
      lo = 0;
      hi = 0;
    }
    mn.push(r(lo));
    mx.push(r(hi));
  }
  return { binSamples, min: mn, max: mx };
}

// ───────────────────────────── the fault pick ─────────────────────────────

/** Display meters of the launch cable end the analysis found (or was given), 0 when there is none. */
export function launchOf(t: AnalyzedTrace): number {
  return t.launch?.detected && Number.isFinite(t.launch.xM) && (t.launch.xM as number) > 0 ? (t.launch.xM as number) : 0;
}

/** A display position as text on the report basis: past the launch cable (labeled), or one plain number when there is none. */
export function pastLaunchText(t: AnalyzedTrace, xM: number): string {
  const lm = launchOf(t);
  return `${fmtDist(xM - lm)}${lm > 0 ? ' past the end of the launch cable' : ''}`;
}

/** The pulse width in display meters (the two-point resolution of the shot). */
export function resolutionM(t: AnalyzedTrace): number | undefined {
  const { pulseNs, ior } = t.meta;
  if (!(pulseNs > 0) || !(ior > 1)) return undefined;
  return (pulseNs * C_M_PER_NS) / (2 * ior);
}


export interface RefinedPick {
  fault: FaultPick;
  notes: string[];
  lowSignal: boolean;
}

/** How the note ends when no event is worth naming; findFault says it otherwise where the grade names something nobody read. */
export const NO_CLEAR_FAULT = 'and no event reaches 0.15 dB: no clear fault on this trace. Check the far-end equipment, the other wavelength, and the connectors at both ends.';

/**
 * pickFaultEvent with the expected far end of the fiber (display m, from the expected length the caller
 * gave), plus guarded refinements that need it. They change nothing when the trace breaks short of the
 * far end (the break is the answer):
 *  1. a loss step AT the expected far end is the far-end equipment (PON splitter, patch panel), not
 *     the fault: pick again without it;
 *  2. an "end" short of the far end that is only the trace fading into the noise is not a break;
 *  3. if the fiber reaches the far end and nothing reaches the pick threshold: take the launch-end
 *     (FDP) connector when it is bad (>= 0.5 dB or reflectance >= -45 dB), else the largest loss
 *     >= 0.15 dB, flagged low confidence.
 */
export function refinePick(deps: Pick<Deps, 'pickFaultEvent'>, t: AnalyzedTrace, expectedEndM: number | null): RefinedPick | null {
  let fault: FaultPick;
  try {
    fault = deps.pickFaultEvent(t, expectedEndM !== null ? { prefer: 'auto', expectedEndM } : { prefer: 'auto' });
  } catch {
    return null;
  }
  const notes: string[] = [];
  // Marked by hand: the person's call stands; none of the refinements below second-guess it.
  if (fault.event.role === 'fault') return { fault, notes, lowSignal: false };
  // The light seen to the end of the record, which ends before the trace reaches the noise floor (src/trace/analyze.ts):
  // the end of the range, never a break and never the fiber's end, with or without an expected far end. The pick stays
  // that end, said as such (continuity.ts reads it as cannot tell).
  const recordEnd = (f: FaultPick): RefinedPick => ({ fault: { ...f, why: `The record ends at ${pastLaunchText(t, f.event.xM)} before the trace reaches the noise floor: the light is seen to the end of the record, so the end of the fiber is not seen.` }, notes, lowSignal: false });
  if (fault.event.type === 'end' && atEndOfRecord(fault.event)) return recordEnd(fault);
  if (expectedEndM === null) return { fault, notes, lowSignal: false };
  const W = resolutionM(t) ?? 10;
  const tolEnd = endAllowance(t, expectedEndM).toleranceM;
  const nearEnd = (e: TraceEvent) => Math.abs(e.xM - expectedEndM) <= tolEnd;
  let tr = t;
  if (fault.event.type !== 'end' && nearEnd(fault.event)) {
    const far = fault.event;
    tr = { ...t, events: t.events.filter((e) => e.type === 'end' || !nearEnd(e)) };
    try {
      const again = deps.pickFaultEvent(tr, { prefer: 'auto', expectedEndM });
      notes.push(`The ${far.lossDb !== null ? far.lossDb.toFixed(2) + ' dB ' : ''}step at ${pastLaunchText(t, far.xM)} is at the expected far end (about ${pastLaunchText(t, expectedEndM)}): taken as the far-end equipment (splitter or panel), not the fault.`);
      fault = { ...again, alternatives: [...(again.alternatives ?? []), { event: far, why: 'far-end equipment (splitter or panel) at the expected end of the fiber' }].slice(0, 4) };
    } catch {
      return { fault, notes, lowSignal: false };
    }
  }
  // The light ends short of the expected far end by more than the records allowance and the shot's +/-,
  // but inside what the pulse cannot resolve (src/trace/continuity.ts): cannot tell. The note says so in
  // numbers; an end pick becomes that end, and a loss pick keeps its loss but not a "reaches" claim.
  // The expected end past the last real sample with no end seen before it (none, or only the OTDR's marker out there):
  // cannot tell, and no word of the answer says the fiber reaches.
  const noEnd = noEndShortfall(t, expectedEndM);
  if (noEnd) {
    const why = fault.why.replace(/^The fiber reaches its expected end \([^)]*\), so the fault is a loss, not a break\. /, '');
    if (fault.event.type !== 'end') return { fault: { ...fault, why }, notes, lowSignal: false };
    if (noEnd.edgeM !== null) return { fault: { ...fault, why: `The light is last seen at ${pastLaunchText(t, fault.event.xM)}, near the end of the record (${pastLaunchText(t, noEnd.lastM)}), and the expected length is past it, so the far end is not confirmed.` }, notes, lowSignal: false };
    return { fault: { ...fault, why: `The OTDR's end marker is at ${pastLaunchText(t, fault.event.xM)}, past the last sample of the trace (${pastLaunchText(t, noEnd.lastM)}): no light is shown there, so the far end is not confirmed.` }, notes, lowSignal: false };
  }
  const band = unresolvedShortfall(t, expectedEndM);
  const hidden = hiddenShortfall(t, expectedEndM);
  // (or the samples prove light only short of an end that is itself at the expected length)
  const proofShort = band || hidden ? null : proofShortfall(t, expectedEndM);
  const bandEnd = band || hidden || proofShort ? lightEndOf(t) : null;
  if (proofShort && bandEnd) {
    notes.push(`The light is proven only to ${pastLaunchText(t, proofShort.provenToM)}: the ${proofShort.reflective ? 'reflection' : 'end'} at the expected far end (about ${pastLaunchText(t, expectedEndM)}) is not proof that the fiber under it is whole, and this is not proof of a break either.`);
    const why = fault.why.replace(/^The fiber reaches its expected end \([^)]*\), so the fault is a loss, not a break\. /, '');
    if (fault.event.type !== 'end') return { fault: { ...fault, why }, notes, lowSignal: false };
    const alts = fault.event !== bandEnd ? [{ event: fault.event, why }, ...(fault.alternatives ?? [])] : fault.alternatives ?? [];
    const whyEnd = `The light ends at ${pastLaunchText(t, proofShort.endM)}, but it is proven only to ${pastLaunchText(t, proofShort.provenToM)}, so the far end is not confirmed.`;
    return { fault: { event: bandEnd, why: whyEnd, alternatives: alts.slice(0, 4) }, notes, lowSignal: false };
  }
  if ((band || hidden) && bandEnd) {
    const pulse = t.meta.pulseNs >= 1000 ? `${+(t.meta.pulseNs / 1000).toFixed(1)} us` : `${t.meta.pulseNs} ns`;
    notes.push(hidden
      ? `The reflection at ${pastLaunchText(t, hidden.fromM)} hides the next ${fmtDist(hidden.toM - hidden.fromM)} of fiber at ${pulse} (its receiver tail runs to ${pastLaunchText(t, hidden.toM)}): this trace cannot show whether the fiber goes on to the expected far end (about ${pastLaunchText(t, expectedEndM)}) or breaks at the reflection. Shoot a shorter pulse, or from the far end.`
      : `The light ends ${fmtDist(band!.shortM)} short of the expected far end (about ${pastLaunchText(t, expectedEndM)}). A ${pulse} pulse cannot resolve the last ${fmtDist(band!.pulseM)}: this is not proof of a break, and the fiber is not shown reaching its length either. Shoot a shorter pulse, or from the far end.`);
    const why = fault.why.replace(/^The fiber reaches its expected end \([^)]*\), so the fault is a loss, not a break\. /, '');
    if (fault.event.type !== 'end') return { fault: { ...fault, why }, notes, lowSignal: false };
    const alts = fault.event !== bandEnd ? [{ event: fault.event, why }, ...(fault.alternatives ?? [])] : fault.alternatives ?? [];
    const whyEnd = hidden
      ? `The light ends at the reflection at ${pastLaunchText(t, hidden.fromM)}; its receiver tail hides the next ${fmtDist(hidden.toM - hidden.fromM)}, so the far end is not confirmed.`
      : `The light ends at ${pastLaunchText(t, seenToM(t, bandEnd))}, ${fmtDist(band!.shortM)} short of the expected far end, inside what this pulse cannot resolve.`;
    return { fault: { event: bandEnd, why: whyEnd, alternatives: alts.slice(0, 4) }, notes, lowSignal: false };
  }
  // A break short of the far end is the answer, unless the "end" is only the trace fading into the
  // noise (out of dynamic range): then the fiber may well continue and the fault is a loss.
  // An OTDR end the trace does not show light reaching (end-not-seen-on-trace) is seen only to the engine's end.
  const notSeen = (e: TraceEvent) => e.flags.includes('end-not-seen-on-trace');
  const fades = (e: TraceEvent) => e.flags.includes('in-noise') || e.flags.includes('near-noise') || notSeen(e);
  const seenX = (e: TraceEvent) => (notSeen(e) ? t.engineEvents?.find((x) => x.type === 'end')?.xM ?? e.xM : e.xM);
  const short = fault.event.type === 'end' && seenX(fault.event) < expectedEndM - tolEnd;
  if (short) {
    if (!fades(fault.event)) return { fault, notes, lowSignal: false };
    if (notSeen(fault.event)) {
      // the answer names where the light is last seen (the analysis' warning names the OTDR's end too)
      const seen = t.events.find((e) => e.type === 'end' && !notSeen(e) && Math.abs(e.xM - seenX(fault.event)) < 1);
      if (seen) fault = { ...fault, event: seen, alternatives: [{ event: fault.event, why: 'the end of the OTDR\'s table, where this trace shows no light' }, ...(fault.alternatives ?? [])].slice(0, 4) };
      if (seen && atEndOfRecord(seen)) return recordEnd(fault);
    } else {
      notes.push(`The trace fades into the noise at ${pastLaunchText(t, fault.event.xM)}, short of the expected far end (about ${pastLaunchText(t, expectedEndM)}): that is the end of the dynamic range, not necessarily a break. Use a longer pulse or more averaging to see the far end.`);
    }
  }
  if (fault.event.type !== 'end') return { fault, notes, lowSignal: false };
  const seems = !short && reachesByLastLight(t, expectedEndM, launchOf(t));
  const reachWords = short ? 'The light is not seen as far as the far end' : seems ? 'The fiber seems to reach the far end (confirm it from there)' : 'The fiber reaches the far end';

  // No clear fault: the light reaches the far end and nothing crosses the threshold. Rank by loss.
  const tolX = Math.max(2 * W, 5, 2 * (t.meta.spacingM || 0));
  const launchX = t.launch?.detected && t.launch.xM !== null ? (t.launch.xM as number) : null;
  const ranked = tr.events
    .filter(
      (e) =>
        e.lossDb !== null &&
        e.type !== 'front' &&
        e.type !== 'end' &&
        e.type !== 'launch' &&
        e.type !== 'gain' &&
        !nearEnd(e) &&
        !(launchX !== null && e.xM <= launchX + tolX) &&
        !e.flags.includes('possible-ghost') &&
        !e.flags.includes('ignored') &&
        e.role !== 'splitter' &&
        !e.flags.includes('beyond-end'),
    )
    .sort((a, b) => (b.lossDb as number) - (a.lossDb as number));
  const asPick = (e: TraceEvent, why: string): FaultPick => ({
    event: e,
    why,
    alternatives: [...ranked.filter((x) => x !== e).slice(0, 2).map((x) => ({ event: x, why: `${(x.lossDb as number).toFixed(2)} dB loss` })), { event: fault.event, why: 'the end of the fiber' }].filter((a) => a.event !== e).slice(0, 3),
  });
  const launchEv = launchX !== null ? t.events.find((e) => e.type === 'launch' || (Math.abs(e.xM - launchX) < 1 && e.type !== 'front')) : undefined;
  const badLaunch = launchEv && ((launchEv.lossDb ?? 0) >= 0.5 || (launchEv.reflDb !== null && launchEv.reflDb >= -45)) ? launchEv : null;
  const top = ranked[0] && (ranked[0].lossDb as number) >= 0.15 ? ranked[0] : null;
  if (badLaunch && (!top || (badLaunch.lossDb ?? 0) >= (top.lossDb as number))) {
    notes.push(`${reachWords} and no event in the fiber reaches 0.5 dB; the launch-end connector (the FDP port) reads ${badLaunch.lossDb !== null ? badLaunch.lossDb.toFixed(2) + ' dB' : ''}${badLaunch.reflDb !== null ? ` at ${badLaunch.reflDb.toFixed(1)} dB reflectance` : ''}: clean and scope the FDP port and jumper first.`);
    return {
      fault: { event: badLaunch, why: 'Bad connection at the launch end (the FDP port): high loss or reflectance on the first connector after the launch cable.', alternatives: fault.alternatives ?? [] },
      notes,
      lowSignal: false,
    };
  }
  if (top) {
    const loss = top.lossDb as number;
    const strong = loss >= 0.5;
    if (!strong) notes.push(`${reachWords} and no event reaches 0.5 dB; this is the largest loss (${loss.toFixed(2)} dB). Low confidence: confirm from the other end or at another wavelength.`);
    return { fault: asPick(top, `Largest loss on a fiber that ${short ? 'is not seen as far as' : seems ? 'seems to reach' : 'reaches'} its far end: ${loss.toFixed(2)} dB at ${pastLaunchText(t, top.xM)}.`), notes, lowSignal: !strong };
  }
  notes.push(`${reachWords} ${NO_CLEAR_FAULT}`);
  // (on a fiber that reaches, nothing to point at is the answer, not a doubt about it: the confidence follows
  // the answer; where the light is not seen as far as the far end it stays low)
  return { fault, notes, lowSignal: short };
}

/** First reflective connector-like event where a launch cable end would be (100 m to 5 km), if the analysis did not call one. */
export function undetectedLaunchCandidate(t: AnalyzedTrace): TraceEvent | null {
  // A person has already said where the launch is (or that the engine's launch is something else).
  if (t.labels?.some((l) => l.role === 'launch' || l.engineType === 'launch')) return null;
  const evs = [...(t.events ?? [])].sort((a, b) => a.xM - b.xM);
  const c = evs.find((e) => e.type !== 'front' && e.type !== 'end' && e.reflDb !== null && isReflective(e) && e.xM >= 100 && e.xM <= 5000 && !e.flags.includes('possible-ghost') && !e.role);
  return c ?? null;
}
