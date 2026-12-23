/**
 * Span definition: which part of a trace is the fiber under test, and what it loses end to end.
 *
 * A launch cable in front of the fiber and a receive (tail) cable after it put backscatter on both
 * sides of the first and the last connector of the fiber, so the OTDR can measure those two
 * connectors (grade them) and the span loss can include them. Without a launch cable the first
 * connector sits in the front dead zone; without a receive cable the last connector has no
 * backscatter after it. Both are then left out of the span loss, with a warning.
 *
 * defineSpan(trace, opts) finds the span start (the launch cable end) and the span end (the receive
 * cable start) from, in order: the options (an event id or a display distance, snapped to the nearest
 * event), the trace's labels (a 'launch' event, an 'end' event), the analysis (trace.launch, trace.endM),
 * else the front panel and the far end. It measures the span loss two ways and shows both:
 *
 *  1. level method: straight lines (least squares, IEC 61746 style) fitted to the backscatter on
 *     each side of the span start and the span end, extrapolated to the event, and subtracted
 *     (display dB are one-way dB, so the level difference is the loss);
 *  2. sum method: the event losses inside the span, plus each section's length x its attenuation,
 *     plus the two end connectors when they are in the span.
 *
 * All distances are display metres (the IOR set on the unit); the fiber length needs the fiber's true
 * group index (opts.groupIndex). Pure and deterministic; every number is in `steps`.
 *
 * Owner: span / pass-fail module.
 */
import type { AnalyzedTrace, SorFile, TraceEvent } from '../contract.js';
import { BSEngine } from '../engine.js';
import { fmtDist as fm } from '../units.js';
import { clearOfRiseM } from '../trace/end-doubt.js';

/* eslint-disable @typescript-eslint/no-explicit-any */

export class SpanError extends Error {
  constructor(message: string) { super(message); this.name = 'SpanError'; }
}

/** The trace itself shows no fiber to grade: no cable setting of the caller's is wrong, so it is an answer and no refusal. */
export class NoSpanError extends SpanError {}

/** Trace samples in display dB, with the display distance of sample 0. */
export interface SpanSamples { samplesDb: ArrayLike<number>; spacingM: number; offsetM?: number }

export interface SpanOptions {
  /** the end of the launch cable (the first connector of the fiber under test): an event id or a display distance (m) */
  launchEnd?: string | number;
  /** the start of the receive cable (the last connector of the fiber under test): an event id or a display distance (m) */
  receiveStart?: string | number;
  /** receive cable length (display m): the receive start is this far before the far end */
  receiveCableM?: number;
  /** true group index of the fiber under test at this wavelength (cable spec), for the fiber length */
  groupIndex?: number;
  /** trace samples for the level method; else the parsed file, else trace.result (analyzeTrace keepResult) */
  samples?: SpanSamples;
  sor?: SorFile;
}

export interface SpanStep { step: string; value: number; unit: string; note: string }

export interface SpanEnd {
  xM: number;
  eventId: string | null;
  source: 'option-event' | 'option-distance' | 'option-length' | 'label' | 'engine' | 'front' | 'far-end';
  /** a launch (start) or receive (end) cable is on the other side, so this connector can be measured and graded */
  cable: boolean;
  note: string;
}

export interface SpanSection {
  fromM: number; toM: number; lengthM: number;
  attDbPerKm: number | null;
  attSource: 'otdr' | 'fit' | 'median' | 'none';
  /** one standard error of attDbPerKm, when it is this code's own fit (attSource 'fit') */
  attSeDbPerKm?: number;
  /**
   * The slope read again from past the long dead zone, `skipM` into the section, when the section starts at the port or at a
   * reflection and this code fitted it: the trace can still be falling from the reflection where the first line starts. Given
   * only when it reads less than attDbPerKm, or cannot be read (null: too little fiber past it).
   */
  late?: { skipM: number; attDbPerKm: number | null };
  lossDb: number | null;
  /** event at the end of the section (whose "attenuation before" it is), when there is one */
  endEventId: string | null;
}

export interface SpanLevelFit { name: string; fromM: number; toM: number; samples: number; atM: number; levelDb: number; slopeDbPerKm: number; seDb: number }

