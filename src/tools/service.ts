/**
 * Service layer shared by the tools (MCP + agent), the REST API, the CLI and the eval.
 * Deterministic: parsing, event picking, route matching and all distance math happen here (via the
 * SOR, plant and locate modules). Nothing in this file calls a model.
 */
import type {
  AnalyzedTrace,
  EventRole,
  FaultPick,
  LocateInput,
  LocateResult,
  PlantRoute,
  RouteHint,
  RouteSummary,
  TraceEvent,
} from '../contract.js';
import { createHash } from 'node:crypto';
import type { AnalyzeFn, StoredTrace } from '../store.js';
import { isTraceId } from '../store.js';
import { cleanFileName, cleanList, cleanText } from './sanitize.js';
import type { Deps, FiberTypeChange, ServiceCtx } from './types.js';
import { applyLabels, EVENT_ID_RE, EVENT_ROLES, isRole, labelsNote, validateLabels, type Labels } from '../trace/labels.js';

export class ServiceError extends Error {
  readonly status: number;
  readonly code: string;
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
      throw new ServiceError(422, 'unreadable_sor', 'This file could not be read as a Telcordia SR-4731 (.sor) trace: ' + cleanText((err as Error)?.message ?? err, 160));
    }
    let trace: AnalyzedTrace;
    try {
      trace = deps.analyzeTrace(sor, { fileName: info.fileName, sha256: info.sha256, launchM: info.launchM, keepResult: false });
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

export async function analyzeBytes(ctx: ServiceCtx, bytes: Uint8Array, fileName: string, opts: { launchM?: number } = {}): Promise<{ stored: StoredTrace; fault: FaultPick | null; reused: boolean }> {
  if (bytes.byteLength === 0) throw new ServiceError(400, 'empty_file', 'The upload is empty.');
  if (bytes.byteLength > ctx.config.maxUploadBytes) throw new ServiceError(413, 'payload_too_large', `The file is larger than MAX_UPLOAD_MB (${ctx.config.maxUploadMb} MB).`);
  if (!looksLikeSor(bytes)) throw new ServiceError(415, 'not_sor', 'This does not look like an OTDR .sor file (Telcordia SR-4731).');
  if (opts.launchM !== undefined && !(Number.isFinite(opts.launchM) && opts.launchM >= 0 && opts.launchM <= 50000)) {
    throw new ServiceError(400, 'invalid_request', 'launch_m must be 0 to 50000 meters.');
  }
  const name = cleanFileName(fileName);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  // Same bytes from the same key: no second analysis.
  const found = ctx.store.reuse(ctx.owner, sha256, opts.launchM);
  if (found) {
    const again = viewOf(found);
    return { stored: again, fault: safePick(ctx.deps, again.trace), reused: true };
  }
  let stored: StoredTrace;
  if (ctx.deps.analyzeAsync) {
    const analysis = await ctx.deps.analyzeAsync(bytes, { fileName: name, sha256, launchM: opts.launchM, owner: ctx.owner });
    stored = ctx.store.putAnalyzed(ctx.owner, bytes, name, sha256, analysis, opts);
  } else {
    stored = ctx.store.put(ctx.owner, bytes, name, opts);
  }
  return { stored, fault: safePick(ctx.deps, stored.trace), reused: false };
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
  const hasLabels = !!e.labels && Object.keys(e.labels).length > 0;
  if (!hasLabels && !e.added?.length) return e;
  const merged = withManual(e);
  return { ...e, trace: hasLabels ? applyLabels(merged, e.labels) : merged };
}

export function getStored(ctx: ServiceCtx, id: string): StoredTrace {
  if (!isTraceId(id)) throw new ServiceError(400, 'invalid_trace_id', 'trace_id must be the 16 hex character id returned by the upload.');
  const e = ctx.store.get(ctx.owner, id);
  if (!e) throw new ServiceError(404, 'trace_not_found', `No trace ${id}. Traces expire after ${Math.round(ctx.config.traceTtlMs / 60000)} minutes; upload the file again.`);
  return viewOf(e);
}

/**
 * Say what one event is (role), or clear it (role null) so the engine's reading applies again. A person
 * decides this, never the model: the tools do not expose it. Returns the trace with the labels applied.
 */
export function setEventLabel(ctx: ServiceCtx, traceId: string, eventId: string, role: EventRole | null): StoredTrace {
  const raw = getRaw(ctx, traceId);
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
  const problems = validateLabels(withManual(raw), next);
  if (problems.length) throw new ServiceError(400, 'invalid_label', problems.join(' '));
  ctx.store.setLabels(ctx.owner, raw.id, next);
  return viewOf({ ...raw, labels: next });
}

/** Clear every label on a trace. */
export function clearLabels(ctx: ServiceCtx, traceId: string): StoredTrace {
  const raw = getRaw(ctx, traceId);
  ctx.store.setLabels(ctx.owner, raw.id, {});
  return viewOf({ ...raw, labels: undefined });
}

export function getRaw(ctx: ServiceCtx, id: string): StoredTrace {
  if (!isTraceId(id)) throw new ServiceError(400, 'invalid_trace_id', 'trace_id must be the 16 hex character id returned by the upload.');
  const e = ctx.store.get(ctx.owner, id);
  if (!e) throw new ServiceError(404, 'trace_not_found', `No trace ${id}. Traces expire after ${Math.round(ctx.config.traceTtlMs / 60000)} minutes; upload the file again.`);
  return e;
}

export function safePick(deps: Pick<Deps, 'pickFaultEvent'>, trace: AnalyzedTrace, prefer?: 'auto' | 'end' | 'largest-loss' | number): FaultPick | null {
  try {
    return deps.pickFaultEvent(trace, { prefer: prefer ?? 'auto' });
  } catch {
    return null;
  }
}

/** AnalyzedTrace for clients: no engine result, file text cleaned. */
export function publicTrace(t: AnalyzedTrace): Omit<AnalyzedTrace, 'result'> {
  const { result: _drop, ...rest } = t;
  void _drop;
  const m = t.meta;
  return {
    ...rest,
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
    warnings: cleanList(t.warnings, 30, 300),
    launch: { ...t.launch, note: cleanText(t.launch?.note, 200) },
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

// ───────────────────────────── routes ─────────────────────────────

export function providerStatus(ctx: ServiceCtx): Array<{ name: string; ready: boolean; status: string }> {
  return ctx.deps.providers().map((p) => ({ name: p.name, ready: !!p.ready, status: cleanText(p.status, 200) }));
}

export async function listRoutes(ctx: ServiceCtx, q?: string): Promise<RouteSummary[]> {
  const query = q ? cleanText(q, 120) : undefined;
  const out: RouteSummary[] = [];
  for (const p of ctx.deps.providers()) {
    if (!p.ready) continue;
    try {
      out.push(...(await p.listRoutes(query)));
    } catch {
      /* one provider failing does not hide the others */
    }
  }
  return out;
}

export async function getRoute(ctx: ServiceCtx, id: string): Promise<PlantRoute> {
  const rid = typeof id === 'string' ? id.trim() : '';
  if (!rid || rid.length > 200 || /[\u0000-\u001f]/.test(rid)) throw new ServiceError(400, 'invalid_route_id', 'route_id is missing or malformed.');
  try {
    return await ctx.deps.getRouteAcross(rid);
  } catch (err) {
    if (err instanceof ServiceError) throw err;
    throw new ServiceError(404, 'route_not_found', `No route ${cleanText(rid, 80)} in the configured plant providers.`);
  }
}

export function cleanHint(h: RouteHint): RouteHint {
  const o: RouteHint = {};
  if (h.cableId) o.cableId = cleanText(h.cableId, 80);
  if (h.fiberId) o.fiberId = cleanText(h.fiberId, 80);
  if (h.locationA) o.locationA = cleanText(h.locationA, 120);
  if (h.locationB) o.locationB = cleanText(h.locationB, 120);
  if (h.text) o.text = cleanText(h.text, 200);
  return o;
}

export async function findRoutes(ctx: ServiceCtx, hint: RouteHint): Promise<RouteSummary[]> {
  const h = cleanHint(hint);
  if (!h.cableId && !h.fiberId && !h.locationA && !h.locationB && !h.text) {
    throw new ServiceError(400, 'invalid_request', 'Give at least one of cable_id, fiber_id, location_a, location_b or text.');
  }
  const list = await ctx.deps.findRoutesAcross(h);
  return [...list].sort((a, b) => (b.matchScore ?? 0) - (a.matchScore ?? 0));
}

export function hintFromTrace(t: AnalyzedTrace): RouteHint {
  return cleanHint({ cableId: t.meta.cableId, fiberId: t.meta.fiberId, locationA: t.meta.locationA, locationB: t.meta.locationB });
}

/** Ground feet of each structure from the A end. */
export function routeGround(route: PlantRoute): Map<string, { index: number; groundFt: number }> {
  const m = new Map<string, { index: number; groundFt: number }>();
  let g = 0;
  route.structures.forEach((s, i) => {
    if (i > 0) g += Number.isFinite(s.spanFt) ? s.spanFt : 0;
    m.set(s.id, { index: i, groundFt: g });
  });
  return m;
}

export function routeLengthFt(route: PlantRoute): number {
  let g = 0;
  route.structures.forEach((s, i) => {
    if (i > 0 && Number.isFinite(s.spanFt)) g += s.spanFt;
  });
  return g;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

function sameLocation(fileText: string, end: { id: string; name: string }): boolean {
  const f = norm(fileText);
  if (!f) return false;
  const id = norm(end.id);
  const name = norm(end.name);
  if (id && (f === id || f.includes(id))) return true;
  if (name && (f === name || f.includes(name) || name.includes(f))) return true;
  return false;
}

/** Which end the OTDR was at, from the file's A/B locations against the route ends. Default A. */
export function inferDirection(t: AnalyzedTrace, route: PlantRoute): { direction: 'A' | 'B'; why: string } {
  const a = t.meta.locationA ?? '';
  const b = t.meta.locationB ?? '';
  const aIsA = sameLocation(a, route.aEnd);
  const aIsB = sameLocation(a, route.bEnd);
  const bIsA = sameLocation(b, route.aEnd);
  if ((aIsB && !aIsA) || (bIsA && !aIsA && !sameLocation(b, route.bEnd))) {
    return { direction: 'B', why: `the file's location A matches the route's B end (${cleanText(route.bEnd.name, 60)})` };
  }
  if (aIsA) return { direction: 'A', why: `the file's location A matches the route's A end (${cleanText(route.aEnd.name, 60)})` };
  return { direction: 'A', why: 'no end matched the file locations; assumed shot from the A end' };
}

// ───────────────────────────── locate ─────────────────────────────

export interface LocateEventArgs {
  traceId: string;
  routeId: string;
  eventId?: string;
  displayM?: number;
  direction?: 'A' | 'B';
  launchM?: number;
  helixFactorPct?: number;
  calibrate?: 'auto' | 'off';
}

export interface LocateOutcome {
  stored: StoredTrace;
  route: PlantRoute;
  event: TraceEvent | null;
  displayM: number;
  input: Omit<LocateInput, 'route' | 'traceEvents'>;
  directionWhy: string;
  result: LocateResult;
  notes: string[];
  /** The events a person labeled, in one line (null when none). Kept apart from notes: a label is not a warning. */
  labeled: string | null;
}

function launchOf(t: AnalyzedTrace): number {
  return t.launch?.detected && Number.isFinite(t.launch.xM) && (t.launch.xM as number) > 0 ? (t.launch.xM as number) : 0;
}

export function resolutionM(t: AnalyzedTrace): number | undefined {
  const { pulseNs, ior } = t.meta;
  if (!(pulseNs > 0) || !(ior > 1)) return undefined;
  return (pulseNs * C_M_PER_NS) / (2 * ior);
}

function runLocate(ctx: ServiceCtx, input: LocateInput): LocateResult {
  try {
    return ctx.deps.locate(input);
  } catch (err) {
    throw new ServiceError(422, 'locate_failed', 'Could not place this distance on the route: ' + cleanText((err as Error)?.message ?? err, 200));
  }
}

/**
 * One line when the as-built came with import warnings (a live VETRO build or a GIS import): how many,
 * and the one most likely to move the answer, so a tech knows the distance rests on assumptions.
 */
export function asBuiltNote(route: PlantRoute): string | null {
  const w = (route.meta?.importWarnings as unknown[] | undefined)?.filter((x): x is string => typeof x === 'string') ?? [];
  if (!w.length) return null;
  const rank = (x: string) => (/built-in/.test(x) ? 0 : /ambiguous|not found|assumed|no duct|no start/i.test(x) ? 1 : /not in VETRO/.test(x) ? 2 : 3);
  const top = [...w].sort((a, b) => rank(a) - rank(b))[0];
  const src = route.provider === 'vetro' ? 'built from VETRO' : 'imported';
  return `The as-built was ${src} with ${w.length} warning${w.length > 1 ? 's' : ''} (values not in the source, defaults or assumptions), for example: ${cleanText(top, 240)} All of them: GET /v1/routes/${cleanText(route.id, 120)} (meta.importWarnings).`;
}

export async function locateEvent(ctx: ServiceCtx, a: LocateEventArgs): Promise<LocateOutcome> {
  const stored = getStored(ctx, a.traceId);
  const t = stored.trace;
  const route = await getRoute(ctx, a.routeId);
  const notes: string[] = [];
  let event: TraceEvent | null = null;
  let displayM: number;
  if (a.eventId !== undefined && a.eventId !== '') {
    if (a.eventId.trim().toLowerCase() === 'end') {
      if (t.endM === null || !Number.isFinite(t.endM)) throw new ServiceError(422, 'no_end', 'The trace has no fiber end or break estimate.');
      displayM = t.endM;
      event = allEvents(t).find((e) => e.type === 'end' && Math.abs(e.xM - t.endM!) < 1) ?? null;
    } else {
      event = findEvent(t, a.eventId);
      if (!event) {
        const ids = allEvents(t).slice(0, 12).map((e) => e.id).join(', ');
        throw new ServiceError(404, 'event_not_found', `No event ${cleanText(a.eventId, 20)} on trace ${t.id}. Event ids: ${ids}.`);
      }
      displayM = event.xM;
    }
  } else if (a.displayM !== undefined) {
    if (!(Number.isFinite(a.displayM) && a.displayM >= 0 && a.displayM <= 400000)) throw new ServiceError(400, 'invalid_request', 'display_m must be 0 to 400000 meters.');
    displayM = a.displayM;
  } else {
    const pick = safePick(ctx.deps, t);
    if (!pick) throw new ServiceError(422, 'no_event', 'Give event_id or display_m; no fault event could be picked from this trace.');
    event = pick.event;
    displayM = pick.event.xM;
    notes.push('No event_id or display_m given: used the suggested fault event ' + pick.event.id + '.');
  }
  const dir = a.direction ? { direction: a.direction, why: 'direction given by the caller' } : inferDirection(t, route);
  const input: Omit<LocateInput, 'route' | 'traceEvents'> = {
    displayM,
    iorUsed: t.meta.ior,
    lambdaNm: t.meta.wavelengthNm,
    launchM: a.launchM ?? launchOf(t),
    direction: dir.direction,
    helixFactorPct: a.helixFactorPct,
    calibrate: a.calibrate ?? 'auto',
    resolutionM: resolutionM(t),
    spacingM: t.meta.spacingM,
  };
  let result = runLocate(ctx, { ...input, route, traceEvents: t.events });
  // No launch given and none detected: if the first reflective event lines up the as-built as the
  // launch cable end (two or more extra known points match), use it, and say so.
  const cand = a.launchM === undefined && !t.launch?.detected ? undetectedLaunchCandidate(t) : null;
  if (cand && displayM > cand.xM) {
    try {
      const alt = runLocate(ctx, { ...input, launchM: cand.xM, route, traceEvents: t.events });
      if ((alt.calibration?.matched?.length ?? 0) >= (result.calibration?.matched?.length ?? 0) + 2) {
        result = alt;
        input.launchM = cand.xM;
        notes.push(`No launch cable was detected, but the as-built lines up when the reflective event at ${fmtM(cand.xM)} is taken as the launch cable end; treated as a ${fmtM(cand.xM)} launch. Pass launch_m to override.`);
      }
    } catch {
      /* keep the plain result */
    }
  }
  const ab = asBuiltNote(route);
  if (ab) notes.push(ab);
  return { stored, route, event, displayM, input, directionWhy: dir.why, result, notes, labeled: labelsNote(t) };
}

export interface LocateFaultOutcome extends LocateOutcome {
  fault: FaultPick;
  routeChoice: { how: 'given' | 'matched'; candidates: RouteSummary[]; weak: boolean; why: string };
  alternatives: Array<{ event: TraceEvent; why: string; result?: LocateResult; error?: string }>;
  warnings: string[];
  confidence: 'high' | 'medium' | 'low';
  /** Expected display distance of the route's far end for this shot (null when unknown). */
  expectedEndM: number | null;
}

export async function locateFault(ctx: ServiceCtx, a: { traceId: string; routeId?: string }): Promise<LocateFaultOutcome> {
  const stored = getStored(ctx, a.traceId);
  const t = stored.trace;
  const first = safePick(ctx.deps, t);
  if (!first) throw new ServiceError(422, 'no_fault', 'No fault event could be picked from this trace (no events and no fiber end).');

  let routeId = a.routeId?.trim();
  let routeChoice: LocateFaultOutcome['routeChoice'];
  let suggested: 'A' | 'B' | undefined;
  if (routeId) {
    routeChoice = { how: 'given', candidates: [], weak: false, why: 'route_id given by the caller' };
  } else {
    const hint = hintFromTrace(t);
    if (!hint.cableId && !hint.fiberId && !hint.locationA && !hint.locationB) {
      throw new ServiceError(422, 'no_route_hint', 'The file has no cable ID or A/B locations to match a route. Call find_route or pass route_id.');
    }
    let candidates: RouteSummary[] = [];
    try {
      candidates = await findRoutes(ctx, hint);
    } catch (err) {
      if (!(err instanceof ServiceError)) throw err;
    }
    if (!candidates.length) {
      throw new ServiceError(422, 'no_route_match', "No as-built route matches the file's cable ID or locations. Call find_route with other words or pass route_id.");
    }
    const top = candidates[0] as RouteSummary & { suggestDirection?: 'A' | 'B' };
    const second = candidates[1];
    const ambiguous = !!second && (second.matchScore ?? 0) >= 0.9 * (top.matchScore ?? 0);
    routeId = top.id;
    suggested = top.suggestDirection;
    routeChoice = {
      how: 'matched',
      candidates: candidates.slice(0, 5),
      weak: ambiguous,
      why: cleanText(top.matchWhy || 'best match on the file cable ID and locations', 200),
    };
  }

  // With the route known, pick the fault against the as-built (see refinePick), and test whether an
  // undetected launch cable explains the trace better (see launch hypotheses below).
  const route = await getRoute(ctx, routeId);
  const dir = suggested
    ? { direction: suggested, why: `route match: ${suggested === 'B' ? "the file's locations are reversed against the route (shot from the B end)" : "the file's locations match the route ends"}` }
    : inferDirection(t, route);

  const hyps: Array<{ trace: AnalyzedTrace; launchM: number; note?: string }> = [{ trace: t, launchM: launchOf(t) }];
  const launchCand = !t.launch?.detected ? undetectedLaunchCandidate(t) : null;
  if (launchCand) {
    hyps.push({
      trace: { ...t, launch: { detected: true, xM: launchCand.xM, note: 'launch hypothesis from the as-built' } },
      launchM: launchCand.xM,
      note: `No launch cable was detected, but the as-built lines up when the reflective event at ${fmtM(launchCand.xM)} is taken as the launch cable end; treated as a ${fmtM(launchCand.xM)} launch. If there was no launch cable, pass launch_m 0.`,
    });
  }

  let best: { h: (typeof hyps)[number]; pick: RefinedPick; out: LocateOutcome; score: number; expectedEndM: number | null } | null = null;
  for (const h of hyps) {
    let expectedEndM: number | null = null;
    if (ctx.deps.expectedEndM) {
      try {
        const v = ctx.deps.expectedEndM(route, { iorUsed: t.meta.ior, lambdaNm: t.meta.wavelengthNm, launchM: h.launchM, direction: dir.direction });
        expectedEndM = v !== null && Number.isFinite(v) ? v : null;
      } catch {
        expectedEndM = null;
      }
    }
    let changes: FiberTypeChange[] = [];
    try {
      changes = ctx.deps.fiberTypeChanges?.(route, { iorUsed: t.meta.ior, lambdaNm: t.meta.wavelengthNm, launchM: h.launchM, direction: dir.direction }) ?? [];
    } catch {
      changes = [];
    }
    const pick = refinePick(ctx.deps, h.trace, expectedEndM, changes) ?? { fault: first, notes: [], lowSignal: false };
    let out: LocateOutcome;
    try {
      out = await locateEvent(ctx, { traceId: a.traceId, routeId, displayM: pick.fault.event.xM, direction: dir.direction, launchM: h.launchM });
    } catch (err) {
      if (h === hyps[0]) throw err;
      continue;
    }
    const cal = out.result.calibration;
    const score = cal?.matched?.length ?? 0; // known points (splice cases, patches) the trace lines up with
    // An alternative launch must explain at least two more known points than the analysis as-is.
    if (!best || score >= best.score + 2) best = { h, pick, out, score, expectedEndM };
  }
  const { pick, out, expectedEndM } = best!;
  const fault = pick.fault;
  out.event = fault.event;
  out.directionWhy = dir.why;
  const ab = asBuiltNote(out.route);
  out.notes = [...(best!.h.note ? [best!.h.note] : []), ...pick.notes, ...(ab ? [ab] : [])];
  const tt = best!.h.trace;

  const alternatives: LocateFaultOutcome['alternatives'] = [];
  for (const alt of (fault.alternatives ?? []).slice(0, 3)) {
    try {
      const r = runLocate(ctx, { ...out.input, displayM: alt.event.xM, route: out.route, traceEvents: tt.events });
      alternatives.push({ event: alt.event, why: cleanText(alt.why, 200), result: r });
    } catch (err) {
      alternatives.push({ event: alt.event, why: cleanText(alt.why, 200), error: cleanText((err as Error).message, 160) });
    }
  }

  const warnings = cleanList(
    [...out.notes, ...(out.result.warnings ?? []), ...(routeChoice.weak ? ['Route match is ambiguous: another route scored almost as high. Confirm the route.'] : [])],
    10,
    600,
  );
  let confidence: 'high' | 'medium' | 'low' = 'high';
  const unc = Math.max(out.result.uncertaintyFt?.minus ?? 0, out.result.uncertaintyFt?.plus ?? 0);
  if (warnings.length || !out.result.calibration?.used || unc > 150) confidence = 'medium';
  if (routeChoice.weak || pick.lowSignal || out.result.where.kind === 'past-end') confidence = 'low';

  return { ...out, fault, routeChoice, alternatives, warnings, confidence, expectedEndM };
}

// ───────────────────────────── fault pick against the as-built ─────────────────────────────

const fmtM = (v: number) => (Math.abs(v) >= 100 ? Math.round(v).toLocaleString('en-US') : v.toFixed(1)) + ' m';

export interface RefinedPick {
  fault: FaultPick;
  notes: string[];
  lowSignal: boolean;
}

/**
 * pickFaultEvent with the route's expected far end, plus guarded refinements that need the as-built.
 * They change nothing when the trace breaks short of the far end (the break is the answer):
 *  1. a loss step AT the expected far end is the far-end equipment (PON splitter, patch panel), not
 *     the fault: pick again without it;
 *  2. where the as-built records a fiber-type change at a splice, one-way losses there are shifted by
 *     half the backscatter difference (a "gainer" on one side, an exaggerated loss on the other):
 *     rank loss events by the corrected loss;
 *  3. if the fiber reaches the far end and nothing reaches the pick threshold: take the launch-end
 *     (FDP) connector when it is bad (>= 0.5 dB or reflectance >= -45 dB), else the largest
 *     (corrected) loss >= 0.15 dB, flagged low confidence.
 */
export function refinePick(
  deps: Pick<Deps, 'pickFaultEvent'>,
  t: AnalyzedTrace,
  expectedEndM: number | null,
  typeChanges: FiberTypeChange[] = [],
): RefinedPick | null {
  let fault: FaultPick;
  try {
    fault = deps.pickFaultEvent(t, expectedEndM !== null ? { prefer: 'auto', expectedEndM } : { prefer: 'auto' });
  } catch {
    return null;
  }
  const notes: string[] = [];
  // Marked by hand: the person's call stands; none of the refinements below second-guess it.
  if (fault.event.role === 'fault') return { fault, notes, lowSignal: false };
  if (expectedEndM === null) return { fault, notes, lowSignal: false };
  const W = resolutionM(t) ?? 10;
  const tolEnd = Math.max(0.02 * expectedEndM, 50, 4 * W, 2 * (t.meta.spacingM || 0));
  const nearEnd = (e: TraceEvent) => Math.abs(e.xM - expectedEndM) <= tolEnd;
  let tr = t;
  if (fault.event.type !== 'end' && nearEnd(fault.event)) {
    const far = fault.event;
    tr = { ...t, events: t.events.filter((e) => e.type === 'end' || !nearEnd(e)) };
    try {
      const again = deps.pickFaultEvent(tr, { prefer: 'auto', expectedEndM });
      notes.push(`The ${far.lossDb !== null ? far.lossDb.toFixed(2) + ' dB ' : ''}step at ${fmtM(far.xM)} is at the far end of the route (expected about ${fmtM(expectedEndM)}): taken as the far-end equipment (splitter or panel), not the fault.`);
      fault = { ...again, alternatives: [...(again.alternatives ?? []), { event: far, why: 'far-end equipment (splitter or panel) at the expected end of the route' }].slice(0, 4) };
    } catch {
      return { fault, notes, lowSignal: false };
    }
  }
  // A break short of the far end is the answer, unless the "end" is only the trace fading into the
  // noise (out of dynamic range): then the fiber may well continue and the fault is a loss.
  const fades = (e: TraceEvent) => e.flags.includes('in-noise') || e.flags.includes('near-noise');
  if (fault.event.type === 'end' && fault.event.xM < expectedEndM - tolEnd) {
    if (!fades(fault.event)) return { fault, notes, lowSignal: false };
    notes.push(`The trace fades into the noise at ${fmtM(fault.event.xM)}, short of the far end (about ${fmtM(expectedEndM)}): that is the end of the dynamic range, not necessarily a break. Use a longer pulse or more averaging to see the far end.`);
  }

  // The light reaches the far end: the fault is a loss. Rank candidates by (corrected) loss.
  const tolX = Math.max(2 * W, 5, 2 * (t.meta.spacingM || 0));
  const launchX = t.launch?.detected && t.launch.xM !== null ? (t.launch.xM as number) : null;
  const changeAt = (e: TraceEvent) => typeChanges.find((c) => Math.abs(c.displayM - e.xM) <= Math.max(3 * W, 15, 0.003 * e.xM)) ?? null;
  const ranked = tr.events
    .filter(
      (e) =>
        e.lossDb !== null &&
        e.type !== 'front' &&
        e.type !== 'end' &&
        e.type !== 'launch' &&
        !nearEnd(e) &&
        !(launchX !== null && e.xM <= launchX + tolX) &&
        !e.flags.includes('possible-ghost') &&
        !e.flags.includes('ignored') &&
        e.role !== 'splitter' &&
        !e.flags.includes('beyond-end') &&
        (e.type !== 'gain' || changeAt(e) !== null),
    )
    .map((e) => {
      const c = changeAt(e);
      return { e, c, loss: (e.lossDb as number) - (c ? c.offsetDb : 0) };
    });
  // A dissimilar-fiber splice that should read as a gain from this end but shows no event at all is
  // hiding its own loss: a good splice there would read about offsetDb (negative); reading nothing
  // means its true loss is about -offsetDb.
  for (const c of typeChanges) {
    if (c.offsetDb > -0.15) continue;
    if (tr.events.some((e) => e.type !== 'front' && Math.abs(c.displayM - e.xM) <= Math.max(3 * W, 15, 0.003 * c.displayM))) continue;
    if (nearEnd({ xM: c.displayM } as TraceEvent) || (launchX !== null && c.displayM <= launchX + tolX)) continue;
    const e: TraceEvent = { id: `asb-${c.structureId}`, source: 'engine', index: 0, xM: c.displayM, type: 'nonreflective', lossDb: 0, reflDb: null, saturated: false, attBeforeDbPerKm: null, flags: ['as-built-expected', 'no-event-on-trace'] };
    ranked.push({ e, c, loss: -c.offsetDb });
  }
  ranked.sort((a, b) => b.loss - a.loss);
  const corrected = ranked.filter((r) => r.c);
  const correctionNote = () =>
    `One-way losses at the fiber-type changes on the as-built are corrected for the backscatter difference (${corrected
      .map((r) =>
        r.e.flags.includes('no-event-on-trace')
          ? `${r.c!.spliceId} at ${r.c!.structureId}, ${r.c!.from} to ${r.c!.to}: no event on the trace where a good splice would read ${r.c!.offsetDb.toFixed(2)} dB, so about ${r.loss.toFixed(2)} dB of real loss`
          : `${r.c!.spliceId} at ${r.c!.structureId}, ${r.c!.from} to ${r.c!.to}: read ${(r.e.lossDb as number).toFixed(2)} dB, corrected ${r.loss.toFixed(2)} dB`,
      )
      .join('; ')}), using typical backscatter coefficients. Confirm with a bidirectional average.`;
  const asPick = (r: (typeof ranked)[number], why: string): FaultPick => ({
    event: r.e,
    why,
    alternatives: [...ranked.filter((x) => x !== r).slice(0, 2).map((x) => ({ event: x.e, why: `${x.loss.toFixed(2)} dB${x.c ? ' (corrected)' : ''} loss` })), { event: fault.event, why: 'the pick before the as-built correction' }]
      .filter((a) => a.event !== r.e)
      .slice(0, 3),
  });

  if (fault.event.type !== 'end') {
    const top = ranked[0];
    if (top && corrected.length && top.e.id !== fault.event.id) {
      const pickedCorr = ranked.find((r) => r.e.id === fault.event.id);
      if (!pickedCorr || top.loss > pickedCorr.loss) {
        notes.push(correctionNote());
        return { fault: asPick(top, `Largest loss after correcting for the fiber-type change on the as-built: ${top.loss.toFixed(2)} dB at ${fmtM(top.e.xM)}.`), notes, lowSignal: false };
      }
    }
    return { fault, notes, lowSignal: false };
  }

  // No clear fault: the light reaches the far end and nothing crosses the threshold.
  const launchEv = launchX !== null ? t.events.find((e) => e.type === 'launch' || (Math.abs(e.xM - launchX) < 1 && e.type !== 'front')) : undefined;
  const badLaunch = launchEv && ((launchEv.lossDb ?? 0) >= 0.5 || (launchEv.reflDb !== null && launchEv.reflDb >= -45)) ? launchEv : null;
  const top = ranked[0] && ranked[0].loss >= 0.15 ? ranked[0] : null;
  if (badLaunch && (!top || (badLaunch.lossDb ?? 0) >= top.loss)) {
    notes.push(`The fiber reaches the far end and no event in the plant reaches 0.5 dB; the launch-end connector (the FDP port) reads ${badLaunch.lossDb !== null ? badLaunch.lossDb.toFixed(2) + ' dB' : ''}${badLaunch.reflDb !== null ? ` at ${badLaunch.reflDb.toFixed(1)} dB reflectance` : ''}: clean and scope the FDP port and jumper first.`);
    return {
      fault: { event: badLaunch, why: 'Bad connection at the launch end (the FDP port): high loss or reflectance on the first connector after the launch cable.', alternatives: fault.alternatives ?? [] },
      notes,
      lowSignal: false,
    };
  }
  if (top) {
    if (top.c) notes.push(correctionNote());
    const strong = top.loss >= 0.5;
    if (!strong) notes.push(`The fiber reaches the far end and no event reaches 0.5 dB; this is the largest loss (${top.loss.toFixed(2)} dB). Low confidence: confirm from the other end or at another wavelength.`);
    return { fault: asPick(top, `Largest ${top.c ? 'corrected ' : ''}loss on a fiber that reaches its far end: ${top.loss.toFixed(2)} dB at ${fmtM(top.e.xM)}.`), notes, lowSignal: !strong };
  }
  notes.push('The fiber reaches the far end and no event reaches 0.15 dB: no clear fault on this trace. Check the far-end equipment, the other wavelength, and the connectors at both ends.');
  return { fault, notes, lowSignal: true };
}

/** First reflective connector-like event where a launch cable end would be (100 m to 5 km), if the analysis did not call one. */
export function undetectedLaunchCandidate(t: AnalyzedTrace): TraceEvent | null {
  // A person has already said where the launch is (or that the engine's launch is something else).
  if (t.labels?.some((l) => l.role === 'launch' || l.engineType === 'launch')) return null;
  const evs = [...(t.events ?? [])].sort((a, b) => a.xM - b.xM);
  const c = evs.find((e) => e.type !== 'front' && e.type !== 'end' && e.reflDb !== null && e.xM >= 100 && e.xM <= 5000 && !e.flags.includes('possible-ghost') && !e.role);
  return c ?? null;
}

/** Ground feet from the A end for a reported span/offset or structure (for checks and judging). */
export function groundOfReport(route: PlantRoute, r: { span_from: string; span_to?: string | null; offset_ft?: number; structure?: string | null }): number | null {
  const g = routeGround(route);
  if (r.structure) {
    const s = g.get(r.structure);
    if (s) return s.groundFt;
  }
  const from = g.get(r.span_from);
  if (!from) return null;
  const off = Number.isFinite(r.offset_ft) ? (r.offset_ft as number) : 0;
  const to = r.span_to ? g.get(r.span_to) : undefined;
  if (to && to.index < from.index) return from.groundFt - off;
  return from.groundFt + off;
}
