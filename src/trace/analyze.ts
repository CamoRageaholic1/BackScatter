/**
 * Real-trace analysis: a parsed .sor file -> Backscatter engine Result -> BSEngine.analyze, merged
 * with the OTDR's own key events (first-class), plus launch / end / ghost / sanity logic, the fault
 * pick for a trouble call, and the reverse path (engine Result -> .sor).
 *
 * Frames: TraceEvent.xM and AnalyzedTrace distances are display metres in the key-event frame (what
 * the OTDR screen shows, with the file IOR and the unit's user offset). The engine sees the trace
 * from the front panel on (engine x = 0 at the front panel); result.x0M is the display distance of
 * engine sample 0, so display = engine x + result.x0M.
 */
import { beforeFlatM, lastLightM, PULSE_MARGIN } from './last-fall.js';
import { beforeTailM, endDoubtAt, fallReads, loneSpikePast, pastReflection, risesBefore, slopeWithin, clearOfRiseM, middleSlope, notAnEcho, strongReflectionAfter } from './end-doubt.js';
import { darkFromPort } from './dark-port.js';
import { lossAcross } from './connector-loss.js';
import { lossNoiseDb } from './loss-noise.js';
import { pastEvent } from './on-fiber.js';
import { unlistedLoss } from './unlisted-loss.js';
import { unlistedReflection } from './unlisted-reflection.js';
import { countsAsConnector, heightOfReflection, isReflective, NO_REFLECTION, peakInSamples, PLACEHOLDER_DB, REFLECTION_UNCLEAR, reflectionOf } from './reflection.js';
import type { AnalyzedTrace, FaultPick, SorFile, SorKeyEvent, SorWriteInput, TraceEvent, TraceEventType } from '../contract.js';
import { BSEngine } from '../engine.js';
import { atLambdaInClass, BSC_PLAUSIBLE_DB, MM_CABLED_MAX_ATT_DBKM, MM_OTDR_BSC_DB, MULTIMODE_FIBER, wavelengthClass } from './fiber.js';
import { SCALE_UNKNOWN, timeToM } from '../sor/parse.js';
import { writeSor } from '../sor/write.js';
import { estimateBackscatterStart, estimateDetectionNoise, estimateEndTail, estimateFloor, estimateSaturation, floorClip, kthSmallest, median, paddingAtEnd, type DetectionNoise, type TailEstimate } from './levels.js';
import { fmtDist as fm } from '../units.js';
import { endAllowance, endIsDark, lightEndOf, proofWindowM, seenToM, unnamedDrop } from './continuity.js';

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface AnalyzeOptions { fileName?: string; sha256?: string; launchM?: number; keepResult?: boolean }
export interface PickOptions {
  prefer?: 'auto' | 'end' | 'largest-loss' | number;
  /** expected fiber end (display m), e.g. from the as-built; lets 'auto' tell a break from the far end */
  expectedEndM?: number;
  /** loss (dB) over which any event counts as a fault; default: TIA-568 limits, 0.75 dB per connector, 0.3 dB per splice */
  thresholdDb?: number;
}

const f1 = (v: number) => (Math.round(v * 10) / 10).toFixed(1);
const f2 = (v: number) => v.toFixed(2);

/**
 * Multimode wavelengths (850 / 1300 nm; see wavelengthClass in src/trace/fiber.ts). The engine's own
 * tables are singlemode (1310 to 1650 nm): read at 850 nm they extrapolate (IOR 1.4665, backscatter
 * coefficient -75.0 dB), so the defaults below come from the multimode tables instead.
 */
const isMultimode = (lambdaNm: number) => wavelengthClass(lambdaNm) === 'multimode';
/** OTDR default backscatter coefficient at a wavelength: multimode vendor default, else the engine's singlemode table. */
function defaultBscDb(lambdaNm: number): number {
  return isMultimode(lambdaNm) ? (atLambdaInClass(MM_OTDR_BSC_DB, lambdaNm)?.value ?? MM_OTDR_BSC_DB[850]) : BSEngine.atLambda(BSEngine.DEFAULT_BSC, lambdaNm);
}
/** Default IOR at a wavelength: 50/125 multimode typical (Corning), else the engine's singlemode table. */
function defaultIor(lambdaNm: number): number {
  return isMultimode(lambdaNm) ? (atLambdaInClass(MULTIMODE_FIBER.MM.n, lambdaNm)?.value ?? MULTIMODE_FIBER.MM.n[850]) : BSEngine.atLambda(BSEngine.DEFAULT_IOR, lambdaNm);
}
/**
 * Steepest slope the engine still reads as fibre backscatter, for the 850 nm window: cabled multimode
 * fiber is up to 3.5 dB/km there (MM_CABLED_MAX_ATT_DBKM), over the engine's 3.0 dB/km default, which
 * would drop the fits (and the events) on OM1 / OM2. A named default: the cabled maximum + 1.5 dB/km.
 * Receiver tails fall hundreds of dB/km, so they are still told apart. Needs the engine patch in
 * docs/BUILD.md (res.maxAttDbKm); an unpatched engine ignores it.
 */
export const MM850_MAX_ATT_DBKM = MM_CABLED_MAX_ATT_DBKM[850] + 1.5;
/** SR-4731 GenParams fiber type code for ITU-T G.651 multimode fiber (652 = G.652 singlemode). */
const FIBER_TYPE_G651 = 651;

function engineRx(pulseNs: number, ior: number): any {
  if (typeof BSEngine.rxModel === 'function') return BSEngine.rxModel(pulseNs, ior);
  // (older vendored engine) same model as createAcquisition
  const RX = BSEngine.RX, W1 = 0.299792458 / 2;
  const boxNs = Math.sqrt((RX.kBox * pulseNs) ** 2 + RX.box0Ns ** 2);
  return { tauLpM: (W1 * boxNs) / ior, boxM: (W1 * boxNs) / ior, nBox: RX.nBox, sigmaGM: (W1 * RX.sigGaussNs) / ior, tauRecM: (W1 * (RX.kRec * pulseNs + RX.rec0Ns)) / ior, peakFactor: 1, kTail: RX.kTail };
}

export interface SorEngineResult {
  trace: Float32Array; dx: number; n: number; rangeM: number;
  settings: { lambda: number; pulseNs: number; avgSec: number; ior: number; bsc: number; rangeM: number; frontRefl: number; frontLoss: number; seed: number; points: number };
  bsLevelDb: number; noiseRmsDb: number; floorDb: number; misfitDb?: number; satLevelDb: number; pulseWidthM: number; liveDetected: false; warnings: string[];
  /** steepest slope (dB/km) the engine reads as fibre backscatter; set for 850 nm multimode (engine default 3.0) */
  maxAttDbKm?: number;
  rx: any;
  /** display metres (key-event frame) of sample 0 */
  x0M: number;
  /** index of sample 0 in sor.data.samplesDb */
  iStart: number;
  levels: {
    clipped: boolean; tailIsNoise: boolean; floorFromLastRun: boolean; floorClipDb: number | null; bscAssumed: boolean; padSamples: number;
    detection: DetectionNoise | null; tail: TailEstimate | null; satFrom: 'clip' | 'sor-saturated' | 'none';
    /** block-average factor applied before analysis (1 = full resolution) */
    decim: number;
  };
}

/**
 * Build a Backscatter engine Result from a parsed .sor file (engine x = 0 at the front panel).
 * The receiver model starts from the engine's own for this pulse; the clip level, the recovery tail
 * (rx.tauRecM, rx.kTail), the noise floor and the detection noise are measured on the trace.
 */
/** Most samples the engine analyses; longer records are block-averaged (real units store up to about 256 k points). */
export const MAX_ENGINE_SAMPLES = 262144;

export function sorToResult(sor: SorFile): SorEngineResult {
  const y = sor.data.samplesDb;
  let dx = sor.data.spacingM;
  const ior = sor.fixed.groupIndex >= 1.3 && sor.fixed.groupIndex <= 1.7 ? sor.fixed.groupIndex : 1.4682;
  const offsetM = (sor.data as any).offsetM ?? 0;
  const uoM = timeToM(sor.general.userOffset, ior);
  let i0 = Math.round((-uoM - offsetM) / dx);
  if (!(i0 >= 0)) i0 = 0;
  if (i0 > y.length - 64) i0 = 0;
  let trace = Float32Array.from(y.subarray(i0));
  let x0M = offsetM + i0 * dx;
  let decim = 1;
  if (trace.length > MAX_ENGINE_SAMPLES) {
    // block average in linear power; each output sample sits at the centre of its block
    decim = Math.ceil(trace.length / MAX_ENGINE_SAMPLES);
    const n2 = Math.floor(trace.length / decim), t2 = new Float32Array(n2), K = Math.LN10 / 5;
    for (let i = 0; i < n2; i++) {
      let acc = 0;
      for (let j = i * decim; j < (i + 1) * decim; j++) acc += Math.exp(K * trace[j]);
      t2[i] = Math.log(acc / decim) / K;
    }
    trace = t2;
    x0M += 0.5 * (decim - 1) * dx;
    dx *= decim;
  }
  const n = trace.length;
  const pulseNs = sor.fixed.pulseWidthsNs[0] || 100;
  const lambda = sor.general.wavelengthNm || Math.round(sor.fixed.actualWavelengthNm) || 1550;
  const W = BSEngine.pulseWidthM(pulseNs, ior);
  const wS = W / dx;
  const rx = Object.assign({}, engineRx(pulseNs, ior));
  const tauS = rx.tauLpM / dx;
  const pad = paddingAtEnd(trace);
  const kOf = (xM: number) => (xM - x0M) / dx;

  // the OTDR's own end (and saturated events) guide where the noise and the tail are
  const sorEnd = sor.events.find((e) => e.isEnd) ?? null;
  const kEnd = sorEnd ? kOf(sorEnd.distanceM) : null;
  const postFrom = kEnd !== null && kEnd < n - pad - 64 ? Math.ceil(kEnd + 2 * wS + 10) : Math.floor(0.8 * (n - pad));
  const floor = estimateFloor(trace, postFrom, wS, pad, dx);
  const det = estimateDetectionNoise(trace, wS, floor.floorDb, n - pad, BSEngine.dbSpread, sor.events.map((e) => kOf(e.distanceM)));
  const noiseRmsDb = det ? det.noiseRmsDb : floor.floorDb;

  // clip level: a flat top, else the lowest peak the OTDR itself calls saturated, else the end
  // reflection when it overloads the receiver into a recovery tail
  const clip = estimateSaturation(trace, wS);
  let satLevelDb = clip.satLevelDb;
  let satFrom: SorEngineResult['levels']['satFrom'] = clip.clipped ? 'clip' : 'none';
  const peakNear = (xM: number) => {
    const k = kOf(xM), a = Math.max(0, Math.floor(k) - 3), b = Math.min(n - 1, Math.ceil(k + 2 * wS + 6));
    let m = -Infinity;
    for (let j = a; j <= b; j++) if (trace[j] > m) m = trace[j];
    return m;
  };
  const bsLevelDb = estimateBackscatterStart(trace, wS, tauS);
  // (a clip level must sit well above the backscatter: a misplaced marker must not clip the fiber)
  const minSat = Math.max(bsLevelDb, floor.floorDb) + 6;
  for (const e of sor.events) {
    if (e.kind !== 'saturated') continue;
    const pk = peakNear(e.distanceM);
    if (Number.isFinite(pk) && pk < satLevelDb && pk >= minSat) { satLevelDb = pk; satFrom = 'sor-saturated'; }
  }
  // recovery tail after the last reflector with no backscatter behind it: the OTDR's end if it is
  // reflective, else the reflective events before it, last first (a marker can sit on the tail)
  const refl = sor.events.filter((e) => e.kind === 'reflective' || e.kind === 'saturated').sort((a, b) => b.distanceM - a.distanceM);
  const tailCands = (sorEnd && (sorEnd.kind === 'reflective' || sorEnd.kind === 'saturated') ? [sorEnd] : []).concat(refl.filter((e) => e !== sorEnd).slice(0, 4));
  const tail = findTail(trace, dx, wS, tauS, tailCands.map((e) => kOf(e.distanceM)), floor.floorDb, pad);
  if (tail) applyTail(rx, tail, satLevelDb, tail.peakDb >= satLevelDb - 0.5);
  let bsc = sor.fixed.backscatterCoefDb;
  let bscAssumed = false;
  // plausible band by fiber class: multimode defaults are -67 to -76 dB, under the singlemode band's -70 top
  const band = BSC_PLAUSIBLE_DB[isMultimode(lambda) ? 'multimode' : 'singlemode'];
  if (!(bsc <= band.max && bsc >= band.min)) { bsc = defaultBscDb(lambda); bscAssumed = true; }
  const avg = sor.fixed.averagingTimeS;
  return {
    trace, dx, n, rangeM: n * dx,
    settings: { lambda, pulseNs, avgSec: avg && avg > 0.25 ? avg : 30, ior, bsc, rangeM: n * dx, frontRefl: -50, frontLoss: 0, seed: 0, points: n },
    bsLevelDb, noiseRmsDb, floorDb: floor.floorDb, misfitDb: det ? det.misfitDb : undefined, satLevelDb, pulseWidthM: W, liveDetected: false, warnings: [],
    ...(isMultimode(lambda) && lambda < 1000 ? { maxAttDbKm: MM850_MAX_ATT_DBKM } : {}),
    rx, x0M, iStart: i0,
    levels: { clipped: clip.clipped, tailIsNoise: floor.tailIsNoise, floorFromLastRun: floor.lastRun === true, floorClipDb: floorClip(trace.subarray(0, n - pad)), bscAssumed, padSamples: pad, detection: det, tail, satFrom, decim },
  };
}

function findTail(trace: Float32Array, dx: number, wS: number, tauS: number, ks: number[], floorDb: number, pad: number): TailEstimate | null {
  const n = trace.length;
  for (const k of ks) {
    if (!(k > 0 && k < n - pad - 16)) continue;
    const t = estimateEndTail(trace, dx, wS, tauS, k, floorDb);
    if (t) return t;
  }
  return null;
}
/**
 * Hand the measured recovery tail to the engine's receiver model: every strong reflection leaves a
 * tail of tailRel x its peak power, decaying with tauRecM (the engine decides which ones matter).
 * When the measured reflection is the clipped one, the engine's saturated-peak amplitude
 * (kTail x 10 x clip level) is set to match it too.
 */
function applyTail(rx: any, tail: TailEstimate, satLevelDb: number, tailPeakIsClipped: boolean): void {
  const K5 = Math.LN10 / 5;
  rx.tauRecM = Math.max(rx.tauRecM, tail.tauM);
  rx.tailRel = Math.exp(K5 * (tail.ampDb - tail.peakDb));
  if (tailPeakIsClipped) rx.kTail = Math.exp(K5 * tail.ampDb) / (10 * Math.exp(K5 * satLevelDb));
}

function engType(t: string, i: number): TraceEventType {
  if (i === 0) return 'front';
  switch (t) {
    case 'reflective': case 'nonreflective': case 'gain': case 'end': case 'launch': return t;
    // (the engine's guess from the size of the drop: only a person's label makes a splitter, isSplitter in continuity.ts)
    case 'splitter': return 'nonreflective';
    default: return 'unknown';
  }
}

/** Engine analysis output -> TraceEvents (display frame = engine x + x0M). */
export function engineEvents(an: any, x0M: number): TraceEvent[] {
  return (an?.events ?? []).map((e: any, i: number) => ({
    id: `eng-${i + 1}`,
    source: 'engine' as const,
    index: i + 1,
    xM: e.x + x0M,
    type: engType(e.type, i),
    lossDb: e.type === 'end' || i === 0 ? null : (Number.isFinite(e.loss) ? e.loss : null),
    reflDb: Number.isFinite(e.refl) ? e.refl : null,
    saturated: !!e.saturated,
    attBeforeDbPerKm: i > 0 && Number.isFinite(e.sectionAttBefore) ? e.sectionAttBefore : null,
    flags: (e.flags ?? []).filter((f: string) => f !== 'front'),
  }));
}

/**
 * The OTDR's own events. bscShiftDb corrects stored reflectances when the unit's backscatter
 * coefficient setting is implausible (reflectance = BC + 10 log(pulse) + 10 log(peak excess), so a
 * BC set 19 dB high makes every reflectance read 19 dB high).
 */
function sorEvents(sor: SorFile, uoM: number, W: number, dx: number, bscShiftDb: number): TraceEvent[] {
  const tol0 = Math.max(W, 5, 2 * dx);
  return sor.events.map((e: SorKeyEvent, j: number) => {
    let type: TraceEventType;
    if (e.isEnd) type = 'end';
    else if (j === 0 && Math.abs(e.distanceM) <= tol0) type = uoM > 1 ? 'launch' : 'front';
    else if (e.kind === 'reflective' || e.kind === 'saturated') type = 'reflective';
    else if (e.kind === 'nonreflective') type = (e.spliceLossDb ?? 0) < 0 ? 'gain' : 'nonreflective';
    else type = 'unknown';
    const flags: string[] = [];
    if (e.kind === 'saturated') flags.push('saturated');
    if (e.origin === 'manual' || e.origin === 'added') flags.push('user-marked');
    if (e.origin === 'out-of-range') flags.push('out-of-range');
    let reflDb = e.reflectanceDb;
    if (reflDb !== null && bscShiftDb !== 0) { reflDb += bscShiftDb; flags.push('reflectance-corrected-for-bc'); }
    if (reflDb !== null && reflDb > -8) { flags.push('reflectance-not-physical'); reflDb = null; }
    if (reflDb !== null && e.kind === 'nonreflective' && type !== 'end' && type !== 'front' && type !== 'launch') flags.push(Math.min(reflDb, e.reflectanceDb!) <= PLACEHOLDER_DB ? NO_REFLECTION : REFLECTION_UNCLEAR);
    return {
      id: `sor-${j + 1}`,
      source: 'sor' as const,
      index: j + 1,
      xM: e.distanceM,
      type,
      lossDb: e.isEnd || type === 'front' ? null : e.spliceLossDb,
      reflDb,
      saturated: e.kind === 'saturated',
      attBeforeDbPerKm: j > 0 && e.slopeDbPerKm !== null && e.slopeDbPerKm !== 0 ? e.slopeDbPerKm : null,
      flags,
    };
  });
}

function addFlag(e: TraceEvent, f: string) { if (e.flags.indexOf(f) < 0) e.flags.push(f); }

/** One-to-one nearest matching of SOR and engine events within tol (display m). */
function matchEvents(se: TraceEvent[], ee: TraceEvent[], tol: number): Array<[TraceEvent, TraceEvent]> {
  const pairs: Array<{ d: number; s: TraceEvent; e: TraceEvent }> = [];
  const es = ee.slice().sort((a, b) => a.xM - b.xM);
  for (const s of se) {
    let lo = 0, hi = es.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (es[mid].xM < s.xM - tol) lo = mid + 1; else hi = mid; }
    for (let i = lo; i < es.length && es[i].xM <= s.xM + tol; i++) pairs.push({ d: Math.abs(s.xM - es[i].xM), s, e: es[i] });
  }
  pairs.sort((a, b) => a.d - b.d);
  const us = new Set<TraceEvent>(), ue = new Set<TraceEvent>();
  const out: Array<[TraceEvent, TraceEvent]> = [];
  for (const p of pairs) {
    if (us.has(p.s) || ue.has(p.e)) continue;
    us.add(p.s); ue.add(p.e); out.push([p.s, p.e]);
  }
  return out;
}

const isRefl = (e: TraceEvent) => e.reflDb !== null || e.saturated || e.type === 'reflective' || e.type === 'front';

const MAX_SECOND_OPINIONS = 200;

/** Most reflectors a ghost search uses: ghosts need strong reflections, and there are few of those. */
const GHOST_SOURCES = 12;

/**
 * Flag reflective, near-lossless events where a ghost falls: a double bounce between reflections
 * a, b and c (c before a and b) shows at z_a + z_b - z_c (2 z_j - z_i when a = b; 2 z_j off the
 * front). Sources are the strongest reflections (front, saturated, >= -45 dB); in the noise past
 * the end, where a real event is implausible, weaker reflections count too. At most GHOST_SOURCES
 * of each, so the ghost positions are computed once (a few hundred) and each event is a binary
 * search: linear in the number of events.
 *
 * `lightEnds` are never flagged: where the light ends is not a ghost. An echo adds light at one spot
 * and leaves the level on both sides as it was (backscatter on both sides inside the span, noise on
 * both sides past the end); the end of the light has backscatter before it and noise after it, which
 * no echo can make. A real break that happens to sit at a ghost position is still the break.
 */
function flagGhosts(events: TraceEvent[], echoes: EchoTable, lightEnds: ReadonlySet<TraceEvent>): void {
  for (const g of events) {
    if (g.type === 'front' || g.type === 'launch' || !isRefl(g) || lightEnds.has(g)) continue;
    const past = g.flags.includes('beyond-end');
    if (g.lossDb !== null && Math.abs(g.lossDb) > 0.15 && !past) continue;
    // (a flag asks with the whole tolerance: a real connector 1 to 2 pulse widths past another is no echo of them)
    const hit = past ? echoes.all(g.xM, 'ghost') : echoes.strong(g.xM, 'ghost');
    if (hit) { addFlag(g, 'possible-ghost'); addFlag(g, 'ghost-at ' + hit); }
  }
}

/** Where an echo can fall on one trace (echoTable). */
export interface EchoTable {
  /**
   * the label of an echo of the strong reflections (front, saturated, >= -45 dB) at display x, or null. For the proof
   * (the default) the bounce's last reflection lies more than half the tolerance before x; for a ghost flag, more than
   * the whole tolerance, so a reflection 1 to 2 pulse widths past another is not flagged (round fifteen's review)
   */
  strong(x: number, scope?: 'proof' | 'ghost'): string | null;
  /** the same over every reflection (for the noise past the end) */
  all(x: number, scope?: 'proof' | 'ghost'): string | null;
}

/**
 * The echo positions of one trace: z_a + z_b - z_c over the reflections (c before a and b; 2 z_j - z_i
 * when a = b; 2 z_j off the front), the GHOST_SOURCES strongest of each list plus the front, within tol.
 * The one implementation of where an echo falls: flagGhosts and the reflection proof both read it.
 */
export function echoTable(events: TraceEvent[], frontX: number, tol: number): EchoTable {
  const strength = (e: TraceEvent) => (e.type === 'front' ? 100 : e.saturated ? 50 : e.reflDb ?? -99);
  const sources = (list: TraceEvent[]) => {
    const top = list.slice().sort((p, q) => strength(q) - strength(p)).slice(0, GHOST_SOURCES).map((e) => e.xM).concat([frontX]).sort((p, q) => p - q);
    // (positions under half the tolerance apart, a pulse width, are one reflection: a table event and the engine's
    // at it; two reflections further apart are two sources, as a connector and a break merged just after it)
    const xs: number[] = [];
    for (const x of top) if (xs.every((v) => Math.abs(v - x) > tol / 2)) xs.push(x);
    return xs;
  };
  const table = (xs: number[]) => {
    const g: Array<{ z: number; last: number; label: string }> = [];
    // (a bounce is between two reflections more than the tolerance apart: two sources closer than that are one
    // reflection's start and its top, or two whose echo falls inside the later one's own tail)
    for (let c = 0; c < xs.length; c++) for (let a = c + 1; a < xs.length; a++) for (let b = a; b < xs.length; b++) {
      if (xs[a] - xs[c] < tol) continue;
      g.push({ z: xs[a] + xs[b] - xs[c], last: xs[b], label: a === b ? `2 x ${fm(xs[b])} - ${fm(xs[c])}` : `${fm(xs[a])} + ${fm(xs[b])} - ${fm(xs[c])}` });
    }
    return g.sort((p, q) => p.z - q.z);
  };
  const find = (g: Array<{ z: number; last: number; label: string }>, x: number, scope: 'proof' | 'ghost' = 'proof'): string | null => {
    let lo = 0, hi = g.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (g[mid].z < x - tol) lo = mid + 1; else hi = mid; }
    // (x is an echo of a bounce whose last reflection lies more than half the tolerance before it: positions that far
    // apart are two reflections, as `sources` keeps them, so x is not that reflection itself. A connector's double
    // bounce off a break two pulse widths after it rises out of the break's own tail, under the whole tolerance past
    // the break's top, and read as light reaching the expected length)
    const apart = scope === 'ghost' ? tol : tol / 2;
    for (let i = lo; i < g.length && g[i].z <= x + tol; i++) if (g[i].last < x - apart) return g[i].label;
    return null;
  };
  const strong = table(sources(events.filter((e) => e.type === 'front' || e.saturated || (e.reflDb !== null && e.reflDb >= -45))));
  const all = table(sources(events.filter((e) => isRefl(e))));
  return { strong: (x, scope) => find(strong, x, scope), all: (x, scope) => find(all, x, scope) };
}