export interface Span {
  start: SpanEnd;
  end: SpanEnd;
  /** display metres */
  lengthM: number;
  /** fiber metres (display x IOR on the unit / group index), when opts.groupIndex is given */
  fiberLengthM: number | null;
  groupIndex: number | null;
  iorUsed: number;
  wavelengthNm: number;
  pulseNs: number;
  loss: {
    /** level method, end to end: includes the launch-end connector when there is a launch cable and the receive-start connector when there is a receive cable */
    levelDb: number | null;
    /** one standard error of levelDb from the two line fits, dB */
    levelUncertaintyDb: number | null;
    /** level method between just after the launch end and just before the receive start (the fiber and the events inside, no end connectors) */
    fiberOnlyLevelDb: number | null;
    /** sum method: event losses inside + sections, plus the end connectors that levelDb includes */
    sumDb: number | null;
    includesLaunchConnector: boolean;
    includesReceiveConnector: boolean;
    /** the end connectors: the OTDR's event loss, and the loss measured from the two fits either side */
    launchConnector: { eventDb: number | null; levelDb: number | null } | null;
    receiveConnector: { eventDb: number | null; levelDb: number | null } | null;
    /** levelDb - sumDb */
    differenceDb: number | null;
    /** the part of levelDb that only one of the two lines before the end reads (stopAt); a FAIL needs both */
    oneLineDb?: number;
  };
  /** a receive cable was given and the trace reaches it (ok), or ends before it (brokenAtM, display m) */
  continuity: { ok: boolean; brokenAtM: number | null; note: string };
  /** events strictly inside the span (graded by grade()) */
  events: TraceEvent[];
  launchEvent: TraceEvent | null;
  receiveEvent: TraceEvent | null;
  /** events not in the span, and why */
  excluded: Array<{ event: TraceEvent; why: string }>;
  sections: SpanSection[];
  fits: SpanLevelFit[];
  steps: SpanStep[];
  /** without a launch cable: how far past the port the trace can still be falling from it (a loss there can go unseen) */
  portDeadM?: number;
  warnings: string[];
}

// ───────────────────────────── formatting

const f2 = (v: number) => v.toFixed(2);
const f3 = (v: number) => v.toFixed(3);

// ───────────────────────────── shared helpers (also used by quality.ts)

export const isGhost = (e: TraceEvent) => e.role === 'ghost' || e.flags.includes('possible-ghost') || e.flags.includes('ignored');
export const isReflective = (e: TraceEvent) => e.reflDb !== null || e.saturated || e.type === 'reflective' || e.type === 'front';

/** Engine nominal dead zones (display m) for a pulse and wavelength: event, attenuation, attenuation after a saturating reflection. */
export function deadZonesFor(pulseNs: number, wavelengthNm: number): { edz: number; adz: number; adzSat: number; widthM: number } {
  const lam = wavelengthNm > 0 ? wavelengthNm : 1550;
  let dz: any = null;
  try { dz = BSEngine.deadZones(pulseNs, lam); } catch { dz = null; }
  const W = BSEngine.pulseWidthM(pulseNs, 1.468);
  return { edz: dz?.edz ?? 1.1 * W, adz: dz?.adz ?? 2.2 * W, adzSat: dz?.adzSat ?? 7 * W, widthM: W };
}

/** Samples in display dB with the display distance of sample 0, from the options, the file, or the kept engine Result. */
export function samplesFor(t: AnalyzedTrace, opts: { samples?: SpanSamples; sor?: SorFile | null }): { y: ArrayLike<number>; dx: number; x0: number } | null {
  if (opts.samples && opts.samples.spacingM > 0 && opts.samples.samplesDb.length > 0) return { y: opts.samples.samplesDb, dx: opts.samples.spacingM, x0: opts.samples.offsetM ?? 0 };
  const sor = opts.sor;
  if (sor && sor.data && sor.data.spacingM > 0 && sor.data.samplesDb.length > 0) {
    return { y: sor.data.samplesDb, dx: sor.data.spacingM, x0: (sor.data as any).offsetM ?? 0 };
  }
  const r = t.result as any;
  if (r && r.trace && r.dx > 0 && r.n > 0) return { y: r.trace, dx: r.dx, x0: Number.isFinite(r.x0M) ? r.x0M : 0 };
  return null;
}

const K5 = Math.LN10 / 5;
/** Mean level (display dB, averaged as power) over display metres [a, b), or null when fewer than 4 samples. */
export function meanLevel(s: { y: ArrayLike<number>; dx: number; x0: number }, a: number, b: number): { db: number; n: number } | null {
  const i0 = Math.max(0, Math.ceil((a - s.x0) / s.dx)), i1 = Math.min(s.y.length, Math.floor((b - s.x0) / s.dx));
  if (i1 - i0 < 4) return null;
  let acc = 0;
  for (let i = i0; i < i1; i++) acc += Math.exp(K5 * s.y[i]);
  return { db: Math.log(acc / (i1 - i0)) / K5, n: i1 - i0 };
}

interface Fit { a: number; b: number; n: number; slopeSe: number; slopePerM: number; at: (x: number) => number; se: (x: number) => number }
/** Least-squares line through the samples in display metres [a, b]; null with fewer than 8 samples. */
export function fitLine(s: { y: ArrayLike<number>; dx: number; x0: number }, a: number, b: number): Fit | null {
  const i0 = Math.max(0, Math.ceil((a - s.x0) / s.dx)), i1 = Math.min(s.y.length - 1, Math.floor((b - s.x0) / s.dx));
  const n = i1 - i0 + 1;
  if (!(n >= 8)) return null;
  let sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (let i = i0; i <= i1; i++) {
    const x = s.x0 + i * s.dx, y = s.y[i];
    sx += x; sy += y; sxx += x * x; sxy += x * y;
  }
  const mx = sx / n, my = sy / n;
  const vxx = sxx - n * mx * mx;
  if (!(vxx > 0)) return null;
  const slope = (sxy - n * mx * my) / vxx;
  let rss = 0;
  for (let i = i0; i <= i1; i++) { const x = s.x0 + i * s.dx; const r = s.y[i] - (my + slope * (x - mx)); rss += r * r; }
  const s2 = n > 2 ? rss / (n - 2) : 0;
  return {
    a: s.x0 + i0 * s.dx, b: s.x0 + i1 * s.dx, n, slopePerM: slope, slopeSe: Math.sqrt(s2 / vxx),
    at: (x: number) => my + slope * (x - mx),
    se: (x: number) => Math.sqrt(s2 * (1 / n + ((x - mx) ** 2) / vxx)),
  };
}

