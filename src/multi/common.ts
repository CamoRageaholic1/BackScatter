/**
 * Shared pieces of the multi-trace analysis: what each shot is (fiber start and far end, pulse, IOR),
 * which events belong to the fiber under test, the matching tolerance, dead zones, one-to-one matching,
 * and the worked-step record.
 *
 * Inputs are labeled views (applyLabels output): a person's launch / end / ghost labels are respected.
 * No text from a file (ids, locations, comments, file names) is ever written into a note, warning or
 * step; it appears only in data fields, cleaned with cleanText.
 */
import type { AnalyzedTrace, TraceEvent } from '../contract.js';
import { BSEngine } from '../engine.js';
import { cleanText } from '../tools/sanitize.js';
import { fmtDist } from '../units.js';

/** One line of worked math: what was computed, the number, its unit and how. */
export interface Step { step: string; value: number | null; unit: string; note: string }

export function addStep(steps: Step[], step: string, value: number | null, unit: string, note: string): void {
  steps.push({ step, value: value === null || !Number.isFinite(value) ? null : Math.round(value * 1e4) / 1e4, unit, note });
}

/** Threshold comparisons allow this much float rounding (0.45 - 0.25 must count as 0.2). */
export const EPS = 1e-9;

export const f1 = (v: number) => (Math.round(v * 10) / 10).toFixed(1);
export const f2 = (v: number) => (Math.abs(v) < 0.005 ? 0 : v).toFixed(2);
export const f3 = (v: number) => (Math.abs(v) < 0.0005 ? 0 : v).toFixed(3);
export const sgn2 = (v: number) => (v >= 0.005 ? '+' : '') + f2(v);
export const fm = (v: number) => fmtDist(v);

export function median(xs: number[]): number {
  const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!s.length) return Number.NaN;
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Median absolute deviation (unscaled). */
export function mad(xs: number[]): number {
  const m = median(xs);
  return median(xs.map((x) => Math.abs(x - m)));
}

/** A safe short label for a trace: our own id (hex store id), never file text. */
export function traceRef(t: AnalyzedTrace, i?: number): string {
  const id = /^[0-9a-f]{6,64}$/i.test(t.id ?? '') ? t.id.slice(0, 16) : '';
  if (i !== undefined) return `trace ${i + 1}${id ? ` (${id})` : ''}`;
  return id ? `trace ${id}` : 'trace';
}

export const pulseWidthM = (t: AnalyzedTrace) => BSEngine.pulseWidthM(t.meta.pulseNs || 100, t.meta.ior || 1.4682) as number;

/** Nominal attenuation dead zone after a reflection for this pulse and wavelength (engine, noiseless). */
export function deadZoneM(pulseNs: number, lambdaNm: number, strong: boolean): number {
  const W = BSEngine.pulseWidthM(pulseNs || 100, 1.4682) as number;
  try {
    const dz = BSEngine.deadZones(pulseNs || 100, lambdaNm > 1000 ? lambdaNm : 1310);
    const v = strong ? dz.adzSat : dz.adz;
    if (Number.isFinite(v) && v > 0) return Math.max(v, W);
  } catch {
    /* fall through */
  }
  return (strong ? 4 : 2) * W;
}

export const isGhost = (e: TraceEvent) => e.role === 'ghost' || e.flags.includes('possible-ghost') || e.flags.includes('ignored');
export const isReflective = (e: TraceEvent) => e.reflDb !== null || e.saturated || e.type === 'reflective';

/**
 * Events a person or the analysis says are real, in order: no front panel, ghosts, unreproduced or past-end events, and
 * no end at the end of a record that ends before the trace reaches the noise floor (src/trace/analyze.ts: where the
 * record stops, not an event on the fiber; the trace has no end, endM null, as for any trace whose end is not seen).
 */
export function usableEvents(t: AnalyzedTrace): TraceEvent[] {
  return (t.events ?? [])
    .filter((e) => e.type !== 'front' && !isGhost(e) && !e.flags.includes('not-reproduced') && !e.flags.includes('beyond-end') && !e.flags.includes('end-of-record') && Number.isFinite(e.xM))
    .slice()
    .sort((a, b) => a.xM - b.xM);
}

export type StartHow = 'labeled' | 'detected' | 'none';
export type EndHow = 'labeled' | 'receive-given' | 'receive-matched' | 'trace-end' | 'none';