const K5 = Math.LN10 / 5;
/** Median level (display dB) of res.trace over display metres [a, b). */
function levelBetween(res: SorEngineResult, a: number, b: number, linear: boolean): number | null {
  const i0 = Math.max(0, Math.floor((a - res.x0M) / res.dx)), i1 = Math.min(res.n, Math.ceil((b - res.x0M) / res.dx));
  if (i1 - i0 < 8) return null;
  if (linear) {
    let acc = 0;
    for (let i = i0; i < i1; i++) acc += Math.exp(K5 * res.trace[i]);
    return Math.log(acc / (i1 - i0)) / K5;
  }
  return median(res.trace, i0, i1);
}

/**
 * The step an end of fiber must show (dB, on the trace's own scale): the usual end-of-fiber threshold
 * of an OTDR (3 dB). Backscatter before an end stands at least this far over the noise floor.
 */
const END_STEP_DB = 3;

/**
 * A reflection stands out of the noise at display x: the linear mean over one pulse width from x is
 * END_STEP_DB over the noise floor (noise reads a few tenths of a dB over it, a far-end reflection 6 to
 * 20 dB). Light reaches x.
 */
function reflectionAt(res: SorEngineResult, x: number): boolean {
  const W = res.pulseWidthM;
  const i0 = Math.max(0, Math.floor((x - Math.max(0.25 * W, res.dx) - res.x0M) / res.dx));
  const i1 = Math.min(res.n, Math.ceil((x + Math.max(W, 2 * res.dx) - res.x0M) / res.dx));
  if (i1 - i0 < 2 || !Number.isFinite(res.floorDb)) return false;
  let acc = 0;
  for (let i = i0; i < i1; i++) acc += Math.exp(K5 * res.trace[i]);
  return Math.log(acc / (i1 - i0)) / K5 >= res.floorDb + END_STEP_DB;
}

/**
 * The trace steps down by END_STEP_DB across display x (median just before it against median just past
 * its dead zone): what an end of fiber with backscatter before it looks like, even when that backscatter
 * is weak. Read against the trace on both sides, not the floor estimate, so a raised or clipped noise
 * level does not pass for light. Null when one side is off the record.
 */
function stepDownAt(res: SorEngineResult, x: number, notBefore = -Infinity): boolean | null {
  const W = res.pulseWidthM, L = Math.max(16 * res.dx, 4 * W), a = x + 3 * W + 4 * res.dx;
  // (the low quartile before x, and no earlier than notBefore: a ghost or a reflection's tail in the
  // window is not light arriving)
  const from = Math.max(x - W - L, notBefore);
  if (from > x - W - 4 * res.dx) return null;
  const before = quantileBetween(res, from, x - W, 0.25);
  const after = levelBetween(res, a, a + L, false);
  if (before === null || after === null) return null;
  return before - after >= END_STEP_DB;
}

/** A quantile (0..1) of res.trace over display metres [a, b); null under 4 samples. */
function quantileBetween(res: SorEngineResult, a: number, b: number, q: number): number | null {
  const i0 = Math.max(0, Math.floor((a - res.x0M) / res.dx)), i1 = Math.min(res.n, Math.ceil((b - res.x0M) / res.dx));
  if (i1 - i0 < 4) return null;
  const s = Float32Array.from(res.trace.subarray(i0, i1)), k = Math.min(s.length - 1, Math.floor(q * s.length));
  // (one order statistic: selected, the value a sort puts at k; sorted when a sample is NaN)
  return s.some(Number.isNaN) ? s.sort()[k] : kthSmallest(s, k);
}

/**
 * How far the level before an end must stand over the lowest level after it for a clean end (dB): the
 * end-of-fiber step. A break or a far end drops 4 to 40 dB into the noise; light fading into the noise at
 * the end of the dynamic range, or weak light through the drops past a splitter, under 2 dB.
 */
const CLEAN_STEP_DB = END_STEP_DB;

/**
 * The light ends cleanly at display x: the median just before x stands CLEAN_STEP_DB over the lowest
 * median of the stretch after it, searched past the dead zone and far enough for the tail of the end's
 * own reflection to decay (20 recovery time constants, 10 pulse widths, at least 500 m). False when the
 * record ends there.
 */
function cleanEndAt(res: SorEngineResult, x: number): boolean {
  return (endStepAt(res, x) ?? -Infinity) >= CLEAN_STEP_DB;
}

/** The step at an end (dB): the median just before x over the lowest median after it (as cleanEndAt); null when not measurable. */
function endStepAt(res: SorEngineResult, x: number): number | null {
  const W = res.pulseWidthM, L = Math.max(16 * res.dx, 4 * W);
  const before = levelBetween(res, x - W - L, x - W, false);
  if (before === null) return null;
  const a = x + 3 * W + 4 * res.dx, stop = Math.min(a + Math.max(10 * W, 20 * res.rx.tauRecM, 500), res.x0M + res.n * res.dx);
  let lo = Infinity;
  for (let s = a; s + L <= stop; s += L / 2) {
    const v = levelBetween(res, s, s + L, false);
    if (v !== null && v < lo) lo = v;
  }
  return Number.isFinite(lo) ? before - lo : null;
}

/**
 * The most work one analysis spends reading tails and echo positions: samples read by levelAndError plus
 * ECHO_PAIR_WORK for each pair of reflections an echo search tries. A cost bound, not a reading rule (round fifteen,
 * the parse review's H2: a crafted file chose the cost, 6 s for 87 KB): about half a second of reading on the build
 * machine. No end family, grid cell or eval case comes within a two-hundredth of it. Past it the analysis stops reading, says
 * so, proves no light past the front panel and confirms no end (analyzeTrace): the answer is cannot tell at low confidence
 * (continuity.ts analysisStopped), and reaches only when the expected length is inside the front panel's allowance.
 */
const ANALYSIS_WORK = 100_000_000;
const ECHO_PAIR_WORK = 4;
/** What the running analysis has left (Infinity outside analyzeTrace), and what the last one spent. */
const meter = { left: Infinity, lastSpent: 0 };
/** The work (ANALYSIS_WORK's units) the last analyzeTrace call spent: how test/trace-perf.test.ts measures growth without a clock. */
export const lastAnalysisWork = (): number => meter.lastSpent;

/**
 * The level over display metres [a, b) and its standard error, from a straight-line fit (the level at the
 * window's middle): the noise is read from the scatter about the line (MAD of the residuals), so a steep
 * tail does not pass its own slope off as noise. Null under 4 samples.
 */
function levelAndError(res: SorEngineResult, a: number, b: number): { level: number; se: number } | null {
  const i0 = Math.max(0, Math.floor((a - res.x0M) / res.dx)), i1 = Math.min(res.n, Math.ceil((b - res.x0M) / res.dx));
  const n = i1 - i0;
  if (n < 4) return null;
  meter.left -= n;
  let sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (let i = 0; i < n; i++) { const y = res.trace[i0 + i]; sx += i; sy += y; sxx += i * i; sxy += i * y; }
  const slope = (n * sxy - sx * sy) / (n * sxx - sx * sx), icpt = (sy - slope * sx) / n;
  const resid = new Float32Array(n);
  let finite = true;
  for (let i = 0; i < n; i++) { resid[i] = Math.abs(res.trace[i0 + i] - (icpt + slope * i)); if (Number.isNaN(resid[i])) finite = false; }
  // (the median residual: selected in linear time, the same element a sort puts at n / 2; a sort when a sample is NaN)
  const k = Math.floor(n / 2), med = finite ? kthSmallest(resid, k) : resid.sort()[k];
  return { level: icpt + slope * (n - 1) / 2, se: (1.4826 * med) / Math.sqrt(n) };
}

/**
 * The last index i in [lo, hi] where ok(i) holds, for a test that holds up to some index and fails after it (lo - 1
 * when it holds nowhere): bisection.
 */
function lastIndexWhere(lo: number, hi: number, ok: (i: number) => boolean): number {
  let a = lo - 1, b = hi;
  while (a < b) { const mid = (a + b + 1) >> 1; if (ok(mid)) a = mid; else b = mid - 1; }
  return a;
}

/** The end of a strong reflection's receiver tail, and the light seen after it (see tailAfter). */
interface TailRead {
  /** where the tail returns to the noise floor, or to a fiber-like backscatter line */
  tailEndM: number;
  /** when fiber-like backscatter follows the tail: where that light ends (display m); null when the tail runs into the noise */
  lightToM: number | null;
  /** the tail ends in the noise floor (not in fiber, not at the end of the record) */
  toFloor: boolean;
  /** the top of the reflection the tail belongs to (display m): up to four pulse widths past x, when the engine's event sits on a weaker reflection just before a stronger one */
  topM: number;
  /** every reflection top the reading reached, in order (display m) */
  tops: number[];
  /** where the first top fell the end step (display m): a pulse width past the last reflection merged into it */
  fallM: number;
}

/**
 * The tops of the reflection at display x, as tailAfter reads them: its highest sample within four pulse widths,
 * and, when that top lasts longer than one reflection's (a pulse width and two receiver recovery lengths before it
 * falls the end step), the last reflection in it, a pulse width before its fall.
 */
function reflectionTops(res: SorEngineResult, x: number): number[] {
  const W = res.pulseWidthM, dx = res.dx;
  const i0 = Math.max(0, Math.floor((x - res.x0M) / dx)), i1 = Math.min(res.n - 1, Math.ceil((x + Math.max(4 * W, 8 * dx) - res.x0M) / dx));
  let ip = i0;
  for (let i = i0; i <= i1; i++) if (res.trace[i] > res.trace[ip]) ip = i;
  let it = ip;
  while (it < res.n - 1 && res.trace[it] >= res.trace[ip] - END_STEP_DB) it++;
  const topM = res.x0M + ip * dx, fallM = res.x0M + it * dx;
  return fallM - topM > W + 2 * res.rx.tauRecM ? [topM, fallM - W] : [topM];
}

/** The fiber slope the tail reading tests against: the most fiber can fall, and the slope to assume when it cannot be measured. */
interface FiberSlope {
  maxDbKm: number;
  nominalDbKm: number;
}

/**
 * The receiver tail after a strong reflection at display x, read by slope, not level. Past the top of
 * the reflection the tail falls far faster than any fiber: about 140 dB/km at 300 ns, 45 dB/km at 1 us,
 * 5 dB/km at 10 us and 2.3 dB/km at 20 us, against well under 0.5 dB/km for single-mode fiber (a few
 * dB/km multimode). Walking in windows of half a pulse width, the tail ends where the trace reaches the
 * noise floor (END_STEP_DB over it), or where a stretch of one pulse width over the floor falls as fiber
 * does on both its halves (fiber.nominalDbKm, within a third of fiber.maxDbKm, plus three standard errors
 * of the levels): the backscatter after a lossy connector. A rise of the end step out of the tail, or out
 * of that light, is another reflection the light reaches: the reading goes on past its top, to the end of
 * the chain, and topM is the last such top. The slope is the nominal one for the
 * wavelength, never one measured before the reflection, so an event just before the reflection or a
 * reflection near the port reads the same way. Then the light seen after the tail runs to where it falls
 * END_STEP_DB under that line; a fiber-like bump where a double bounce of the
 * strong reflections falls (isEcho) is read past. A tail that neither reaches the floor nor shows fiber
 * within the record (or 200 pulse widths) hides everything to there. Null only when x is no reflection:
 * no END_STEP_DB rise over the backscatter before it (or, when that backscatter cannot be read, `reflective`
 * false), or a top that does not fall the end step within 3 pulse widths (1.5 with no backscatter before
 * it to confirm the reflection); the caller then takes the
 * tail to the first noise floor (floorAfter), so a missing reading never lets the level of a tail pass for
 * light (review 7).
 */
function tailAfter(res: SorEngineResult, x: number, fiber: FiberSlope, reflective: boolean, isEcho: (fromM: number, toM: number, extra?: number[]) => boolean = () => false): TailRead | null {
  const W = res.pulseWidthM, dx = res.dx, Lw = Math.max(0.5 * W, 6 * dx);
  if (!Number.isFinite(res.floorDb)) return null;
  const recEnd = res.x0M + (res.n - res.levels.padSamples) * dx;
  // the backscatter level before the reflection, clear of the front's dead zone (null near the port)
  const Lb = Math.max(16 * dx, 2 * W), b0 = x - W - Lb;
  const slopeTol = fiber.maxDbKm / 3, fiberRef = fiber.nominalDbKm;
  const before = b0 >= res.x0M + 2 * W ? levelBetween(res, b0, x - W, false) : null;
  // the top of the reflection: its highest sample within four pulse widths (a weak reflection the engine
  // reports with a stronger one merged into its dead zone just after it: the stronger one's tail is read)
  const i0 = Math.max(0, Math.floor((x - res.x0M) / dx)), i1 = Math.min(res.n - 1, Math.ceil((x + Math.max(4 * W, 8 * dx) - res.x0M) / dx));
  let ip = i0;
  for (let i = i0; i <= i1; i++) if (res.trace[i] > res.trace[ip]) ip = i;
  if (before !== null ? !(res.trace[ip] >= before + END_STEP_DB) : !reflective) return null;
  // past the top (a saturated reflection is flat for a pulse width or more): where it has fallen the end step
  let it = ip;
  while (it < res.n - 1 && res.trace[it] >= res.trace[ip] - END_STEP_DB) it++;
  // (a top that does not fall the end step within three pulse widths is backscatter going on, not a
  // reflection; within one and a half when no backscatter before it confirms the reflection, as at the
  // front, where a long pulse's backscatter rises over kilometres)
  if ((it - ip) * dx > Math.max((before !== null ? 3 : 1.5) * W, 8 * dx)) return null;
  const floor = res.floorDb + END_STEP_DB;
  const stop = Math.min(recEnd - W - Lw, x + 200 * W);
  let topM = res.x0M + ip * dx;
  const fallM = res.x0M + it * dx;
  let s = fallM;
  let low = Infinity;
  // (the reflections the reading reaches are echo sources too: a break the engine merged with a connector
  // before it is in no event list, and its double bounce off that connector rises out of its own tail; so is
  // the last reflection in one top longer than a single reflection's, a pulse width before its fall)
  const tops = fallM - topM > W + 2 * res.rx.tauRecM ? [topM, fallM - W] : [topM];
  // Another reflection the reading reaches (out of a tail, or at the end of fiber-like light): the reading goes
  // on past its top, and the hidden stretch then hangs from it (review 8: a connector shortly before a
  // break). Out of a tail, an echo position is no such reflection; out of fiber-like light it is (a break that
  // sits where a double bounce would fall has backscatter before it, and is still the break).
  const chainAt = (from: number, echoCounts: boolean): boolean => {
    if (echoCounts && isEcho(from, from, tops)) return false;
    const j0 = Math.max(0, Math.floor((from - res.x0M) / dx)), j1 = Math.min(res.n - 1, Math.ceil((from + Math.max(4 * W, 8 * dx) - res.x0M) / dx));
    let jp = j0;
    for (let j = j0; j <= j1; j++) if (res.trace[j] > res.trace[jp]) jp = j;
    let jt = jp;
    while (jt < res.n - 1 && res.trace[jt] >= res.trace[jp] - END_STEP_DB) jt++;
    // (the reading only ever moves on)
    if (res.x0M + jt * dx <= s) return false;
    topM = res.x0M + jp * dx;
    tops.push(topM);
    s = Math.max(res.x0M + jt * dx, s + Lw / 2) - Lw / 2;
    low = Infinity;
    return true;
  };
  for (; s <= stop && meter.left > 0; s += Lw / 2) {
    const here = levelAndError(res, s, s + Lw);
    if (!here) break;
    if (here.level <= floor) return { tailEndM: s, lightToM: null, toFloor: true, topM, tops, fallM };
    // a rise of the end step over the lowest the tail has reached is another reflection
    if (here.level > low + END_STEP_DB && chainAt(s, true)) continue;
    low = Math.min(low, here.level);
    const mid = levelAndError(res, s + W / 2, s + W / 2 + Lw);
    const on = levelAndError(res, s + W, s + W + Lw);
    if (!on || !mid) break;
    // fiber-like on both halves of the stretch (a window that straddles the tail's foot is not)
    const fiberLike = (p: { level: number; se: number }, q: { level: number; se: number }, len: number) =>
      Math.abs(((p.level - q.level) / len) * 1000 - fiberRef) <= slopeTol + ((3 * Math.hypot(p.se, q.se)) / len) * 1000;
    if (on.level > floor && mid.level > floor && fiberLike(here, mid, W / 2) && fiberLike(mid, on, W / 2)) {
      // (a flat stretch standing the end step over the backscatter before the reflection is no fiber after a
      // loss: it is the top of another reflection merged into this one's tail)
      if (before !== null && here.level > before + END_STEP_DB && chainAt(s, true)) continue;
      // fiber-like light after the tail: follow it until it falls END_STEP_DB under its own line, or rises
      // END_STEP_DB over it into a reflection
      let lightTo = s + W, rise: number | null = null;
      for (let u = s + W; u <= recEnd - Lw && meter.left > 0; u += Lw / 2) {
        const v = levelAndError(res, u, u + Lw);
        const line = on.level - (fiberRef * (u - s - W)) / 1000;
        if (v && v.level > line + END_STEP_DB) { rise = u; break; }
        if (!v || v.level < line - END_STEP_DB - (slopeTol * (u - s - W)) / 1000 || v.level <= floor) break;
        lightTo = u + Lw;
      }
      // a flat bump where a double bounce of the strong reflections falls is a ghost, not fiber: read past it
      // (the bump starts where the stretch does: a long stretch of fiber that merely ends near an echo position is fiber)
      if (isEcho(s, s + W, tops)) { s = lightTo; continue; }
      if (rise !== null && chainAt(rise, false)) continue;
      return { tailEndM: s, lightToM: lightTo, toFloor: false, topM, tops, fallM };
    }
  }
  // neither the floor nor fiber: the tail hides everything read so far
  return { tailEndM: Math.max(x, Math.min(s, recEnd)), lightToM: null, toFloor: false, topM, tops, fallM };
}

/** The least error a window's level is read with (dB), for the fiber-slope test of lightProvenTo. */
const LEVEL_READ_DB = 0.03;

/**
 * How far fiber-like backscatter is seen without a gap from the front: the positive proof that the light reaches
 * a place (src/trace/continuity.ts). Walking in steps of a quarter pulse width, a stretch of two pulse widths
 * (and one window) whose five windows (half a pulse width each) all stand twice the end step over the floor and fall pair by pair
 * as fiber does (the nominal slope, as tailAfter, within the levels' own error) is proven fiber. Across an event the proof goes on only where proven fiber resumes within 40 pulse widths at or
 * under the level of the fiber before it (plus 1 dB, for a gainer): a reflection's tail stands over that level,
 * a double bounce lasts under two pulse widths, and the noise is under the floor gate, so none of them is
 * proof. Null when no fiber is seen at all. `atM` is where that proof shows light (fallStartBefore).
 */
function lightProvenTo(res: SorEngineResult, fiber: FiberSlope): { toM: number; atM: number } | null {
  const W = res.pulseWidthM, dx = res.dx, Lw = proofWindowM(W, dx), step = Lw / 2;
  if (!Number.isFinite(res.floorDb)) return null;
  const recEnd = res.x0M + (res.n - res.levels.padSamples) * dx;
  const gate = res.floorDb + 2 * END_STEP_DB, slopeTol = fiber.maxDbKm / 3;
  // (span: from the first window's start to the last's; shorter stretches let a tail with a bump on it pass)
  const span = Math.max(2 * W, 4 * Lw);
  /** a proven fiber stretch starting at a: its level at a, or null */
  const fiberAt = (a: number): number | null => {
    // (five windows a quarter of the stretch apart, each pair falling as fiber does: a reflection's tail with a
    // double bounce's bump on it can match fiber at three points, not at five)
    const w: Array<{ level: number; se: number }> = [];
    for (let i = 0; i <= 4; i++) {
      const v = levelAndError(res, a + (i * span) / 4, a + (i * span) / 4 + Lw);
      if (!v || v.level <= gate) return null;
      w.push(v);
    }
    const d = span / 4;
    // (a level is read no better than LEVEL_READ_DB, however smooth the samples: a fiber a few pulse widths past
    // a strong reflection still carries a few hundredths of a dB of its settling, which is no slope)
    const se = (u: { se: number }) => Math.max(u.se, LEVEL_READ_DB);
    const ok = (u: { level: number; se: number }, v: { level: number; se: number }) =>
      Math.abs(((u.level - v.level) / d) * 1000 - fiber.nominalDbKm) <= slopeTol + ((3 * Math.hypot(se(u), se(v))) / d) * 1000;
    for (let i = 0; i < 4; i++) if (!ok(w[i], w[i + 1])) return null;
    return w[0].level;
  };
  let s = res.x0M + 2 * W, proven: number | null = null, level = Infinity;
  // (the start of the last proven stretch, and of the run of proven stretches it ends, no gap between them)
  let last = s, runFrom = s;
  // the first proven stretch past the front's dead zone
  for (; s + span + Lw <= recEnd && proven === null; s += step) { const l = fiberAt(s); if (l !== null) { proven = s + span + Lw; level = l; last = runFrom = s; } }
  if (proven === null) return null;
  for (s = proven - span - Lw + step; s + span + Lw <= recEnd; s += step) {
    const l = fiberAt(s);
    if (l !== null && l <= level + 1) {
      if (s - last > 1.5 * step) runFrom = s;
      last = s;
      proven = Math.max(proven, s + span + Lw); level = Math.min(level, l); continue;
    }
    if (l !== null) continue;
    // past the proof's end: proven fiber must resume within 40 pulse widths, at or under its level before
    if (s > proven) {
      let resumed = false;
      for (let u = s; u <= proven + 40 * W && u + span + Lw <= recEnd; u += step) {
        const l2 = fiberAt(u);
        if (l2 !== null && l2 <= level + 1) { s = u - step; resumed = true; break; }
      }
      if (!resumed) break;
    }
  }
  return { toM: proven, atM: Math.min(proven - Lw, fallStartBefore(res, fiber, runFrom, last, span, Lw) ?? Infinity) };
}

/**
 * Where the backscatter proof shows light (display m), read at the start of the fall that ends it (review 13: the
 * slope test allows a third of the most fiber falls per kilometre, so at long pulses its last window rides down the
 * fall, or over a weak reflection at the break, up to 0.76 pulse widths past the break at 10 us). The level test is
 * tighter: from the middle of the last proven stretch on, each window's level (one proof window long, a sample apart)
 * is held against the straight line through the proven fiber before it (from the run's start or two pulse widths
 * back, whichever is later, to there), within three standard errors of the two (each read no better than
 * LEVEL_READ_DB; the line's slope held to what fiber can fall, as the proof's own slope test). The first window to
 * fall off it is where the fall shows: a level on the line is light from fiber the shot's response delay before it, on average
 * (half the pulse plus the receiver's own delay, nBox stages of tauLpM, the lag the engine places ends with), so the
 * proof shows light at the middle of the last window on the line, less that delay. A weak reflection at the break can
 * hold the level on the line while the fall begins, by up to three quarters of a pulse width past the break at 3 to
 * 20 us, under that delay. The first window to rise off it is a reflection's light, read as reflectionProof reads a
 * rise: half a pulse width and part of the receiver's rise before its half-height edge over the line, the edge at the
 * start of the first window whose mean stands at half height. Null when the
 * trace never leaves the line before the record ends.
 */