function eventsById(t: AnalyzedTrace): Map<string, TraceEvent> {
  const m = new Map<string, TraceEvent>();
  for (const e of [...(t.events ?? []), ...(t.sorEvents ?? []), ...(t.engineEvents ?? [])]) if (e && !m.has(e.id)) m.set(e.id, e);
  return m;
}

// ───────────────────────────── defineSpan

export function defineSpan(t: AnalyzedTrace, opts: SpanOptions = {}): Span {
  const steps: SpanStep[] = [];
  const warnings: string[] = [];
  const warn = (m: string) => { if (!warnings.includes(m)) warnings.push(m); };
  const step = (s: string, value: number, unit: string, note: string) => steps.push({ step: s, value, unit, note });

  const lam = t.meta.wavelengthNm;
  const pulseNs = t.meta.pulseNs;
  const ior = t.meta.ior;
  const dx = t.meta.spacingM > 0 ? t.meta.spacingM : 1;
  const W = BSEngine.pulseWidthM(pulseNs, ior >= 1.3 && ior <= 1.7 ? ior : 1.4682);
  const dz = deadZonesFor(pulseNs, lam);
  const tolSnap = Math.max(2 * W, 5, 2 * dx);
  const tolIn = Math.max(W, 2 * dx, 1);
  const byId = eventsById(t);
  const all = (t.events ?? []).slice().sort((a, b) => a.xM - b.xM);
  const real = all.filter((e) => !isGhost(e) && !e.flags.includes('not-reproduced'));
  const front = all.find((e) => e.type === 'front') ?? null;
  const frontX = front ? front.xM : 0;

  const byIdOrThrow = (id: string, what: string): TraceEvent => {
    const e = byId.get(id);
    if (!e) throw new SpanError(`There is no event ${id} on this trace (${what}).`);
    if (e.type === 'front') throw new SpanError(`${id} is the OTDR front panel; the ${what} is a connector after it.`);
    return e;
  };
  const nearest = (x: number, pred: (e: TraceEvent) => boolean = () => true): TraceEvent | null => {
    let best: TraceEvent | null = null;
    for (const e of real) {
      if (e.type === 'front' || !pred(e)) continue;
      const d = Math.abs(e.xM - x);
      if (d <= tolSnap && (!best || d < Math.abs(best.xM - x) || (d === Math.abs(best.xM - x) && e.source === 'sor'))) best = e;
    }
    return best;
  };

  // ── far end of the fiber (for the receive cable length and the fallback)
  const labeledEnd = all.find((e) => e.role === 'end') ?? null;
  let farEndX: number | null = labeledEnd ? labeledEnd.xM : t.endM;
  let farEndEvent: TraceEvent | null = labeledEnd ?? (farEndX !== null ? nearest(farEndX, (e) => e.type === 'end') ?? nearest(farEndX) : null);

  // ── span start: the launch cable end
  let start: SpanEnd;
  let launchEvent: TraceEvent | null = null;
  const lo = opts.launchEnd;
  if (typeof lo === 'string') {
    launchEvent = byIdOrThrow(lo, 'launch cable end');
    start = { xM: launchEvent.xM, eventId: launchEvent.id, source: 'option-event', cable: true, note: `Launch cable end given as event ${launchEvent.id}.` };
  } else if (typeof lo === 'number') {
    if (!Number.isFinite(lo) || lo < 0) throw new SpanError(`The launch cable end must be a distance of ${fm(0)} or more (got ${String(lo)}).`);
    launchEvent = nearest(lo);
    if (launchEvent) start = { xM: launchEvent.xM, eventId: launchEvent.id, source: 'option-distance', cable: lo > 0 || launchEvent.type === 'launch', note: `Launch cable end given as ${fm(lo)}: the nearest event is ${launchEvent.id} at ${fm(launchEvent.xM)}.` };
    else {
      start = { xM: lo, eventId: null, source: 'option-distance', cable: lo > 0, note: `Launch cable end given as ${fm(lo)}; no event within ${fm(tolSnap)}, so the span starts at that distance.` };
      warn(`No event within ${fm(tolSnap)} of the launch cable end you gave (${fm(lo)}): the span starts there, but the first connector's loss cannot be read from the event table. Check the launch cable length.`);
    }
  } else {
    const labeled = all.find((e) => e.role === 'launch') ?? null;
    if (labeled) {
      launchEvent = labeled;
      start = { xM: labeled.xM, eventId: labeled.id, source: 'label', cable: true, note: `Labeled by hand: ${labeled.id} is the end of the launch cable.` };
    } else if (t.launch?.detected && t.launch.xM !== null) {
      launchEvent = nearest(t.launch.xM, (e) => e.type === 'launch') ?? nearest(t.launch.xM);
      const x = launchEvent ? launchEvent.xM : t.launch.xM;
      start = { xM: x, eventId: launchEvent?.id ?? null, source: 'engine', cable: true, note: t.launch.note };
    } else {
      start = { xM: frontX, eventId: null, source: 'front', cable: false, note: 'No launch cable: the span starts at the OTDR front panel.' };
      warn(`No launch cable: the span starts at the OTDR front panel, so the first connector of the fiber is inside the front dead zone (about ${fm(dz.adzSat)} after a strong reflection at ${pulseNs} ns). Its loss cannot be measured or graded and is not in the span loss. Shoot again with a launch cable, or give the launch cable end if there was one.`);
    }
  }

  // ── span end: the receive cable start
  let end: SpanEnd;
  let receiveEvent: TraceEvent | null = null;
  const ro = opts.receiveStart;
  if (typeof ro === 'string') {
    receiveEvent = byIdOrThrow(ro, 'receive cable start');
    end = { xM: receiveEvent.xM, eventId: receiveEvent.id, source: 'option-event', cable: true, note: `Receive cable start given as event ${receiveEvent.id}.` };
  } else if (typeof ro === 'number' || (opts.receiveCableM !== undefined && opts.receiveCableM !== null)) {
    let x: number;
    let how: string;
    if (typeof ro === 'number') {
      if (!Number.isFinite(ro) || ro < 0) throw new SpanError(`The receive cable start must be a distance of ${fm(0)} or more (got ${String(ro)}).`);
      x = ro;
      how = `given as ${fm(ro)}`;
    } else {
      const rc = opts.receiveCableM as number;
      if (!Number.isFinite(rc) || rc <= 0) throw new SpanError(`The receive cable length must be more than ${fm(0)} (got ${String(rc)}).`);
      if (farEndX === null) throw new SpanError('The trace has no far end, so a receive cable length cannot place the receive start: give the receive start as an event or a distance.');
      x = farEndX - rc;
      how = `${fm(rc)} before the far end at ${fm(farEndX)} = ${fm(x)}`;
      step('Receive cable start', x, 'm', `far end ${fm(farEndX)} - receive cable ${fm(rc)}`);
    }
    receiveEvent = nearest(x, (e) => e.type !== 'end');
    const src: SpanEnd['source'] = typeof ro === 'number' ? 'option-distance' : 'option-length';
    if (receiveEvent) end = { xM: receiveEvent.xM, eventId: receiveEvent.id, source: src, cable: true, note: `Receive cable start ${how}: the nearest event is ${receiveEvent.id} at ${fm(receiveEvent.xM)}.` };
    else {
      end = { xM: x, eventId: null, source: src, cable: true, note: `Receive cable start ${how}; no event within ${fm(tolSnap)}, so the span ends at that distance.` };
      warn(`No event within ${fm(tolSnap)} of the receive cable start (${fm(x)}): the span ends there, but the last connector's loss cannot be read from the event table. Check the receive cable length.`);
    }
  } else if (labeledEnd) {
    end = { xM: labeledEnd.xM, eventId: labeledEnd.id, source: 'label', cable: false, note: `Labeled by hand: ${labeledEnd.id} is the far end; no receive cable.` };
    receiveEvent = labeledEnd;
  } else if (farEndX !== null) {
    receiveEvent = farEndEvent;
    end = { xM: receiveEvent ? receiveEvent.xM : farEndX, eventId: receiveEvent?.id ?? null, source: 'far-end', cable: false, note: 'No receive cable given: the span ends at the far end of the fiber.' };
  } else {
    const last = real.filter((e) => e.type !== 'front' && !e.flags.includes('beyond-end')).pop();
    if (!last) throw new NoSpanError('No end of the fiber and no event after the OTDR port was found on this trace, so there is no stretch of fiber to grade. If the plot shows where the fiber ends, add an event there; otherwise check the range, the pulse width and the averaging time, and shoot again.');
    receiveEvent = last;
    farEndX = last.xM;
    farEndEvent = last;
    end = { xM: last.xM, eventId: last.id, source: 'far-end', cable: false, note: `The trace has no clear far end; the span ends at the last event, ${last.id}.` };
    warn(`The trace has no clear far end (it may run past the range or into the noise); the span ends at the last event, ${last.id} at ${fm(last.xM)}.`);
  }
  if (!end.cable) {
    if (receiveEvent && receiveEvent === launchEvent) receiveEvent = null;
    warn('No receive cable: the span ends at the far end of the fiber. The last connector has no backscatter after it, so its loss cannot be measured or graded and is not in the span loss. Shoot again with a receive cable at the far end to grade it.');
  }
  // a receive cable given past the point where the trace ends: the fiber is broken inside the span
  let brokenAtM: number | null = null;
  if (end.cable && farEndX !== null) {
    if (end.xM > farEndX + tolSnap) {
      brokenAtM = farEndX;
      warn(`The trace ends at ${fm(farEndX)}, before the receive cable start at ${fm(end.xM)}: the fiber is broken (or badly bent) ${fm(end.xM - farEndX)} before the receive cable, or the receive cable start is wrong. The span loss cannot be measured past the break.`);
    } else if (end.xM >= farEndX - 0.5 * tolIn) {
      end.cable = false;
      warn(`The receive cable start (${fm(end.xM)}) is at the far end of the fiber (${fm(farEndX)}): treated as no receive cable.`);
    }
  }
  if (!(end.xM > start.xM + tolIn)) {
    if (opts.launchEnd === undefined && opts.receiveStart === undefined && opts.receiveCableM === undefined) {
      throw new NoSpanError(`The last event on this trace is the end of the launch cable (${fm(start.xM)}), and no end of the fiber was found after it, so there is no stretch of fiber to grade. If the plot shows where the fiber ends, add an event there; if that event is not the end of a launch cable, change its label. Otherwise shoot again with a longer range.`);
    }
    throw new SpanError(`The span end (${fm(end.xM)}) must come after the span start (${fm(start.xM)}): check the launch cable end and the receive cable start.`);
  }
  if (launchEvent && receiveEvent && launchEvent.id === receiveEvent.id) throw new SpanError(`The launch cable end and the receive cable start are the same event (${launchEvent.id}).`);

  step('Span start', start.xM, 'm', `${start.eventId ? start.eventId + ', ' : ''}${start.source === 'front' ? 'OTDR front panel (no launch cable)' : 'launch cable end'} (${start.source})`);
  step('Span end', end.xM, 'm', `${end.eventId ? end.eventId + ', ' : ''}${end.cable ? 'receive cable start' : 'far end (no receive cable)'} (${end.source})`);
  const lengthM = end.xM - start.xM;
  step('Span length (display)', lengthM, 'm', `${fm(end.xM)} - ${fm(start.xM)}`);
  let fiberLengthM: number | null = null;
  let gi: number | null = null;
  if (opts.groupIndex !== undefined) {
    if (!(opts.groupIndex >= 1.4 && opts.groupIndex <= 1.55)) throw new SpanError(`Group index ${String(opts.groupIndex)} is not plausible (1.40 to 1.55).`);
    gi = opts.groupIndex;
    fiberLengthM = (lengthM * ior) / gi;
    step('Span length (fiber)', fiberLengthM, 'm', `display ${fm(lengthM)} x IOR on the unit ${ior.toFixed(4)} / fiber group index ${gi.toFixed(4)}`);
  }

  // ── which events are in the span
  const inside: TraceEvent[] = [];
  const excluded: Span['excluded'] = [];
  for (const e of all) {
    if (e === launchEvent || e === receiveEvent) continue;
    if (e.type === 'front') { excluded.push({ event: e, why: 'The OTDR front panel.' }); continue; }
    if (e.xM < start.xM - tolIn) { excluded.push({ event: e, why: start.cable ? `Inside the launch cable (before the span start at ${fm(start.xM)}).` : `Before the span start at ${fm(start.xM)}.` }); continue; }
    if (e.xM > end.xM + tolIn) { excluded.push({ event: e, why: end.cable ? `Inside the receive cable (after the span end at ${fm(end.xM)}).` : `Past the far end at ${fm(end.xM)}.` }); continue; }
    if (Math.abs(e.xM - start.xM) <= tolIn || Math.abs(e.xM - end.xM) <= tolIn) {
      excluded.push({ event: e, why: `At the span ${Math.abs(e.xM - start.xM) <= tolIn ? 'start' : 'end'} (within ${fm(tolIn)}): the same connector seen twice.` });
      continue;
    }
    if (isGhost(e)) { excluded.push({ event: e, why: e.role === 'ghost' ? 'Labeled by hand as a ghost (not a real event).' : 'A possible ghost (double bounce between strong reflections), not a real event.' }); continue; }
    if (e.flags.includes('not-reproduced')) { excluded.push({ event: e, why: 'Found by the independent analysis only and not reproduced by a second measurement.' }); continue; }
    inside.push(e);
  }
  for (const e of inside) {
    // (the end of a record that ends before the trace reaches the noise floor is where the record stops, not a break)
    if (e.type === 'end' && e.flags.includes('end-of-record') && end.cable && brokenAtM === null) {
      warn(`The record ends at ${fm(e.xM)} (${e.id}), before the receive cable start at ${fm(end.xM)}, and the trace is still on the fiber there: the range is shorter than the span, so the span loss cannot be measured to the receive cable. Shoot again with a longer range (1.5 to 2 times the fiber length).`);
      continue;
    }
    if (e.type === 'end' && end.cable && brokenAtM === null) {
      brokenAtM = e.xM;
      warn(`The trace ends at ${fm(e.xM)} (${e.id}), inside the span and before the receive cable: the fiber is broken there, or the receive cable start is wrong. The span loss cannot be measured past the break.`);
    }
    if (e.lossDb !== null && e.lossDb < 0) warn(`A gain of ${f2(-e.lossDb)} dB at ${fm(e.xM)} (${e.id}): a one-way reading (the fiber after it scatters more light), not a real gain. The true loss needs the average of shots from both ends.`);
  }

  // ── samples and the level fits
  const S = samplesFor(t, opts);
  const beforeM = Math.max(W, 3 * dx);
  // The end of the span can be placed inside its own reflection, and a fit that runs into the rise reads the fiber better than
  // it is: the line is fitted to the end and to where the rise starts, and the one that reads the greater loss counts.
  const beforeEnd = [...all].reverse().find((e) => e.xM < end.xM - 2 * dx) ?? null;
  const endClearM = S ? clearOfRiseM(S, end.xM, W, beforeEnd?.xM ?? start.xM) : end.xM;
  /**
   * Where a fit before the end stops: at the end, or where its reflection starts when that line reads the greater loss; and by
   * how much the greater reading is over the other: one line alone takes a span loss PASS away, but makes no FAIL (grade.ts).
   */
  const stopAt = (fit: (toM: number) => Fit | null, lossOf: (f: Fit) => number): { toM: number; over: number } => {
    if (endClearM >= end.xM) return { toM: end.xM, over: 0 };
    const whole = fit(end.xM), clear = fit(endClearM);
    return { toM: clear && (!whole || lossOf(clear) > lossOf(whole)) ? endClearM : end.xM, over: clear && whole ? Math.abs(lossOf(clear) - lossOf(whole)) : 0 };
  };
  let oneLineDb = 0; // the part of the span loss (dB) that only one of the two lines reads
  const afterM = (e: TraceEvent | null): number => {
    if (!e) return Math.max(dz.adz, 2 * W) + 2 * dx;
    if (e.type === 'front' || e.saturated || (e.reflDb !== null && e.reflDb >= -30)) return dz.adzSat + 2 * dx;
    if (isReflective(e) || e.type === 'launch') return dz.adz + 2 * dx;
    return dz.edz + W + 2 * dx;
  };
  const longDeadM = dz.adzSat + 2 * dx;
  const cap = Math.max(100, 30 * W);
  const fits: SpanLevelFit[] = [];
  const doFit = (name: string, a: number, b: number, atX: number, what: string): Fit | null => {
    if (!S) return null;
    if (!(b - a >= Math.max(W, 4 * dx))) {
      warn(`Not enough clean backscatter ${what} (${fm(Math.max(0, b - a))} between the dead zone and the next event) to fit a line: the level method is not available there.`);
      return null;
    }
    const f = fitLine(S, a, b);
    if (!f) { warn(`Not enough samples ${what} to fit a line: the level method is not available there.`); return null; }
    fits.push({ name, fromM: f.a, toM: f.b, samples: f.n, atM: atX, levelDb: f.at(atX), slopeDbPerKm: -f.slopePerM * 1000, seDb: f.se(atX) });
    step(name, f.at(atX), 'dB', `least-squares line over ${fm(f.a)} to ${fm(f.b)} (${f.n} samples, slope ${f3(-f.slopePerM * 1000)} dB/km), extrapolated to ${fm(atX)}`);
    return f;
  };
  const before = (x: number) => [...real].reverse().find((e) => e.xM < x - tolIn && e !== launchEvent && e !== receiveEvent) ?? null;
  const after = (x: number) => real.find((e) => e.xM > x + tolIn && e !== launchEvent && e !== receiveEvent) ?? null;
  const firstIn = inside.find((e) => !isGhost(e)) ?? null;
  const lastIn = [...inside].reverse().find((e) => !isGhost(e)) ?? null;

  let fA: Fit | null = null, fB: Fit | null = null, fC: Fit | null = null, fD: Fit | null = null;
  if (S) {
    if (start.cable) {
      const prev = before(start.xM) ?? front;
      const hi = start.xM - beforeM;
      const loA = Math.max(prev ? prev.xM + afterM(prev) : frontX + dz.adzSat, hi - cap);
      fA = doFit('Level before the span start (launch cable side)', loA, hi, start.xM, 'in the launch cable before its end');
    }
    {
      const a = start.xM + (start.cable ? afterM(launchEvent) : Math.max(dz.adzSat, afterM(front)));
      const stop = firstIn ? { toM: firstIn.xM, over: 0 } : stopAt((x) => fitLine(S, a, Math.min(x - beforeM, a + cap)), (f) => f.at(start.xM)), nextX = stop.toM;
      if (!start.cable) oneLineDb += stop.over;
      fB = doFit('Level after the span start (fiber side)', a, Math.min(nextX - beforeM, a + cap), start.xM, 'just after the span start');
    }
    if (brokenAtM === null) {
      const prevX = lastIn ? lastIn.xM + afterM(lastIn) : start.xM + (start.cable ? afterM(launchEvent) : Math.max(dz.adzSat, afterM(front)));
      const stop = stopAt((x) => fitLine(S, Math.max(prevX, x - beforeM - cap), x - beforeM), (f) => -f.at(end.xM)), b = stop.toM - beforeM;
      if (!end.cable) oneLineDb += stop.over;
      fC = doFit('Level before the span end (fiber side)', Math.max(prevX, b - cap), b, end.xM, 'just before the span end');
    }
    if (end.cable && brokenAtM === null) {
      const a = end.xM + afterM(receiveEvent);
      const nx = after(end.xM);
      const limit = nx ? nx.xM - beforeM : (farEndX !== null ? farEndX - beforeM : S.x0 + (S.y.length - 1) * S.dx);
      fD = doFit('Level after the span end (receive cable side)', a, Math.min(limit, a + cap), end.xM, 'in the receive cable after its start');
    }
  } else {
    warn('No trace samples were given (pass the parsed file or keep the engine result), so only the sum method is shown.');
  }

  const LA = fA?.at(start.xM) ?? null, LB = fB?.at(start.xM) ?? null, LC = fC?.at(end.xM) ?? null, LD = fD?.at(end.xM) ?? null;
  const includesLaunchConnector = start.cable;
  const includesReceiveConnector = end.cable;
  const top = includesLaunchConnector ? LA : LB;
  const bottom = includesReceiveConnector ? LD : LC;
  const levelDb = top !== null && bottom !== null ? top - bottom : null;
  const seTop = includesLaunchConnector ? fA?.se(start.xM) : fB?.se(start.xM);
  const seBot = includesReceiveConnector ? fD?.se(end.xM) : fC?.se(end.xM);
  const levelUncertaintyDb = levelDb !== null && seTop !== undefined && seBot !== undefined ? Math.sqrt(seTop ** 2 + seBot ** 2) : null;
  const fiberOnlyLevelDb = LB !== null && LC !== null ? LB - LC : null;
  const launchConnLevel = LA !== null && LB !== null ? LA - LB : null;
  const receiveConnLevel = LC !== null && LD !== null ? LC - LD : null;
  if (launchConnLevel !== null) step('Launch-end connector (level)', launchConnLevel, 'dB', `${f3(LA!)} - ${f3(LB!)} (launch cable side minus fiber side at ${fm(start.xM)})`);
  if (receiveConnLevel !== null) step('Receive-start connector (level)', receiveConnLevel, 'dB', `${f3(LC!)} - ${f3(LD!)} (fiber side minus receive cable side at ${fm(end.xM)})`);
  if (fiberOnlyLevelDb !== null) step('Span loss, fiber only (level)', fiberOnlyLevelDb, 'dB', `${f3(LB!)} - ${f3(LC!)}: just after the launch end to just before the receive start`);
  if (levelDb !== null) {
    const what = `${includesLaunchConnector ? 'with' : 'without'} the launch-end connector, ${includesReceiveConnector ? 'with' : 'without'} the receive-start connector`;
    step('Span loss, end to end (level)', levelDb, 'dB', `${f3(top!)} - ${f3(bottom!)} (${what}; +/- ${f3(levelUncertaintyDb ?? 0)} dB from the fits)`);
  }

  // ── sections and the sum method
  const edges: Array<{ x: number; e: TraceEvent | null }> = [{ x: start.xM, e: launchEvent }];
  for (const e of inside) if (e.type !== 'end') edges.push({ x: e.xM, e });
  edges.push({ x: end.xM, e: receiveEvent && Math.abs(receiveEvent.xM - end.xM) <= tolIn ? receiveEvent : null });
  const known = edges.slice(1).map((g) => g.e?.attBeforeDbPerKm).filter((v): v is number => v !== null && v !== undefined && Number.isFinite(v) && v > 0);
  const medianAtt = known.length ? known.slice().sort((p, q) => p - q)[Math.floor(known.length / 2)] : null;
  const sections: SpanSection[] = [];
  for (let i = 1; i < edges.length; i++) {
    const a = edges[i - 1], b = edges[i];
    const len = b.x - a.x;
    let att: number | null = b.e?.attBeforeDbPerKm ?? null;
    let src: SpanSection['attSource'] = att !== null && att > 0 ? 'otdr' : 'none', attSe: number | null = null;
    let late: SpanSection['late'];
    if (src === 'none') {
      att = null;
      if (S) {
        const from = a.x + afterM(a.e), toEnd = i === edges.length - 1 ? stopAt((x) => fitLine(S, from, x - beforeM), (g) => -g.slopePerM).toM : b.x;
        const f = fitLine(S, from, toEnd - beforeM);
        // (the trace can still be falling from the port or from the reflection there: the slope past the long dead zone is the second reading)
        if (f && a.x + longDeadM > from && ((i === 1 && !start.cable) || (a.e && (isReflective(a.e) || a.e.type === 'launch')))) {
          const g = fitLine(S, a.x + longDeadM, toEnd - beforeM);
          late = { skipM: longDeadM, attDbPerKm: g && g.b - g.a >= Math.max(10 * W, 100) ? -g.slopePerM * 1000 : null };
        }
        if (f && f.b - f.a >= Math.max(10 * W, 100)) { att = -f.slopePerM * 1000; attSe = f.slopeSe * 1000; src = 'fit'; }
      }
      if (att === null && medianAtt !== null) { att = medianAtt; src = 'median'; }
    }
    const loss = att !== null ? (att * len) / 1000 : null;
    sections.push({ fromM: a.x, toM: b.x, lengthM: len, attDbPerKm: att, attSource: src, ...(attSe !== null ? { attSeDbPerKm: attSe } : {}), ...(src === 'fit' && late && (late.attDbPerKm === null || late.attDbPerKm < att!) ? { late } : {}), lossDb: loss, endEventId: b.e?.id ?? null });
    if (loss !== null) step(`Section ${fm(a.x)} to ${fm(b.x)}`, loss, 'dB', `${f3(len / 1000)} km x ${f3(att!)} dB/km (${src === 'otdr' ? 'the OTDR\'s section attenuation' : src === 'fit' ? 'least-squares slope of the trace' : 'median of the other sections'})`);
  }
  const noAtt = sections.filter((s) => s.lossDb === null);
  if (noAtt.length && brokenAtM === null) warn(`No attenuation for ${noAtt.length} section(s) (${noAtt.map((s) => `${fm(s.fromM)} to ${fm(s.toM)}`).join(', ')}), so the sum method is not available.`);
  const evLosses = inside.filter((e) => e.type !== 'end' && e.lossDb !== null);
  const evSum = evLosses.reduce((acc, e) => acc + (e.lossDb as number), 0);
  if (evLosses.length) step('Event losses inside the span', evSum, 'dB', evLosses.map((e) => `${e.id} ${f3(e.lossDb as number)}`).join(' + '));
  const launchConnector = start.cable ? { eventDb: launchEvent?.lossDb ?? null, levelDb: launchConnLevel } : null;
  const receiveConnector = end.cable ? { eventDb: receiveEvent && Math.abs(receiveEvent.xM - end.xM) <= tolIn ? receiveEvent.lossDb ?? null : null, levelDb: receiveConnLevel } : null;
  const connPart = (c: { eventDb: number | null; levelDb: number | null } | null, what: string): number | null => {
    if (!c) return 0;
    if (c.eventDb !== null) return c.eventDb;
    if (c.levelDb !== null) { warn(`The ${what} has no loss in the event table; the sum uses its level-method loss (${f2(c.levelDb)} dB).`); return c.levelDb; }
    warn(`The ${what} has no measured loss, so the sum method is not available.`);
    return null;
  };
  const lc = connPart(launchConnector, 'launch-end connector');
  const rc = brokenAtM === null ? connPart(receiveConnector, 'receive-start connector') : null;
  let sumDb: number | null = null;
  if (brokenAtM === null && !noAtt.length && lc !== null && rc !== null) {
    const secSum = sections.reduce((acc, s) => acc + (s.lossDb as number), 0);
    sumDb = secSum + evSum + lc + rc;
    step('Span loss, sum', sumDb, 'dB', `sections ${f3(secSum)} + events ${f3(evSum)}${launchConnector ? ` + launch-end connector ${f3(lc)}` : ''}${receiveConnector ? ` + receive-start connector ${f3(rc)}` : ''}`);
  }
  const differenceDb = levelDb !== null && sumDb !== null ? levelDb - sumDb : null;
  if (differenceDb !== null) {
    step('Level minus sum', differenceDb, 'dB', `${f3(levelDb!)} - ${f3(sumDb!)}`);
    const tolD = Math.max(0.3, 0.1 * Math.abs(sumDb!), 3 * (levelUncertaintyDb ?? 0));
    if (Math.abs(differenceDb) > tolD) warn(`The two span loss methods differ by ${f2(differenceDb)} dB (level ${f2(levelDb!)} dB, sum ${f2(sumDb!)} dB): an event the table missed, a gainer, a bend spread over distance, or a noisy trace. Trust the level method for the total and look at the trace between the events.`);
  }

  return {
    start, end, lengthM, fiberLengthM, groupIndex: gi, iorUsed: ior, wavelengthNm: lam, pulseNs,
    loss: { levelDb, levelUncertaintyDb, fiberOnlyLevelDb, sumDb, includesLaunchConnector, includesReceiveConnector, launchConnector, receiveConnector, differenceDb, ...(levelDb !== null && oneLineDb > 0 ? { oneLineDb } : {}) },
    events: inside,
    launchEvent: start.cable ? launchEvent : null,
    receiveEvent: end.cable && receiveEvent && Math.abs(receiveEvent.xM - end.xM) <= tolIn ? receiveEvent : null,
    continuity: brokenAtM === null
      ? { ok: true, brokenAtM: null, note: end.cable ? `The trace reaches the receive cable at ${fm(end.xM)}: the fiber is continuous through the span.` : 'No receive cable: continuity to the far connector is not proven by this trace.' }
      : { ok: false, brokenAtM, note: `The trace ends at ${fm(brokenAtM)}, ${fm(end.xM - brokenAtM)} before the receive cable start at ${fm(end.xM)}: the fiber is broken there.` },
    excluded, sections, ...(start.cable ? {} : { portDeadM: longDeadM }), fits, steps, warnings,
  };
}