/** What one shot is: where the fiber under test starts and ends on it, and the acquisition settings. */
export interface ShotInfo {
  label: string;
  traceId: string;
  wavelengthNm: number;
  pulseNs: number;
  ior: number;
  spacingM: number;
  pulseWidthM: number;
  /** display m of the fiber start: the launch cable end, or 0 (front panel) without one */
  startM: number;
  startHow: StartHow;
  startEventId: string | null;
  /** display m of the far end of the fiber under test (receive connector, or the end of the trace) */
  endM: number | null;
  endHow: EndHow;
  endEventId: string | null;
  /** the end of the trace itself (can be past a receive cable) */
  traceEndM: number | null;
  lengthM: number | null;
  /** cleaned file metadata (data only, never quoted in notes) */
  ids: { cableId: string; fiberId: string; locationA: string; locationB: string };
}

export function shotInfo(t: AnalyzedTrace, label: string): ShotInfo {
  const W = pulseWidthM(t);
  const dx = t.meta.spacingM || 0;
  const tol0 = Math.max(2 * W, 5, 2 * dx);
  const evs = usableEvents(t);
  let startM = 0;
  let startHow: StartHow = 'none';
  let startEventId: string | null = null;
  const lab = evs.find((e) => e.role === 'launch');
  if (lab) {
    startM = lab.xM;
    startHow = 'labeled';
    startEventId = lab.id;
  } else if (t.launch?.detected && t.launch.xM !== null && Number.isFinite(t.launch.xM)) {
    startM = t.launch.xM as number;
    startHow = 'detected';
    const le = evs.find((e) => e.type === 'launch') ?? evs.filter((e) => e.type !== 'end' && Math.abs(e.xM - startM) <= tol0).sort((a, b) => Math.abs(a.xM - startM) - Math.abs(b.xM - startM))[0];
    if (le && Math.abs(le.xM - startM) <= tol0) {
      startEventId = le.id;
      startM = le.xM;
    }
  }
  let endM: number | null = null;
  let endHow: EndHow = 'none';
  let endEventId: string | null = null;
  const labEnd = evs.find((e) => e.role === 'end');
  if (labEnd) {
    endM = labEnd.xM;
    endHow = 'labeled';
    endEventId = labEnd.id;
  } else if (t.endM !== null && Number.isFinite(t.endM)) {
    endM = t.endM;
    endHow = 'trace-end';
    const ee = evs.find((e) => e.type === 'end') ?? evs.filter((e) => Math.abs(e.xM - (t.endM as number)) <= tol0).sort((a, b) => Math.abs(a.xM - (t.endM as number)) - Math.abs(b.xM - (t.endM as number)))[0];
    if (ee && Math.abs(ee.xM - endM) <= tol0) endEventId = ee.id;
  }
  const traceEndM = t.endM !== null && Number.isFinite(t.endM) ? t.endM : endM;
  return {
    label,
    traceId: /^[0-9a-f]{6,64}$/i.test(t.id ?? '') ? t.id : '',
    wavelengthNm: t.meta.wavelengthNm,
    pulseNs: t.meta.pulseNs,
    ior: t.meta.ior,
    spacingM: dx,
    pulseWidthM: W,
    startM,
    startHow,
    startEventId,
    endM,
    endHow,
    endEventId,
    traceEndM,
    lengthM: endM !== null ? endM - startM : null,
    ids: {
      cableId: cleanText(t.meta.cableId, 60),
      fiberId: cleanText(t.meta.fiberId, 60),
      locationA: cleanText(t.meta.locationA, 60),
      locationB: cleanText(t.meta.locationB, 60),
    },
  };
}

/** Events of the fiber under test on this shot: from the fiber start to its far end (inclusive, within tol). */
export function fiberEvents(t: AnalyzedTrace, s: ShotInfo, tol: number): TraceEvent[] {
  return usableEvents(t).filter((e) => e.xM >= s.startM - tol && (s.endM === null || e.xM <= s.endM + tol));
}

/** Two wavelengths are "the same" within 10 nm (a unit's nominal vs actual wavelength). */
export const sameLambda = (a: number, b: number) => Math.abs(a - b) <= 10;

/** Multimode wavelengths: the 850 nm window; 1300 nm counts as multimode only next to 850 nm. */
export const isMultimodePair = (a: number, b: number) => Math.min(a, b) > 0 && Math.min(a, b) < 1000;