function fallStartBefore(res: SorEngineResult, fiber: FiberSlope, runFrom: number, last: number, span: number, Lw: number): number | null {
  const W = res.pulseWidthM, dx = res.dx;
  const recEnd = res.x0M + (res.n - res.levels.padSamples) * dx;
  // (the line: window levels at their centres, least squares, from the run's start or two pulse widths before the
  // last stretch to its middle, half a window apart)
  const refTo = last + span / 2 - Lw;
  let m = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
  const ses: number[] = [];
  for (let a = Math.max(runFrom, last - 2 * W); a <= refTo + 1e-6; a += Lw / 2) {
    const v = levelAndError(res, a, a + Lw);
    if (!v) return null;
    const x = a + Lw / 2;
    m++; sx += x; sy += v.level; sxx += x * x; sxy += x * v.level;
    ses.push(v.se);
  }
  if (m < 2 || m * sxx - sx * sx <= 0) return null;
  // (the fitted slope, held to what fiber can fall, as the proof's own slope test: over a short run after a strong
  // reflection the windows still carry its receiver's recovery, which is no slope of the fiber)
  const sNom = -fiber.nominalDbKm / 1000, sTol = fiber.maxDbKm / 3000;
  const slope = Math.min(sNom + sTol, Math.max(sNom - sTol, (m * sxy - sx * sy) / (m * sxx - sx * sx))), icpt = (sy - slope * sx) / m;
  // (the line's own error: the median of its windows' errors, so a window on an event's edge at the run's start does
  // not widen the test)
  const seRef = Math.max(LEVEL_READ_DB, ses.sort((p, q) => p - q)[ses.length >> 1]) / Math.sqrt(m);
  const st = Math.max(dx, Lw / 8);
  const delay = 0.5 * W + (res.rx?.nBox ?? 3) * (res.rx?.tauLpM ?? 0.3 * W) / 2;
  const offAt = (a: number): number | null => { const v = levelAndError(res, a, a + Lw); return v ? v.level - (icpt + slope * (a + Lw / 2)) : null; };
  for (let a = refTo + st; a + Lw <= recEnd; a += st) {
    const v = levelAndError(res, a, a + Lw);
    if (!v) return null;
    const off = v.level - (icpt + slope * (a + Lw / 2)), tol = 3 * Math.hypot(Math.max(v.se, LEVEL_READ_DB), seRef);
    if (off < -tol) return a - st + Lw / 2 - delay;
    if (off > tol) {
      // (a rise off the line is a reflection's light: it is read as reflectionProof reads a rise, half a pulse width and
      // part of the receiver's rise before its half-height edge, here over the line, from the windows; a fall that
      // follows it within a pulse width only lowers its top and brings that edge earlier)
      let top = -Infinity, aTop = a;
      for (let b = a; b <= a + W + 2 * Lw && b + Lw <= recEnd; b += st) { const o = offAt(b); if (o === null) break; if (o > top) { top = o; aTop = b; } }
      const half = 1 + 0.5 * (Math.exp(K5 * top) - 1);
      let edge = aTop;
      while (edge - st > a - st - 1e-6) { const o = offAt(edge - st); if (o === null || Math.exp(K5 * o) < half) break; edge -= st; }
      // (at the start of the first window whose mean stands at half height: some sample in it may be the first there)
      return Math.min(a - st + Lw / 2, edge - 0.5 * W - RISE_LAG_TAU * res.rx.tauRecM);
    }
  }
  return null;
}

/**
 * How far a reflection must stand over the mean of the noise floor for its rise to be proof that the light got
 * there (the PON case: far ends that show as reflections after the backscatter is under the noise). Twice the
 * end step: the margin the end rule already asks of a strong clean end.
 */
export const REFLECTION_PROOF_DB = 2 * END_STEP_DB;
/** And how far over the noise's own peaks (the highest a pulse width's mean of the noise is expected to read). */
export const REFLECTION_PEAK_MARGIN_DB = END_STEP_DB;
/**
 * How far a reflection's half-height point is taken to lag past half the pulse, in receiver recovery lengths. The
 * smallest that closes the allowance edge (review 12: a reflection rising out of a connector's tail at 3 us read 5 to
 * 7 m past the break). ln 2, a first-order receiver's half rise, costs healthy cells: 4 in the default grid, measured
 * with the backscatter proof also set back by half a pulse width.
 */
const RISE_LAG_TAU = 0.1;

/**
 * The rises (display m, in order) of the reflections measured in the samples: the reflection proof of light
 * (src/trace/continuity.ts). A candidate (a listed position) is proof only when all of these hold:
 * - its mean from a quarter pulse width before its half-height edge to a pulse width on stands REFLECTION_PROOF_DB over the
 *   floor and REFLECTION_PEAK_MARGIN_DB over the noise's own peaks (the median of the pulse-width means of the
 *   noise past `noiseFromM` plus their spread times sqrt(2 ln N), what the highest of N reads), and the end step
 *   over the local floor (the lowest tenth of the two pulse widths before it, so a tail it rides on is that floor);
 * - it is pulse-shaped: the samples climb the end step from its dip to a top they reach within a pulse width and
 *   the receiver's rise, climb no further a pulse width on, and fall the end step under the top within four pulse
 *   widths (plus the receiver's recovery), so a step up into backscatter is not one;
 * - `skip` does not set it aside (an echo position, a lone reflection past a strong end; flagged ghosts are not
 *   candidates).
 * Its position is its rise: half a pulse width and part of the receiver's rise before its half-height edge, read
 * from the dip it rises from or from an earlier one up to a pulse width back, and never past the listed position
 * (review 12: at the listed position broken fibers read reaches just past the allowance). Its top stands over the
 * noise's peaks too.
 */
function reflectionProof(res: SorEngineResult, xs: number[], noiseFromM: number, skip: (x: number) => boolean): number[] {
  const W = res.pulseWidthM, dx = res.dx, n = res.n - res.levels.padSamples;
  if (!Number.isFinite(res.floorDb) || n < 8) return [];
  const k = (x: number) => Math.max(0, Math.min(n - 1, Math.round((x - res.x0M) / dx)));
  const span = Math.max(2, Math.ceil((1.25 * W) / dx));
  const meanFrom = (i0: number, len: number): number => {
    let acc = 0, m = 0;
    meter.left -= len;
    for (let i = Math.max(0, i0); i < Math.min(n, i0 + len); i++) { acc += Math.exp(K5 * res.trace[i]); m++; }
    return m ? Math.log(acc / m) / K5 : -Infinity;
  };
  // the noise's own peaks
  const wins: number[] = [];
  for (let i = k(noiseFromM); i + span <= n; i += span) wins.push(meanFrom(i, span));
  let peak = res.floorDb + REFLECTION_PROOF_DB - REFLECTION_PEAK_MARGIN_DB;
  if (wins.length >= 16) {
    const srt = wins.slice().sort((p, q) => p - q), med = srt[srt.length >> 1];
    const dev = wins.map((v) => Math.abs(v - med)).sort((p, q) => p - q), sigma = 1.4826 * dev[dev.length >> 1];
    peak = med + sigma * Math.sqrt(2 * Math.log(wins.length));
  }
  const need = Math.max(res.floorDb + REFLECTION_PROOF_DB, peak + REFLECTION_PEAK_MARGIN_DB);
  const near = Math.max(W, 2 * dx), fallBy = Math.ceil((4 * W + 8 * dx + 3 * res.rx.tauRecM) / dx), m = Math.max(1, Math.round(0.25 * W / dx));
  const rises: number[] = [];
  for (const x of xs) {
    if (meter.left <= 0) break;
    if (skip(x)) continue;
    // (where it rises from: the lowest sample from a quarter pulse width before the listed position to half a
    // pulse width on, the dip after a stronger reflection's tail when it rides on one; its top: the highest
    // sample from there to a pulse width on, so that tail is not taken for its top)
    let id = k(x - Math.max(0.25 * W, dx));
    for (let i = id; i <= k(x + Math.max(0.5 * W, dx)); i++) if (res.trace[i] < res.trace[id]) id = i;
    let ip = id;
    for (let i = id; i <= Math.min(n - 1, id + Math.ceil(near / dx)); i++) if (res.trace[i] > res.trace[ip]) ip = i;
    const top = res.trace[ip], xTop = res.x0M + ip * dx;
    // (the local floor: the lowest tenth of the three pulse widths up to its top, the backscatter or noise
    // before it, or the dip under a tail it rides on)
    const q = quantileBetween(res, xTop - Math.max(3 * W, 16 * dx), xTop, 0.1), lf = q === null ? null : Math.min(q, res.trace[id]);
    if (lf === null || top < lf + END_STEP_DB) continue;
    // (the samples must climb to the top from the dip: a candidate on a reflection's falling side, such as an end
    // placed at the end of a saturated top, has its dip after the top and no rise of its own)
    if (top - res.trace[id] < END_STEP_DB) continue;
    const half = lf + 0.5 * (top - lf);
    let ie = ip;
    while (ie > id && res.trace[ie - 1] >= half) ie--;
    // (and it reaches its top within a pulse width and the receiver's rise: the trace does not climb on past that
    // within another pulse width, as a rise too slow to be the pulse does, part of the way up a pulse width on)
    let it = id;
    for (let i = id; i <= Math.min(n - 1, id + Math.ceil((near + res.rx.tauRecM) / dx)); i++) if (res.trace[i] > res.trace[it]) it = i;
    let onward = -Infinity;
    for (let i = it + 1; i <= Math.min(n - 1, it + Math.ceil(near / dx)); i++) if (res.trace[i] > onward) onward = res.trace[i];
    if (onward > res.trace[it] + 0.5 * END_STEP_DB) continue;
    const edge = res.x0M + ie * dx;
    const at = meanFrom(k(edge - 0.25 * W), span);
    // (and its top itself stands over the noise's peaks: a noise peak just past a fall into the noise, with the fall's
    // light in the window before it, is no reflection, review 12)
    if (at < need || at < lf + END_STEP_DB || top < need) continue;
    let falls = false;
    for (let j = ip + 1; j <= Math.min(n - m, ip + fallBy) && !falls; j++) falls = meanFrom(j, m) <= top - END_STEP_DB;
    if (!falls) continue;
    // (reaching is judged at the earliest the reflection can be: its rise, half a pulse width before its half-height
    // edge, and never later than the listed position; at the listed position a broken fiber reads reaches just past
    // the allowance, review 12. A reflection rising out of a stronger one's tail can rise from a dip up to a pulse width
    // before the listed position, under the one found above: its half-height edge from that dip counts too)
    let id2 = k(x - Math.max(W, dx));
    for (let i = id2; i <= id; i++) if (res.trace[i] < res.trace[id2]) id2 = i;
    let edge2 = edge;
    if (res.trace[id2] < res.trace[id]) {
      const half2 = Math.min(lf, res.trace[id2]) + 0.5 * (top - Math.min(lf, res.trace[id2]));
      let j = ip;
      while (j > id2 && res.trace[j - 1] >= half2) j--;
      edge2 = res.x0M + j * dx;
    }
    // (the half-height point lags where the light arrives by half the pulse, which can be longer than declared, and by
    // part of the receiver's rise)
    const lag = PULSE_MARGIN * (0.5 * W + RISE_LAG_TAU * res.rx.tauRecM);
    // (a reflection can rise out of the falling side of a reflection before it: then its dip is where the two pulses
    // cross, not where its light arrives, and its edge read from there is late. The dip is on a fall when the level a
    // pulse width before it stands over the level at it by more than three of their standard errors (levelAndError, so
    // the noise sets the test); the rise is then read no later than the dip less the lag. Round fifteen: a -42.5 dB
    // break 2 W after a -35 dB connector at 1 us graded PASS 105 m short)
    const idd = res.trace[id2] < res.trace[id] ? id2 : id, xd = res.x0M + idd * dx, Lw = Math.max(0.5 * W, 6 * dx);
    const pre = levelAndError(res, xd - W - Lw / 2, xd - W + Lw / 2), atDip = levelAndError(res, xd - Lw / 2, xd + Lw / 2);
    const onFall = !!pre && !!atDip && pre.level - atDip.level > 3 * Math.hypot(pre.se, atDip.se);
    rises.push(Math.min(x, edge - lag, edge2 - lag, onFall ? xd - lag : Infinity));
  }
  return [...new Set(rises)].sort((p, q) => p - q);
}

/**
 * How close to the noise floor the trace must come for a tail that cannot be read by slope to end: the hidden
 * stretch runs to the first return within this many dB of the floor. An owner's decision (review 8 item 4b:
 * the table of hidden lengths on the real files, and the tighter bound a cap on a connector's loss would
 * give); change it here only.
 */
export const HIDDEN_TO_FLOOR_DB = END_STEP_DB;

/**
 * Where the trace after display x first stands at the noise floor (HIDDEN_TO_FLOOR_DB over it), in windows of
 * half a pulse width: the longest a tail from x can be. The end of the record when it never does.
 */
function floorAfter(res: SorEngineResult, x: number): { atM: number; toFloor: boolean } {
  const W = res.pulseWidthM, Lw = Math.max(0.5 * W, 6 * res.dx);
  const recEnd = res.x0M + (res.n - res.levels.padSamples) * res.dx;
  // (no floor is under the unit's lowest value: samples that all sit on it are at the floor, whatever the estimate reads)
  const floorDb = Math.max(res.floorDb, res.levels.floorClipDb ?? -Infinity);
  for (let s = x + W; s + Lw <= recEnd && meter.left > 0; s += Lw / 2) {
    const v = levelAndError(res, s, s + Lw);
    if (v && v.level <= floorDb + HIDDEN_TO_FLOOR_DB) return { atM: s, toFloor: true };
  }
  return { atM: recEnd, toFloor: false };
}

/** The samples show backscatter just before display x (before the event's own dead zone). */
function backscatterBefore(res: SorEngineResult, x: number): boolean {
  const W = res.pulseWidthM;
  const before = levelBetween(res, x - W - Math.max(16 * res.dx, 4 * W), x - W, false);
  return before !== null && Number.isFinite(res.floorDb) && before >= res.floorDb + END_STEP_DB;
}

/**
 * The trace's own slope (dB per m) between display a and b: the median over the first quarter of the stretch less the
 * median over its last quarter, over the distance between their middles; at most fiber.maxDbKm, so an event inside the
 * stretch cannot make any fall look like fiber, and at least the nominal slope at this wavelength and fiber type, so the
 * noise of a short reading cannot make the fiber's own fall look like a drop. Null when the stretch is too short to read
 * (8 samples a quarter).
 */
function slopeBetween(res: SorEngineResult, fiber: FiberSlope, a: number, b: number): number | null {
  const q = (b - a) / 4;
  if (q < 8 * res.dx) return null;
  const v1 = levelBetween(res, a, a + q, false), v2 = levelBetween(res, b - q, b, false);
  if (v1 === null || v2 === null) return null;
  return Math.min(Math.max(fiber.nominalDbKm / 1000, (v1 - v2) / (3 * q)), fiber.maxDbKm / 1000);
}

/**
 * The step after an end at display x (dB: the level before it over the lowest level after it, less what the fiber itself
 * falls between them), read on whatever record is left past it: endStepAt's windows over endStepAt's stretch, shortened
 * to what remains, from past the end's dead zone (3 pulse widths), or from one pulse width past it when the record ends
 * sooner. The fiber's fall is taken off only where the trace falls: from the level before x to x at the trace's own slope
 * before x, and past x only at the rate the trace past x falls itself (its first window against its last, at most that
 * slope), so a floor past a real end (flat) keeps its whole step at a long pulse, and light going on past x (falling as
 * fiber does) shows only what it lost at x. Null only when fewer than 8 samples are left past x plus a pulse width: too
 * little to read a step, which is not the same as no step. (For the lit reading only: a clean end is still cleanEndAt.)
 */
function endStepLeft(res: SorEngineResult, fiber: FiberSlope, x: number): number | null {
  const W = res.pulseWidthM, dx = res.dx, L = Math.max(16 * dx, 4 * W);
  const before = levelBetween(res, x - W - L, x - W, false);
  if (before === null) return null;
  const cBefore = x - W - L / 2;
  const from = res.x0M + Math.max(4 * W, 16 * dx);
  const slope = slopeBetween(res, fiber, Math.max(from, x - W - Math.max(4 * L, 1000)), x - W) ?? fiber.nominalDbKm / 1000;
  const recEnd = res.x0M + (res.n - res.levels.padSamples) * dx;
  for (const a of [x + 3 * W + 4 * dx, x + W + 2 * dx]) {
    const stop = Math.min(a + Math.max(10 * W, 20 * res.rx.tauRecM, 500), recEnd);
    if (stop - a < 8 * dx) continue;
    const Lh = Math.min(L, stop - a);
    const cs: number[] = [], vs: number[] = [];
    for (let s = a; s + Lh <= stop + 1e-9; s += Lh / 2) {
      const v = levelBetween(res, s, s + Lh, false);
      if (v !== null) { cs.push(s + Lh / 2); vs.push(v); }
    }
    if (!vs.length) continue;
    const k1 = vs.length - 1, span = cs[k1] - cs[0];
    const past = span > 0 ? Math.min(slope, Math.max(0, (vs[0] - vs[k1]) / span)) : slope;
    let step = -Infinity;
    for (let k = 0; k <= k1; k++) step = Math.max(step, before - vs[k] - slope * (x - cBefore) - past * (cs[k] - x));
    return step;
  }
  return null;
}

/** How much the sample noise must grow across a drop, past what the drop itself explains, for the stretch after it to be a floor. */
const FLOOR_NOISE_JUMP = 3;
/** The least noise (dB) a floor shows, however smooth: less is light, or what a reflection's tail leaves in the reading. */
const FLOOR_NOISE_MIN_DB = 0.03;
/**
 * A spread (dB) over this is noise, not light. A real floor is noise in linear power, rectified by the unit, and spreads
 * 1 dB and more on the display whatever its level; light that quiet is over the floor.
 */
const NOISE_SPREAD_DB = 0.5;
/**
 * Sample noise (dB) up to this is no floor's: a short stretch that spreads with so little of it is a steep fall or a tail.
 * Not critical: 0.1 to 0.3 give the same answers within 4 in 5,000 on shots it was not chosen on.
 */
const FALLING_NOISE_DB = 0.15;
/** The least rise (dB) after a drop that is read as a gainer on the fiber. 0.1 to 0.3 keep every break before a long flat floor. */
const GAINER_RISE_DB = 0.2;
/** How many times less noise than a drop explains light past it may read (the noise before it is one short reading). */
const FITS_LIGHT = 30;
/** The least sample noise read (dB): the format's own 0.001 dB steps. */
const SAMPLE_NOISE_MIN_DB = 0.003;

/** The sample noise (dB) from sample i0 to i1, from second differences, so neither a slope nor a reflection's smooth rise and tail count. */
function sampleNoise(res: SorEngineResult, i0: number, i1: number): number | null {
  const m = i1 - i0 - 2;
  if (m < 8) return null;
  const d = new Float32Array(m);
  for (let i = 0; i < m; i++) d[i] = Math.abs(res.trace[i0 + i + 2] - 2 * res.trace[i0 + i + 1] + res.trace[i0 + i]);
  // (not under the format's own 0.001 dB steps)
  return Math.max(SAMPLE_NOISE_MIN_DB, kthSmallest(d, Math.floor(m / 2)) / (0.6745 * Math.sqrt(6)));
}

/**
 * The noise after a drop of stepDb is more than the drop explains: light that lost s dB (one way) has 10^(s/5) times the
 * noise, counted up to 3 times (2.4 dB), since past that a floor and faint light both read noisy. A floor's noise is.
 */
const noiseJumps = (before: number, after: number, stepDb: number): boolean =>
  after > FLOOR_NOISE_MIN_DB && after > FLOOR_NOISE_JUMP * Math.min(3, 10 ** (Math.max(0, stepDb) / 5)) * before;

/**
 * Samples i0 to i1 are noise and not light: they spread more than NOISE_SPREAD_DB (read without what only raises
 * samples, a reflection, and on at most the last 256 of them, so the fiber's own slope is not spread).
 */
function noisy(res: SorEngineResult, i0: number, i1: number): boolean {
  const from = Math.max(i0, i1 - 256), m = i1 - from;
  if (m < 8) return false;
  const w = Float32Array.from(res.trace.subarray(from, i1));
  return (kthSmallest(w, Math.floor(m / 2)) - kthSmallest(w, Math.floor(m / 4))) / 0.6745 > NOISE_SPREAD_DB;
}

/**
 * Samples i0 to i1 are a clipped floor: a quarter of them or more sit at the clip level. A clipped floor is constant
 * there, so neither its spread nor its noise need show; light does not sit at the trace's lowest level.
 */
function clipped(res: SorEngineResult, i0: number, i1: number): boolean {
  const clip = res.levels.floorClipDb;
  if (clip === null || i1 <= i0) return false;
  let at = 0;
  for (let i = i0; i < i1; i++) if (res.trace[i] <= clip + 0.0015) at++;
  return 4 * at >= i1 - i0;
}

/**
 * Samples i0 to i1 hit a clip level again and again: they leave their lowest value by more than NOISE_SPREAD_DB and come
 * back to exactly it, twice or more. A clipped floor too short for levels.ts to name its clip level (floorClipDb) shows
 * this way, broken up by the noise peaks over it. Light with noise does not return to one exact value, and a reflection's
 * tail settles to it once.
 */
function returnsToClip(res: SorEngineResult, i0: number, i1: number): boolean {
  let low = Infinity;
  for (let i = i0; i < i1; i++) low = Math.min(low, res.trace[i]);
  let returns = 0, seen = false, left = false;
  for (let i = i0; i < i1; i++) {
    const v = res.trace[i];
    if (v <= low + 0.0005) { if (left) returns++; seen = true; left = false; }
    else if (seen && v > low + NOISE_SPREAD_DB) left = true;
  }
  return returns >= 2;
}

/**
 * What the samples after display x show, to sample n (the end of the record):
 * - floor: the noise jumps past x, or the trace is flat (it falls less than half the nominal slope, by three times its error);
 * - lit: neither, and the trace is shown to fall (by more than three times its error) and no faster than fiber can, so a
 *   splitter or a loss with light going on past it;
 * - unknown: too few samples, a fall inside its error (a short quiet floor reads so too), or one faster than fiber's (a
 *   reflection's recovery tail). The callers take it as they take a floor: the drop may be the end.
 */
function afterDrop(res: SorEngineResult, fiber: FiberSlope, x: number, n: number): 'floor' | 'lit' | 'unknown' {
  const W = res.pulseWidthM, dx = res.dx, L = Math.max(16 * dx, 4 * W), at = (m: number) => Math.round((m - res.x0M) / dx);
  const b0 = Math.max(0, at(x - W - L)), b1 = at(x - W);
  for (const a of [x + 3 * W + 4 * dx, x + W + 2 * dx]) {
    const i0 = at(a), m = n - i0;
    if (m < 24 || b1 - b0 < 10) continue;
    const before = sampleNoise(res, b0, b1), after = sampleNoise(res, i0, n);
    if (before === null || after === null) return 'unknown';
    const q = Math.floor(m / 3), v1 = median(res.trace, i0, i0 + q), v2 = median(res.trace, n - q, n);
    const step = median(res.trace, b0, b1) - median(res.trace, i0, n);
    if (noiseJumps(before, after, step)) return 'floor';
    const dist = (m - q) * dx, fall = v1 - v2, err = 3 * Math.SQRT2 * 1.2533 * after / Math.sqrt(q);
    if (fall + err < (fiber.nominalDbKm / 2000) * dist) return 'floor';
    return fall - err > 0 && fall - err <= (fiber.maxDbKm / 1000) * dist ? 'lit' : 'unknown';
  }
  return 'unknown';
}

/**
 * The samples after an end at display x never come down to a floor before the record ends: a drop of END_STEP_DB or more
 * to samples that are quiet to the last one (not noisy, where a spread without FLOOR_NOISE_MIN_DB of sample noise is a
 * step, such as a gainer, and not at a known clip level; one the samples only return to, returnsToClip, is not enough here: it
 * made healthy fibers read break), with noise that fits light that lost that
 * much (10^(s/5) times the noise before the drop, within FLOOR_NOISE_JUMP above it and FITS_LIGHT below it, the lower
 * bound only where the noise before is over the format's own steps), and neither falling faster than fiber can (a
 * reflection's tail) nor shown flat. That is what faint light past a splitter looks like. No fall to the floor is on the
 * trace, so the end is no proof of a break.
 */
function quietPast(res: SorEngineResult, fiber: FiberSlope, x: number): boolean {
  const W = res.pulseWidthM, dx = res.dx, at = (m: number) => Math.round((m - res.x0M) / dx), n = res.n - res.levels.padSamples;
  const b0 = Math.max(0, at(x - W - Math.max(16 * dx, 4 * W))), b1 = at(x - W);
  if (b1 - b0 < 10) return false;
  const i0 = [x + 3 * W + 4 * dx, x + 2 * W + 2 * dx, x + W + 2 * dx].map(at).find((i) => n - i >= 24);
  if (i0 === undefined) return false;
  const m = n - i0, before = sampleNoise(res, b0, b1), after = sampleNoise(res, i0, n);
  if (before === null || after === null) return false;
  const step = median(res.trace, b0, b1) - median(res.trace, i0, n), grown = 10 ** (step / 5) * before;
  if (step < END_STEP_DB || after > NOISE_SPREAD_DB || (after > FLOOR_NOISE_MIN_DB && noisy(res, i0, n)) || clipped(res, i0, n)) return false;
  if (after > FLOOR_NOISE_JUMP * grown || (before > 2 * SAMPLE_NOISE_MIN_DB && after < grown / FITS_LIGHT)) return false;
  const q = Math.floor(m / 3), fall = median(res.trace, i0, i0 + q) - median(res.trace, n - q, n), dist = (m - q) * dx;
  const err = 3 * Math.SQRT2 * 1.2533 * after / Math.sqrt(q);
  // (a rise past the error, and big enough to be a gainer, is one on the fiber: a floor is flat. On a long floor the error
  // is tiny, and noise the receiver correlates rises a little by chance)
  return (fall + err >= (fiber.nominalDbKm / 2000) * dist || fall + err < -GAINER_RISE_DB) && fall - err <= (fiber.maxDbKm / 1000) * dist;
}

/** How the end of the record reads: lit (the trace still on fiber there), or a fall before it with the trace staying down. */
interface RecordEndRead {
  lit: boolean;
  /** the last fall of CLEAN_STEP_DB or more, after which the trace stays down to the end of the record (display m) */
  fallM: number | null;
  /** the stretch before the end of the record too short to show a fiber's slope (display m): a fall inside it may be the end */
  lastStretchM: number;
}

/**
 * Whether the trace is still lit at the end of the record (the range set shorter than the fiber), read on the samples
 * alone: not on the floor estimate, which is the trace's own last samples when the record ends lit, and which a clipped
 * run anywhere in the trace marks as noise. In order:
 * 1. The last stretch (as levels.ts estimateFloor's windows: 4 pulse widths, 32 to 256 samples) has no sample at the
 *    display floor (the record's own last samples do not count when they are the only ones at that level).
 * 2. When that stretch is not quiet but the trace just before it is, the record is read up to there: a reflection and its
 *    recovery tail, or a splitter's drop, is not noise. Only when the last samples are still at the level before it, or
 *    are light themselves: not noisy (a spread with sample noise over FALLING_NOISE_DB), not at a clip level (known, or returned to again and again: returnsToClip), at most
 *    NOISE_SPREAD_DB of sample noise, and no noise jump. A short floor after a real end is never cut off. When nothing is
 *    cut, the stretch must spread at most 0.5 dB (the smaller of the standard deviation and the lower half's spread).
 * 3. No padding is written under the last samples (a constant at the display floor or CLEAN_STEP_DB under them).
 * 4. No end in the record has a step of CLEAN_STEP_DB or more after it, on the record that is left (endStepLeft), unless
 *    light is shown going on past it (afterDrop: lit). Undecided counts as an end.
 * 5. Nowhere from the backscatter's start (a whole reflection past it) does the trace fall CLEAN_STEP_DB or more and stay
 *    down to the end of the record, unless light is shown going on past the fall (afterDrop: lit). Windows of two pulse
 *    widths, each at the lowest of it and the windows a whole reflection before it (a reflection and its tail are never a
 *    fall), are held against the last samples and the highest level after it past an end's dead zone, plus one and a half
 *    times what the fiber falls over the gap (its own slope before the window, nominal to fiber.maxDbKm). The last such
 *    fall is fallM: where the light is last seen at the fiber's level.
 * 6. With no such fall, nowhere does the noise jump and stay up to the end of the record (noiseJumps): a drop under
 *    CLEAN_STEP_DB into a floor, or a fade into one.
 * 7. The trace falls as fiber does over its last stretch (half the record, at least 10 pulse widths and 250 m) and over
 *    the last quarter of it: at least half the nominal slope, and by more than three times the noise of the levels
 *    compared. A rise that stands out of the trace's other falls (a gainer, a section of other fiber) is added back.
 * Not lit does not mean the light ends here: an end the record stays quiet after is kept but unconfirmed (quietPast).
 */
function readRecordEnd(res: SorEngineResult, fiber: FiberSlope, ends: number[]): RecordEndRead {
  const W = res.pulseWidthM, dx = res.dx, pad = res.levels.padSamples;
  let n = res.n - pad;
  // (the last stretch for the fall rule: 1 km, at least 10 pulse widths; the fiber's slope is read over at least 250 m)
  const lastStretchM = Math.max(10 * W, 1000, 32 * dx), minLs = Math.max(10 * W, 250, 32 * dx);
  const no: RecordEndRead = { lit: false, fallM: null, lastStretchM };
  if (n < 32) return no;
  const start = res.x0M + Math.max(4 * W, 16 * dx);
  // the last stretch is not noise and not at the display floor. The display floor is the clip level (levels.ts floorClip)
  // unless every sample at it is among the last few: on fiber sampled finely the record's last samples are its lowest,
  // many of them inside the clip band, and that is light falling to the end of the record, not a clipped zero (a floor
  // holds the band for 16 samples or more, and longer than twice what the fiber takes to fall through it at half the
  // nominal slope). The noise is the smaller of the standard deviation and the spread of the lower half (median less the
  // lower quartile, as a standard deviation): a reflection only raises samples, so one in the last stretch does not make
  // light read as noise, and noise reads as noise on both.
  const kL = Math.min(n, Math.max(32, Math.min(256, Math.ceil((4 * W) / dx))));
  const clip = res.levels.floorClipDb;
  let tailClip = clip;
  if (clip !== null) {
    const run = Math.max(16, Math.ceil(0.005 / ((fiber.nominalDbKm / 2000) * dx)));
    let only = true, lastAt = n - 1;
    // (counted back from the last sample at that level: a reflection at the end of the record stands over it)
    while (lastAt > 0 && res.trace[lastAt] > clip + 0.0015) lastAt--;
    for (let i = Math.max(0, Math.ceil((start - res.x0M) / dx)); i <= lastAt - run && only; i++) if (res.trace[i] <= clip + 0.0015) only = false;
    if (only) tailClip = null;
  }
  /** the spread of the kL samples before sample `to`: all of it, and without what only raises samples (a reflection); null when
   *  one is not finite or at the display floor */
  const spreadBefore = (to: number): { all: number; sd: number } | null => {
    let sy = 0, syy = 0;
    for (let i = to - kL; i < to; i++) {
      const v = res.trace[i];
      if (!Number.isFinite(v) || (tailClip !== null && v <= tailClip + 0.0015)) return null;
      sy += v; syy += v * v;
    }
    const w = Float32Array.from(res.trace.subarray(to - kL, to));
    const lowHalf = (kthSmallest(w, Math.floor(kL / 2)) - kthSmallest(w, Math.floor(kL / 4))) / 0.6745;
    const all = Math.sqrt(Math.max(0, syy / kL - (sy / kL) ** 2));
    return { all, sd: Math.min(all, lowHalf) };
  };
  const tail = spreadBefore(n);
  if (tail === null) return no;
  let sd = tail.sd;
  // A reflection and its recovery tail, or a splitter's drop, in the last stretch is not noise: the record is then read up
  // to it. Quiet is a spread no more than the trace's own noise and slope give; the last stretch is not, and the trace
  // before it is. And the last samples are no floor: their noise does not jump.
  const slopeSd = (1.5 * (fiber.nominalDbKm / 1000) * kL * dx) / Math.sqrt(12);
  const isQuiet = (all: number, noise: number) => all <= Math.min(0.5, 0.05 + slopeSd + 2 * noise);
  const endNoise = Math.min(sampleNoise(res, n - kL, n) ?? Infinity, (n >= 2 * kL ? sampleNoise(res, n - 2 * kL, n - kL) : null) ?? Infinity);
  let readUpTo: number | null = null;
  if (!isQuiet(tail.all, endNoise)) {
    const most = Math.max(2 * kL, n - Math.ceil((3 * W + 20 * res.rx.tauRecM) / dx) - kL), by = Math.max(1, Math.floor(kL / 8));
    for (let to = n - by; to >= most; to -= by) {
      const v = spreadBefore(to), e = sampleNoise(res, Math.max(0, to - 4 * kL), to - kL);
      if (v === null || e === null || !isQuiet(v.all, e)) continue;
      const m = Math.max(12, Math.ceil(W / (2 * dx))), level = median(res.trace, to - Math.min(kL, m), to), last = median(res.trace, n - m, n);
      // (the noise over the samples at that last level, up to 32 of them: a few alone would read it too low now and then)
      let from = n - m;
      while (from > Math.max(to, n - 32) && Math.abs(res.trace[from - 1] - last) <= 1) from--;
      const lastNoise = sampleNoise(res, from, n);
      // (last samples that never came down under the trace before the reflection are still on it, and on no floor)
      if (last >= level - 0.5 || (!(lastNoise !== null && lastNoise > FALLING_NOISE_DB && noisy(res, from, n)) && !(clip !== null && median(res.trace, from, n) <= clip + 0.0015) && !returnsToClip(res, to, n) && lastNoise !== null && lastNoise <= NOISE_SPREAD_DB && !noiseJumps(e, lastNoise, level - last))) { readUpTo = to; sd = v.sd; }
      break;
    }
  }
  if (readUpTo !== null) n = readUpTo;
  else if (sd > 0.5) return no;
  const lastM = res.x0M + (n - 1) * dx;
  const kT = Math.min(kL, Math.max(8, Math.ceil(W / (2 * dx))));
  const T = median(res.trace, n - kT, n);
  if (pad > 0) {
    const p = res.trace[res.n - 1];
    if ((clip !== null && p <= clip + 0.0015) || p <= T - CLEAN_STEP_DB) return no;
  }
  // no end with a step after it, on the record that is left
  // (a drop with light going on past it, a splitter or a loss, is not the end of the light, nor is an end at the reflection
  // or drop the record is read up to)
  if (ends.some((x) => (readUpTo === null || x < lastM - 4 * W) && (endStepLeft(res, fiber, x) ?? -Infinity) >= CLEAN_STEP_DB && afterDrop(res, fiber, x, n) !== 'lit')) return no;
  // the last fall: walking back from the end of the record, the last window after which the trace stays down. Its level
  // is the lowest of it and the windows over a whole reflection before it (the dead zone and 20 recovery time constants:
  // a window standing over the ones before it is a reflection or its recovery tail, not light ending), and that level
  // stands CLEAN_STEP_DB over the last samples and over the HIGHEST level after it: every window past the dead zone of an
  // end at the window's far edge (3 pulse widths) to the end of the record, and the last samples. Plus the fiber's own
  // fall over the gap to the first window past that dead zone (one and a half times the slope measured before the
  // window: window k - 1 against the window D before it, the first D of the trace for a window closer than that to the
  // start), a fixed distance however far off the highest level lies.
  const Lw = Math.max(8 * dx, 2 * W), step = Lw / 2, D = Math.max(5 * Lw, 1000), dead = 3 * W + 4 * dx, refl = dead + 20 * res.rx.tauRecM;
  const xs: number[] = [], vs: number[] = [];
  for (let a = start; a + Lw <= lastM - kT * dx; a += step) {
    const v = levelBetween(res, a, a + Lw, false);
    if (v !== null) { xs.push(a); vs.push(v); }
  }
  const back = Math.max(2, Math.round(D / step));
  const slopeAt = (k: number): number => {
    let i = k - 1, j = i - back;
    if (j < 0) { j = 0; i = Math.min(vs.length - 1, back); }
    if (i - j < 2) return fiber.nominalDbKm / 1000;
    return Math.min(Math.max(fiber.nominalDbKm / 1000, (vs[j] - vs[i]) / (xs[i] - xs[j])), fiber.maxDbKm / 1000);
  };
  // (each window's level: the lowest window from a whole reflection before it to it, a sliding minimum)
  const lows = new Float64Array(vs.length), q: number[] = [];
  for (let k = 0, h = 0; k < vs.length; k++) {
    while (q.length > h && vs[q[q.length - 1]] >= vs[k]) q.pop();
    q.push(k);
    while (xs[q[h]] < xs[k] - refl) h++;
    lows[k] = vs[q[h]];
  }
  let hiV = T, hiX = lastM - (kT * dx) / 2, j = vs.length - 1, fallFrom: number | null = null, fallLevel = 0, litDropM = Infinity;
  for (let k = vs.length - 1; k >= 0 && xs[k] - refl >= start; k--) {
    const c = xs[k] + Lw / 2, level = lows[k];
    for (; j > k && xs[j] >= xs[k] + Lw + dead; j--) if (vs[j] > hiV) { hiV = vs[j]; hiX = xs[j] + Lw / 2; }
    if (level - T >= CLEAN_STEP_DB && level - hiV >= CLEAN_STEP_DB + 1.5 * slopeAt(k) * Math.min(Math.max(0, hiX - c), Lw + dead)) {
      // (light going on past the drop: a splitter or a loss. The windows up to a dead zone before it see the same drop)
      if (litDropM < Infinity && c > litDropM - Lw - dead - 2 * step) continue;
      if (afterDrop(res, fiber, c + Lw / 2, n) === 'lit') { litDropM = c; continue; }
      fallFrom = c; fallLevel = level; break;
    }
  }
  // no floor the drops above are too small for, or that the trace fades into: nowhere does the noise jump and stay up to
  // the end of the record
  if (fallFrom === null) {
    // (tails of growing length, each a tenth longer: the noise over the first and the last third of the tail, at most 1,024
    // samples each, against the noise just before it. Short windows would read a floor's noise too low now and then)
    const w = Math.max(32, Math.min(256, Math.ceil((2 * W) / dx))), gap = Math.max(1, Math.ceil(W / dx)), from = Math.ceil((start - res.x0M) / dx);
    for (let m = 24; n - m - gap - w >= from; m = Math.ceil(m * 1.1)) {
      const i = n - m, k = Math.min(1024, Math.max(16, Math.ceil(m / 3)));
      const before = sampleNoise(res, i - gap - w, i - gap), first = sampleNoise(res, i, i + k), last = sampleNoise(res, n - k, n);
      if (before === null || first === null || last === null) break;
      if (noiseJumps(before, Math.min(first, last), median(res.trace, i - gap - w, i - gap) - median(res.trace, i, i + k))) return no;
    }
  }
  if (fallFrom === null) {
    // (fiber to the end: medians a quarter of the last stretch long, the first quarter against the last and the third
    // against the last, each by more than three times their noise: the trace still falls over the last quarter, so a
    // floor after a drop, flat however smooth, is not fiber. A step up between them is an event on the fiber (a gainer,
    // a reflection's tail, a section of other fiber), not a floor, so it does not count against the fall: medians an
    // eighth of the stretch long, and a rise between two of them is added back, with the fall the fiber would have shown
    // in that eighth (the median fall from eighth to eighth, at most the rise again), when it stands out of the other
    // falls: more than three times the medians' noise and five times the falls' own spread (their median deviation).
    // Noise on a floor zigzags, so its falls spread as much as its rises and nothing is added back)
    const Ls = Math.min(lastM - start, Math.max(minLs, (lastM - start) / 2));
    if (Ls < minLs) return no;
    const v1 = levelBetween(res, lastM - Ls, lastM - 0.75 * Ls, false), v2 = levelBetween(res, lastM - 0.25 * Ls, lastM + dx, false);
    const v3 = levelBetween(res, lastM - 0.5 * Ls, lastM - 0.25 * Ls, false);
    if (v1 === null || v2 === null || v3 === null) return no;
    const se = Math.SQRT2 * 1.2533 * sd / Math.sqrt(Math.max(1, (0.25 * Ls) / dx)), half = fiber.nominalDbKm / 2000;
    const u: number[] = [], seU = Math.SQRT2 * 1.2533 * sd / Math.sqrt(Math.max(1, Ls / (8 * dx)));
    for (let i = 0; i < 8; i++) u.push(levelBetween(res, lastM - Ls + (i * Ls) / 8, lastM - Ls + ((i + 1) * Ls) / 8 + (i === 7 ? dx : 0), false) ?? Number.NaN);
    const falls = u.slice(0, 7).map((v, i) => v - u[i + 1]), fMed = median(falls);
    const spread = 1.4826 * median(falls.map((f) => Math.abs(f - fMed))), dMed = Math.max(0, fMed);
    const risesFrom = (from: number): number => {
      let s = 0;
      for (let i = from; i < 7 && falls.every(Number.isFinite); i++) {
        const rise = -falls[i];
        if (rise > 3 * seU && fMed + rise > 5 * spread) s += rise + Math.min(dMed, rise);
      }
      return s;
    };
    return {
      lit: v1 - v2 + risesFrom(0) >= Math.max(half * 0.75 * Ls, 3 * se) && v3 - v2 + risesFrom(4) >= Math.max(half * 0.25 * Ls, 3 * se),
      fallM: null,
      lastStretchM,
    };
  }
  // where it falls: the first short median past the window over it that stands END_STEP_DB under that window
  const m = Math.max(4, Math.ceil(W / (4 * dx)));
  let fallX = fallFrom;
  for (let i = Math.max(0, Math.floor((fallFrom - res.x0M) / dx)); i + m <= n; i++) {
    if (median(res.trace, i, i + m) < fallLevel - END_STEP_DB) { fallX = res.x0M + i * dx; break; }
  }
  return { lit: false, fallM: Math.min(lastM, Math.max(fallFrom, fallX - W / 2)), lastStretchM };
}

/** Analyze a parsed .sor file. */
export function analyzeTrace(sor: SorFile, opts: AnalyzeOptions = {}): AnalyzedTrace & { agreement?: Agreement } {
  meter.left = ANALYSIS_WORK;
  try {
    const t = analyzeWithin(sor, opts);
    return sor.data.scaleUnknown ? withoutPlaces(t, sor) : t;
  } finally {
    meter.lastSpent = ANALYSIS_WORK - meter.left;
    meter.left = Infinity;
  }
}

/** The trace with nothing placed on it: its distances can be ten times off, so none may reach an answer, a grade or a report. */
function withoutPlaces(t: AnalyzedTrace, sor: SorFile): AnalyzedTrace {
  const front = t.events.filter((e) => e.type === 'front');
  return {
    id: t.id, fileName: t.fileName, sha256: t.sha256, meta: t.meta, lastSampleM: t.lastSampleM, events: front, sorEvents: [], engineEvents: [], endM: null, totalLossDb: null,
    launch: { detected: false, xM: null, note: 'Not looked for: the scale of this trace is not known.' }, noiseFloorDb: t.noiseFloorDb,
    warnings: [SCALE_UNKNOWN, ...sor.warnings.filter((w) => w !== SCALE_UNKNOWN && !/\d m\b/.test(w))], lightProvenToM: 0, lightProvenAtM: 0, scaleUnknown: true,
  };
}