export interface Tolerance {
  baseM: number;
  rel: number;
  at: (x: number) => number;
  note: string;
}

/**
 * Matching tolerance between two shots, the same rule the analysis uses to pair the OTDR's events with
 * its own (max(2 W, 5 m, 2 dx)) with the wider pulse and coarser sampling of the two, plus a distance
 * scale term (fraction of distance).
 */
export function tolerance(a: ShotInfo, b: ShotInfo, overrideM?: number, rel?: number): Tolerance {
  const W = Math.max(a.pulseWidthM, b.pulseWidthM);
  const dx = Math.max(a.spacingM, b.spacingM);
  const base = overrideM !== undefined && Number.isFinite(overrideM) && overrideM > 0 ? overrideM : Math.max(2 * W, 5, 2 * dx);
  const r = rel ?? 0;
  return {
    baseM: base,
    rel: r,
    at: (x: number) => base + r * Math.abs(x),
    note: overrideM !== undefined && overrideM > 0
      ? `given: ${fm(base)}, plus ${(r * 100).toFixed(3)} % of distance`
      : `max(2 x ${fm(W)} pulse width, ${fm(5)}, 2 x ${fm(dx)} spacing) = ${fm(base)}, plus ${(r * 100).toFixed(3)} % of distance`,
  };
}

export interface Pt { x: number; e: TraceEvent }

/**
 * One-to-one matching of two event lists by distance: all pairs within tolerance, closest first
 * (ties broken by list order), each event used once. Deterministic.
 */
export function matchPoints(A: Pt[], B: Pt[], tolAt: (x: number) => number): Array<{ i: number; j: number; d: number }> {
  const bs = B.map((p, j) => ({ x: p.x, j })).sort((p, q) => p.x - q.x || p.j - q.j);
  const cand: Array<{ i: number; j: number; d: number }> = [];
  A.forEach((p, i) => {
    const tol = tolAt(p.x);
    let lo = 0, hi = bs.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (bs[mid].x < p.x - tol) lo = mid + 1; else hi = mid; }
    for (let k = lo; k < bs.length && bs[k].x <= p.x + tol; k++) cand.push({ i, j: bs[k].j, d: Math.abs(p.x - bs[k].x) });
  });
  cand.sort((p, q) => p.d - q.d || p.i - q.i || p.j - q.j);
  const ui = new Set<number>(), uj = new Set<number>();
  const out: Array<{ i: number; j: number; d: number }> = [];
  for (const c of cand) {
    if (ui.has(c.i) || uj.has(c.j)) continue;
    ui.add(c.i); uj.add(c.j); out.push(c);
  }
  return out;
}

/** Compact, serializable view of an event for results. */
export interface EventSide { eventId: string; xM: number; type: TraceEvent['type']; lossDb: number | null; reflDb: number | null; role?: TraceEvent['role']; measured?: boolean }

export function side(e: TraceEvent): EventSide {
  const s: EventSide = { eventId: e.id, xM: e.xM, type: e.type, lossDb: e.lossDb, reflDb: e.reflDb };
  if (e.role) s.role = e.role;
  return s;
}

/** Location strings on two files name opposite ends (A of one is B of the other). Only compared, never quoted. */
export function locationsRelation(a: ShotInfo, b: ShotInfo): 'same' | 'swapped' | 'unknown' {
  const n = (s: string) => s.trim().toLowerCase();
  const [aA, aB, bA, bB] = [n(a.ids.locationA), n(a.ids.locationB), n(b.ids.locationA), n(b.ids.locationB)];
  if (!aA || !aB || !bA || !bB || aA === aB) return 'unknown';
  if (aA === bA && aB === bB) return 'same';
  if (aA === bB && aB === bA) return 'swapped';
  return 'unknown';
}

export function idsDiffer(a: ShotInfo, b: ShotInfo): string[] {
  const out: string[] = [];
  const n = (s: string) => s.trim().toLowerCase();
  if (a.ids.cableId && b.ids.cableId && n(a.ids.cableId) !== n(b.ids.cableId)) out.push('cable id');
  if (a.ids.fiberId && b.ids.fiberId && n(a.ids.fiberId) !== n(b.ids.fiberId)) out.push('fiber id');
  return out;
}