function analyzeWithin(sor: SorFile, opts: AnalyzeOptions): AnalyzedTrace & { agreement?: Agreement } {
  const res = sorToResult(sor);
  const W = res.pulseWidthM, dx = res.dx, ior = res.settings.ior;
  const uoM = timeToM(sor.general.userOffset, ior);
  const warnings: string[] = [];
  const warn = (m: string) => { if (warnings.indexOf(m) < 0) warnings.push(m); };
  const tol = Math.max(2 * W, 5, 2 * dx);

  // ── the OTDR's own events
  const bscShift = res.levels.bscAssumed ? res.settings.bsc - sor.fixed.backscatterCoefDb : 0;
  const sEv = sorEvents(sor, uoM, W, dx, bscShift);
  let sorEnd = sEv.find((e) => e.type === 'end') ?? null;
  if (sorEnd) for (const e of sEv) if (e.xM > sorEnd.xM + tol) addFlag(e, 'beyond-end');

  // ── launch cable
  const LAUNCH_MIN = 90, LAUNCH_MAX = 2100; // typical 100 m to 2 km boxes, with tolerance
  let launch: AnalyzedTrace['launch'] = { detected: false, xM: null, note: 'No launch cable detected: distances are measured from the OTDR front panel.' };
  /** the launch cable end is only the first-reflection guess (no launch length, user offset or fiber start) */
  let launchAssumed = false;
  if (opts.launchM !== undefined && opts.launchM > 0) {
    launch = { detected: true, xM: opts.launchM, note: `Launch cable length given: ${fm(opts.launchM)}. Subtract it from display distances.` };
  } else if (uoM > 1) {
    launch = { detected: true, xM: 0, note: `The OTDR was set with a ${fm(uoM)} user offset: display 0 is ${fm(uoM)} past the OTDR port. If ${fm(uoM)} is the length of your launch cable, distances already start at the first connector of the fiber under test; launch cable beyond ${fm(uoM)} is still included.` };
  } else {
    const fs = sor.eventSummary.fiberStartM;
    if (fs !== null && fs > Math.max(2 * W, 5) && fs < 5000) {
      launch = { detected: true, xM: fs, note: `The OTDR's loss measurement starts at ${fm(fs)} (fiber start marker in the file); taken as the end of the launch cable.` };
    } else {
      const cand = sEv.find((e) => e.type === 'reflective' && !e.flags.includes('beyond-end') && e.xM >= LAUNCH_MIN && e.xM <= LAUNCH_MAX && (!sorEnd || e.xM < sorEnd.xM - tol));
      if (cand) launchAssumed = true;
      if (cand) launch = { detected: true, xM: cand.xM, note: `Assumed: the first reflective event, at ${fm(cand.xM)}, is at a typical launch-cable length (${fm(100)} to ${fm(2000)}) and is taken as the end of the launch cable. If no launch cable was used, it is the first connector; give the launch length to be sure.` };
    }
  }

  // ── independent analysis (a second pass when the recovery tail can only be found on its events)
  let an: any = null;
  const spliceThreshold = Math.min(0.3, Math.max(0.05, sor.fixed.lossThresholdDb || 0.05));
  const launchEng = launch.xM !== null && launch.detected ? launch.xM - res.x0M : 0;
  const runEngine = () => BSEngine.analyze(res, { launchM: launchEng > 0 ? launchEng : 0, spliceThreshold });
  try {
    an = runEngine();
    if (!res.levels.tail) {
      const evs = (an.events ?? []).filter((e: any, i: number) => i > 0 && (e.type === 'reflective' || (e.type === 'end' && e.refl !== null)));
      const ks = evs.map((e: any) => e.x / dx).sort((p: number, q: number) => q - p).slice(0, 3);
      const t = findTail(res.trace, dx, W / dx, res.rx.tauLpM / dx, ks, res.floorDb, res.levels.padSamples);
      if (t) { res.levels.tail = t; applyTail(res.rx, t, res.satLevelDb, t.peakDb >= res.satLevelDb - 0.5); an = runEngine(); }
    }
  } catch (err) {
    warn('The independent trace analysis failed on this file (' + String((err as Error)?.message ?? err).slice(0, 120) + '); showing the OTDR\'s own events only.');
  }
  const eEv = an ? engineEvents(an, res.x0M) : [];
  let engEnd = eEv.find((e) => e.type === 'end') ?? null;
  /** where the engine first found the end of the light (the noise's peaks are read past it) */
  const engEnd0X = engEnd?.xM ?? null;
  // A strong reflection just before the engine's end, with the stretch between already well under the
  // backscatter before it, is where the light ends: the engine's end then sits at the bottom of that
  // reflection's recovery tail (12 pulse widths late at 100 ns, 10 at 1 us on a -15 dB break). The
  // reflection becomes the end; the engine's end stays listed, past it.
  if (engEnd && Number.isFinite(res.floorDb)) {
    const E = engEnd, L = Math.max(16 * dx, 4 * W);
    const R = eEv.filter((e) => e !== E && e.type !== 'front' && (e.reflDb !== null || e.saturated) && e.xM < E.xM - 2 * W && E.xM - e.xM <= Math.max(15 * W, 200)).pop();
    if (R) {
      const beforeR = levelBetween(res, R.xM - W - L, R.xM - W, false);
      const beforeE = levelBetween(res, Math.max(R.xM + 3 * W, E.xM - W - L), E.xM - W, false);
      if (beforeR !== null && beforeE !== null && beforeE <= beforeR - END_STEP_DB && cleanEndAt(res, R.xM)) {
        R.type = 'end';
        R.lossDb = null;
        addFlag(R, 'end-at-reflection');
        E.type = 'unknown';
        addFlag(E, 'end-of-reflection-tail');
        addFlag(E, 'beyond-end');
        engEnd = R;
      }
    }
  }

  // second opinion on engine-only losses: the engine's own adaptive two-window LSA at the cursor
  // must reproduce them (slow undulations of heavily smoothed traces can pass the scan)
  const secondOpinion = (e: TraceEvent, i: number): boolean => {
    if (e.type === 'front' || e.type === 'end' || e.type === 'reflective' || e.lossDb === null) return true;
    if (Math.abs(e.lossDb) < spliceThreshold) return false;
    const raw = an.events[i];
    try {
      const o = raw && raw.lengthM ? { gapM: raw.lengthM + 2 * W } : undefined;
      const m = BSEngine.measure.spliceLoss(res, e.xM - res.x0M, o);
      if (!Number.isFinite(m)) return true;
      return Math.sign(m) === Math.sign(e.lossDb) && Math.abs(m) >= 0.5 * Math.abs(e.lossDb) && Math.abs(m) >= 0.5 * spliceThreshold;
    } catch { return true; }
  };

  // ── merge
  const pairs = matchEvents(sEv, eEv, tol);
  const matchedE = new Set<TraceEvent>();
  for (const [s, e] of pairs) {
    addFlag(s, 'confirmed-by-engine'); addFlag(e, 'matches ' + s.id); matchedE.add(e);
    if (e === engEnd && s.type !== 'end') addFlag(s, 'matches-engine-end');
  }
  const shown: TraceEvent[] = [];
  let checked = 0;
  eEv.forEach((e, i) => {
    if (matchedE.has(e)) return;
    if (e.type === 'front') { addFlag(e, 'front-panel'); shown.push(e); return; }
    addFlag(e, 'engine-only');
    if (sorEnd && e.xM > sorEnd.xM + tol && e.type !== 'end') addFlag(e, 'beyond-end');
    // (a second opinion per event is bounded: past MAX_SECOND_OPINIONS they are not shown)
    if (e.type !== 'end' && e.lossDb !== null && ++checked > MAX_SECOND_OPINIONS) { addFlag(e, 'not-checked'); return; }
    if (secondOpinion(e, i)) shown.push(e); else addFlag(e, 'not-reproduced');
  });
  if (checked > MAX_SECOND_OPINIONS) warn(`The independent analysis found ${checked} events the OTDR did not list; only the first ${MAX_SECOND_OPINIONS} were checked and shown. A trace this busy is usually noise or a damaged file.`);
  if (!sEv.length) warn('The file has no key events (event table not saved): events shown come from the independent analysis only.');

  // the OTDR's end marker is not the end when light demonstrably continues past it: reflections
  // beyond it (not ghosts) and backscatter out to a later end in the independent analysis
  let endM: number | null = null;
  const pastRefl = () => sEv.filter((e) => e.flags.includes('beyond-end') && isRefl(e) && !e.flags.includes('possible-ghost'));
  const merged0 = sEv.concat(shown).sort((a, b) => a.xM - b.xM || (a.source === 'sor' ? -1 : 1));
  // where the light ends is never a ghost (see flagGhosts): the engine's end, found on the samples, and
  // the OTDR event matched to it; the OTDR's own marker when the samples show backscatter before it (a
  // marker in the noise is past the light, and the end rule below deals with it)
  const lightEnds = new Set<TraceEvent>();
  if (engEnd) {
    lightEnds.add(engEnd);
    const partner = pairs.find(([, e]) => e === engEnd);
    if (partner) lightEnds.add(partner[0]);
  }
  if (sorEnd && backscatterBefore(res, sorEnd.xM)) lightEnds.add(sorEnd);
  const echoes = echoTable(merged0, eEv.length ? eEv[0].xM : res.x0M, tol);
  flagGhosts(merged0, echoes, lightEnds);
  /** (for the echo positions later) an end the analysis placed at a reflection's top, or at a reflection out of the noise: no reflectance on it */
  const atTop = (e: TraceEvent) => e.reflDb === null && !e.saturated && (e.flags.includes('end-at-reflection-top') || e.flags.includes('end-at-reflection-in-noise'));
  if (sorEnd && engEnd && engEnd.xM > sorEnd.xM + Math.max(10 * W, 50)) {
    const past = pastRefl().filter((e) => e.xM <= engEnd!.xM + tol);
    if (past.length) {
      const before = levelBetween(res, sorEnd.xM - 2 * W - Math.max(16 * dx, 4 * W), sorEnd.xM - W, false);
      const after = levelBetween(res, sorEnd.xM + 3 * W + 4 * dx, past[0].xM - W, true);
      const drop = before !== null && after !== null ? before - after : null;
      addFlag(sorEnd, 'otdr-end-marker');
      addFlag(sorEnd, 'light-continues');
      if (drop !== null && drop > 0) { sorEnd.lossDb = drop; sorEnd.type = 'nonreflective'; addFlag(sorEnd, 'loss-measured-on-trace'); }
      else sorEnd.type = 'nonreflective';
      for (const e of sEv) e.flags = e.flags.filter((f) => f !== 'beyond-end');
      for (const e of shown) e.flags = e.flags.filter((f) => f !== 'beyond-end');
      warn(`The OTDR's end-of-fiber marker at ${fm(sorEnd.xM)} is not the end of the fiber: the trace ${drop !== null && drop > 0 ? `drops about ${f1(drop)} dB there and ` : ''}continues at a lower level, with a reflection at ${past.map((e) => fm(e.xM) + (e.reflDb !== null ? ' (' + f1(e.reflDb) + ' dB)' : '')).join(', ')}, to an end at ${fm(engEnd.xM)}. A drop like that is a splitter or coupler, a tight bend or a partial break; the end threshold on the unit stopped the event table there.`);
      sorEnd = null;
      endM = engEnd.xM;
      // the fiber's real end: the OTDR's own event there (e.g. a reflective demarcation), else the engine's
      const atEnd = sEv.find((e) => e.flags.includes('matches-engine-end'));
      if (atEnd) { atEnd.type = 'end'; atEnd.lossDb = null; addFlag(atEnd, 'end-of-fiber-per-trace'); }
    }
  }
  // ── The end of the light against the OTDR's end marker. test/end-grid.test.ts is the table this rule
  // answers to (breaks by reflectance, pulse width, marker position and what lies before them, healthy
  // fibers, and every reviewed case). The samples decide, in this order:
  //  1. A clean end at the engine's end (cleanEndAt: the level before it stands CLEAN_STEP_DB over the
  //     lowest level after it, past its reflection's tail): a near-noise / in-noise flag on it is that
  //     tail, not light going on, and is dropped. Otherwise the end of the light is a fade.
  //  2. The OTDR event at the engine's end, and a marker within the end tolerance (max(4 W, 50 m)) of it,
  //     read as the engine reads that end: they take its fade flags, so an OTDR end on a fade is a fade.
  //  3. A marker further on stays when the samples show light reaching it (lightReaches). If not: past a
  //     clean end where the OTDR listed no loss, the end is where the light stops (the marker is flagged
  //     past-light-end); past a fade, or where the OTDR measured a loss across the end of the light (it
  //     saw backscatter this shot does not show, as past a big splitter with an angled far end), one
  //     trace cannot tell. The marker then stays as the table's end, flagged end-not-seen-on-trace, and
  //     the finding reads the fiber as seen only to the engine's end: not a break, not reaching, no PASS.
  //  4. A table with no end marker: its event at the engine's end becomes the end, with the engine's fade
  //     flags, even when it was taken as the end of an assumed launch cable (the light stops there).
  //  0. Before all of that, a strong reflection at the engine's end is read for its receiver tail
  //     (tailAfter: by slope, not level). Fiber-like light after the tail moves the end of the light to
  //     where that light ends (a lossy connector, not the end). A tail that runs into the noise hides the
  //     fiber under it: a marker under the tail is no evidence either way, the end of the light stays at
  //     the reflection, and the trace records the hidden stretch (endTail) for continuity.
  const endNotFound = (an?.warnings ?? []).some((w: string) => /End not found/.test(w));
  // (the most fiber falls, and the slope assumed where it cannot be measured: cabled single-mode is about
  // 0.35 dB/km at 1310 nm and 0.22 at 1550, multimode about 2.5 at 850 and 0.8 at 1300)
  const multimode = isMultimode(res.settings.lambda);
  const fiberSlope: FiberSlope = {
    maxDbKm: multimode ? (res.settings.lambda < 1000 ? 1.5 * MM850_MAX_ATT_DBKM : 3) : 1.5,
    nominalDbKm: multimode ? (res.settings.lambda < 1000 ? 2.5 : 0.8) : res.settings.lambda < 1400 ? 0.35 : 0.22,
  };
  const fallSamples = { trace: res.trace, n: res.n - res.levels.padSamples, dx: res.dx, x0M: res.x0M, pulseWidthM: res.pulseWidthM, maxDbKm: fiberSlope.maxDbKm, nominalDbKm: fiberSlope.nominalDbKm };
  const reflectionsM = [...sEv, ...eEv].filter((e) => e.type !== 'front' && (e.saturated || e.reflDb !== null)).map((e) => e.xM);
  // (how far fiber-like backscatter is seen without a gap from the front: the positive proof of light)
  const proof0 = lightProvenTo(res, fiberSlope);
  // (and no further than a reflection the receiver is still recovering from: end-doubt.ts beforeTailM)
  const heldAt = proof0 && beforeTailM(fallSamples, proof0.toM, reflectionsM);
  const proof = proof0 && heldAt! < proof0.toM ? { toM: heldAt!, atM: Math.min(proof0.atM, heldAt!) } : proof0, provenTo = proof?.toM ?? null;
  // (an event coded non-reflective whose number is no placeholder: what the samples show there, reflection.ts)
  for (const e of sEv) if (e.flags.includes(REFLECTION_UNCLEAR)) {
    const peak = peakInSamples(fallSamples, e.xM, heightOfReflection(e.reflDb!, res.settings.bsc, res.settings.pulseNs / (res.rx?.peakFactor || 1)), e.lossDb ?? 0, [...sEv, ...eEv].filter((o) => o !== e && reflectionOf(o) === 'yes').map((o) => o.xM));
    if (peak !== null) e.flags = [...e.flags.filter((f) => f !== REFLECTION_UNCLEAR), ...(peak ? [] : [NO_REFLECTION])];
  }
  let endTail: AnalyzedTrace['endTail'];
  // (echo positions: x_a + x_b - x_c over the front and the reflections 45 dB or stronger, as flagGhosts)
  // (the engine's events too: a marker can sit off the reflection it marks)
  // (down to -50 dB here: a -45 dB connector's double bounce of a strong break still rises out of its tail)
  const echoSources = [eEv.length ? eEv[0].xM : res.x0M, ...[...merged0, ...eEv].filter((e) => e.saturated || (e.reflDb !== null && e.reflDb >= -50)).map((e) => e.xM)].sort((p, q) => p - q);
  /** The furthest end (its position plus 3 pulse widths: the bump and its own tail) of an echo in [fromM, toM], or null. */
  const echoEndIn = (fromM: number, toM: number, extra: number[] = []): number | null => {
    const P = extra.length ? [...echoSources, ...extra].sort((p, q) => p - q) : echoSources, tolG = Math.max(2 * W, 5, 2 * dx);
    let out: number | null = null;
    // (every bounce z = P[a] + P[b] - P[c], c < a <= b, between two distinct reflections (a reflection and its own top are
    // one) from sources all before the window, in [fromM - tolG, toM + tolG]: the furthest. z grows with P[b], so for each
    // pair the furthest is the last b under both upper bounds, found by bisection, and no other b of the pair can be in
    // the window when that one is under it: the same answer as trying every b)
    const bTop = lastIndexWhere(0, P.length - 1, (b) => P[b] < fromM - tolG);
    // (out of work: every position counts as an echo, so nothing read after it is proof; the analysis says so)
    if (meter.left <= 0) return toM + 3 * W;
    meter.left -= ECHO_PAIR_WORK * Math.max(0, bTop) * (bTop + 1) / 2;
    for (let c = 0; c < P.length; c++) for (let a = c + 1; a <= bTop; a++) {
      if (!(P[a] - P[c] >= Math.max(W, 5, 2 * dx))) continue;
      const b = lastIndexWhere(a, bTop, (j) => P[a] + P[j] - P[c] <= toM + tolG);
      if (b < a) continue;
      const z = P[a] + P[b] - P[c];
      if (z >= fromM - tolG) out = Math.max(out ?? -Infinity, z + 3 * W);
    }
    return out;
  };
  const isEcho = (fromM: number, toM: number, extra: number[] = []) => echoEndIn(fromM, toM, extra) !== null;
  /** Display x lies on the bump of a double bounce (from its position to 3 pulse widths on) of reflections all before it. */
  const onEchoBump = (x: number, extra: number[] = []): boolean => {
    const P = [...echoSources, ...extra].sort((p, q) => p - q), tolG = Math.max(2 * W, 5, 2 * dx);
    // (as echoEndIn: per pair, the last b whose bounce is not past x + tolG is the furthest one that can hold x)
    const bTop = lastIndexWhere(0, P.length - 1, (b) => P[b] < x - W);
    if (meter.left <= 0) return true;
    meter.left -= ECHO_PAIR_WORK * Math.max(0, bTop) * (bTop + 1) / 2;
    for (let c = 0; c < P.length; c++) for (let a = c + 1; a <= bTop; a++) {
      if (!(P[a] - P[c] >= Math.max(W, 5, 2 * dx))) continue;
      const b = lastIndexWhere(a, bTop, (j) => x >= P[a] + P[j] - P[c] - tolG);
      if (b >= a && x <= P[a] + P[b] - P[c] + 3 * W) return true;
    }
    return false;
  };
  // (one reflection's top, saturated or not, lies within two pulse widths of its start, or four samples, or two
  // receiver recovery lengths at the shortest pulses: a top further on is another reflection)
  const topSpan = Math.max(2 * W, 4 * dx, 2 * res.rx.tauRecM);
  const reflectiveEv = (e: TraceEvent) => e.type === 'front' || e.saturated || (e.reflDb !== null && e.reflDb >= -45);
  /** An engine end at display x. */
  /**
   * The rising edge of the reflection whose top is at display topM: walking back from the top down its rise
   * to the foot (where the trace, going back, has climbed 1 dB over the lowest point passed: the dip before
   * a weaker reflection merged just before it, or the backscatter), at most two pulse widths, then the first
   * sample after the foot that stands the end step over it. An end placed at the top would sit up to a pulse
   * width late and understate the shortfall (review 8: a break 3.5 cm past the records allowance read as
   * reaching).
   */
  const edgeOf = (topM: number): number => {
    const ip = Math.max(0, Math.min(res.n - 1, Math.round((topM - res.x0M) / dx)));
    const j0 = Math.max(0, ip - Math.ceil((2 * W) / dx));
    let lo = ip;
    for (let j = ip - 1; j >= j0; j--) {
      if (res.trace[j] < res.trace[lo]) lo = j;
      else if (res.trace[j] > res.trace[lo] + 1) break;
    }
    let j = lo;
    while (j < ip && res.trace[j] < res.trace[lo] + END_STEP_DB) j++;
    return res.x0M + j * dx;
  };
  /** Between display a (a reflection) and the top at b the trace dips the end step under both peaks: two reflections, not one wide (saturated) one. */
  const dipBetween = (a: number, b: number): boolean => {
    const ia = Math.max(0, Math.floor((a - res.x0M) / dx)), ib = Math.min(res.n - 1, Math.round((b - res.x0M) / dx));
    let pa = -Infinity, lo = Infinity;
    for (let i = ia; i <= ib; i++) { pa = Math.max(pa, res.trace[i]); if (res.trace[i] < pa - END_STEP_DB) lo = Math.min(lo, res.trace[i]); }
    return lo < Math.min(pa, res.trace[ib]) - END_STEP_DB;
  };
  const endEventAt = (x: number, flag: string): TraceEvent => {
    const ev: TraceEvent = { id: `eng-${eEv.length + 1}`, source: 'engine', index: eEv.length + 1, xM: x, type: 'end', lossDb: null, reflDb: null, saturated: false, attBeforeDbPerKm: null, flags: ['engine-only', flag] };
    eEv.push(ev);
    merged0.push(ev);
    merged0.sort((p, q) => p.xM - q.xM || (p.source === 'sor' ? -1 : 1));
    return ev;
  };
  // (every reflection top a tail reading reaches is an echo source for the reflection proof, as it is for the reading
  // itself: a break the engine merged with a connector before it is in no event list, review 11 finding 3)
  const tailTops: number[] = [];
  const readTail = (x: number, reflective: boolean): TailRead | null => {
    const r = tailAfter(res, x, fiberSlope, reflective, isEcho);
    if (r) tailTops.push(...r.tops);
    return r;
  };
  let tailRead = engEnd && !endNotFound ? readTail(engEnd.xM, engEnd.saturated || engEnd.reflDb !== null) : null;
  if (engEnd && !endNotFound) {
    // The engine's end under the tail of an earlier reflection (an echo, or the foot of the tail itself) is
    // not where the light is seen to end: the earlier reflection is, and its tail hides what follows. Each
    // reflection from 200 pulse widths back to the end tolerance before it is read; the earliest whose tail
    // runs past the end with no fiber after it is the end of the light (the front's, for a break merged into
    // the front's dead zone). A reading that reaches the end as a reflection of its own (a top within topSpan
    // of it) shows light reaching it: the end stays.
    const xe = engEnd.xM;
    // (or the reading reached the noise floor before the end, with only noise, or no room, between, and the
    // end is no reflection out of that noise, or the end sits on the bump of a double bounce of the tops
    // reached: the light ended before it; a far end standing out of the noise past a splitter keeps its place)
    // (read on the samples: a table's reflectance copied onto an end in the noise is no reflection there)
    const endIsReflection = (levelBetween(res, xe - Math.max(0.25 * W, dx), xe + Math.max(W, 2 * dx), true) ?? -Infinity) >= res.floorDb + END_STEP_DB;
    const covers = (r: TailRead | null): boolean => !!r && r.lightToM === null && !r.tops.some((t) => Math.abs(t - xe) <= topSpan)
      && (r.tailEndM >= xe - W || (r.toFloor && ((!endIsReflection && (levelBetween(res, r.tailEndM, xe - W, false) ?? -Infinity) <= res.floorDb + END_STEP_DB)
        // (or the end lies on the bump of a double bounce of the tops reached, which starts after the floor)
        || onEchoBump(xe, r.tops))));
    // (none when fiber-like backscatter is seen without a gap to the end: no tail before it covers it)
    // (every reflection the samples or a table show is a candidate, a weak one too, from four pulse widths or two samples
    // before the end: at 30 ns with coarse spacing a -45 dB connector 3 W before a break reads -45.04 dB, and the 50 m
    // floor left the connector 8 W before an end in the noise out; a weak one is read as weak, round fifteen)
    const provenPast = provenTo !== null && provenTo >= xe - W;
    const cands = provenPast ? [] : [...new Set([...eEv, ...merged0])].filter((e) => e !== engEnd && isRefl(e) && e.xM < xe - Math.max(4 * W, 2 * dx) && e.xM >= xe - 200 * W).sort((p, q) => q.xM - p.xM);
    let under: { ev: TraceEvent | null; read: TailRead } | null = null;
    // (an end in the noise past fiber-like light that falls into the noise first: the light ends where that
    // light does, a pulse width before the follow loses it, and there is no reflection there to read)
    let fellAt: number | null = null;
    // (an end the engine reads as a reflection at least as strong as the earlier one, and not where a double
    // bounce falls, is a reflection the light reaches: it is not walked back to a weaker one before it)
    // (whether the end is on an echo position does not change from one candidate to the next: read once)
    let endOnEcho: boolean | null = null;
    const endStrongerThan = (c: TraceEvent) => !(endOnEcho ??= isEcho(xe, xe)) && (engEnd!.saturated || (engEnd!.reflDb !== null && (c.saturated ? Infinity : (c.reflDb ?? -Infinity)) <= engEnd!.reflDb));
    for (const c of cands) {
      if (meter.left <= 0) break;
      if (endStrongerThan(c)) continue;
      const r = readTail(c.xM, reflectiveEv(c));
      if (r && covers(r)) under = { ev: c, read: r };
      else if (fellAt === null && r && r.lightToM !== null && r.lightToM < xe - W && !endIsReflection
        && (levelBetween(res, r.lightToM, xe - W, false) ?? -Infinity) <= res.floorDb + END_STEP_DB) fellAt = Math.max(r.tailEndM, r.lightToM - W);
    }
    // An end with no event to walk back to, at the foot of a tail the trace climbs faster than fiber going
    // back from it (an unlisted reflection a few pulse widths before): read the tail from where that climb ends.
    if (!under && !provenPast) {
      const Lf = Math.max(0.5 * W, 6 * dx), steep = fiberSlope.nominalDbKm + fiberSlope.maxDbKm / 3;
      let u = xe - Lf, last = levelAndError(res, u, u + Lf);
      const first = last;
      for (let k = 0; last && k < 400 && u - Lf / 2 > res.x0M; k++) {
        const v = levelAndError(res, u - Lf / 2, u + Lf / 2);
        if (!v || ((v.level - last.level) / (Lf / 2)) * 1000 <= steep + ((3 * Math.hypot(v.se, last.se)) / (Lf / 2)) * 1000) break;
        u -= Lf / 2;
        last = v;
      }
      if (first && last && last.level >= first.level + END_STEP_DB) {
        const r = readTail(u - W, true);
        if (r && covers(r)) under = { ev: null, read: r };
      }
    }
    if (under) {
      const old = engEnd;
      // (an engine event inside the end tolerance of the engine's end is not retyped as the end: the end is placed at the
      // top's edge, as for a table event)
      const top = !under.ev || under.ev.type === 'front' || under.ev.source !== 'engine' || under.read.topM > under.ev.xM + topSpan || under.ev.xM >= xe - Math.max(4 * W, 50) ? endEventAt(edgeOf(under.read.topM), 'end-at-reflection-top') : under.ev;
      top.type = 'end';
      if (old.type === 'end') old.type = old.reflDb !== null || old.saturated ? 'reflective' : 'unknown';
      addFlag(old, 'under-reflection-tail');
      addFlag(old, 'beyond-end');
      warn(`The analysis' end at ${fm(old.xM)} lies under the receiver tail of the reflection at ${fm(top.xM)}, which hides the trace to ${fm(under.read.tailEndM)}: the light is seen to the reflection, and this pulse cannot show what lies under its tail.`);
      engEnd = top;
      tailRead = top === under.ev ? under.read : readTail(top.xM, true);
    } else if (fellAt !== null) {
      const old = engEnd;
      engEnd = endEventAt(fellAt, 'end-after-tail');
      if (old.type === 'end') old.type = old.reflDb !== null || old.saturated ? 'reflective' : 'unknown';
      addFlag(old, 'beyond-end');
      warn(`The analysis' end at ${fm(old.xM)} is in the noise: the backscatter falls into the noise at ${fm(fellAt)}, with only noise between them.`);
      tailRead = null;
    } else if (tailRead && tailRead.topM > engEnd.xM + topSpan && dipBetween(engEnd.xM, tailRead.topM)) {
      // the engine's end sits on a weaker reflection more than topSpan before the one whose tail ends the light
      const old = engEnd;
      engEnd = endEventAt(edgeOf(tailRead.topM), 'end-at-reflection-top');
      if (old.type === 'end') { old.type = old.reflDb !== null || old.saturated ? 'reflective' : 'unknown'; addFlag(old, 'light-continues'); }
      for (const e of merged0) if (e.xM <= engEnd.xM + tol) e.flags = e.flags.filter((f) => f !== 'beyond-end');
      tailRead = readTail(engEnd.xM, true);
    }
    // No reading at a reflection is never a reason to trust the level after it: its tail is taken to run to
    // where the trace first reaches the noise floor, the longest it can be.
    if (!tailRead && (engEnd.saturated || engEnd.reflDb !== null || engEnd.flags.includes('end-at-reflection-top'))) {
      const f = floorAfter(res, engEnd.xM);
      tailRead = { tailEndM: f.atM, lightToM: null, toFloor: f.toFloor, topM: engEnd.xM, tops: [engEnd.xM], fallM: engEnd.xM };
      // (its tops are echo sources all the same: a saturated top longer than one reflection's holds a break merged
      // with the connector before it)
      tailTops.push(...reflectionTops(res, engEnd.xM));
    }
  }
  // Fiber-like light past the tail moves the end only when the OTDR's table also puts the end past the
  // reflection: on real receivers a slow tail component near the noise can pass the slope test for tens of
  // pulse widths after a true end (the Anritsu, EXFO and NOYES fixtures), and there the table's end is the
  // reflection itself.
  const tableEndPast = !!sorEnd && !!engEnd && sorEnd.xM > engEnd.xM + Math.max(4 * W, 50);
  let tailFloorM: number | null = null;
  // (or the backscatter proof, which goes on across a reflection only where proven fiber resumes at or under
  // its level before, runs on well past it: proven fiber ends what the tail reading could not read, review 11)
  const provenOn = !!engEnd && !!tailRead && tableEndPast && provenTo !== null && provenTo > engEnd.xM + Math.max(4 * W, 50);
  if (engEnd && tailRead && ((tailRead.lightToM !== null && tableEndPast && tailRead.lightToM > engEnd.xM + Math.max(4 * W, 50)) || provenOn)) {
    // fiber-like light goes on past the tail: the reflection is a connector, the light ends further on
    const x = tailRead.lightToM !== null && tailRead.lightToM > engEnd.xM + Math.max(4 * W, 50) ? tailRead.lightToM
      // (the proof shows light at its last window's start, not its end: continuity.ts lastProofAtOrBefore)
      : provenTo! - proofWindowM(W, dx);
    const ev: TraceEvent = { id: `eng-${eEv.length + 1}`, source: 'engine', index: eEv.length + 1, xM: x, type: 'end', lossDb: null, reflDb: null, saturated: false, attBeforeDbPerKm: null, flags: ['engine-only', 'end-after-tail'] };
    eEv.push(ev);
    merged0.push(ev);
    merged0.sort((p, q) => p.xM - q.xM || (p.source === 'sor' ? -1 : 1));
    if (engEnd.type === 'end') { engEnd.type = engEnd.reflDb !== null || engEnd.saturated ? 'reflective' : 'unknown'; addFlag(engEnd, 'light-continues'); }
    for (const e of merged0) if (e.xM <= x + tol) e.flags = e.flags.filter((f) => f !== 'beyond-end');
    warn(tailRead.tailEndM < x
      ? `The reflection at ${fm(engEnd.xM)} is not the end of the light: past its receiver tail (to ${fm(tailRead.tailEndM)}) the backscatter goes on along a fiber-like slope to ${fm(x)}.`
      : `The reflection at ${fm(engEnd.xM)} is not the end of the light: past it the backscatter goes on along a fiber-like slope to ${fm(x)}.`);
    engEnd = ev;
  } else if (engEnd && tailRead && tailRead.tailEndM > engEnd.xM + Math.max(W, dx)) {
    // (a stronger reflection merged up to topSpan after the end, with no dip between: the end can be anywhere
    // up to its rise, and the answer's range says so)
    // (a saturated blob shows no second top: when its top lasts longer than one reflection's, two pulse
    // widths and two receiver recovery lengths, the last reflection in it is a pulse width before its fall)
    const blob = tailRead.fallM - engEnd.xM > 2 * W + 2 * res.rx.tauRecM ? tailRead.fallM - W : engEnd.xM;
    const lastEdge = Math.max(tailRead.topM > engEnd.xM + W / 2 ? edgeOf(tailRead.topM) : engEnd.xM, blob);
    endTail = { reflectionM: engEnd.xM, tailEndM: tailRead.tailEndM, ...(lastEdge > engEnd.xM + W ? { lastReflectionM: lastEdge } : {}) };
    if (tailRead.toFloor) tailFloorM = tailRead.tailEndM;
    // a marker under the tail (past the end tolerance from the reflection, not past the tail's end) is no
    // evidence that the light gets there: the end of the light stays at the reflection
    const m = sorEnd;
    if (m && m.xM > engEnd.xM + Math.max(4 * W, 50) && m.xM <= tailRead.tailEndM + Math.max(4 * W, 50) && !(m.reflDb !== null && !isEcho(m.xM, m.xM) && reflectionAt(res, m.xM) && (levelBetween(res, m.xM - Math.max(0.25 * W, dx), m.xM + Math.max(W, 2 * dx), true) ?? -Infinity) >= (levelBetween(res, m.xM - W - Math.max(8 * dx, 2 * W), m.xM - W, true) ?? Infinity) + END_STEP_DB)) {
      addFlag(m, 'otdr-end-marker');
      addFlag(m, 'under-reflection-tail');
      addFlag(m, 'beyond-end');
      m.type = m.reflDb !== null || m.saturated ? 'reflective' : 'unknown';
      m.lossDb = null;
      const p0 = pairs.find(([, e]) => e === engEnd)?.[0];
      if (p0 && p0 !== m) { p0.type = 'end'; p0.lossDb = null; addFlag(p0, 'end-of-fiber-per-trace'); }
      else if (!merged0.includes(engEnd)) { merged0.push(engEnd); merged0.sort((p, q) => p.xM - q.xM || (p.source === 'sor' ? -1 : 1)); }
      warn(`The OTDR's end-of-fiber marker at ${fm(m.xM)} lies under the receiver tail of the reflection at ${fm(engEnd.xM)}, which hides the trace to ${fm(tailRead.tailEndM)}: this pulse cannot show whether the fiber goes on past the reflection. Shoot a shorter pulse, or from the far end.`);
      sorEnd = null;
      endM = engEnd.xM;
    }
  }
  // An end with no reflection of its own, at the foot of a fall from a reflection's top within four pulse
  // widths (or 24 samples, at the shortest pulses) before it (the top standing the end step over the backscatter before it): the light reached that
  // reflection, and the break can be anywhere from its rising edge to here. Plain fiber falling into a
  // non-reflective break has no such top.
  let endFrom: { endM: number; fromM: number } | undefined;
  if (engEnd && !endNotFound && !engEnd.saturated && engEnd.reflDb === null && !engEnd.flags.includes('end-at-reflection-top')) {
    const xe = engEnd.xM, Lf = Math.max(0.5 * W, 6 * dx);
    let u = xe - Lf, last = levelAndError(res, u, u + Lf);
    for (let k = 0; last && k < 64 && u - Lf / 2 > Math.max(res.x0M, xe - Math.max(4 * W, 24 * dx)); k++) {
      const v = levelAndError(res, u - Lf / 2, u + Lf / 2);
      if (!v || v.level <= last.level) break;
      u -= Lf / 2;
      last = v;
    }
    const first = levelAndError(res, xe - Lf, xe);
    const climbed = !!last && !!first && last.level >= first.level + END_STEP_DB;
    // (the top: past the climb, or, for an end on or just past the top, the highest sample in the look-back)
    const [t0, t1] = climbed ? [u - Lf, u + Lf] : [xe - Math.max(4 * W, 24 * dx), xe + dx];
    {
      const i0 = Math.max(0, Math.floor((t0 - res.x0M) / dx)), i1 = Math.min(res.n - 1, Math.ceil((t1 - res.x0M) / dx));
      let ip = i0;
      for (let i = i0; i <= i1; i++) if (res.trace[i] > res.trace[ip]) ip = i;
      const topX = res.x0M + ip * dx;
      // (a reflection stands the end step over the lowest tenth of the two pulse widths before its top: the
      // backscatter, or the dip after a weaker reflection merged just before it)
      const pre = quantileBetween(res, topX - Math.max(2 * W, 16 * dx), topX, 0.1);
      const edge = edgeOf(topX);
      // (a reflection the analysis lists there is an event of its own, placed: the end is not merged with it)
      const listed = [...merged0, ...eEv].some((e) => e !== engEnd && e.type !== 'front' && Math.abs(e.xM - edge) <= Math.max(2 * W, 4 * dx));
      if (!listed && pre !== null && res.trace[ip] >= pre + END_STEP_DB && xe - edge > 0.5 * W) endFrom = { endM: xe, fromM: edge };
    }
  }
  /** the event table marks an end of fiber (rule 4 is for tables with none, not for a marker moved below) */
  const tableHasEnd = sEv.some((e) => e.type === 'end') || sEv.some((e) => e.flags.includes('otdr-end-marker'));
  const FADE_FLAGS = ['near-noise', 'in-noise'];
  const tolSame = Math.max(4 * W, 50);
  const partner = engEnd ? pairs.find(([, e]) => e === engEnd)?.[0] ?? null : null;
  /** A reflection that stands out at the event: over the floor, and rising over the level just before it (not a tail passing by). */
  const lit = (e: TraceEvent) => {
    if (e.flags.includes('possible-ghost') || !reflectionAt(res, e.xM)) return false;
    const pre = levelBetween(res, e.xM - W - Math.max(8 * dx, 2 * W), e.xM - W, true);
    const at = levelBetween(res, e.xM - Math.max(0.25 * W, dx), e.xM + Math.max(W, 2 * dx), true);
    return pre === null || at === null || at >= pre + END_STEP_DB;
  };
  /**
   * A reflection at display x is a lone one past a strong reflective end (review 11, case 2c): the end is a strong
   * reflection (saturated, -45 dB or stronger, or an end placed at a reflection's top) with no fiber proven past it,
   * its tail falls to the noise floor, and from there to x the trace is noise. Such a reflection never proves light
   * past the end: it can be a double bounce off reflections no event list holds (a connector whose reflection does
   * not show over the backscatter of a long pulse), and if it is light, the fiber past it is under the noise too.
   */
  const strongRefl = (e: TraceEvent) => e.saturated || (e.reflDb !== null && e.reflDb >= -45) || e.flags.includes('end-at-reflection-top');
  // (where the trace past a strong reflection first stands at the floor depends on that reflection only: read once
  // for each, not again for every position the proof asks about)
  const floorMemo = new Map<number, { atM: number; toFloor: boolean }>();
  const floorAfterOnce = (x: number) => { let f = floorMemo.get(x); if (!f) { f = floorAfter(res, x); floorMemo.set(x, f); } return f; };
  const loneAfterStrongEnd = (end: TraceEvent | null, x: number): boolean => {
    if (!end) return false;
    // (the end itself, or a strong reflection merged with it: an end placed at the foot of the fall into the break's
    // own reflection carries no reflectance)
    const near = Math.max(4 * W, 50);
    const strong = [end, ...merged0, ...eEv].filter((e) => strongRefl(e) && e.type !== 'front' && Math.abs(e.xM - end.xM) <= near);
    return strong.some((s) => {
      if (x <= s.xM + near || (provenTo !== null && provenTo > s.xM + near)) return false;
      const f = floorAfterOnce(s.xM);
      if (!f.toFloor || f.atM > x - 2 * W) return false;
      const q = quantileBetween(res, f.atM, x - W, 0.5);
      return q !== null && q <= res.floorDb + END_STEP_DB;
    });
  };
  /** Light reaches the marker: a reflection at it or at a table event on the way, the end step at it, or light just before it. */
  const lightReaches = (marker: TraceEvent, lightEnd: TraceEvent): boolean => {
    // (a reflection on an echo position of the reflections before it is no light reaching there: echoTable)
    // (over the events as they stand, an end of the light at a reflection's top counted as a strong one, as the proof does)
    const now = echoTable([...new Set([...merged0, lightEnd])].map((e) => (atTop(e) ? { ...e, saturated: true } : e)), eEv.length ? eEv[0].xM : res.x0M, tol);
    const litOff = (e: TraceEvent) => lit(e) && echoes.strong(e.xM) === null && now.strong(e.xM) === null && !loneAfterStrongEnd(lightEnd, e.xM);
    if (litOff(marker)) return true;
    if (merged0.some((e) => e !== marker && e.source !== 'engine' && e.type !== 'front' && e.xM > lightEnd.xM + tol && e.xM < marker.xM - tol && litOff(e))) return true;
    // (light arriving at the marker is looked for past the end of the light's dead zone; a marker under a
    // strong reflection's tail was set aside before this, as tailAfter reads it)
    const past0 = lightEnd.xM + 3 * W + 4 * dx + 5 * res.rx.tauRecM;
    // (and past a double bounce of the strong reflections on the way: its bump falling is no end step)
    const past = Math.max(past0, echoEndIn(past0, marker.xM - W) ?? -Infinity);
    if (stepDownAt(res, marker.xM, past) === true) return true;
    // light that stays to the marker: over the floor in the low quartile both just before it (not a tail that
    // has decayed by then) and over the longer stretch before that (not a ghost bump just before it)
    const lit2 = (len: number) => {
      const q = quantileBetween(res, Math.max(past, marker.xM - W - len), marker.xM - W, 0.25);
      return q !== null && q >= res.floorDb + END_STEP_DB;
    };
    return lit2(Math.max(16 * dx, 2 * W)) && lit2(Math.max(32 * dx, 8 * W));
  };
  /**
   * The light goes on past the marker to the later end: no reflection over the backscatter at the marker,
   * and the level a pulse width or two past it (before the later end) is still the backscatter before it:
   * over the floor and within the end step of it, so there is no end step at the marker. A reflection's
   * tail is not that: it stands over the backscatter.
   */
  const continuesPast = (marker: TraceEvent, lightEnd: TraceEvent): boolean => {
    const L = Math.max(8 * dx, 0.5 * W), Lb = Math.max(16 * dx, 4 * W);
    const before = levelBetween(res, marker.xM - W - Lb, marker.xM - W, false);
    const after = levelBetween(res, marker.xM + 0.5 * W, marker.xM + 0.5 * W + L, false);
    const at = levelBetween(res, marker.xM - 0.25 * W, marker.xM + Math.max(0.5 * W, 8 * dx), true);
    if (before === null || after === null || at === null || marker.xM + 0.5 * W + L > lightEnd.xM) return false;
    // (no end step: the level just past the marker is still within the step of the level before it)
    return at < before + END_STEP_DB && after >= res.floorDb + END_STEP_DB && after >= before - END_STEP_DB && cleanEndAt(res, lightEnd.xM);
  };
  /**
   * Reflections that stand out of the noise past display x, in order: a pulse width's linear mean 3 dB
   * over the floor with a sample 6 dB over it, rising from the noise (the level just before it is noise,
   * so a tail or backscatter does not count), and not where a double bounce of the reflections on the
   * trace (or of the ones found before it) would fall. At most 20.
   */
  const reflectionsPast = (from: number): number[] => {
    const out: number[] = [];
    // (not at the very edge of the record, where a shot can carry an artifact)
    const n = res.n - res.levels.padSamples, stop = res.x0M + (n - 1) * dx - Math.max(4 * W, 32 * dx, 20);
    const k = (x: number) => Math.round((x - res.x0M) / dx);
    const span = Math.max(4, Math.ceil(W / dx)), L = Math.max(8 * dx, 2 * W);
    const sources = merged0.filter((e) => isRefl(e)).map((e) => e.xM).concat([eEv.length ? eEv[0].xM : res.x0M]);
    const echo = (x: number) => {
      const P = sources.concat(out).sort((p, q) => p - q);
      for (let c = 0; c < P.length; c++) for (let a = c + 1; a < P.length; a++) for (let b = a; b < P.length; b++) {
        if (P[b] < x - tol && Math.abs(P[a] + P[b] - P[c] - x) <= tol) return true;
      }
      return false;
    };
    for (let x = from; x < stop && out.length < 20; x += Math.max(W / 2, dx)) {
      const i0 = k(x);
      if (i0 < 0 || i0 + span > n) break;
      let acc = 0, peak = -Infinity, ip = i0;
      for (let i = i0; i < i0 + span; i++) { acc += Math.exp(K5 * res.trace[i]); if (res.trace[i] > peak) { peak = res.trace[i]; ip = i; } }
      if (Math.log(acc / span) / K5 < res.floorDb + END_STEP_DB || peak < res.floorDb + 2 * END_STEP_DB) continue;
      const pre = levelBetween(res, x - W - L, x - W, false);
      if (pre === null || pre >= res.floorDb + END_STEP_DB) continue;
      // the leading edge: the first sample at half the peak's height over the floor
      const half = res.floorDb + 0.5 * (peak - res.floorDb);
      let ie = Math.max(0, i0 - span);
      while (ie < ip && res.trace[ie] < half) ie++;
      const edge = res.x0M + ie * dx;
      if (!echo(edge)) out.push(edge);
      x = edge + 3 * W;
    }
    return out;
  };
  if (engEnd && !endNotFound && Number.isFinite(res.floorDb)) {
    // (a floor read back from the end of a short record: too little record for cleanEndAt is not a fade, so the step is read on what is left)
    const clean = cleanEndAt(res, engEnd.xM) || (res.levels.floorFromLastRun && endStepAt(res, engEnd.xM) === null && (endStepLeft(res, fiberSlope, engEnd.xM) ?? -Infinity) >= CLEAN_STEP_DB);
    if (clean) engEnd.flags = engEnd.flags.filter((f) => !FADE_FLAGS.includes(f));
    const fades = engEnd.flags.filter((f) => FADE_FLAGS.includes(f));
    const readAsEngine = (e: TraceEvent) => {
      e.flags = e.flags.filter((f) => !FADE_FLAGS.includes(f));
      for (const f of fades) addFlag(e, f);
    };
    if (partner) readAsEngine(partner);
    // a marker at the engine's end, or before an end that is a fade (the OTDR stopped on the fade), is that end
    if (sorEnd && engEnd.xM > sorEnd.xM + W && clean && continuesPast(sorEnd, engEnd)) {
      // The marker sits on the fiber: backscatter goes on past it at the same level, with no step and no
      // reflection there, to a clean end. The end is where the light ends (a marker set early, or by the
      // records, would send a crew to the wrong place).
      const marker = sorEnd, lightEnd = engEnd;
      addFlag(marker, 'otdr-end-marker');
      addFlag(marker, 'light-continues');
      marker.type = marker.reflDb !== null || marker.saturated ? 'reflective' : 'nonreflective';
      marker.lossDb = null;
      for (const e of merged0) if (e.xM <= lightEnd.xM + tol) e.flags = e.flags.filter((f) => f !== 'beyond-end');
      if (partner && partner !== marker) { partner.type = 'end'; partner.lossDb = null; addFlag(partner, 'end-of-fiber-per-trace'); }
      else if (!merged0.includes(lightEnd)) { merged0.push(lightEnd); merged0.sort((p, q) => p.xM - q.xM || (p.source === 'sor' ? -1 : 1)); }
      warn(`The OTDR's end-of-fiber marker at ${fm(marker.xM)} is not where the light ends: the backscatter goes on past it to a clean end at ${fm(lightEnd.xM)}, ${fm(lightEnd.xM - marker.xM)} further on. The end is taken at ${fm(lightEnd.xM)}: check the end threshold on the unit.`);
      sorEnd = null;
      endM = lightEnd.xM;
    } else if (sorEnd && (Math.abs(sorEnd.xM - engEnd.xM) <= tolSame || (engEnd.xM > sorEnd.xM && !clean))) readAsEngine(sorEnd);
    else if (sorEnd && engEnd.xM < sorEnd.xM - tolSame && lit(sorEnd) && loneAfterStrongEnd(engEnd, sorEnd.xM)) {
      // A lone reflection at the marker past a strong reflective end, with only noise between them: no proof of light
      // there, and no proof of a break at the end either (the fiber past it can be under the noise). Cannot tell, the
      // break anywhere from the end to the marker: the marker stays the end, unconfirmed, and the answer's range
      // reaches back to the end of the light (finding.ts pointOf, the trace's own end).
      addFlag(sorEnd, 'end-unconfirmed');
      warn(`A reflection stands out of the noise at the OTDR's end-of-fiber marker at ${fm(sorEnd.xM)}, past the reflection at ${fm(engEnd.xM)}, with only noise between them. A lone reflection like that is no proof of light: it can be a double bounce off reflections the trace does not show, and if it is the far end, the fiber before it is under the noise. This trace cannot tell a break at ${fm(engEnd.xM)} from a far end at ${fm(sorEnd.xM)}: shoot from the far end, or with a wider pulse.`);
    } else if (sorEnd && engEnd.xM < sorEnd.xM - tolSame && lightReaches(sorEnd, engEnd)) {
      // the samples show light at the marker (its reflection, or light arriving): that is where the trace ends too
      addFlag(sorEnd, 'light-reaches-marker');
      // (the engine's end is then a reflection the light goes past on its way to the marker: it is graded as the
      // reflective event it is, its reflectance checked like any connector's, review 12)
      if (engEnd.type === 'end' && (engEnd.reflDb !== null || engEnd.saturated)) { engEnd.type = 'reflective'; addFlag(engEnd, 'light-continues'); }
    } else if (sorEnd && engEnd.xM < sorEnd.xM - tolSame) {
      const marker = sorEnd, lightEnd = engEnd;
      const otdrSawPast = !!partner && partner.lossDb !== null && partner.lossDb > 0;
      // (a weak end, under twice the end step, is not placed well enough to call a break short of the table's end)
      const strong = (endStepAt(res, engEnd.xM) ?? 0) >= 2 * END_STEP_DB || lit(engEnd);
      // (or the end is a reflection whose tail reaches the noise floor more than the end tolerance before the
      // marker, with no light reaching the marker: the break evidence when the light before it cannot be read)
      const pastTail = tailFloorM !== null && marker.xM > tailFloorM + tolSame;
      if (((clean && strong) || pastTail) && !otdrSawPast) {
        addFlag(marker, 'otdr-end-marker');
        addFlag(marker, 'past-light-end');
        marker.type = marker.reflDb !== null || marker.saturated ? 'reflective' : 'unknown';
        marker.lossDb = null;
        for (const e of merged0) if (e.type !== 'front' && e !== lightEnd && e !== partner && e.xM > lightEnd.xM + tol) addFlag(e, 'beyond-end');
        if (partner) { partner.type = 'end'; partner.lossDb = null; addFlag(partner, 'end-of-fiber-per-trace'); }
        // (where the samples stand at the floor, not where the light is placed: a pulse width or more on, review 11)
        const fl = Math.min(floorAfter(res, lightEnd.xM).atM, marker.xM);
        warn(`The OTDR's end-of-fiber marker at ${fm(marker.xM)} is past the end of the light: the light ends at ${fm(lightEnd.xM)} and the trace is at the noise floor from ${fm(fl)}${fl < marker.xM ? `, ${fm(marker.xM - fl)} before the marker` : ''}, with only noise between them and no reflection or step at the marker. The end is taken at ${fm(lightEnd.xM)}, where the light stops. Files re-saved by PC software can store the end past the real one: check the end threshold on the unit.`);
        sorEnd = null;
        endM = lightEnd.xM;
      } else {
        addFlag(marker, 'end-not-seen-on-trace');
        const why = otdrSawPast ? `the OTDR's table lists a ${f2(partner!.lossDb!)} dB loss at ${fm(partner!.xM)}, so it saw light past it that this shot does not show`
          : clean ? 'the light there is only a few dB over the noise, so this shot may simply not reach further' : 'the trace fades into the noise there, so this shot may simply not reach further';
        warn(`No light is seen past ${fm(lightEnd.xM)} on this trace, but the OTDR's table ends at ${fm(marker.xM)}: ${why}. The far end is not confirmed: either the fiber breaks at ${fm(lightEnd.xM)}, or its far end is past what this shot can see (a big splitter with an angled far end, or too little dynamic range). Shoot from the far end, or with a wider pulse, before calling the fiber good or digging.`);
      }
    }
  }
  if (!tableHasEnd && engEnd && !endNotFound && partner) {
    // Rule 3's tests before the event at the engine's end becomes the end of the fiber: a loss the OTDR
    // measured there (it saw light past it), or a reflection out of the noise further on (the far end
    // past a splitter whose backscatter is under the noise).
    const sawPast = partner.lossDb !== null && partner.lossDb > 0;
    const spikes = Number.isFinite(res.floorDb) ? reflectionsPast(engEnd.xM + 2 * W) : [];
    if (spikes.length) {
      // the light is seen to the last reflection out of the noise: that is the end of the light, and the
      // trace cannot tell a far end there from a reflective break (or a connector before an angled end)
      const x = spikes[spikes.length - 1];
      const ev: TraceEvent = { id: `eng-${eEv.length + 1}`, source: 'engine', index: eEv.length + 1, xM: x, type: 'end', lossDb: null, reflDb: null, saturated: false, attBeforeDbPerKm: null, flags: ['engine-only', 'end-at-reflection-in-noise', 'end-unconfirmed'] };
      eEv.push(ev);
      merged0.push(ev);
      merged0.sort((a, b) => a.xM - b.xM || (a.source === 'sor' ? -1 : 1));
      if (engEnd.type === 'end') { engEnd.type = 'unknown'; addFlag(engEnd, 'light-continues'); }
      warn(`No light is seen past ${fm(x)} on this trace, and the event table has no end of fiber: the backscatter stops at ${fm(engEnd.xM)}${sawPast ? ` (a ${f2(partner.lossDb!)} dB loss in the table)` : ''}, but a reflection stands out of the noise at ${fm(x)}. The end is taken there; the trace cannot tell a far end from a reflective break there.`);
      engEnd = ev;
      endM = x;
    } else if (sawPast) {
      // the light stops at a loss the OTDR measured past: cannot tell (the engine's end, shown, unconfirmed)
      addFlag(engEnd, 'end-unconfirmed');
      if (!merged0.includes(engEnd)) { merged0.push(engEnd); merged0.sort((a, b) => a.xM - b.xM || (a.source === 'sor' ? -1 : 1)); }
      warn(`No light is seen past ${fm(engEnd.xM)} on this trace, and the event table has no end of fiber: the OTDR's table lists a ${f2(partner.lossDb!)} dB loss at ${fm(partner.xM)}, so it saw light past it that this shot does not show. The far end is not confirmed: either the fiber breaks there, or its far end is past what this shot can see (a big splitter with an angled far end). Shoot from the far end, or with a wider pulse, before calling the fiber good or digging.`);
    } else {
      partner.type = 'end';
      partner.lossDb = null;
      addFlag(partner, 'end-of-fiber-per-trace');
      for (const e of merged0) if (e.type !== 'front' && e !== partner && e.xM > partner.xM + tol) addFlag(e, 'beyond-end');
      if (launchAssumed && launch.xM !== null && Math.abs(partner.xM - launch.xM) <= tol) {
        launch = { detected: false, xM: null, note: `No launch cable detected: the reflection at ${fm(partner.xM)}, at a typical launch-cable length, is where the light ends, so it is not taken as the end of a launch cable. Distances are measured from the OTDR front panel.` };
      }
    }
  }
  // A reflection in the samples is proof of light at its rise (reflectionProof): a listed reflection or a far end
  // found as a reflection out of the noise, never one the analysis flags as a ghost, on an echo position of the
  // reflections before it (echoTable, the same positions flagGhosts reads), or a lone reflection past a strong end.
  // (no hidden-stretch skip: the tail reading chains to every rise out of a tail and the stretch hangs from the
  // last, so no candidate is ever inside one; taking it out moved no grid, sweep or family answer, review 11)
  const proofAt = [...new Set([...merged0, ...eEv])].filter((e) => e.type !== 'front' && !e.flags.includes('possible-ghost') && (isRefl(e) || atTop(e))).map((e) => e.xM);
  // (the echo positions over the final list, by the same rule and tolerance as flagGhosts: an end the analysis
  // placed at a reflection's top carries no reflectance, and counts as a strong reflection)
  // (and over every reflection the samples show, not only the strong ones: a double bounce scales with the weak
  // reflection times the strong one twice, so a -50 dB connector's echo of a -14.7 dB break stands well over the
  // floor; and over every top a tail reading reached, counted as strong ones)
  const topEvent = (xM: number, id: string): TraceEvent => ({ id, source: 'engine', index: -1, xM, type: 'reflective', lossDb: null, reflDb: null, saturated: true, attBeforeDbPerKm: null, flags: [] });
  const topEvents: TraceEvent[] = [...new Set(tailTops.map((x) => Math.round(x * 10) / 10))].map((x, i) => topEvent(x, `top-${i}`));
  const echoesFinal = echoTable([...new Set([...merged0, ...eEv])].map((e) => (atTop(e) ? { ...e, saturated: true } : e)).concat(topEvents), eEv.length ? eEv[0].xM : res.x0M, tol);
  // (and with every reflection at its rise in the samples, those just past a listed one with it: a break's own can be in no
  // list, or listed late, when the OTDR's end sits past it, and its echo of the connector before it is then taken for the
  // end. A table of its own, so that it only adds echoes)
  const risen: TraceEvent[] = [...new Set(proofAt.flatMap((x) => reflectionTops(res, x)).map(edgeOf))].map((x, i) => topEvent(x, `risen-${i}`));
  const echoesRisen = echoTable([...merged0, ...eEv].filter((e) => !risen.some((r) => Math.abs(r.xM - e.xM) <= W)).concat(risen), eEv.length ? eEv[0].xM : res.x0M, tol);
  const rises = reflectionProof(res, proofAt, Math.max(provenTo ?? res.x0M, engEnd0X ?? res.x0M) + 2 * W,
    (x) => echoes.all(x) !== null || echoesFinal.all(x) !== null || echoesRisen.all(x) !== null || loneAfterStrongEnd(engEnd, x));
  // An end after a stretch where a reflection stands over the last proven fiber and nothing after it is proven: the
  // reflections' tails hide the fiber there, and the break can be anywhere from the last proof on (endFrom, read by
  // earliestEndM in src/trace/continuity.ts). A fiber fading under the gate before a plain end has no such stretch.
  const endX = engEnd?.xM ?? null;
  if (!endFrom && endX !== null && provenTo !== null && provenTo < endX) {
    const last = Math.max(provenTo, ...rises.filter((r) => r <= endX));
    const fiberLv = levelBetween(res, provenTo - W, provenTo, false);
    const i0 = Math.max(0, Math.ceil((last + W - res.x0M) / dx)), i1 = Math.min(res.n, Math.floor((endX - 2 * W - res.x0M) / dx));
    let peakIn = -Infinity;
    for (let i = i0; i < i1; i++) if (res.trace[i] > peakIn) peakIn = res.trace[i];
    if (endX - last > 4 * W && fiberLv !== null && peakIn >= fiberLv + 2 * END_STEP_DB) endFrom = { endM: endX, fromM: last };
  }
  const merged = merged0;
  // mark the launch end on the merged list
  if (launch.detected && launch.xM !== null && launch.xM > 0) {
    const le = merged.filter((e) => Math.abs(e.xM - launch.xM!) <= tol && e.type !== 'end').sort((a, b) => (a.source === 'sor' ? 0 : 1) - (b.source === 'sor' ? 0 : 1) || Math.abs(a.xM - launch.xM!) - Math.abs(b.xM - launch.xM!))[0];
    if (le) le.type = 'launch';
  }

  // ── end
  if (endM === null) {
    if (sorEnd) endM = sorEnd.xM;
    else if (engEnd && !(an?.warnings ?? []).some((w: string) => /End not found/.test(w))) endM = engEnd.xM;
  }
  // ── The end of the record when the trace is still lit there (the range set shorter than the fiber). The light is
  // seen to the end of the record and no further, and one trace cannot tell a break there from a fiber that goes on:
  // the end of the light is the end of the record, flagged end-of-record and end-unconfirmed (src/trace/continuity.ts:
  // cannot tell, never reaches and never a break on it). readRecordEnd decides it on the samples alone (the floor
  // estimate is the trace's own last samples when the record ends lit). That covers no end on the trace, an end at the
  // last sample (within max(4 W, 50 m)), an end further back with the trace going on past it (light-continues, as a marker
  // set early on a fiber with a floor), and an OTDR end past the last sample (not seen on the trace). The trace's endM
  // stays null, as for any trace whose end is not seen, so the readers of a fiber end (the cable batch, the comparisons,
  // the grade's far end) see none; the end-of-record event carries where the light is last seen. A trace with no end
  // found that drops near the end of the record, too close to it to tell a floor from fiber after the drop, gets its end
  // at the drop instead: unconfirmed unless the step reads clean (cleanEndAt).
  const lastSampleM = res.x0M + (res.n - res.levels.padSamples - 1) * dx;
  /** where the light is last seen when that is the end of the record (display m), else null */
  let recordEndM: number | null = null;
  {
    const ends = merged0.filter((e) => e.type === 'end' && !e.flags.includes('beyond-end'));
    const inRecord = ends.filter((e) => e.xM <= lastSampleM + tolSame);
    const read = readRecordEnd(res, fiberSlope, inRecord.map((e) => e.xM));
    // (an OTDR end past the stored trace: no sample shows light there)
    const past = ends.find((e) => e.source === 'sor' && e.xM > lastSampleM + tolSame) ?? null;
    const addEnd = (x: number, flags: string[]): TraceEvent => {
      const ev: TraceEvent = { id: `eng-${eEv.length + 1}`, source: 'engine', index: eEv.length + 1, xM: x, type: 'end', lossDb: null, reflDb: null, saturated: false, attBeforeDbPerKm: null, flags: ['engine-only', ...flags] };
      eEv.push(ev);
      merged0.push(ev);
      merged0.sort((a, b) => a.xM - b.xM || (a.source === 'sor' ? -1 : 1));
      engEnd = ev;
      return ev;
    };
    if (read.lit) {
      const addRecordEnd = () => { addEnd(lastSampleM, ['end-of-record', 'end-unconfirmed']); endM = lastSampleM; recordEndM = lastSampleM; };
      if (past) addFlag(past, 'end-not-seen-on-trace');
      const le = inRecord.find((e) => e.source === 'sor') ?? inRecord[0] ?? null;
      if (!le) {
        addRecordEnd();
        if (past) endM = past.xM;
      } else if (le.xM >= lastSampleM - tolSame) {
        for (const e of inRecord) if (e.xM >= lastSampleM - tolSame) { addFlag(e, 'end-of-record'); addFlag(e, 'end-unconfirmed'); }
        recordEndM = lastSampleM;
      } else if ((le.reflDb !== null || le.saturated) && pastReflection(fallSamples, le.xM, lastSampleM) === 'tail' && !strongReflectionAfter(fallSamples, le.xM)) {
        // (what goes on past the end's reflection falls faster than any fiber: the receiver recovering on a short record, no
        // light. The end stays where it is.)
        addFlag(le, 'tail-to-record-end');
      } else {
        // the trace goes on past the end with no drop to the floor, to the end of the record: the end is not where the light ends
        for (const e of inRecord) {
          addFlag(e, 'light-continues');
          if (e.source === 'sor') addFlag(e, 'otdr-end-marker');
          e.type = e.reflDb !== null || e.saturated ? 'reflective' : 'nonreflective';
          e.lossDb = null;
        }
        for (const e of merged0) if (e.xM <= lastSampleM + tol) e.flags = e.flags.filter((f) => f !== 'beyond-end');
        if (le.source === 'sor') warn(`The OTDR's end-of-fiber marker at ${fm(le.xM)} is not where the light ends: the trace goes on past it with no drop to the noise floor, to the end of the record at ${fm(lastSampleM)}. Check the end threshold on the unit.`);
        if (sorEnd && inRecord.includes(sorEnd)) sorEnd = null;
        addRecordEnd();
      }
    } else if (read.fallM !== null && read.fallM > lastSampleM - read.lastStretchM && !merged0.some((e) => e.type === 'end')) {
      // No end placed by the engine or the OTDR, and the trace falls and stays down inside the last stretch of the record,
      // too close to its end to show a floor or a fiber's slope after the fall: the light is last seen at the fall. An
      // end is added there, never in place of one: a clean end when the usual step window fits and shows the step
      // (endStepAt), unconfirmed when the window does not fit, and none when it fits without the step.
      const x = read.fallM, stepDb = endStepAt(res, x);
      if (stepDb === null || stepDb >= CLEAN_STEP_DB) {
        addEnd(x, ['end-near-record-end', ...(stepDb === null ? ['end-unconfirmed'] : [])]);
        endM = x;
        if (stepDb === null) warn(`The trace falls at ${fm(x)} and stays down to the end of the record, only ${fm(lastSampleM - x)} further on: too little of the record is left past the fall to show the noise floor, so this trace cannot confirm that the light ends at ${fm(x)}. Shoot again with a longer range (1.5 to 2 times the fiber length).`);
      }
    }
  }
  // (the light seen past the last reflection, to the end of the record or to the engine's end, may be the receiver recovering
  // from it: no loss read on that stretch fails the fiber, span/grade.ts)
  let maybeTail: AnalyzedTrace['maybeTail'] | null = null;
  const seenEnd = merged0.find((e) => e.type === 'end' && !e.flags.includes('beyond-end')), seenToEnd = recordEndM !== null ? lastSampleM : seenEnd?.source === 'engine' && seenEnd.reflDb === null ? seenEnd.xM : null;
  if (seenToEnd !== null) {
    const tops = [...merged0.filter((e) => e.type !== 'front' && (e.reflDb !== null || e.saturated) && e.xM + 2 * W < seenToEnd).map((e) => e.xM), ...risesBefore(fallSamples, seenToEnd - 2 * W)].sort((a, b) => b - a).filter(notAnEcho(W));
    let x = tops[0] ?? null;
    if (x !== null && pastReflection(fallSamples, x, seenToEnd) !== 'fiber') {
      // (a bump on the tail does not start it: back to the first reflection the whole stretch is a tail from)
      for (let i = tops.length - 1; i >= 0; i--) if (pastReflection(fallSamples, tops[i], seenToEnd) === 'tail') { x = tops[i]; break; }
      const fromM = Math.max(0, ...merged0.filter((e) => e.xM < x - 2 * W).map((e) => e.xM)), to = clearOfRiseM({ y: fallSamples.trace, dx: fallSamples.dx, x0: fallSamples.x0M }, x, W, fromM) - 2 * W, before = slopeWithin(fallSamples, fromM + 4 * W, to), middle = recordEndM !== null ? middleSlope(fallSamples, fromM + 4 * W, to) : null;
      maybeTail = { fromM: x, ...(before ? { before: { fromM, ...before, ...(middle !== null ? { middleDbKm: middle } : {}) } } : {}) };
    }
  }
  // (a second reflection as strong further on: light got past the one the tail starts from, so that is a connector)
  if (maybeTail && strongReflectionAfter(fallSamples, maybeTail.fromM)) maybeTail.litPast = true;
  // ── An end the record stays quiet after, to its last sample: kept where it is, but never a proof of a break
  if (recordEndM === null) {
    const quiet = merged0.filter((e) => e.type === 'end' && !e.flags.includes('beyond-end') && !e.flags.includes('end-unconfirmed') && !e.saturated && quietPast(res, fiberSlope, e.xM));
    for (const e of quiet) { addFlag(e, 'end-unconfirmed'); addFlag(e, 'quiet-after-drop'); }
    // (the marker's warning was written against the floor estimate, which is the quiet stretch itself here)
    if (quiet.length) for (let i = 0; i < warnings.length; i++) warnings[i] = warnings[i].replace(/ and the trace is at the noise floor from .*?, with only noise between them and no reflection or step at the marker/, ', with no reflection or step at the marker');
    if (quiet.length) warn(`The trace drops at ${fm(quiet[0].xM)} but does not come down to the noise floor before the record ends, at ${fm(lastSampleM)}: light may go on past the drop (a splitter or a heavy loss), so this trace cannot confirm a break there. Shoot again with a longer range and a wider pulse.`);
  }
  if (sorEnd && engEnd && !sorEnd.flags.includes('end-not-seen-on-trace')) {
    const d = engEnd.xM - sorEnd.xM;
    if (Math.abs(d) > Math.max(2 * W, 10, 3 * dx)) warn(`The OTDR marked the end at ${fm(sorEnd.xM)}; the independent analysis puts it at ${fm(engEnd.xM)} (${d > 0 ? '+' : ''}${fm(d)}). ${d > 0 ? 'Backscatter continues past the OTDR\'s end marker: check the end threshold used on the unit.' : 'The trace falls before the OTDR\'s end marker.'}`);
  }
  if (sorEnd) {
    const past = pastRefl();
    if (past.length) warn(`Reflection(s) in the noise past the end at ${fm(sorEnd.xM)} (${past.map((e) => fm(e.xM) + (e.reflDb !== null ? ', ' + f1(e.reflDb) + ' dB' : '')).join('; ')}) that are not ghosts of the reflections before it: a patch cord or pigtail beyond the end connector, or light getting past a heavy loss.`);
  }
  const ghosts = merged.filter((e) => e.flags.includes('possible-ghost'));
  if (ghosts.length) warn(`Possible ghost(s) (double bounce between strong reflections): ${ghosts.map((e) => fm(e.xM) + ' = ' + (e.flags.find((f) => f.startsWith('ghost-at '))?.slice(9) ?? '')).join('; ')}. Not a real event: clean or cap the strong reflections and re-shoot if it matters.`);

  // ── total loss
  let totalLossDb: number | null = sor.eventSummary.totalLossDb;
  const anyLoss = sEv.some((e) => e.lossDb !== null && e.lossDb !== 0);
  if (totalLossDb === null || (totalLossDb === 0 && anyLoss)) totalLossDb = an && Number.isFinite(an.totalLoss) ? an.totalLoss : totalLossDb;

  // ── warnings for anything odd
  for (const w of sor.warnings) {
    if (/^checksum/.test(w)) continue;
    if (/text is not terminated|listed but not decoded/.test(w)) continue;
    warn(w);
  }
  if (sor.checksum.ok === false) {
    if ((sor.checksum as any).variant === 'crc16-xmodem') warn('The checksum uses CRC-16/XMODEM instead of the Telcordia CRC (seen on Anritsu units); the data read normally.');
    else warn('The file checksum does not match (normal for files from EXFO units and some PC software; also what a damaged copy looks like). The trace read normally; if it came through a converter or email, re-export it from the OTDR.');
  } else if (sor.checksum.ok === null) warn('The file has no checksum block, so its integrity cannot be confirmed.');
  const gi = sor.fixed.groupIndex;
  const mm = isMultimode(res.settings.lambda);
  const n50 = MULTIMODE_FIBER.MM50.n, n625 = MULTIMODE_FIBER.MM625.n;
  if (!(gi >= 1.44 && gi <= 1.5)) {
    warn(mm ? `The IOR set on the unit is ${gi.toFixed(4)}, outside the usual 1.44 to 1.50; multimode fiber is about ${n50[850]} (50 um) to ${n625[850]} (62.5 um) at 850 nm and ${n50[1300]} to ${n625[1300]} at 1300 nm (Corning data sheets). Every distance scales with it: check it against the cable spec.`
      : `The IOR set on the unit is ${gi.toFixed(4)}, outside the usual 1.44 to 1.50 for singlemode fiber. Every distance scales with it: check it against the cable spec.`);
  } else if (mm && res.settings.lambda < 1000 && gi < 1.47) {
    // 850 nm with a singlemode IOR (1.4676 to 1.4682) or a unit's all-wavelength default (Yokogawa AQ7280: 1.46000)
    const lo = n50[850] / gi - 1, hi = n625[850] / gi - 1;
    warn(`The IOR set on the unit is ${gi.toFixed(4)} at ${res.settings.lambda} nm, a singlemode value or the unit's default: multimode fiber is about ${n50[850]} (50 um) to ${n625[850]} (62.5 um) at 850 nm (Corning data sheets), so display distances read about ${f1(100 * lo)}% to ${f1(100 * hi)}% long. Locating on a multimode route corrects this with the cable's group index; set the cable's IOR on the unit for the next shot.`);
  }
  if (res.levels.bscAssumed) {
    const band = BSC_PLAUSIBLE_DB[mm ? 'multimode' : 'singlemode'];
    warn(`The backscatter coefficient set on the unit (${f1(sor.fixed.backscatterCoefDb)} dB) is outside the usual ${band.max} to ${band.min} dB${mm ? ' for multimode fiber' : ''} (about ${f1(res.settings.bsc)} dB for this fiber at ${res.settings.lambda} nm), so every reflectance in the OTDR's table reads about ${f1(Math.abs(bscShift))} dB ${bscShift < 0 ? 'high' : 'low'}. Reflectances shown are corrected to ${f1(res.settings.bsc)} dB.`);
  }
  if (sEv.some((e) => e.flags.includes('reflectance-not-physical'))) warn('A reflectance in the OTDR\'s table is above -8 dB, which no fiber event can produce; it is not shown.');
  if (res.levels.decim > 1) warn(`The trace has ${sor.data.n.toLocaleString('en-US')} points; it was averaged ${res.levels.decim} to 1 (to ${fm(res.dx)} per point) for the independent analysis. The OTDR's own events are unchanged.`);
  const at = sor.fixed.averagingTimeS;
  if (at !== null && at < 10) warn(`Averaging time ${at < 1 ? at.toFixed(1) : Math.round(at)} s is short (under 10 s): small events and the far end can be lost in the noise.`);
  const recEnd = res.x0M + res.rangeM;
  if (recordEndM !== null) {
    warn(`The record ends before the trace reaches the noise floor: the range may be shorter than the fiber. The light is seen to the end of the record, at ${fm(recordEndM)}, so this trace cannot tell a break there from a fiber that goes on past it. Shoot again with a longer range (1.5 to 2 times the fiber length).`);
  } else if (endM === null && (an?.warnings ?? []).some((w: string) => /End not found/.test(w))) {
    warn(`The trace does not reach the end of the fiber within the ${fm(res.rangeM)} record: the fiber (or the break) is past the range, or the dynamic range ran out. Shoot again with a longer range and a wider pulse.`);
  } else if (!res.levels.tailIsNoise && endM === null) {
    warn('The record ends before the trace reaches the noise floor: the range may be shorter than the fiber.');
  }
  // (the end of the record is not the length of the fiber: no range-to-length ratio from it)
  if (recordEndM === null && endM !== null && endM > 0 && recEnd - res.x0M < 1.5 * (endM - res.x0M) && recEnd > endM) {
    warn(`The range (${fm(recEnd - res.x0M)}) is less than 1.5 times the fiber length (${fm(endM - res.x0M)}): ghosts from the previous pulse can fold into the trace. Use the next range up.`);
  }
  if (endM !== null && endM > recEnd) warn(`The OTDR's end-of-fiber event (${fm(endM)}) is beyond the end of the stored trace (${fm(recEnd)}).`);
  for (const w of an?.warnings ?? []) if (!/End not found/.test(w)) warn('Analysis: ' + w);

  const matchedSor = pairs.length;
  const sorComparable = sEv.filter((e) => !e.flags.includes('beyond-end') && (engEnd === null || e.xM <= engEnd.xM + tol)).length;

  const meta: AnalyzedTrace['meta'] = {
    wavelengthNm: sor.general.wavelengthNm, pulseNs: res.settings.pulseNs, ior: gi, bscDb: sor.fixed.backscatterCoefDb,
    rangeM: sor.data.n * dx, spacingM: dx, n: sor.data.n, averages: sor.fixed.averages, averagingTimeS: sor.fixed.averagingTimeS,
    dateIso: sor.fixed.dateIso, cableId: sor.general.cableId, fiberId: sor.general.fiberId, locationA: sor.general.locationA,
    locationB: sor.general.locationB, operator: sor.general.operator, comment: sor.general.comment,
    supplier: sor.supplier.name, mainframe: [sor.supplier.mainframeId, sor.supplier.moduleId].filter(Boolean).join(' / '), softwareRev: sor.supplier.softwareRev,
  };
  // (out of work: the readings stopped part way, so no proof of light past the front stands and no end is confirmed)
  const outOfWork = meter.left <= 0;
  if (outOfWork) {
    warn('This trace has more reflections than the analysis can read in its time: it stopped reading their tails and echo positions, so the trace is not taken as proof that the light goes past the front panel, and the end it shows is not confirmed. Check the trace by hand, or shoot it again.');
    for (const e of merged) if (e.type === 'end') { addFlag(e, 'end-unconfirmed'); addFlag(e, 'analysis-stopped'); }
  }
  const dropM = merged.some((e) => e.type === 'end') ? null : merged.find((e) => e.type !== 'front' && (e.lossDb ?? 0) >= END_STEP_DB)?.xM ?? null;
  const out: AnalyzedTrace & { agreement?: Agreement } = {
    id: (opts.sha256 ?? '').slice(0, 16),
    fileName: opts.fileName ?? '',
    sha256: opts.sha256 ?? '',
    meta,
    events: merged,
    sorEvents: sEv,
    lastSampleM,
    engineEvents: eEv,
    // (a lit record's end is not seen: the end-of-record event carries where the light is last seen)
    endM: recordEndM !== null ? null : endM,
    totalLossDb,
    launch,
    noiseFloorDb: Number.isFinite(res.floorDb) ? res.floorDb : null,
    warnings,
    ...(endTail ? { endTail } : {}),
    ...(maybeTail ? { maybeTail } : {}),
    ...(endFrom ? { endFrom } : {}),
    // (a record that ends lit has no floor on it: the floor estimate is its own last samples, so neither the backscatter
    // nor a reflection proves light against it; continuity.ts then never reads reaches on it)
    ...(outOfWork ? { lightProvenToM: res.x0M, lightProvenAtM: res.x0M } : recordEndM !== null ? {} : proof ? { lightProvenToM: proof.toM, lightProvenAtM: proof.atM }
      // (no end found, no proof by the backscatter, and a big drop listed: the light is proven to the drop and no further.
      // A field left out reads as not checked, and with no end that would read reaches at any length)
      : dropM !== null ? { lightProvenToM: dropM + proofWindowM(W, dx), lightProvenAtM: dropM } : {}),
    ...(rises.length && !outOfWork && recordEndM === null ? { lightReflectedAtM: rises[rises.length - 1], lightRisesM: rises } : {}),
    agreement: {
      sorEvents: sEv.length, comparable: sorComparable, confirmed: matchedSor,
      engineOnly: eEv.filter((e) => e.flags.includes('engine-only') && !e.flags.includes('not-reproduced')).length,
      rate: sorComparable ? Math.min(1, matchedSor / sorComparable) : null,
    },
  };
  // Where the samples first stand at the noise floor after the end of the light (design point 3: a break is a fall
  // to the floor, judged at the latest the end can be; continuity.ts latestEndM)
  const le = lightEndOf(out);
  // (not after an end the record stays quiet past: the floor estimate is that quiet stretch, no floor is on the trace)
  if (le && Number.isFinite(res.floorDb) && recordEndM === null && !le.flags.includes('quiet-after-drop')) {
    const x = seenToM(out, le);
    out.endFloor = { endM: x, floorM: floorAfter(res, x).atM };
  }
  // The proof of light the slope test misses (faint light, a constant floor): the last fall in the samples. Adds no event
  // and moves none; continuity.ts proofOfLightM reads it.
  if (recordEndM === null && !outOfWork) {
    const s = { trace: res.trace, n: res.n - res.levels.padSamples, dx: res.dx, x0M: res.x0M, pulseWidthM: res.pulseWidthM, maxDbKm: fiberSlope.maxDbKm, nominalDbKm: fiberSlope.nominalDbKm };
    const late = { byM: 0 }, x = lastLightM(s, res.n, late);
    if (x !== null) {
      const to = beforeTailM(s, x, reflectionsM);
      out.lastLightM = to - (to < x ? 0 : late.byM);
      // (a last fall within two pulse widths past the rise of a reflection is that reflection's own: light to its rise)
      const own = rises.filter((r) => r <= to && to - r < 2 * PULSE_MARGIN * W).pop();
      if (own !== undefined) out.lastLightM = Math.min(out.lastLightM, own);
    }
    // (and none by the backscatter from where the trace is shown to be flat: a floor over a lower floor)
    if (out.lightProvenToM !== undefined) {
      const to = beforeFlatM(s, out.lightProvenToM);
      if (to < out.lightProvenToM) { out.lightProvenAtM = Math.min(out.lightProvenAtM ?? Infinity, to); out.lightProvenToM = to; }
    }
  }
  // An event taken as the far end, or under the OTDR's end marker, with light past it is a connector on the fiber (span/grade.ts
  // grades it). Moves no event and changes no type: the far end and continuity stay as they were.
  if (!outOfWork) {
    const s = { trace: res.trace, n: res.n - res.levels.padSamples, dx: res.dx, x0M: res.x0M, pulseWidthM: res.pulseWidthM, maxDbKm: fiberSlope.maxDbKm, nominalDbKm: fiberSlope.nominalDbKm };
    const proven = recordEndM !== null ? null : Math.max(out.lightProvenAtM ?? -Infinity, out.lastLightM ?? -Infinity);
    for (const e of out.events) if ((e.type === 'end' || e.flags.includes('otdr-end-marker')) && !e.flags.includes('end-of-record')) {
      const past = pastEvent(s, e.xM, proven);
      if (past) addFlag(e, past === 'light' ? 'light-seen-past' : 'light-maybe-past');
      if (past !== 'light' || e.lossDb) continue;
      // (its loss, which nobody measured: between the events on both sides, and no further than the light goes)
      const others = out.events.filter((o) => o !== e && !o.flags.includes('possible-ghost')).map((o) => o.xM), last = proven ?? s.x0M + (s.n - 1) * s.dx;
      const l = lossAcross(s, e.xM, Math.max(s.x0M, ...others.filter((x) => x < e.xM)), Math.min(last > e.xM ? last : Infinity, s.x0M + (s.n - 1) * s.dx, ...others.filter((x) => x > e.xM)));
      if (l) e.lossAcross = l;
    }
  }
  // A drop no event explains, up to where the light is read to end (a ghost explains none of its own place).
  if (!outOfWork) {
    const end = lightEndOf(out), toM = end ? Math.min(end.xM, seenToM(out, end)) : null;
    const u = toM === null ? null : unlistedLoss(fallSamples, out.events.map((e) => ({ xM: e.xM, reflective: e.reflDb !== null || !!e.saturated || e.type !== 'nonreflective' })), (out.events[0]?.xM ?? 0) + Math.max(8 * res.pulseWidthM, 50), toM, end !== null && toM === end.xM && (end.reflDb !== null || !!end.saturated));
    if (u) out.unlistedLoss = u;
    // (and the strongest reflection that is in no list, clear of the front's own dead zone and of the end)
    const front = out.events[0]?.xM ?? 0, bump = (xM: number): TraceEvent => ({ id: 'rise', source: 'engine', index: -1, xM, type: 'reflective', lossDb: null, reflDb: null, saturated: true, attBeforeDbPerKm: null, flags: [] });
    const reflOf = (h: number) => (h > 0 ? res.settings.bsc + 10 * Math.log10(res.settings.pulseNs / (res.rx?.peakFactor || 1)) + 10 * Math.log10(Math.pow(10, h / 5) - 1) : null);
    // (every reflection the samples show is a source, listed or not and weak ones too: off a -1 dB reflector at the end the echo of a -55 dB connector stands well over the noise)
    const shown = end === null ? [] : risesBefore(fallSamples, end.xM).filter((x) => out.events.every((e) => Math.abs(e.xM - x) > tol));
    const isEcho = (x: number, others: number[]) => { const g = echoTable([...out.events, ...[...others, ...shown.filter((v) => Math.abs(v - x) > tol)].map(bump)], front, tol); return g.all(x) !== null || g.all(x + fallSamples.n * fallSamples.dx) !== null; };
    const r = toM === null ? null : unlistedReflection(fallSamples, out.events, front + Math.max(8 * res.pulseWidthM, 50), toM - 2 * res.pulseWidthM, reflOf, res.satLevelDb,
      // (an echo from past the end of the record folds back into it)
      isEcho);
    if (r) out.unlistedReflection = r;
    // (past an open end only an echo of it can stand: any other reflection is light that got past)
    const past = end === null || recordEndM !== null ? null : unlistedReflection(fallSamples, out.events.filter((e) => !e.flags.includes('beyond-end')), end.xM + Math.max(4 * res.pulseWidthM, 50), Infinity, reflOf, res.satLevelDb, isEcho, true);
    if (past) out.reflectionPastEndM = past.xM;
  }
  if (!outOfWork && out.events.every((e) => e.type === 'front') && darkFromPort(fallSamples, out.events[0]?.xM ?? 0)) out.darkFromPort = true;
  if (res.levels.floorFromLastRun) out.floorFromLastRun = true;
  // How well each loss can be read on this trace (loss-noise.ts): the grade never fails one over its limit by less.
  if (!outOfWork) {
    const s = { trace: res.trace, n: res.n - res.levels.padSamples, dx: res.dx, x0M: res.x0M, pulseWidthM: res.pulseWidthM, maxDbKm: fiberSlope.maxDbKm, nominalDbKm: fiberSlope.nominalDbKm };
    out.events.forEach((e, i) => {
      if (i) {
        const from = out.events[i - 1].xM + 4 * res.pulseWidthM, to = clearOfRiseM({ y: s.trace, dx: s.dx, x0: s.x0M }, e.xM, res.pulseWidthM, out.events[i - 1].xM) - 2 * res.pulseWidthM;
        const slope = slopeWithin(s, from, to), middle = recordEndM !== null ? middleSlope(s, from, to) : null;
        if (slope) e.attSeDbPerKm = slope.offDbKm / 2;
        if (middle !== null) e.attMiddleDbPerKm = middle;
      }
      if (e.lossDb === null || e.type === 'end' || e.type === 'front') return;
      const se = lossNoiseDb(s, e.xM, out.events[i - 1]?.xM ?? res.x0M, out.events[i + 1]?.xM ?? Infinity);
      if (se !== null) e.lossSeDb = se;
    });
  }
  // (a receiver still recovering from the end's reflection holds the trace over the floor: that is no light)
  if (out.endTail && out.endFloor && !outOfWork && fallReads({ trace: res.trace, n: res.n - res.levels.padSamples, dx: res.dx, x0M: res.x0M, pulseWidthM: res.pulseWidthM, maxDbKm: fiberSlope.maxDbKm, nominalDbKm: fiberSlope.nominalDbKm }, out.endTail.tailEndM, out.endFloor.floorM) !== 'fiber') out.endFloor.recovering = true;
  // What the samples say against the end as a break (end-doubt.ts); continuity.ts reads both. Adds no event and moves none.
  const doubted = lightEndOf(out);
  if (doubted && !outOfWork) {
    const s = { trace: res.trace, n: res.n - res.levels.padSamples, dx: res.dx, x0M: res.x0M, pulseWidthM: res.pulseWidthM, maxDbKm: fiberSlope.maxDbKm, nominalDbKm: fiberSlope.nominalDbKm };
    const dark = endIsDark(doubted), marked = res.levels.padSamples > 0 && sEv.some((e) => (e.type === 'end' || e.flags.includes('otdr-end-marker')) && Math.abs(e.xM - doubted.xM) <= Math.max(W, 4 * dx));
    const provenM = Math.max(out.lightProvenAtM ?? out.lightProvenToM ?? -Infinity, out.lastLightM ?? -Infinity);
    const why = endDoubtAt(s, doubted.xM, dark, marked, out.endTail && Math.abs(out.endTail.reflectionM - doubted.xM) <= Math.max(4 * W, 50) ? out.endTail.tailEndM : doubted.xM, seenToM(out, doubted), provenM);
    if (why) out.endDoubt = { endM: doubted.xM, why };
    // (the end stays at the marker, but a real connector's recovery on a record this short looks the same: no break rests on it)
    else if (doubted.flags.includes('tail-to-record-end')) out.endDoubt = { endM: doubted.xM, why: 'record-ends-in-tail' };
    else if (provenM > doubted.xM + Math.max(4 * W, 50) && fallReads(s, doubted.xM + 2 * W, provenM) === 'unclear') out.unclearPastEnd = { endM: doubted.xM };
    const spike = dark ? loneSpikePast(s, doubted.xM) : null;
    if (spike !== null && !isEcho(spike, spike)) out.spikePastEnd = { endM: doubted.xM, xM: spike };
  }
  if (opts.keepResult) out.result = Object.assign(res, { analysis: an });
  return out;
}

/** Optional field on AnalyzedTrace: how the OTDR's event table and the independent analysis agree. */
export interface Agreement { sorEvents: number; comparable: number; confirmed: number; engineOnly: number; rate: number | null }

// ───────────────────────────── fault pick

function describe(e: TraceEvent): string {
  const r = e.reflDb !== null ? `, reflectance ${f1(e.reflDb)} dB${e.saturated ? ' (saturated)' : ''}` : e.saturated ? ', saturated reflection' : '';
  const l = e.lossDb !== null ? `, ${f2(e.lossDb)} dB loss` : '';
  return `${fm(e.xM)}${l}${r}`;
}
function trust(e: TraceEvent): string {
  if (e.source === 'manual') return 'Added by hand at a cursor and measured from the trace samples.';
  if (e.source === 'sor') return e.flags.includes('confirmed-by-engine') ? 'The OTDR\'s event table and an independent analysis of the trace agree on it.' : 'It is in the OTDR\'s event table (the independent analysis did not confirm it).';
  return 'Found by the independent analysis only: the OTDR\'s event table does not list it, so treat it with more caution.';
}
function endWhy(e: TraceEvent): string {
  // (the end of a record that ends before the trace reaches the noise floor: where the light is last seen, not an end of the fiber)
  if (e.flags.includes('end-of-record')) return `The record ends at ${describe(e)} before the trace reaches the noise floor: the light is seen to the end of the record, and the end of the fiber is not seen.`;
  const refl = e.reflDb !== null || e.saturated;
  const r = e.reflDb;
  const kind = !refl ? 'no spike there means a shattered or stretched break (or a bend tight enough to kill the light)'
    : e.saturated || (r !== null && r > -25) ? 'a strong reflection there is a clean, square break, an open connector or a reflective demarcation'
    : r !== null && r > -45 ? 'a moderate reflection there is a break with a partly square face, or a connector left open or dirty'
    : 'a weak reflection there is a mostly shattered break, or a well-terminated (APC) connector';
  // (the OTDR's mark, where this trace shows no light: nothing is known about how the fiber ends)
  if (e.source === 'sor' && e.flags.includes('end-not-seen-on-trace')) return `The OTDR marks the end of the fiber at ${describe(e)}; this trace does not show light reaching it.`;
  return `The fiber ends at ${describe(e)}: ${kind}.`;
}
/**
 * Loss limits a fault is judged against (TIA-568 maxima): 0.75 dB per mated connector pair, 0.3 dB
 * per splice; anything else non-reflective (bend, crush) is held to the splice limit.
 */
const CONNECTOR_MAX_DB = 0.75;
const SPLICE_MAX_DB = 0.3;
function limitFor(e: TraceEvent, thr?: number): number {
  if (thr !== undefined) return thr;
  // A person's label decides the limit: an APC connector reads non-reflective but is still a connector.
  if (e.role === 'patch' || e.role === 'launch') return CONNECTOR_MAX_DB;
  if (e.role === 'splice' || e.role === 'bend') return SPLICE_MAX_DB;
  return countsAsConnector(e) ? CONNECTOR_MAX_DB : SPLICE_MAX_DB;
}
function lossWhy(e: TraceEvent, thr?: number): string {
  const what = e.role === 'patch' ? 'connector / patch loss (marked by hand; inspect and clean both ends)'
    : e.role === 'splice' ? 'splice loss (marked by hand)'
    : e.role === 'bend' ? 'loss marked by hand as a bend (look for a tight radius, a crush or ice)'
    : e.type === 'launch' ? 'loss at the first connector (the end of the launch cable, usually the FDP / patch panel: inspect and clean it)'
    : unnamedDrop(e) ? 'drop, too large for a good splice or connector (a break or another bad place, a splice or a connector: check it there; if it is a splitter, label it as one),'
    : e.flags.includes('light-continues') ? 'drop where the OTDR stopped its event table (light continues past it)'
    : isReflective(e) ? 'reflective loss (connector or mechanical splice)' : 'non-reflective loss (splice, bend or crush)';
  const lim = limitFor(e, thr);
  const kind = thr !== undefined ? 'the fault threshold' : lim === CONNECTOR_MAX_DB ? 'the 0.75 dB connector limit' : 'the 0.3 dB splice limit';
  const vs = e.lossDb !== null ? (e.lossDb > lim ? ` Over ${kind}.` : ` Under ${kind}, but the largest on the fiber.`) : '';
  return `${f2(e.lossDb ?? 0)} dB ${what} at ${fm(e.xM)}. ${trust(e)}${vs}`;
}

/** Why the end is named when no event is worth it (findFault in src/tools/finding.ts says it otherwise where a loss was never read). */
export const NO_END_NO_FAULT_WHY = 'No clear fault: no end of fiber and no loss event of note.';
export const NO_CLEAR_FAULT_WHY = 'No event before the far end comes near the connector / splice limits. No clear fault on this trace: check the far-end connection, the other wavelength, and the connectors at both ends.';

/** Choose the most likely fault event for a trouble call. */
export function pickFaultEvent(t: AnalyzedTrace, opts: PickOptions = {}): FaultPick {
  const thr = opts.thresholdDb;
  const W = BSEngine.pulseWidthM(t.meta.pulseNs, t.meta.ior);
  const tol = Math.max(2 * W, 5, 2 * t.meta.spacingM);
  const launchX = t.launch.detected && t.launch.xM !== null ? t.launch.xM : null;
  const exp = opts.expectedEndM !== undefined && Number.isFinite(opts.expectedEndM) ? opts.expectedEndM : null;
  const tolEnd = exp !== null ? Math.max(endAllowance(t, exp).recordsM, 2 * tol) : 0;
  // the front, ghosts, and anything inside the launch cable are never the fault; the launch end
  // itself is (the first connector of the fiber under test). An end of fiber is left out only when a
  // person labeled it a ghost ('ignored'): the possible-ghost heuristic never removes where the light
  // ends, because a break that sits at a ghost position is still the break.
  const heuristicGhost = (e: TraceEvent) => e.flags.includes('possible-ghost') && e.type !== 'end';
  const usable = t.events.filter((e) => !heuristicGhost(e) && !e.flags.includes('ignored') && e.role !== 'ghost' && e.type !== 'front' && !e.flags.includes('not-reproduced')
    && !(launchX !== null && e.xM < launchX - tol));
  const ends = usable.filter((e) => e.type === 'end' && !e.flags.includes('beyond-end'));
  const endEv = ends.find((e) => e.source === 'sor') ?? ends[0] ?? null;
  const atFarEnd = (e: TraceEvent) => exp !== null && Math.abs(e.xM - exp) <= tolEnd;
  const ratio = (e: TraceEvent) => (e.lossDb ?? 0) / limitFor(e, thr);
  const lossAll = usable.filter((e) => e.type !== 'end' && e.type !== 'gain' && e.role !== 'splitter' && e.lossDb !== null && e.lossDb > 0 && (endEv === null || e.xM < endEv.xM - 0.5 * tol) && !e.flags.includes('beyond-end'))
    .sort((a, b) => (ratio(b) - ratio(a)) || ((a.source === 'sor' ? 0 : 1) - (b.source === 'sor' ? 0 : 1)));
  const farEnd = lossAll.filter(atFarEnd);
  const lossy = lossAll.filter((e) => ratio(e) > 1 && !atFarEnd(e));
  const small = lossAll.filter((e) => ratio(e) >= 0.5 && ratio(e) <= 1 && !atFarEnd(e));
  const pick = (event: TraceEvent, why: string, alts: TraceEvent[]): FaultPick => ({
    event, why,
    alternatives: alts.filter((a, i) => a !== event && alts.indexOf(a) === i).slice(0, 4).map((e) => ({
      event: e,
      why: e.type === 'end' ? `The trace ends at ${fm(e.xM)}; if the fiber should go further, this is the break.`
        : atFarEnd(e) ? `${f2(e.lossDb ?? 0)} dB at ${fm(e.xM)}, at the expected far end (${fm(exp!)}): the far-end termination (patch panel, splitter cabinet), expected plant rather than a fault.`
        : lossWhy(e, thr),
    })),
  });
  const LW = (e: TraceEvent) => lossWhy(e, thr);
  // Bends lose more at the longer wavelength of the pair: singlemode 1550 / 1625 over 1310 nm; multimode
  // 1300 over 850 nm (Corning ClearCurve OM2/OM3/OM4, PI1468: 2 turns at 7.5 mm radius, <= 0.2 dB at
  // 850 nm and <= 0.5 dB at 1300 nm). A 1300 nm multimode trace is already the longer one.
  const lam = t.meta.wavelengthNm;
  const longer = isMultimode(lam)
    ? (lam < 1000 ? ' On multimode fiber bends and crushes show more at 1300 nm than at 850 nm: shoot 1300 nm before calling this fiber clean.' : '')
    : lam > 0 && lam < 1400 ? ' Bends and crushes show far more at 1550 / 1625 nm than at 1310 nm: shoot the longer wavelength before calling this fiber clean.' : '';

  const prefer = opts.prefer ?? 'auto';
  // A person marked the fault: that is the answer; what the analysis would have picked becomes the first alternative.
  const marked = typeof prefer !== 'number' ? usable.find((e) => e.role === 'fault') : undefined;
  if (marked) {
    let auto: TraceEvent | null = null;
    try {
      auto = pickFaultEvent({ ...t, events: t.events.map((e) => (e.role === 'fault' ? { ...e, role: undefined } : e)) }, opts).event;
    } catch {
      auto = null;
    }
    const why = `Marked by hand as the fault: ${describe(marked)}.` + (auto && auto.id !== marked.id ? ` The automatic pick was ${describe(auto)}.` : '');
    return pick(marked, why, (auto && auto.id !== marked.id ? [auto] : []).concat(lossy, endEv ? [endEv] : []));
  }
  if (typeof prefer === 'number' && Number.isFinite(prefer)) {
    const cands = usable.length ? usable : t.events;
    if (!cands.length) throw new Error('This trace has no events to choose from.');
    const e = cands.slice().sort((a, b) => Math.abs(a.xM - prefer) - Math.abs(b.xM - prefer))[0];
    return pick(e, `Closest event to ${fm(prefer)}: ${describe(e)} (${fm(Math.abs(e.xM - prefer))} away). ${trust(e)}`, lossy.concat(endEv ? [endEv] : []));
  }
  if (prefer === 'largest-loss' && (lossy.length || small.length)) {
    const e = lossy[0] ?? small[0];
    return pick(e, `Largest loss on the fiber: ${LW(e)}`, lossy.concat(small, endEv ? [endEv] : []));
  }
  // (an end the OTDR marked where this trace shows no light is not where the light stops)
  const unseen = endEv?.source === 'sor' && endEv.flags.includes('end-not-seen-on-trace');
  if (prefer === 'end' && endEv) return pick(endEv, endWhy(endEv) + ' ' + trust(endEv), lossy);

  // auto
  if (exp !== null) {
    if (endEv && endEv.xM < exp - tolEnd) {
      return pick(endEv, `${endWhy(endEv)}${unseen ? '' : ` That is ${fm(exp - endEv.xM)} short of where this fiber should end (${fm(exp)}), so the light stops early: the most likely break.`} ${trust(endEv)}`, lossy.concat(small));
    }
    const note = endEv ? (endEv.xM > exp + tolEnd ? `The trace runs ${fm(endEv.xM - exp)} past the expected end (${fm(endEv.xM)} vs ${fm(exp)}): check the fiber and route. ` : `The fiber reaches its expected end (${fm(endEv.xM)} vs ${fm(exp)} expected), so the fault is a loss, not a break. `) : '';
    if (lossy.length) return pick(lossy[0], `${note}Largest loss: ${LW(lossy[0])}`, lossy.concat(small, farEnd, endEv ? [endEv] : []));
    if (small.length) return pick(small[0], `${note}Nothing is over the connector / splice limits; the largest event: ${LW(small[0])} A loss this size can still take a marginal link down.${longer}`, small.concat(farEnd, endEv ? [endEv] : []));
    if (endEv) return pick(endEv, `${note}${NO_CLEAR_FAULT_WHY}${longer}`, farEnd);
  }
  if (endEv) {
    return pick(endEv, `${endWhy(endEv)}${unseen ? '' : ' On an outage call that is where the light stops, the most likely break.'} ${trust(endEv)} If ${fm(endEv.xM)} is the known length of this fiber, look at the loss events instead.`, lossy.concat(small));
  }
  if (lossy.length) return pick(lossy[0], `No end of fiber on this trace (it runs past the range). Largest loss: ${LW(lossy[0])}`, lossy.concat(small));
  if (small.length) return pick(small[0], `No end of fiber and nothing over the connector / splice limits. Largest event: ${LW(small[0])}${longer}`, small);
  const any = usable.filter((e) => e.lossDb !== null).sort((a, b) => Math.abs(b.lossDb!) - Math.abs(a.lossDb!))[0] ?? usable[usable.length - 1] ?? t.events[t.events.length - 1];
  if (!any) throw new Error('This trace has no events to choose from.');
  return pick(any, `${NO_END_NO_FAULT_WHY} Closest thing to a fault: ${describe(any)}. ${trust(any)}${longer}`, []);
}

// ───────────────────────────── Backscatter Result -> .sor

/**
 * Backscatter engine Result (from BSEngine.simulate) plus events -> .sor bytes. Without events the
 * engine's own analysis is used, so the file carries an OTDR-style event table (front, splices,
 * connectors, end). Event positions are display metres from the front panel (result frame; a
 * result from sorToResult carries x0M and is shifted back). Pass result.timestamp (unix s) for a
 * reproducible file; otherwise the current time is written.
 */
export function traceToSor(result: unknown, events?: TraceEvent[], general?: Partial<SorFile['general']>): Uint8Array {
  const res = result as any;
  if (!res || !(res.trace instanceof Float32Array || Array.isArray(res.trace)) || !(res.dx > 0)) throw new TypeError('traceToSor: expected a Backscatter engine Result (trace, dx, settings)');
  const st = res.settings ?? {};
  const lambda = st.lambda ?? 1550;
  const ior = st.ior ?? defaultIor(lambda);
  const pulseNs = st.pulseNs ?? 100;
  let an: any = null;
  let evs = events;
  if (!evs) {
    // (850 nm multimode: the steeper fibre slope gate, as in analyzeTrace)
    an = BSEngine.analyze(isMultimode(lambda) && lambda < 1000 && res.maxAttDbKm === undefined ? { ...res, maxAttDbKm: MM850_MAX_ATT_DBKM } : res);
    evs = engineEvents(an, 0);
  }
  const x0 = Number.isFinite(res.x0M) && events ? res.x0M : 0;
  const sorted = evs.filter((e) => Number.isFinite(e.xM)).slice().sort((a, b) => a.xM - b.xM);
  const out: SorWriteInput['events'] = sorted.map((e, i) => ({
    distanceM: Math.max(0, e.xM - x0),
    spliceLossDb: e.type === 'end' || e.type === 'front' || i === 0 ? 0 : (e.lossDb ?? 0),
    reflectanceDb: e.reflDb,
    slopeDbPerKm: e.attBeforeDbPerKm ?? 0,
    isEnd: e.type === 'end',
    kind: e.saturated ? 'saturated' : e.reflDb !== null ? 'reflective' : 'nonreflective',
    comment: e.type === 'launch' ? 'launch' : '',
  }));
  const end = sorted.find((e) => e.type === 'end');
  let orl: number | null = null;
  try { const v = BSEngine.measure.orl(res); if (Number.isFinite(v)) orl = v; } catch { /* no ORL */ }
  const totalLoss = an && Number.isFinite(an.totalLoss) ? an.totalLoss : (end ? sorted.filter((e) => e.xM < end.xM && e.lossDb !== null && e.type !== 'front').reduce((a, e) => a + (e.lossDb ?? 0), 0) : 0);
  return writeSor({
    // (a multimode wavelength writes fiber type 651, ITU-T G.651; the writer's default is 652)
    general: Object.assign({ cableId: '', fiberId: '', buildCondition: 'CC', comment: 'Backscatter simulated trace' }, isMultimode(lambda) ? { fiberType: FIBER_TYPE_G651 } : {}, general ?? {}),
    supplier: { name: 'Backscatter', mainframeId: 'Backscatter OTDR simulator', softwareRev: 'engine ' + (BSEngine.VERSION ?? ''), other: 'simulated trace' },
    wavelengthNm: lambda,
    pulseNs,
    groupIndex: Math.round(ior * 1e5) / 1e5,
    backscatterCoefDb: st.bsc ?? defaultBscDb(lambda),
    averagingTimeS: st.avgSec ?? 30,
    timestamp: Number.isFinite(res.timestamp) ? res.timestamp : undefined,
    spacingM: res.dx,
    samplesDb: res.trace,
    events: out,
    eventSummary: { totalLossDb: totalLoss, fiberStartM: 0, fiberLengthM: end ? end.xM - x0 : undefined, orlDb: orl, orlStartM: 0, orlEndM: end ? end.xM - x0 : undefined },
    thresholds: { lossDb: 0.05, reflDb: -65, eofDb: 3 },
  });
}
