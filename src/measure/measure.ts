/**
 * Manual measurement tools of an OTDR trace viewer: what a tech does with A/B cursors and the
 * 5-point splice markers. Pure, deterministic functions over a parsed .sor file's samples
 * (sor.data.samplesDb, display dB = 5 log10 of detected power, 0 at the top and negative downward,
 * one value per sample every sor.data.spacingM display metres) and the unit settings stored in the
 * file (pulse width, IOR, backscatter coefficient). No randomness, no I/O; every result carries the
 * worked math in `steps` and anything doubtful in `warnings`.
 *
 * Distances are display metres in the key-event frame (TraceEvent.xM, SorKeyEvent.distanceM):
 * sample i sits at data.offsetM + i x spacingM (see src/sor/frame.ts).
 *
 * Methods and sources (full citations in docs/measurements.md):
 *  - 2-point loss, dB/km, A-B LSA section attenuation: Anritsu MT9083 ACCESS Master Operation
 *    Manual, 20th ed. (2016), ch. 7 "2-Point Loss", "dB/km Loss"; EXFO OTDR User Guide (1068770),
 *    "Getting Section Loss and Attenuation" (LSA, "should not be used if an event such as an echo
 *    appears between the two markers").
 *    https://dl.cdn-anritsu.com/en-au/test-measurement/files/Manuals/Operation-Manual/MT9080/MT9083_opm_e_20_0.pdf
 *    https://documents.exfo.com/Products/UserGuides/User_Guide_OTDR_English_(1068770).pdf
 *  - 5-point / 4-point / 2-point splice loss: Yokogawa AQ7280 OTDR User's Manual IM AQ7280-01EN,
 *    10th ed., sec. 1.4 "Splice Loss" (markers n, N, E, F, f: the LSA lines n-N and F-f, the loss
 *    is their level difference at E). https://cdn.tmi.yokogawa.com/1/6147/files/IMAQ7280-01EN.pdf
 *  - Reflectance R = B + 10 log10(D / 1 ns) + 10 log10(10^(H/5) - 1), B the backscatter coefficient
 *    for a 1 ns pulse (dB), D the pulse width, H the peak height above the backscatter (display dB):
 *    Corning White Paper WP1281, "Explanation of Reflection Features in OTDR Measurement Traces"
 *    (I. Davis, Sept. 2023), eq. (1); the equation did not extract cleanly from the PDF here, so the
 *    formula was checked against its Table 2 (B = -82 dB, D = 100 / 200 / 500 / 1000 ns,
 *    H = 2.06 / 1.27 / 0.60 / 0.32 dB): -60.0 dB in every row.
 *    https://www.corning.com/media/worldwide/coc/documents/Fiber/white-paper/WP1281.pdf
 *    Saturation: VeEX Technical Note D08-00-088 "Measuring OTDR Reflectance and ORL" (Dec. 2020):
 *    a flat-top peak means "the reported value is less than actual reflectance".
 *    https://download1.veexinc.com/RXT-4100/Technical-Notes/10014/Measuring_OTDR_Reflectance_and_ORL_D08-00-088_A00.pdf
 *  - ORL = -10 log10(reflected energy / incident energy) over a section, the incident power taken from
 *    the backscatter level at a reference point (Anritsu MT9083 manual, "ORL (Optical Return Loss)":
 *    incident power from the A cursor or the origin; a saturated section reads "<": the actual ORL is
 *    at most the value. Yokogawa AQ7280 manual, "Section Analysis": the unit "uses the backscatter
 *    level of the reference point to calculate the return loss"). IEC 61300-3-6 describes the OTDR
 *    method (per the VeEX note; the standard itself was not checked from here).
 *
 * Numbers that are this module's own choices (window lengths, gaps, thresholds) are named in
 * MEASURE_DEFAULTS; none of them comes from a standard.
 */
import type { SorFile, SorKeyEvent, TraceEventType } from '../contract.js';
import { BSEngine } from '../engine.js';
import { estimateBackscatterStart, estimateFloor, estimateSaturation, median, paddingAtEnd } from '../trace/levels.js';
import { charge, findSpike, findStep, fitLine, fitLineRobust, fitSlopeSe, fitValue, fitValueSe, medianCost, meter, overBudget, robustCost, spikeCost, stepCost, type Fit } from './lsa.js';
import { fmtDist as fm, fmtDistFine as fmFine } from '../units.js';

/**
 * What the cursor tools read of a parsed .sor file, and nothing more: the samples and their spacing and offset, four
 * unit settings, the wavelength, and the event table's positions and end marks. No text from the file. A whole SorFile
 * is one; the measure worker gets only this (src/tools/measure-job.ts, `samplesOf`), so the compiler holds these
 * functions to it.
 */
export interface MeasureSor {
  data: { samplesDb: Float32Array; spacingM: number; offsetM?: number };
  fixed: Pick<SorFile['fixed'], 'pulseWidthsNs' | 'groupIndex' | 'backscatterCoefDb' | 'actualWavelengthNm'>;
  general: Pick<SorFile['general'], 'wavelengthNm'>;
  events: ReadonlyArray<Pick<SorKeyEvent, 'distanceM' | 'isEnd'>>;
}

// ───────────────────────────── shared types

export interface MeasureStep { step: string; value: number; unit: string; note: string }
export interface Measured { steps: MeasureStep[]; warnings: string[] }

/**
 * This module's own defaults (not from a standard). W = pulse width in display metres,
 * c x T / (2 x IOR); "samples" are sample spacings.
 */
export const MEASURE_DEFAULTS = Object.freeze({
  /** LSA window length: max(4 W, 24 samples, 50 m) (the Backscatter engine cursor tool's default) */
  windowPulses: 4, windowSamples: 24, windowMinM: 50,
  /** least samples in an LSA window (and at least one pulse width) */
  minWindowSamples: 8,
  /** gap between the event (marker E) and the left window: 1 W + 2 samples, so a cursor put on the reflection peak is still clear of its rising edge */
  gapLeftPulses: 1, gapSamples: 2,
  /** gap between E and the right window: 1 W (the pulse) + receiver settling max(1.5 W, 5 m) + 2 samples */
  settlePulses: 1.5, settleMinM: 5,
  /** past that gap, how far the right window may move until the trace has settled on clean backscatter (recovery tails): max(20 W, 100 m) */
  settleSearchPulses: 20, settleSearchMinM: 100,
  /** a neighbouring event closer than 1.5 W + 2 samples to the cursor is the event itself */
  selfPulses: 1.5,
  /** local level: half window max(W, 4 samples) */
  levelHalfPulses: 1, levelHalfSamples: 4,
  /** a window whose median level is within this of the noise floor is in the noise; within lowSnrDb, noisy (display dB) */
  noiseMarginDb: 3, lowSnrDb: 6,
  /** a sample-to-sample noise (robust sigma) above this means the window is noise whatever the floor estimate says (display dB) */
  noiseRmsDb: 1,
  /** flat top: consecutive samples within 0.003 dB of the peak (the .sor storage step is 0.001 dB) */
  flatTopDb: 0.003, flatTopSamples: 3,
  /** a sample within this of the trace's clip level is saturated (display dB) */
  clipMarginDb: 0.005,
  /** a flat top counts as clipped only this far above the backscatter (display dB) */
  satMinHeightDb: 3,
  /** least peak height counted as a reflection (display dB), before the noise test */
  peakMinDb: 0.02,
  /** plausible backscatter coefficient setting (same range as src/trace/analyze.ts) */
  bscMin: -90, bscMax: -70,
  /** step detector: |step| over its standard error, and least size (dB) */
  stepT: 6, stepMinDb: 0.02,
  /** spike detector: robust sigmas, least height (dB), longest run in pulse widths (+ 6 samples) */
  spikeSigma: 6, spikeMinDb: 0.03, spikeMaxPulses: 6,
  /** a section window with fewer samples is refused */
  minSectionSamples: 10,
  /** a slope standard error above this is reported as imprecise (dB/km) */
  slopeSeWarnDbPerKm: 0.05,
  /**
   * settle test: plain backscatter never falls faster than this (dB/km). 1200 nm and up: 1.5, over
   * old singlemode fiber at the water peak, well over 0.2 to 0.4 in the O to L bands, and over
   * multimode at 1300 nm (about 0.5 to 1); below 1200 nm: 5, over the 2.5 to 3.5 of multimode at
   * 850 nm. Recovery and diffusion tails after reflections fall faster (several dB/km on real units).
   */
  maxFiberAttSmDbPerKm: 1.5, maxFiberAttMmDbPerKm: 5,
  /** an attenuation with a standard error above this is not reported for a hand-added event (dB/km) */
  attSeMaxDbPerKm: 0.2,
  /** a loss less certain than this (1 standard error, dB) is not reported */
  maxLossSeDb: 0.5,
  /** the slopes before and after an event may differ by 3 standard errors + this (dB/km) before it is flagged */
  slopeDiffDbPerKm: 0.1,
});
const D = MEASURE_DEFAULTS;

/**
 * Work limits, so that the cost of a cursor request does not depend on how fine the sample spacing is
 * or on how the trace misbehaves. The defaults above are sized in metres and divided by the spacing, so
 * a legal file with 1,048,576 samples at 0.05 mm and a 1 ns pulse made a window of a million samples,
 * refitted at thousands of positions (38 s on the main thread for one cursor); a steep straight fall
 * (over the 1.5 dB/km fiber gate) at 6.6 mm made every position of the search walk run the whole-window
 * test (49 s, and 389 s for the 8 measurements of one request).
 *
 *  - A meter (src/measure/lsa.ts, `meter`) counts work in units of about a nanosecond. Every LSA
 *    primitive and every loop here that scales with a window or a search length charges its cost to it
 *    before it runs. Each measurement has a budget of its own for its tool (`toolBudget`). A search walk
 *    (settleFrom, noiseFrom, convergeRight, convergeLeft) stops, with a warning in the result, when the
 *    cost of its next position no longer fits in what the measurement has left, and a scan of a window it
 *    cannot afford is not started. A walk that has not found settled backscatter by then is reported as
 *    not settled, which is what a walk that runs out of search room reports anyway.
 *  - SIZING. The budgets are sized from the real instruments' files in test/fixtures/sor (ten files, 1,140
 *    measurements at every event and a spread of cursors; test/measure-real-files.test.ts walks them
 *    and fails on any warning, refusal, changed value or a measurement that needs more than a quarter of
 *    its budget). What the worst real measurement needs, in millions of units: level 0, two_point 0.1,
 *    section 17, splice 326, reflectance 326, event 328, orl 338; explicit windows (the page's markers)
 *    2 to 3; the worst is example5-exfo-rtu2ftbx735c (8 cm spacing, 7 events), whose walks never settle.
 *    (A default window of 200 m given by a direct call needs 1,200 M there; HTTP and MCP cannot ask for
 *    it.) Budgets are at least four times the worst: 100 M for level and two_point; 1,400 M for the four
 *    heavy ones (4.1 x the worst, 1.2 x the 200 m window); 1,000 M for a section, whose cost is linear in
 *    its length, so it is sized for the longest the parser accepts (a whole 1,048,576-sample trace costs
 *    about 550 M, and the vendor files are all under 32,000 samples, where it costs 17 M).
 *  - REQUEST CEILING. One request holds at most 8 measurements (`measureMany`), so it can spend at most
 *    8 x 1,400 M = 11,200 M units, about 11 s on the machine this was measured on (a 2024 laptop; the
 *    units are nanoseconds there). That is the worst case, reached only by a file whose searches never
 *    settle on every one of 8 heavy tools; one measurement is at most about 1.4 s. The service spends it in
 *    a measure worker thread (src/tools/measure-pool.ts), one tool per job under a hard timeout per tool
 *    (MEASURE_TIMEOUT_MS in src/config.ts, 7 s, sized from the 1.4 s tool ceiling), not on the main thread;
 *    the meter is per thread, so a worker counts its own. This layer keeps an honest tool under the timeout;
 *    the timeout is the backstop.
 *  - maxWindowSamples: an LSA window (default or given) is at most this many samples (never fewer than
 *    the 8 samples or one pulse width the tests already need). The default window is max(4 W, 24 samples,
 *    50 m), so the cap applies only when that is more than 32,768 samples: spacing finer than 1.5 mm, or
 *    more than 8,192 samples per pulse width. A real OTDR (4 cm or coarser) never gets there. What it
 *    costs: a window shorter than the default by the ratio (default / cap), so the line fit uses a
 *    shorter stretch of fiber (0.8 m at 0.05 mm instead of 50 m) and its standard error grows with the
 *    shorter lever arm; the result carries a warning when a window was cut.
 * `measureWork` is the meter, for tests that assert the counted work rather than the clock.
 */
export type MeasureToolName = 'level' | 'two_point' | 'section' | 'splice' | 'reflectance' | 'orl' | 'event';
const LIGHT = 100_000_000, SECTION = 1_000_000_000, HEAVY = 1_400_000_000;
export const MEASURE_LIMITS = Object.freeze({
  maxWindowSamples: 32768,
  toolBudget: Object.freeze({ level: LIGHT, two_point: LIGHT, section: SECTION, splice: HEAVY, reflectance: HEAVY, orl: HEAVY, event: HEAVY } as Record<MeasureToolName, number>),
  /** the most measurements one request holds (`measureMany`): the request ceiling is this times the largest tool budget */
  requestMeasurements: 8,
});
export const measureWork = meter;

let scopeDepth = 0;
/**
 * Run `fn` under one work budget (`limit` units). Measurements made inside share it; a scope inside a
 * scope joins the outer one (each measurement opens its own scope with its tool's budget unless a caller
 * has opened one). Synchronous code only (the meter is a module-level counter).
 */
export function withWorkBudget<T>(limit: number, fn: () => T): T {
  if (scopeDepth > 0) return fn();
  scopeDepth = 1;
  meter.units = 0; meter.limit = limit; meter.stops = 0;
  try { return fn(); } finally { scopeDepth = 0; meter.limit = Infinity; }
}
const WORK_STOPPED = 'The work limit for this measurement was reached while searching: the search stopped early, so the result may be missing or less certain (a trace that never settles onto clean backscatter, or a very fine sample spacing). Place the windows by hand, or measure a coarser trace.';
const WORK_REFUSED = 'Not measured: the work limit was already reached by the measurements before it in this scope.';
/** Run one measurement under its tool's budget (or the caller's scope) and say so in its warnings when a search was cut short. */
function metered<T extends Measured>(tool: MeasureToolName, fn: () => T): T {
  return withWorkBudget(MEASURE_LIMITS.toolBudget[tool], () => {
    const s0 = meter.stops;
    const r = fn();
    if (meter.stops > s0 && r.warnings.indexOf(WORK_STOPPED) < 0) r.warnings.push(WORK_STOPPED);
    return r;
  });
}

/** Speed of light, m/us (as src/sor/parse.ts). */
const C_M_PER_US = 299.792458;

// ───────────────────────────── per-file context

interface KnownEvent { xM: number; isEnd: boolean }
interface Ctx {
  y: Float32Array; n: number; dx: number; x0: number; xLast: number;
  pulseNs: number; ior: number; lambda: number; W: number; wS: number;
  bscSet: number; bsc: number; bscAssumed: boolean;
  floorDb: number | null; satDb: number | null;
  /** steepest plain backscatter for this wavelength (dB/km) */
  maxAtt: number;
  events: KnownEvent[];
  notes: string[];
}
const CTX = new WeakMap<MeasureSor, Ctx>();

function ctxOf(sor: MeasureSor): Ctx {
  const hit = CTX.get(sor);
  if (hit) return hit;
  const notes: string[] = [];
  const y = sor.data.samplesDb;
  const n = y.length;
  const dx = sor.data.spacingM;
  if (!(n >= 2) || !(dx > 0)) throw new RangeError('measure: the file has no usable trace samples');
  const x0 = sor.data.offsetM ?? 0;
  let ior = sor.fixed.groupIndex;
  if (!(ior >= 1.3 && ior <= 1.7)) { notes.push(`The IOR in the file (${ior}) is not plausible; 1.4682 is used for the pulse width in metres.`); ior = 1.4682; }
  let pulseNs = sor.fixed.pulseWidthsNs[0];
  if (!(pulseNs > 0)) { pulseNs = 100; notes.push('The file does not give the pulse width; 100 ns is assumed, and every window and the reflectance scale with it.'); }
  const lambda = sor.general.wavelengthNm || Math.round(sor.fixed.actualWavelengthNm) || 1550;
  const W = (C_M_PER_US * 1e-3 * pulseNs) / (2 * ior);
  const wS = W / dx;
  const bscSet = sor.fixed.backscatterCoefDb;
  let bsc = bscSet, bscAssumed = false;
  if (!(bscSet >= D.bscMin && bscSet <= D.bscMax)) {
    bsc = BSEngine.atLambda(BSEngine.DEFAULT_BSC, lambda);
    bscAssumed = true;
  }
  // noise floor: the record after the OTDR's end (else its last 20 %), as src/trace/analyze.ts does
  const pad = paddingAtEnd(y);
  const end = sor.events.find((e) => e.isEnd);
  const kEnd = end ? (end.distanceM - x0) / dx : null;
  const from = kEnd !== null && kEnd < n - pad - 64 ? Math.ceil(kEnd + 2 * wS + 10) : Math.floor(0.8 * (n - pad));
  const fl = estimateFloor(y, from, wS, pad, dx);
  const sat = estimateSaturation(y, wS);
  // sanity: a noise floor sits well below the backscatter near the start (a record with a long constant
  // tail, e.g. a display floor or a noiseless simulation, can fool the estimate); else use the tail value
  const bsStart = estimateBackscatterStart(y, wS, Math.max(1, 0.4 * wS));
  let floorDb: number | null = fl.tailIsNoise && Number.isFinite(fl.floorDb) ? fl.floorDb : null;
  if (floorDb !== null && !(floorDb < bsStart - 6)) floorDb = null;
  if (floorDb === null && pad > 0 && y[n - 1] < bsStart - 6) floorDb = y[n - 1];
  const events = sor.events.filter((e) => Number.isFinite(e.distanceM)).map((e) => ({ xM: e.distanceM, isEnd: e.isEnd }));
  const c: Ctx = {
    y, n, dx, x0, xLast: x0 + (n - 1) * dx, pulseNs, ior, lambda, W, wS, bscSet, bsc, bscAssumed,
    floorDb,
    // the clip level: a flat top at the global maximum (wider than 1.5 W: estimateSaturation; or at
    // least flatTopSamples wide and well above the backscatter)
    satDb: sat.clipped ? sat.satLevelDb : sat.plateau >= D.flatTopSamples && sat.satLevelDb - 1 >= bsStart + 6 ? sat.satLevelDb - 1 : null,
    maxAtt: lambda >= 1200 ? D.maxFiberAttSmDbPerKm : D.maxFiberAttMmDbPerKm,
    events, notes,
  };
  CTX.set(sor, c);
  return c;
}

const kOf = (c: Ctx, x: number) => (x - c.x0) / c.dx;
const xOf = (c: Ctx, k: number) => c.x0 + k * c.dx;
const isSatAt = (c: Ctx, k: number) => c.satDb !== null && c.y[k] >= c.satDb - D.clipMarginDb;
const clampK = (c: Ctx, k: number) => Math.max(0, Math.min(c.n - 1, k));

// ───────────────────────────── formatting and the step log

const f1 = (v: number) => v.toFixed(1);
const f2 = (v: number) => v.toFixed(2);
const f3 = (v: number) => v.toFixed(3);
const f4 = (v: number) => v.toFixed(4);

function roundFor(v: number, unit: string): number {
  if (!Number.isFinite(v)) return v;
  const d = unit === 'dB' || unit === 'dB/km' || unit === 'dB/sample' ? 4 : unit === 'm' ? 3 : unit === 'samples' ? 2 : -1;
  if (d >= 0) return Math.round(v * 10 ** d) / 10 ** d;
  return Number(v.toPrecision(6));
}
const rdb = (v: number) => Math.round(v * 1e4) / 1e4;
const rm = (v: number) => Math.round(v * 1e3) / 1e3;
/** standard errors: 3 significant digits (they can be far below 0.0001 dB on a clean trace) */
const rse = (v: number) => (v === 0 ? 0 : Number(v.toPrecision(3)));

class Log {
  steps: MeasureStep[] = [];
  warnings: string[] = [];
  constructor(c?: Ctx) { if (c) for (const w of c.notes) this.warn(w); }
  step(step: string, value: number, unit: string, note = ''): void { this.steps.push({ step, value: /standard error/.test(step) ? rse(value) : roundFor(value, unit), unit, note }); }
  warn(m: string): void { if (this.warnings.indexOf(m) < 0) this.warnings.push(m); }
}

function stepPulse(c: Ctx, log: Log): void {
  log.step('pulse width W', c.W, 'm', `c x T / (2 x IOR) = ${C_M_PER_US} m/us x ${c.pulseNs} ns / (2 x ${c.ior})`);
  log.step('sample spacing', c.dx, 'm', `${f2(c.wS)} samples per pulse width`);
}
function bscNote(c: Ctx, log: Log): string {
  if (!c.bscAssumed) return 'set on the unit (stored in the file)';
  log.warn(`The backscatter coefficient in the file (${f1(c.bscSet)} dB) is outside the usual ${D.bscMin} to ${D.bscMax} dB; ${f1(c.bsc)} dB (typical G.652.D at ${c.lambda} nm, the engine table) is used instead. The result moves 1:1 with it.`);
  return `assumed: the file's ${f1(c.bscSet)} dB is not plausible`;
}

// ───────────────────────────── window tests

/**
 * Robust level and noise of samples a..b: the median level, and sigma = 1.4826 x the median absolute
 * sample-to-sample difference / sqrt(2) (a reflection or a step in the window barely moves either).
 */
function robustLevel(c: Ctx, a: number, b: number): { med: number; sig: number } {
  charge(2 * medianCost(b - a + 1) + 2 * Math.min(4096, Math.max(0, b - a + 1)));
  const med = median(c.y, a, b + 1);
  const st = Math.max(1, Math.ceil((b - a) / 4096));
  const d: number[] = [];
  for (let k = a + st; k <= b; k += st) d.push(Math.abs(c.y[k] - c.y[k - st]));
  return { med, sig: d.length ? (1.4826 * median(d)) / Math.SQRT2 : 0 };
}
/** A window is noise: its median is within noiseMarginDb of the noise floor, or its sample-to-sample spread is noise-like (over noiseRmsDb). */
function inNoise(c: Ctx, f: Fit): boolean {
  const r = robustLevel(c, f.a, f.b);
  if (r.sig > D.noiseRmsDb) return true;
  return c.floorDb !== null && r.med < c.floorDb + D.noiseMarginDb;
}

/**
 * Has the trace settled onto clean backscatter at sample j? The first quarter of a short test window
 * (3 W, at least 16 samples) must sit on the LSA line of the rest of it (a recovery tail or the end of
 * a transition sits above it; a gainer's rise below), within 3 standard errors + 0.002 dB; no clipped
 * sample; the rest falls like fiber (see slopeIsFiber).
 */
function settledAt(c: Ctx, j: number, len: number): boolean {
  const q = Math.max(3, Math.floor(len / 4));
  const rest = fitLine(c.y, j + q, j + len - 1);
  if (!rest || rest.n < 6) return true;
  charge(3 * len);
  for (let i = j; i < j + len; i++) if (isSatAt(c, i)) return false;
  // the rest must itself be a straight line in noise: its residual rms within 6 x the sample-to-sample
  // noise (6 allows neighbour correlation up to about 0.97; a falling edge or a tail gives far more)
  const sig = robustLevel(c, j + q, j + len - 1).sig;
  if (rest.rms > 6 * sig + 0.002) return false;
  let s = 0;
  for (let i = j; i < j + q; i++) s += c.y[i] - fitValue(rest, i);
  const d1 = s / q;
  const se1 = Math.sqrt((rest.rms * rest.infl) ** 2 / q + fitValueSe(rest, j + (q - 1) / 2) ** 2);
  if (Math.abs(d1) > 3 * se1 + 0.002) return false;
  return slopeIsFiber(c, rest);
}
/** The line falls like fiber backscatter: -1 to maxFiberAtt(Sm|Mm)DbPerKm dB/km, within 3 standard errors. */
function slopeIsFiber(c: Ctx, f: Fit): boolean {
  const att = (-f.slope / c.dx) * 1000, attSe = (fitSlopeSe(f) / c.dx) * 1000;
  return att <= c.maxAtt + 3 * attSe && att >= -1 - 3 * attSe;
}

/**
 * First sample >= j0 where the trace has settled (see settledAt), looking up to the search limit and
 * within the room up to kRoomEnd. With LwS given, the whole window [j, j + LwS) must also fall like
 * fiber (a slow receiver or diffusion tail passes the short test but not this), unless it holds a
 * detectable event (a spike or step: the caller cuts the window before it).
 */
function settleFrom(c: Ctx, j0: number, kRoomEnd: number, LwS = 0, searchM?: number): { j: number; settled: boolean; moved: number } {
  const lenT = Math.max(16, Math.ceil(3 * c.wS));
  const searchS = searchLenS(c, searchM);
  const step = Math.max(1, Math.round(c.wS / 4));
  const minWin = minWinS(c);
  for (let j = j0; j <= j0 + searchS; j += step) {
    const len = Math.min(lenT, kRoomEnd - j + 1);
    if (len < minWin) break;
    if (walkOver(settlePositionCost(c, len, LwS))) break;
    if (!settledAt(c, j, len)) continue;
    if (LwS > 0) {
      const e = Math.min(kRoomEnd, j + LwS - 1);
      const f = fitLine(c.y, j, e);
      if (f && f.n >= minWin && (!slopeIsFiber(c, f) || f.rms > 6 * robustLevel(c, f.a, f.b).sig + 0.002)) {
        // steep over the whole window (or far from a straight line): a tail, unless an event further in makes it so (the caller
        // cuts the window before it, or measures past it): a reflection that starts after the first
        // quarter, or a step between two lines that both fall like fiber. (A tail seen through a
        // straight line looks like a spike at the window start: that one does not count.)
        const fd = scanWindow(c, f.a, f.b, f);
        const q = Math.max(3, Math.floor((f.b - f.a + 1) / 4));
        let isEvent = !!fd.spike && fd.spike.start > j + q;
        if (!isEvent && fd.step) {
          const ks = Math.floor(fd.step.k);
          const fl = fitLine(c.y, f.a, ks), fr = fitLine(c.y, ks + 1, f.b);
          isEvent = !!fl && !!fr && fl.n >= 6 && fr.n >= 6 && slopeIsFiber(c, fl) && slopeIsFiber(c, fr);
        }
        if (!isEvent) continue;
      }
    }
    return { j, settled: true, moved: j - j0 };
  }
  return { j: j0, settled: false, moved: 0 };
}
/** First window (LwS samples, half-window steps) in the noise at or after j0, before kLimit; -1 if none. */
function noiseFrom(c: Ctx, j0: number, kLimit: number, LwS: number): number {
  const L = Math.max(minWinS(c), LwS);
  for (let j = Math.max(0, j0); j + L - 1 <= Math.min(kLimit, c.n - 1); j += Math.max(1, L >> 1)) {
    if (walkOver(4 * L + 2 * medianCost(L))) break;
    const f = fitLine(c.y, j, j + L - 1);
    if (f && inNoise(c, f)) return j;
  }
  return -1;
}

function minWinS(c: Ctx): number { return Math.max(D.minWindowSamples, Math.ceil(c.wS)); }
/** An LSA window length in samples, capped at MEASURE_LIMITS.maxWindowSamples (but never below the least window). */
function capWindowS(c: Ctx, LwS: number): number { return Math.min(LwS, Math.max(minWinS(c), MEASURE_LIMITS.maxWindowSamples)); }
/** The default LSA window in samples before the cap: max(4 W, 24 samples, 50 m) / spacing, at least the least window. */
function defaultWindowS(c: Ctx): number { return Math.max(minWinS(c), Math.round(Math.max(D.windowPulses * c.W, D.windowSamples * c.dx, D.windowMinM) / c.dx)); }
/** Search length (samples) of the settle and converge walks: max(20 W, 100 m) / spacing. */
function searchLenS(c: Ctx, searchM?: number): number { return Math.ceil((searchM ?? Math.max(D.settleSearchPulses * c.W, D.settleSearchMinM)) / c.dx); }
/** Does the next position of a search walk (cost `next`) no longer fit in the budget? Counts the stop, so the result says so. */
function walkOver(next: number): boolean {
  if (meter.units + next > meter.limit) { meter.stops++; return true; }
  return false;
}
/** The most one position of the settle walk can cost (the short test, then the whole-window test with its scan). */
function settlePositionCost(c: Ctx, len: number, LwS: number): number {
  const short = 10 * len + 2 * medianCost(len);
  if (LwS <= 0) return short;
  return short + 12 * LwS + 2 * medianCost(LwS) + spikeCost(LwS, spikeBlock(c)) + robustCost(LwS) + stepCost(LwS);
}
/** block for the spike detector's local noise: 8 pulse widths (a spike, at most about 3 W, stays under half a block), at least 32 samples */
function spikeBlock(c: Ctx): number { return Math.max(32, Math.ceil(8 * c.wS)); }

/**
 * Move the right window start j until the line's value at the event (sample kE) no longer depends on
 * where the window starts: the window at j and the one half a window later must agree at kE within
 * 2 x their combined standard error + 0.0005 dB (a tail is a bias, so the test leans to moving on; a
 * false alarm only moves the window a little further). A recovery tail that the local settle test
 * cannot see still tilts a line extrapolated back over tens of metres; this catches it.
 */
function convergeRight(c: Ctx, j0: number, roomEnd: number, LwS: number, kE: number): { j: number; moved: number; converged: boolean } {
  const searchS = searchLenS(c);
  const step = Math.max(1, Math.round(c.wS / 4));
  const half = Math.max(4, Math.floor(LwS / 2));
  const minWin = minWinS(c);
  for (let j = j0; j <= j0 + searchS; j += step) {
    const e1 = Math.min(roomEnd, j + LwS - 1), j2 = j + half, e2 = Math.min(roomEnd, j2 + LwS - 1);
    if (e1 - j + 1 < minWin) break;
    if (e2 - j2 + 1 < minWin) return { j, moved: j - j0, converged: true }; // no room to compare: accept
    if (walkOver(2 * robustCost(LwS))) break;
    // (trimmed fits: a reflection near the far end of either window must not drag the start past it)
    const fa = fitLineRobust(c.y, j, e1)!, fb = fitLineRobust(c.y, j2, e2)!;
    const d = fitValue(fa, kE) - fitValue(fb, kE);
    if (Math.abs(d) <= 2 * Math.hypot(fitValueSe(fa, kE), fitValueSe(fb, kE)) + 0.0005) return { j, moved: j - j0, converged: true };
  }
  return { j: j0, moved: 0, converged: false };
}
/** The same for a left window limited by the previous event: move its start s right (shorter window) until its value at kE is stable. */
function convergeLeft(c: Ctx, s0: number, e: number, kE: number): number {
  const step = Math.max(1, Math.round(c.wS / 4));
  const minWin = minWinS(c);
  for (let s = s0; e - s + 1 >= 2 * minWin; s += step) {
    const half = Math.floor((e - s + 1) / 2);
    if (walkOver(2 * robustCost(e - s + 1))) break;
    const fa = fitLineRobust(c.y, s, e)!, fb = fitLineRobust(c.y, s + half, e)!;
    const d = fitValue(fa, kE) - fitValue(fb, kE);
    if (Math.abs(d) <= 3 * Math.hypot(fitValueSe(fa, kE), fitValueSe(fb, kE)) + 0.001) return s;
  }
  return s0;
}

interface Found { spike: ReturnType<typeof findSpike>; step: ReturnType<typeof findStep> }
/** Reflective spike or step (another event) inside a..b, by the thresholds in MEASURE_DEFAULTS. */
function scanWindow(c: Ctx, a: number, b: number, f: Fit): Found {
  // (a scan that the request can no longer afford is not started: no spike or step is reported, and the result says the work limit was reached)
  const len = Math.max(0, b - a + 1);
  if (meter.units + robustCost(len) + spikeCost(len, spikeBlock(c)) + stepCost(len) > meter.limit) { meter.stops++; return { spike: null, step: null }; }
  // spikes are looked for over a line the event itself does not tilt (one trimming pass)
  const fr = fitLineRobust(c.y, a, b) ?? f;
  const spike = findSpike(c.y, a, b, fr, D.spikeSigma, D.spikeMinDb, Math.ceil(D.spikeMaxPulses * c.wS) + 6, (k) => isSatAt(c, k), spikeBlock(c));
  let step = findStep(c.y, a, b, Math.max(6, Math.ceil(1.5 * c.wS)));
  if (step && !(Math.abs(step.t) > D.stepT && Math.abs(step.stepDb) > D.stepMinDb)) step = null;
  return { spike, step };
}

// ───────────────────────────── levels

export interface LevelOptions { /** half width of the LSA window (m); default max(W, 4 samples) */ halfWindowM?: number }
export interface LevelResult extends Measured {
  xM: number;
  /** fractional sample index of the cursor (null off the trace) */
  sampleIndex: number | null;
  /** trace level at the cursor, linear interpolation between the two neighbouring samples (display dB) */
  levelDb: number | null;
  /** level at the cursor of an LSA line over a small window around it (robust to noise) */
  lsaLevelDb: number | null;
  lsaSeDb: number | null;
  lsaWindow: { fromM: number; toM: number; n: number; slopeDbPerKm: number; rmsDb: number } | null;
  inNoise: boolean;
}

interface LevelCore { k: number | null; level: number | null; lsa: number | null; se: number | null; fit: Fit | null; noise: boolean }

function levelCore(c: Ctx, x: number, halfM: number | undefined, log: Log, label: string): LevelCore {
  if (overBudget()) { log.warn(WORK_REFUSED); return { k: null, level: null, lsa: null, se: null, fit: null, noise: false }; }
  const k = kOf(c, x);
  if (!Number.isFinite(k) || k < -1e-6 || k > c.n - 1 + 1e-6) {
    log.warn(`${label} at ${fm(x)} is off the trace (the data run from ${fm(c.x0)} to ${fm(c.xLast)}).`);
    return { k: null, level: null, lsa: null, se: null, fit: null, noise: false };
  }
  const kk = clampK(c, k);
  const i = Math.min(c.n - 2, Math.floor(kk)), fr = kk - i;
  const level = c.y[i] + fr * (c.y[i + 1] - c.y[i]);
  log.step(`${label}: sample index`, kk, 'samples', `(${fmFine(x)} - ${fmFine(c.x0)}) / ${fmFine(c.dx)}`);
  log.step(`${label}: interpolated level`, level, 'dB', `y[${i}] = ${f4(c.y[i])} and y[${i + 1}] = ${f4(c.y[i + 1])}, fraction ${f3(fr)}`);
  const h = halfM !== undefined && halfM > 0 ? halfM : Math.max(D.levelHalfPulses * c.W, D.levelHalfSamples * c.dx);
  const a = Math.ceil(kk - h / c.dx), b = Math.floor(kk + h / c.dx);
  if (a < 0 || b > c.n - 1) log.warn(`${label}: the LSA window (+/- ${fm(h)}) is cut by the end of the data.`);
  const f = fitLine(c.y, a, b);
  if (!f || f.n < 3) return { k: kk, level, lsa: null, se: null, fit: null, noise: false };
  const lsa = fitValue(f, kk), se = fitValueSe(f, kk);
  log.step(`${label}: LSA level`, lsa, 'dB', `line over ${f.n} samples, ${fm(xOf(c, f.a))} to ${fm(xOf(c, f.b))}, slope ${f3((-f.slope / c.dx) * 1000)} dB/km`);
  log.step(`${label}: LSA standard error`, se, 'dB', `rms ${f4(f.rms)} dB x ${f2(f.infl)} (correlation) x sqrt(1/N + (k - kc)^2 / Sxx)`);
  const noise = inNoise(c, f);
  if (noise) log.warn(`${label} at ${fm(x)} is in the noise${c.floorDb !== null ? ` (noise floor ${f1(c.floorDb)} dB)` : ''}: its level is biased and says little.`);
  const sp = findSpike(c.y, f.a, f.b, fitLineRobust(c.y, f.a, f.b) ?? f, D.spikeSigma, D.spikeMinDb, Math.ceil(D.spikeMaxPulses * c.wS) + 6, (q) => isSatAt(c, q), spikeBlock(c));
  if (sp && !noise) log.warn(`${label}: a reflection (${f2(sp.heightDb)} dB at ${fm(xOf(c, sp.k))}) is inside the LSA window; use the interpolated level there.`);
  return { k: kk, level, lsa, se, fit: f, noise };
}

/** Trace level at a distance: interpolated, and from a local LSA line (robust to noise). */
export function levelAt(sor: MeasureSor, xM: number, opts: LevelOptions = {}): LevelResult {
  return metered('level', () => levelAtCore(sor, xM, opts));
}
function levelAtCore(sor: MeasureSor, xM: number, opts: LevelOptions): LevelResult {
  const c = ctxOf(sor), log = new Log(c);
  const L = levelCore(c, xM, opts.halfWindowM, log, 'cursor');
  return {
    xM, sampleIndex: L.k === null ? null : Math.round(L.k * 100) / 100,
    levelDb: L.level === null ? null : rdb(L.level), lsaLevelDb: L.lsa === null ? null : rdb(L.lsa), lsaSeDb: L.se === null ? null : rse(L.se),
    lsaWindow: L.fit ? { fromM: rm(xOf(c, L.fit.a)), toM: rm(xOf(c, L.fit.b)), n: L.fit.n, slopeDbPerKm: rdb((-L.fit.slope / c.dx) * 1000), rmsDb: rdb(L.fit.rms) } : null,
    inNoise: L.noise, steps: log.steps, warnings: log.warnings,
  };
}

// ───────────────────────────── two-point loss

export interface TwoPointResult extends Measured {
  aM: number; bM: number;
  distanceM: number;
  levelADb: number | null; levelBDb: number | null;
  /** level(A) - level(B) from the interpolated samples (what an OTDR's 2-point loss shows); includes every event between the cursors */
  lossDb: number | null;
  /** the same from the local LSA levels (less noise) */
  lossLsaDb: number | null;
  lossSeDb: number | null;
  /** lossDb over the distance (Anritsu "dB/km loss") */
  dbPerKm: number | null;
  /** events in the file's table strictly between the cursors */
  eventsBetween: number;
}

/** Loss between two cursors and the distance between them. */
export function twoPointLoss(sor: MeasureSor, aM: number, bM: number, opts: LevelOptions = {}): TwoPointResult {
  return metered('two_point', () => twoPointCore(sor, aM, bM, opts));
}
function twoPointCore(sor: MeasureSor, aM: number, bM: number, opts: LevelOptions): TwoPointResult {
  const c = ctxOf(sor), log = new Log(c);
  let a = aM, b = bM;
  if (a > b) { [a, b] = [b, a]; log.warn(`Cursor A (${fm(aM)}) was after cursor B (${fm(bM)}); measured from ${fm(a)} to ${fm(b)}.`); }
  const A = levelCore(c, a, opts.halfWindowM, log, 'A');
  const B = levelCore(c, b, opts.halfWindowM, log, 'B');
  const dist = b - a;
  log.step('distance B - A', dist, 'm', `${fmFine(b)} - ${fmFine(a)}`);
  const loss = A.level !== null && B.level !== null ? A.level - B.level : null;
  const lossLsa = A.lsa !== null && B.lsa !== null ? A.lsa - B.lsa : null;
  const se = A.se !== null && B.se !== null ? Math.sqrt(A.se ** 2 + B.se ** 2) : null;
  if (loss !== null) log.step('2-point loss = level(A) - level(B)', loss, 'dB', `${f4(A.level!)} - (${f4(B.level!)})`);
  if (lossLsa !== null) log.step('2-point loss from the LSA levels', lossLsa, 'dB', `${f4(A.lsa!)} - (${f4(B.lsa!)}), standard error ${f4(se!)} dB`);
  const dbPerKm = loss !== null && dist > 0 ? loss / (dist / 1000) : null;
  if (dbPerKm !== null) log.step('loss per km', dbPerKm, 'dB/km', `${f4(loss!)} dB / ${f4(dist / 1000)} km`);
  const between = c.events.filter((e) => e.xM > a && e.xM < b).length;
  if (between) log.warn(`${between} event(s) from the file's table lie between the cursors; the 2-point loss includes them (use the section attenuation or splice loss to separate them).`);
  if (A.noise || B.noise) log.warn('A cursor is in the noise: the loss between the cursors is not meaningful.');
  return {
    aM: a, bM: b, distanceM: rm(dist), levelADb: A.level === null ? null : rdb(A.level), levelBDb: B.level === null ? null : rdb(B.level),
    lossDb: loss === null ? null : rdb(loss), lossLsaDb: lossLsa === null ? null : rdb(lossLsa), lossSeDb: se === null ? null : rse(se),
    dbPerKm: dbPerKm === null ? null : rdb(dbPerKm), eventsBetween: between, steps: log.steps, warnings: log.warnings,
  };
}

// ───────────────────────────── section attenuation (A-B LSA)

export interface SectionOptions { /** compute even when a reflective spike is inside the window (default: refuse) */ allowEvents?: boolean }
export interface SectionResult extends Measured {
  fromM: number; toM: number;
  lengthM: number;
  n: number;
  /** attenuation from the LSA slope, dB/km (positive = the trace falls away from the OTDR) */
  attenuationDbPerKm: number | null;
  /** attenuation x length (EXFO "A-B LSA loss") */
  lossDb: number | null;
  seDbPerKm: number | null;
  rmsDb: number | null;
  levelFromDb: number | null; levelToDb: number | null;
  /** why no value was computed */
  refused: string | null;
  spike: { xM: number; heightDb: number } | null;
  step: { xM: number; stepDb: number; t: number } | null;
}

function sectionCore(c: Ctx, fromM: number, toM: number, allowEvents: boolean, log: Log, label = 'section'): SectionResult {
  let from = fromM, to = toM;
  if (from > to) { [from, to] = [to, from]; log.warn(`The ${label} was given end first; measured from ${fm(from)} to ${fm(to)}.`); }
  const out: SectionResult = { fromM: rm(from), toM: rm(to), lengthM: rm(to - from), n: 0, attenuationDbPerKm: null, lossDb: null, seDbPerKm: null, rmsDb: null, levelFromDb: null, levelToDb: null, refused: null, spike: null, step: null, steps: log.steps, warnings: log.warnings };
  if (overBudget()) { out.refused = WORK_REFUSED; log.warn(WORK_REFUSED); return out; }
  const kA = Math.max(0, Math.ceil(kOf(c, from) - 1e-9)), kB = Math.min(c.n - 1, Math.floor(kOf(c, to) + 1e-9));
  const sectionCost = kB - kA >= D.minSectionSamples ? 16 * (kB - kA + 1) + 2 * medianCost(kB - kA + 1) + spikeCost(kB - kA + 1, spikeBlock(c)) + stepCost(kB - kA + 1) : 0;
  if (meter.units + sectionCost > meter.limit) { meter.stops++; out.refused = WORK_REFUSED; log.warn(WORK_REFUSED); return out; }
  if (from < c.x0 - 1e-6 || to > c.xLast + 1e-6) log.warn(`The ${label} (${fm(from)} to ${fm(to)}) runs off the trace (${fm(c.x0)} to ${fm(c.xLast)}); only the samples on it are used.`);
  const a = Math.max(0, Math.ceil(kOf(c, from) - 1e-9)), b = Math.min(c.n - 1, Math.floor(kOf(c, to) + 1e-9));
  const N = b - a + 1;
  out.n = Math.max(0, N);
  log.step(`${label}: samples`, Math.max(0, N), 'samples', N > 0 ? `${a} to ${b} (${fm(xOf(c, a))} to ${fm(xOf(c, b))})` : 'none on the trace');
  if (N < D.minSectionSamples) {
    out.refused = `Too short: ${Math.max(0, N)} sample(s) in the window; an LSA slope needs at least ${D.minSectionSamples}.`;
    log.warn(out.refused);
    return out;
  }
  const f = fitLine(c.y, a, b)!;
  const att = (-f.slope / c.dx) * 1000, se = (fitSlopeSe(f) / c.dx) * 1000;
  log.step(`${label}: mean level`, f.mean, 'dB', `at ${fm(xOf(c, f.kc))}, the centre of the samples`);
  log.step(`${label}: Sxx`, f.sxx, 'samples^2', 'sum of (k - kc)^2 = N (N^2 - 1) / 12');
  log.step(`${label}: LSA slope`, f.slope, 'dB/sample', 'sum((k - kc)(y - mean)) / Sxx');
  log.step(`${label}: attenuation`, att, 'dB/km', `-slope / ${c.dx.toPrecision(6)} m x 1000`);
  log.step(`${label}: residual rms`, f.rms, 'dB', `sqrt(SSE / (N - 2)); lag-1 correlation ${f2(f.rho)}`);
  log.step(`${label}: standard error of the attenuation`, se, 'dB/km', `rms x ${f2(f.infl)} / sqrt(Sxx) / spacing x 1000`);
  if (inNoise(c, f)) {
    out.refused = `The ${label} is in the noise${c.floorDb !== null ? ` (mean ${f1(f.mean)} dB, noise floor ${f1(c.floorDb)} dB)` : ` (residual rms ${f2(f.rms)} dB)`}: no attenuation can be read from it.`;
    log.warn(out.refused);
    return out;
  }
  const found = scanWindow(c, a, b, f);
  if (found.spike) {
    out.spike = { xM: rm(xOf(c, found.spike.k)), heightDb: rdb(found.spike.heightDb) };
    const msg = `A reflective spike (${f2(found.spike.heightDb)} dB over the line at ${fm(xOf(c, found.spike.k))}) is inside the ${label}: an LSA line through a reflection is not an attenuation (EXFO: no event between the markers).`;
    if (!allowEvents) { out.refused = msg; log.warn(msg + ' Move the cursors off it, or pass allowEvents to compute anyway.'); return out; }
    log.warn(msg + ' Computed anyway (allowEvents).');
  }
  if (found.step) {
    out.step = { xM: rm(xOf(c, found.step.k)), stepDb: rdb(found.step.stepDb), t: Math.round(found.step.t * 10) / 10 };
    log.warn(`The trace steps ${f3(found.step.stepDb)} dB (${f1(found.step.t)} standard errors) near ${fm(xOf(c, found.step.k))} inside the ${label}: probably a splice or bend; the slope mixes it in (${f3((found.step.stepDb / Math.max(1e-9, to - from)) * 1000)} dB/km over this length).`);
  }
  const lvA = fitValue(f, kOf(c, from)), lvB = fitValue(f, kOf(c, to));
  const loss = att * (to - from) / 1000;
  log.step(`${label}: LSA loss = attenuation x length`, loss, 'dB', `${f4(att)} dB/km x ${f4((to - from) / 1000)} km`);
  if (c.floorDb !== null && Math.min(lvA, lvB) < c.floorDb + D.lowSnrDb) log.warn(`The far end of the ${label} is within ${D.lowSnrDb} dB of the noise floor: the dB average there is biased low and the slope reads high.`);
  if (se > D.slopeSeWarnDbPerKm) log.warn(`The attenuation is imprecise (+/- ${f3(se)} dB/km, 1 standard error): the window is short or noisy.`);
  Object.assign(out, { attenuationDbPerKm: rdb(att), lossDb: rdb(loss), seDbPerKm: rse(se), rmsDb: rdb(f.rms), levelFromDb: rdb(lvA), levelToDb: rdb(lvB) });
  return out;
}

/** Least-squares (LSA) attenuation over the samples in [fromM, toM]. Refuses windows that are too short, in the noise, or hold a reflective spike. */
export function sectionAttenuation(sor: MeasureSor, fromM: number, toM: number, opts: SectionOptions = {}): SectionResult {
  return metered('section', () => {
    const c = ctxOf(sor), log = new Log(c);
    return sectionCore(c, fromM, toM, !!opts.allowEvents, log);
  });
}

// ───────────────────────────── the window plan around an event (splice loss, reflectance, manual events)

export interface SpliceWindows {
  /** explicit left window [n, N] (display m); overrides the default */
  left?: [number, number];
  /** explicit right window [F, f] (display m); overrides the default */
  right?: [number, number];
  /** default windows: length (m), gaps between the event and each window (m) */
  lengthM?: number; gapLeftM?: number; gapRightM?: number;
  /** positions (display m) of known events the default windows must stay clear of; default: the file's key events */
  neighbors?: number[];
}

interface Peak {
  k: number; start: number; end: number;
  /** height over the baseline line (display dB) */
  heightDb: number; baseDb: number;
  heightAfterDb: number | null;
  saturated: boolean; flatRun: number;
  /** noise threshold the height had to beat */
  thrDb: number;
  /** standard error of the height */
  seDb: number;
  accepted: boolean;
}
interface Plan {
  k: number;
  left: Fit | null; right: Fit | null;
  /** the reflectance baseline is the right window (no backscatter before the event) */
  leftFromBack: boolean;
  peak: Peak | null;
  /** best candidate even when it did not pass (for the steps) */
  peakCand: Peak | null;
  flags: string[];
  reason: string | null;
  endOfFiber: boolean;
  prevM: number | null; nextM: number | null;
  /** first sample of clean backscatter after the previous event (or the front) */
  prevClearK: number | null;
  /** the OTDR's own end-of-fiber marker at the cursor (display m) */
  endMarkM: number | null;
}

function addFlag(p: { flags: string[] }, f: string): void { if (p.flags.indexOf(f) < 0) p.flags.push(f); }

/**
 * Where the LSA windows go around an event at x, and whether there is a reflection there. Shared by
 * spliceLoss, reflectance and measureEventAt so the three agree.
 *
 *  left window [n, N]: ends gapLeft before E, is at most `length` long, and starts where the trace has
 *    settled after the previous event (or the front); a reflection at E moves N to 1.5 W before the
 *    peak's start (the rising edge); an unlisted event inside it cuts it.
 *  right window [F, f]: starts gapRight after E, then moves right until the trace has settled on clean
 *    backscatter (a saturated reflection's recovery tail), and ends W + 2 samples before the next event;
 *    an unlisted event inside it cuts it.
 *  neighbours too close for a window: the window goes past them and the loss includes them (flagged).
 */
function plan(c: Ctx, x: number, win: SpliceWindows, log: Log): Plan {
  const { dx, W, n, y } = c;
  const k = kOf(c, x);
  const P: Plan = { k, left: null, right: null, leftFromBack: false, peak: null, peakCand: null, flags: [], reason: null, endOfFiber: false, prevM: null, nextM: null, prevClearK: null, endMarkM: null };
  log.step('event position E (cursor)', x, 'm', Number.isFinite(k) ? `sample ${f2(k)}` : 'not a number');
  if (!Number.isFinite(k) || k < 0 || k > n - 1) {
    P.reason = `The cursor at ${fm(x)} is off the trace (the data run from ${fm(c.x0)} to ${fm(c.xLast)}).`;
    return P;
  }
  if (overBudget()) { P.reason = WORK_REFUSED; addFlag(P, 'work-limit'); return P; }
  stepPulse(c, log);
  const Lw = win.lengthM !== undefined && win.lengthM > 0 ? win.lengthM : Math.max(D.windowPulses * W, D.windowSamples * dx, D.windowMinM);
  const gapL = win.gapLeftM !== undefined && win.gapLeftM >= 0 ? win.gapLeftM : D.gapLeftPulses * W + D.gapSamples * dx;
  const gapR = win.gapRightM !== undefined && win.gapRightM >= 0 ? win.gapRightM : W + Math.max(D.settlePulses * W, D.settleMinM) + D.gapSamples * dx;
  const minWin = minWinS(c);
  const LwS0 = Math.max(minWin, Math.round(Lw / dx));
  const LwS = capWindowS(c, LwS0);
  if (LwS < LwS0) log.warn(`The LSA window ${win.lengthM ? 'asked for' : 'by default'} (${fm(LwS0 * dx)}) is more than ${MEASURE_LIMITS.maxWindowSamples} samples at this sample spacing; it is limited to ${fm(LwS * dx)} to bound the work, so the lines are fitted over a shorter stretch of fiber and the loss is a little less certain.`);
  log.step('LSA window length', LwS * dx, 'm', win.lengthM ? 'given' : `default max(${D.windowPulses} W, ${D.windowSamples} samples, ${fm(D.windowMinM)})`);
  log.step('gap E to the left window', gapL, 'm', win.gapLeftM !== undefined ? 'given' : 'W + 2 samples: clear of the rising edge even with the cursor on the peak');
  log.step('gap E to the right window (least)', gapR, 'm', win.gapRightM !== undefined ? 'given' : `W + max(${D.settlePulses} W, ${fm(D.settleMinM)}) + 2 samples: the pulse plus receiver settling`);

  // neighbours: the file's events (or the caller's), and the start of the trace (the front panel)
  const selfTol = D.selfPulses * W + D.gapSamples * dx;
  const xs = (win.neighbors ?? c.events.map((e) => e.xM)).filter((v) => Number.isFinite(v)).sort((p, q) => p - q);
  const prevOf = (xe: number) => { const b = xs.filter((v) => v < xe - selfTol && v >= c.x0 - selfTol); return b.length ? Math.max(b[b.length - 1], c.x0) : c.x0; };
  const nextOf = (xe: number) => { const a = xs.filter((v) => v > xe + selfTol); return a.length ? a[0] : null; };
  const prevM = prevOf(x), nextM = nextOf(x);
  P.prevM = prevM; P.nextM = nextM;
  log.step('previous event (or start of the trace)', prevM, 'm', prevM > c.x0 ? (win.neighbors ? 'from the given neighbours' : "from the file's event table") : 'start of the trace (front panel)');
  if (nextM !== null) log.step('next event', nextM, 'm', win.neighbors ? 'from the given neighbours' : "from the file's event table");
  const edgeGapS = Math.ceil((W + D.gapSamples * dx) / dx);
  const stepGapS = Math.ceil((1.5 * W + D.gapSamples * dx) / dx);
  /** first sample of clean backscatter after an event at xe (its right gap, then the settle walk), not past kLimit */
  const clearAfter = (xe: number, kLimit: number) => {
    const j0 = Math.max(0, Math.ceil(kOf(c, xe + gapR)));
    const s = settleFrom(c, j0, kLimit, LwS);
    if (!s.settled && kLimit - j0 + 1 >= minWin && xe > c.x0 + selfTol) addFlag(P, 'left-window-not-settled');
    return s.j;
  };
  // the OTDR's own end-of-fiber marker at the cursor
  const endMark = c.events.find((e) => e.isEnd && Math.abs(e.xM - x) <= selfTol) ?? null;
  P.endMarkM = endMark ? endMark.xM : null;
  const searchM = Math.max(D.settleSearchPulses * W, D.settleSearchMinM);
  const where = (fd: Found) => xOf(c, fd.spike ? fd.spike.k : fd.step!.k);
  const what = (fd: Found) => (fd.spike ? `a reflection (${f2(fd.spike.heightDb)} dB)` : `a step (${f3(fd.step!.stepDb)} dB)`);

  // ── left window [n, N]
  let sL: number, eL: number;
  if (win.left) {
    const [p, q] = win.left[0] <= win.left[1] ? win.left : [win.left[1], win.left[0]];
    sL = Math.max(0, Math.ceil(kOf(c, p))); eL = Math.min(n - 1, Math.floor(kOf(c, q)));
    addFlag(P, 'windows-given');
    if (p < c.x0 || q > c.xLast) log.warn(`The left window (${fm(p)} to ${fm(q)}) runs off the trace; only the samples on it are used.`);
    if (q > x) log.warn('The left window ends after the event position E: it holds part of the event.');
  } else {
    eL = Math.floor(kOf(c, x - gapL));
    P.prevClearK = clearAfter(prevM, eL);
    sL = Math.max(eL - LwS + 1, P.prevClearK);
    if (eL - sL + 1 < minWin) {
      if (prevM <= c.x0 + selfTol) {
        P.reason = `No clean backscatter before the cursor: it is within ${fm(xOf(c, P.prevClearK) - c.x0)} of the start of the trace (the front dead zone). Use a launch cable, or measure from the other end.`;
      } else {
        // the previous event is too close to fit a window between: measure the two as one event
        addFlag(P, 'combined-with-previous');
        log.warn(`The event at ${fm(prevM)} is too close before this one for a clean window between them (${fm(x - prevM)} apart); the left window is before it, so the loss includes both.`);
        eL = Math.floor(kOf(c, prevM - gapL));
        P.prevClearK = clearAfter(prevOf(prevM), eL);
        sL = Math.max(eL - LwS + 1, P.prevClearK);
        if (eL - sL + 1 < minWin) P.reason = 'No room for a left window before the events at the cursor.';
      }
    } else if (sL > eL - LwS + 1) addFlag(P, 'windows-shrunk');
    // a window that starts where the previous event has just settled: make sure no tail of it tilts the line
    if (!P.reason && sL > eL - LwS + 1) {
      const s2 = convergeLeft(c, sL, eL, k);
      if (s2 > sL) { log.step('left window start n moved until its line at E is stable', (s2 - sL) * dx, 'm', 'clear of the previous event\'s tail'); sL = s2; }
    }
  }
  if (!P.reason && eL - sL + 1 < 2) P.reason = 'The left window has no samples on the trace.';
  if (!P.reason) {
    P.left = fitLine(y, sL, eL);
    const fd = P.left ? scanWindow(c, P.left.a, P.left.b, P.left) : null;
    if (P.left && fd && (fd.spike || fd.step)) {
      if (win.left) {
        addFlag(P, 'possible-event-in-window');
        log.warn(`The given left window holds ${what(fd)} near ${fm(where(fd))}.`);
      } else {
        // in the far half: an unlisted event before this one (start after it); in the near half: the
        // event at the cursor started before the cursor (end before it)
        const kk = fd.spike ? fd.spike.k : fd.step!.k;
        let s2 = sL, e2 = eL;
        if (kk < (sL + eL) / 2) s2 = fd.spike ? fd.spike.end + Math.ceil(gapR / dx) : Math.ceil(fd.step!.k + gapR / dx);
        else e2 = fd.spike ? fd.spike.start - stepGapS : Math.floor(fd.step!.k - stepGapS);
        if (e2 - s2 + 1 >= minWin) {
          P.left = fitLine(y, s2, e2); addFlag(P, 'windows-shrunk');
          log.warn(`${what(fd)[0].toUpperCase() + what(fd).slice(1)} near ${fm(where(fd))} was inside the left window (not in the event list${kk >= (sL + eL) / 2 ? ', or the cursor is past the start of the event' : ''}); the window now ${kk < (sL + eL) / 2 ? 'starts after' : 'ends before'} it.`);
        } else {
          addFlag(P, 'possible-event-in-window');
          log.warn(`${what(fd)[0].toUpperCase() + what(fd).slice(1)} near ${fm(where(fd))} is inside the left window and there is no room to avoid it; the loss is less certain.`);
        }
      }
    }
  }
  if (P.left && inNoise(c, P.left)) {
    P.reason = `The trace before the cursor is in the noise${c.floorDb !== null ? ` (noise floor ${f1(c.floorDb)} dB)` : ''}: the cursor is past the end of the fiber.`;
    addFlag(P, 'past-end');
    return P;
  }

  if (overBudget()) { meter.stops++; P.reason = WORK_STOPPED; addFlag(P, 'work-limit'); return P; }
  // ── reflection at E: searched over [E - W - 2 samples, E + 2 W + 4 samples], after the left window, before the next event
  const searchPeak = (base: Fit, from: number) => {
    const pa = Math.max(0, Math.floor(k - (W + 2 * dx) / dx), from);
    let pb = Math.min(n - 1, Math.ceil(k + (2 * W + 4 * dx) / dx));
    if (nextM !== null) pb = Math.min(pb, Math.floor(kOf(c, nextM)));
    return pb >= pa ? findPeak(c, pa, pb, base) : null;
  };
  if (P.left) {
    P.peakCand = searchPeak(P.left, P.left.b + 1);
    if (P.peakCand?.accepted && !win.left) {
      // the baseline must end before the rising edge: 1.5 W + 2 samples before the start of the peak
      const eL2 = Math.floor(P.peakCand.start - (1.5 * W + 2 * dx) / dx);
      if (eL2 < P.left.b) {
        const s2 = Math.max(eL2 - LwS + 1, P.prevClearK ?? 0);
        if (eL2 - s2 + 1 >= minWin) {
          P.left = fitLine(y, s2, eL2);
          log.step('left window end N moved before the rising edge', xOf(c, eL2), 'm', `the reflection peaks at ${fm(xOf(c, P.peakCand.k))}`);
          P.peakCand = searchPeak(P.left!, P.left!.b + 1);
        } else addFlag(P, 'baseline-near-edge');
      }
    }
    if (P.peakCand?.accepted) P.peak = P.peakCand;
  }

  if (overBudget()) { meter.stops++; P.reason = WORK_STOPPED; addFlag(P, 'work-limit'); return P; }
  // ── right window [F, f]
  if (win.right) {
    const [p, q] = win.right[0] <= win.right[1] ? win.right : [win.right[1], win.right[0]];
    const sR = Math.max(0, Math.ceil(kOf(c, p))), eR = Math.min(n - 1, Math.floor(kOf(c, q)));
    addFlag(P, 'windows-given');
    if (p < c.x0 || q > c.xLast) log.warn(`The right window (${fm(p)} to ${fm(q)}) runs off the trace; only the samples on it are used.`);
    if (p < x) log.warn('The right window starts before the event position E.');
    P.right = eR - sR + 1 >= 2 ? fitLine(y, sR, eR) : null;
    if (!P.right && !P.reason) P.reason = 'The given right window has no samples on the trace.';
    if (P.right) {
      const fd = scanWindow(c, P.right.a, P.right.b, P.right);
      if (fd.spike || fd.step) { addFlag(P, 'possible-event-in-window'); log.warn(`The given right window holds ${what(fd)} near ${fm(where(fd))}.`); }
    }
  } else {
    let j0 = Math.ceil(k + gapR / dx);
    let roomEnd = Math.min(n - 1, nextM !== null ? Math.floor(kOf(c, nextM)) - edgeGapS : n - 1);
    if (roomEnd - j0 + 1 < minWin && nextM !== null && j0 < n - minWin) {
      addFlag(P, 'combined-with-next');
      log.warn(`The event at ${fm(nextM)} is too close after this one for a clean window between them (${fm(nextM - x)} apart); the right window is after it, so the loss includes both.`);
      const next2 = nextOf(nextM);
      j0 = Math.ceil(kOf(c, nextM + gapR));
      roomEnd = Math.min(n - 1, next2 !== null ? Math.floor(kOf(c, next2)) - edgeGapS : n - 1);
    }
    if (roomEnd - j0 + 1 < minWin) {
      if (!P.reason) P.reason = j0 >= n - minWin ? `The cursor is too close to the end of the data (${fm(c.xLast)}) for a window after the event.` : 'No room for a right window after the event.';
    } else {
      // no plain backscatter after the event: a tail falling into the noise is the end of the fiber
      // (the OTDR's end marker is no obstacle to finding the noise: files re-saved by PC software can
      // store it past the real end)
      const nextIsEnd = nextM !== null && c.events.some((e) => e.isEnd && Math.abs(e.xM - nextM) < 1e-6);
      const endHere = (): boolean => {
        const jn = noiseFrom(c, j0, Math.min(nextIsEnd ? n - 1 : roomEnd, j0 + Math.ceil((10 * searchM) / dx)), LwS);
        if (jn < 0 && !endMark) return false;
        P.endOfFiber = true;
        addFlag(P, 'end-of-fiber');
        P.reason = `The trace after the event never settles onto fiber backscatter${jn >= 0 ? ` and falls into the noise by ${fm(xOf(c, jn))}` : ''}${endMark ? ' (the OTDR marks the end of the fiber here)' : ''}: the end of the fiber or a break, with the receiver's tail after the reflection; no loss can be measured across it.`;
        P.right = jn >= 0 ? fitLine(y, jn, Math.min(n - 1, jn + LwS - 1)) : null;
        log.step('end of fiber: the trace after the event', jn >= 0 ? xOf(c, jn) : xOf(c, j0), 'm', jn >= 0 ? 'first window in the noise' : 'no window after the event falls like fiber');
        return true;
      };
      const s = settleFrom(c, j0, roomEnd, LwS);
      if (!s.settled) {
        if (endHere()) return finishPlan(c, P, log);
        addFlag(P, 'right-window-not-settled');
        log.warn(`The trace after the event does not settle onto clean backscatter within ${fm(searchM)} (a long recovery tail, a curved trace or another event): the right window may sit on it.`);
      } else if (s.moved > 0) log.step('right window start F moved past the recovery / transition', s.moved * dx, 'm', 'until a 3 W test window is a straight line in noise and the whole window falls like fiber');
      let sR = s.j;
      if (s.settled) {
        const cv = convergeRight(c, sR, roomEnd, LwS, k);
        if (!cv.converged) {
          addFlag(P, 'right-window-not-settled');
          log.warn(`The right line's level at the event keeps changing as the window moves out to ${fm(searchM)} past it (a slow recovery tail or a curved trace): the loss is less certain.`);
        } else if (cv.moved > 0) {
          sR = cv.j;
          log.step('right window start F moved until its line at E is stable', cv.moved * dx, 'm', 'the window and the one half a window later agree at E within 2 standard errors + 0.0005 dB');
        }
      }
      let eR = Math.min(roomEnd, sR + LwS - 1);
      if (eR < sR + LwS - 1) addFlag(P, 'windows-shrunk');
      let f = fitLine(y, sR, eR);
      if (f && !inNoise(c, f)) {
        const fd = scanWindow(c, f.a, f.b, f);
        if (fd.spike || fd.step) {
          const cutAt = fd.spike ? fd.spike.start - edgeGapS : Math.floor(fd.step!.k) - stepGapS;
          if (cutAt - sR + 1 >= minWin) {
            eR = cutAt; f = fitLine(y, sR, eR); addFlag(P, 'windows-shrunk');
            log.warn(`${what(fd)[0].toUpperCase() + what(fd).slice(1)} near ${fm(where(fd))} was inside the right window (not in the event list); the window now ends before it.`);
          } else {
            // too close to fit a window before it: measure past it, as for a listed neighbour
            const after = fd.spike ? fd.spike.end + Math.ceil(gapR / dx) : Math.ceil(fd.step!.k + gapR / dx);
            const s2 = after < roomEnd - minWin ? settleFrom(c, after, roomEnd, LwS) : null;
            if (s2 && s2.settled) {
              const e2 = Math.min(roomEnd, s2.j + LwS - 1);
              f = fitLine(y, s2.j, e2); addFlag(P, 'combined-with-next');
              log.warn(`${what(fd)[0].toUpperCase() + what(fd).slice(1)} near ${fm(where(fd))}, not in the event list, is too close after this event for a clean window between them; the right window is after it, so the loss includes both.`);
            } else {
              addFlag(P, 'possible-event-in-window');
              log.warn(`${what(fd)[0].toUpperCase() + what(fd).slice(1)} near ${fm(where(fd))} is inside the right window and there is no room to avoid it; the loss is less certain.`);
            }
          }
        }
        // the walk may have stepped over a reflection that is not in the list (too close after this
        // event): after this event's own peak window, the trace rises again over the right line
        if (f && s.moved > 0 && !P.flags.includes('combined-with-next')) {
          const pb = Math.ceil(k + (2 * W + 4 * dx) / dx);
          const thrR = Math.max(0.05, 6 * f.rms);
          let runMin = Infinity, rise = -1;
          charge(6 * Math.max(0, f.a - Math.max(pb, Math.ceil(k))));
          for (let q = Math.max(pb, Math.ceil(k)); q < f.a; q++) {
            const ex = y[q] - fitValue(f, q);
            if (ex < runMin) runMin = ex;
            if (ex - runMin > thrR) { rise = q; break; }
          }
          if (rise >= 0) {
            addFlag(P, 'combined-with-next');
            log.warn(`A reflection near ${fm(xOf(c, rise))}, not in the event list, lies between this event and its right window: the loss includes it. Add that event (or pass it as a neighbour) to separate them.`);
          }
        }
        // the window finally used must fall like fiber; if not, it sits on a tail
        if (f && !slopeIsFiber(c, f)) {
          if (endHere()) return finishPlan(c, P, log);
          addFlag(P, 'right-window-not-settled');
          log.warn(`The right window (${fm(xOf(c, f.a))} to ${fm(xOf(c, f.b))}) falls at ${f1((-f.slope / dx) * 1000)} dB/km, faster than fiber: it sits on a recovery tail or a bend, so the loss is not reliable.`);
        } else if (endMark) log.warn(`The OTDR marks the end of the fiber at ${fm(endMark.xM)}, but fiber backscatter continues after it: the event is measured as a loss (the end threshold on the unit stopped its event table there).`);
      }
      P.right = f;
    }
  }

  return finishPlan(c, P, log);
}

/** The checks after both windows are placed: the peak must come back down, noise after the event, the front dead zone. */
function finishPlan(c: Ctx, P: Plan, log: Log): Plan {
  const { dx, W, y } = c;
  const k = P.k;
  // a reflection must come back down: the peak must also stand above the backscatter after the event
  if (P.peak && P.right && !P.endOfFiber) {
    const ha = y[P.peak.k] - fitValue(P.right, P.peak.k);
    P.peak.heightAfterDb = ha;
    if (ha < P.peak.thrDb) {
      log.step('peak over the backscatter after the event', ha, 'dB', `under the ${f3(P.peak.thrDb)} dB threshold: the trace steps up (a gainer) rather than peaking; no reflection`);
      P.peak.accepted = false;
      P.peak = null;
    }
  }

  // ── the end of the fiber at the cursor, or noisy backscatter after it
  if (P.right && inNoise(c, P.right)) {
    P.endOfFiber = true;
    addFlag(P, 'end-of-fiber');
    if (!P.reason) P.reason = `The trace after the event is in the noise${c.floorDb !== null ? ` (noise floor ${f1(c.floorDb)} dB)` : ''}: the end of the fiber or a break; no loss can be measured across it.`;
  } else if (c.floorDb !== null && P.right && robustLevel(c, P.right.a, P.right.b).med < c.floorDb + D.lowSnrDb) {
    addFlag(P, 'low-snr');
    const se = P.left ? Math.hypot(fitValueSe(P.left, k), fitValueSe(P.right, k)) : Infinity;
    if (P.endMarkM !== null) {
      // the OTDR says the fiber ends here and the trace after it is at the noise: an end
      P.endOfFiber = true;
      addFlag(P, 'end-of-fiber');
      if (!P.reason) P.reason = `The OTDR marks the end of the fiber here and the trace after it is within ${D.lowSnrDb} dB of the noise floor: the end of the fiber; no loss can be measured across it.`;
      log.warn(`A weak signal follows the end marker at ${fm(P.endMarkM)} (within ${D.lowSnrDb} dB of the noise): if the fiber should go on, shoot again with a wider pulse or longer averaging.`);
    } else if (se > D.maxLossSeDb) {
      addFlag(P, 'loss-unmeasurable');
      if (!P.reason) P.reason = `The backscatter after the event is within ${D.lowSnrDb} dB of the noise floor and the loss would be uncertain by +/- ${f2(se)} dB: no loss can be measured. If the fiber ends here, this is the end.`;
    } else log.warn(`The backscatter after the event is within ${D.lowSnrDb} dB of the noise floor: the loss is noisy and can read a few hundredths of a dB high. Average longer or use a wider pulse.`);
  }
  // a loss this uncertain is not a measurement (whatever the reason: noise, a short or far window)
  if (!P.endOfFiber && !P.reason && P.left && P.right) {
    const se = Math.hypot(fitValueSe(P.left, k), fitValueSe(P.right, k));
    if (se > D.maxLossSeDb) {
      if (P.endMarkM !== null) {
        P.endOfFiber = true;
        addFlag(P, 'end-of-fiber');
        P.reason = `The OTDR marks the end of the fiber here and no loss can be measured across it (it would be uncertain by +/- ${f2(se)} dB): the end of the fiber.`;
      } else {
        addFlag(P, 'loss-unmeasurable');
        P.reason = `The loss would be uncertain by +/- ${f2(se)} dB (1 standard error, over ${D.maxLossSeDb} dB): too noisy to report. Average longer, use a wider pulse, or place the windows by hand.`;
      }
    }
  }
  // no backscatter before the event (front dead zone): the right window is the reflectance baseline
  if (!P.left && P.right && !P.endOfFiber) {
    const pa = Math.max(0, Math.floor(k - (W + 2 * dx) / dx)), pb = Math.min(P.right.a - 1, Math.ceil(k + (2 * W + 4 * dx) / dx));
    if (pb >= pa) {
      P.peakCand = findPeak(c, pa, pb, P.right);
      if (P.peakCand?.accepted) { P.peak = P.peakCand; P.leftFromBack = true; }
    }
  }
  return P;
}

/**
 * Peak in pa..pb over the LSA line `base`: the sample with the largest excess over the line (a weak
 * bump sits on the fiber's slope), or the raw maximum when it is clipped (at the trace's clip level, or
 * a flat top of flatTopSamples within flatTopDb). Accepted when the excess beats the noise: the largest
 * of M noise samples reaches about sqrt(2 ln M) sigma, so the threshold is
 * max(peakMinDb, rms x (sqrt(2 ln M) + 3) + 2 x the baseline's standard error).
 */
function findPeak(c: Ctx, pa: number, pb: number, base: Fit): Peak | null {
  const y = c.y;
  if (pb < pa) return null;
  let p = pa, pm = pa;
  const ex = (j: number) => y[j] - fitValue(base, j);
  charge(8 * (pb - pa + 1));
  for (let j = pa; j <= pb; j++) { if (ex(j) > ex(p)) p = j; if (y[j] > y[pm]) pm = j; }
  let s = pm, e = pm;
  while (s > 0 && Math.abs(y[s - 1] - y[pm]) <= D.flatTopDb) { s--; if ((pm - s) % 4096 === 0) charge(4096 * 3); }
  while (e < c.n - 1 && Math.abs(y[e + 1] - y[pm]) <= D.flatTopDb) { e++; if ((e - pm) % 4096 === 0) charge(4096 * 3); }
  const run = e - s + 1;
  const H0 = ex(pm);
  // clipped: at the trace's clip level, or a flat top well above the backscatter (a flat stretch of
  // plain backscatter, e.g. after a gainer, is not a clipped peak)
  const saturated = (isSatAt(c, pm) && H0 > D.peakMinDb) || (run >= D.flatTopSamples && H0 >= D.satMinHeightDb);
  if (saturated) p = pm;
  const H = ex(p);
  const M = pb - pa + 1;
  const seBase = fitValueSe(base, p);
  const thr = Math.max(D.peakMinDb, base.rms * (Math.sqrt(2 * Math.log(Math.max(2, M))) + 3) + 2 * seBase);
  return {
    k: p, start: saturated ? s : p, end: saturated ? e : p, heightDb: H, baseDb: fitValue(base, p), heightAfterDb: null,
    saturated, flatRun: run, thrDb: thr, seDb: Math.sqrt(seBase ** 2 + (base.rms * Math.pow(10, -Math.max(0, H) / 5)) ** 2),
    accepted: H > thr,
  };
}

// ───────────────────────────── splice loss

export interface LsaWindowOut { fromM: number; toM: number; n: number; slopeDbPerKm: number; levelAtEventDb: number; seDb: number; rmsDb: number }
export interface SpliceResult extends Measured {
  xM: number;
  method: '5-point LSA';
  /** left line at E minus right line at E (positive = loss, negative = gainer) */
  lossDb: number | null;
  lossSeDb: number | null;
  left: LsaWindowOut | null; right: LsaWindowOut | null;
  /** Yokogawa 4-point: the left line runs from the left window start up to E itself */
  fourPointLossDb: number | null;
  /** 2-point: interpolated level at the left window end N minus at the right window start F (includes the fiber between) */
  twoPointLossDb: number | null;
  flags: string[];
  /** why lossDb is null */
  reason: string | null;
  endOfFiber: boolean;
}

function winOut(c: Ctx, f: Fit, k: number): LsaWindowOut {
  return { fromM: rm(xOf(c, f.a)), toM: rm(xOf(c, f.b)), n: f.n, slopeDbPerKm: rdb((-f.slope / c.dx) * 1000), levelAtEventDb: rdb(fitValue(f, k)), seDb: rse(fitValueSe(f, k)), rmsDb: rdb(f.rms) };
}
function interp(c: Ctx, k: number): number {
  const kk = clampK(c, k), i = Math.min(c.n - 2, Math.floor(kk)), fr = kk - i;
  return c.y[i] + fr * (c.y[i + 1] - c.y[i]);
}

function spliceFromPlan(c: Ctx, x: number, P: Plan, log: Log): SpliceResult {
  const out: SpliceResult = { xM: x, method: '5-point LSA', lossDb: null, lossSeDb: null, left: null, right: null, fourPointLossDb: null, twoPointLossDb: null, flags: P.flags, reason: P.reason, endOfFiber: P.endOfFiber, steps: log.steps, warnings: log.warnings };
  const k = P.k;
  if (P.left) {
    out.left = winOut(c, P.left, k);
    log.step('left window n..N', P.left.n, 'samples', `${fm(xOf(c, P.left.a))} to ${fm(xOf(c, P.left.b))}, slope ${f4((-P.left.slope / c.dx) * 1000)} dB/km, rms ${f4(P.left.rms)} dB`);
    log.step('left line at E', fitValue(P.left, k), 'dB', `extrapolated ${fm(xOf(c, k) - xOf(c, P.left.b))} past N; standard error ${f4(fitValueSe(P.left, k))} dB`);
  }
  if (P.right) {
    out.right = winOut(c, P.right, k);
    log.step('right window F..f', P.right.n, 'samples', `${fm(xOf(c, P.right.a))} to ${fm(xOf(c, P.right.b))}, slope ${f4((-P.right.slope / c.dx) * 1000)} dB/km, rms ${f4(P.right.rms)} dB`);
    log.step('right line at E', fitValue(P.right, k), 'dB', `extrapolated back ${fm(xOf(c, P.right.a) - xOf(c, k))} from F; standard error ${f4(fitValueSe(P.right, k))} dB`);
  }
  if (P.reason) { log.warn(P.reason); return out; }
  if (!P.left || !P.right) { out.reason = 'No LSA window could be placed on one side of the event.'; log.warn(out.reason); return out; }
  const yl = fitValue(P.left, k), yr = fitValue(P.right, k);
  const loss = yl - yr, se = Math.sqrt(fitValueSe(P.left, k) ** 2 + fitValueSe(P.right, k) ** 2);
  log.step('loss (5-point) = left line at E - right line at E', loss, 'dB', `${f4(yl)} - (${f4(yr)})`);
  log.step('standard error of the loss', se, 'dB', 'sqrt(se_left^2 + se_right^2), noise only (not the cursor placement)');
  out.lossDb = rdb(loss); out.lossSeDb = rse(se);
  // 4-point (Yokogawa): the left line from the left window start to E itself
  const f4p = fitLine(c.y, P.left.a, Math.floor(k));
  if (f4p && f4p.n >= 3) {
    const l4 = fitValue(f4p, k) - yr;
    out.fourPointLossDb = rdb(l4);
    log.step('loss (4-point): left line to E', l4, 'dB', 'the left line runs up to E: right only when E is exactly at the start of the event');
  }
  const l2 = interp(c, P.left.b) - interp(c, P.right.a);
  out.twoPointLossDb = rdb(l2);
  log.step('loss (2-point): level at N - level at F', l2, 'dB', `includes the fiber over the ${fm(xOf(c, P.right.a) - xOf(c, P.left.b))} between N and F (about ${f3(((-P.left.slope / c.dx) * (xOf(c, P.right.a) - xOf(c, P.left.b))))} dB)`);
  // the two lines are the same fiber (or two similar ones): their slopes should agree
  const attL = (-P.left.slope / c.dx) * 1000, attR = (-P.right.slope / c.dx) * 1000;
  const seD = Math.hypot(fitSlopeSe(P.left), fitSlopeSe(P.right)) / c.dx * 1000;
  if (Math.abs(attL - attR) > 3 * seD + D.slopeDiffDbPerKm) {
    addFlag(out, 'slopes-differ');
    log.warn(`The fiber falls at ${f2(attL)} dB/km before the event and ${f2(attR)} dB/km after it (+/- ${f2(seD)}): a receiver tail after the event, a bend, or a different fiber. The loss depends on where the windows sit; check them, or move the right window further out.`);
  }
  // A reading within its own noise of zero is no event, not a gainer.
  if (isGainerReading(loss, se)) log.warn(`Negative loss (a gainer, ${f3(loss)} dB): the fiber after the event backscatters more than the fiber before it (e.g. a smaller mode field diameter). The true loss is the average of the readings from both ends.`);
  if (P.peak && P.peak.saturated) log.warn('The reflection at the event saturates the receiver; the right window starts after its recovery tail.');
  return out;
}

/** A 5-point loss reads as a gainer: negative by more than its own noise (2 standard errors, at least 0.01 dB). */
export function isGainerReading(lossDb: number | null | undefined, seDb: number | null | undefined): boolean {
  if (typeof lossDb !== 'number' || !Number.isFinite(lossDb) || lossDb >= 0) return false;
  return -lossDb > Math.max(0.01, 2 * (typeof seDb === 'number' && Number.isFinite(seDb) ? seDb : 0));
}

/**
 * Standard 5-point LSA splice loss at xM (Yokogawa AQ7280: LSA lines n-N and F-f, loss = their
 * difference at E). Default windows from the pulse width, clear of the event's dead zone and of the
 * neighbouring events; overridable. Also the 4-point and 2-point variants.
 */
export function spliceLoss(sor: MeasureSor, xM: number, windows: SpliceWindows = {}): SpliceResult {
  return metered('splice', () => {
    const c = ctxOf(sor), log = new Log(c);
    const P = plan(c, xM, windows, log);
    return spliceFromPlan(c, xM, P, log);
  });
}

// ───────────────────────────── reflectance

export interface ReflectanceOptions extends SpliceWindows {
  /**
   * receiver peak factor: displayed peak of an unsaturated reflection over the ideal rect-pulse peak
   * (a unit's factory calibration). Default 1 (the plain formula). For Backscatter-simulated traces it is
   * BSEngine.rxModel(pulseNs, ior).peakFactor.
   */
  peakFactor?: number;
  /** backscatter coefficient (dB, 1 ns) to use instead of the unit's setting */
  bscDb?: number;
}
export interface ReflectanceResult extends Measured {
  xM: number;
  reflDb: number | null;
  reflSeDb: number | null;
  /** true: the peak is clipped (flat top) and reflDb is a lower bound (the real reflectance is higher) */
  saturated: boolean;
  bound: 'lower' | null;
  peakM: number | null;
  /** peak height over the backscatter before the event (display dB) */
  heightDb: number | null;
  bscDb: number; bscAssumed: boolean; pulseNs: number; peakFactor: number;
  reason: string | null;
}

function reflFromPlan(c: Ctx, x: number, P: Plan, opts: ReflectanceOptions, log: Log): ReflectanceResult {
  const pf = opts.peakFactor !== undefined && opts.peakFactor > 0 ? opts.peakFactor : 1;
  let bsc = c.bsc, bscAssumed = c.bscAssumed;
  let bscWhy: string;
  if (opts.bscDb !== undefined && Number.isFinite(opts.bscDb)) { bsc = opts.bscDb; bscAssumed = false; bscWhy = 'given'; }
  else bscWhy = bscNote(c, log);
  const out: ReflectanceResult = { xM: x, reflDb: null, reflSeDb: null, saturated: false, bound: null, peakM: null, heightDb: null, bscDb: bsc, bscAssumed, pulseNs: c.pulseNs, peakFactor: pf, reason: null, steps: log.steps, warnings: log.warnings };
  const pk = P.peak;
  if (!pk) {
    if (!P.left && !P.right) { out.reason = P.reason ?? 'No backscatter near the cursor to measure a peak against.'; log.warn(out.reason); return out; }
    if (P.reason && !P.endOfFiber && !(P.left && P.right)) { out.reason = P.reason; log.warn(out.reason); return out; }
    out.reason = 'No reflective peak at the cursor: nothing stands above the backscatter by more than the noise allows (a non-reflective event, or an APC connector).';
    if (P.peakCand) log.step('largest excess over the backscatter near E', P.peakCand.heightDb, 'dB', `at ${fm(xOf(c, P.peakCand.k))}; the noise threshold is ${f3(P.peakCand.thrDb)} dB, so no reflection`);
    return out;
  }
  let H = pk.heightDb;
  let peakX = xOf(c, pk.k);
  log.step('peak level', c.y[pk.k], 'dB', `sample ${pk.k} at ${fm(xOf(c, pk.k))}${pk.saturated ? `, flat top of ${pk.flatRun} samples` : ''}`);
  // the top between samples: a parabola through the highest sample and its neighbours (the sampled
  // maximum sits below the true one by up to a few hundredths of a dB at 8 samples per pulse width)
  if (!pk.saturated && c.wS >= 2 && pk.k > 0 && pk.k < c.n - 1) {
    const ym = c.y[pk.k - 1], y0 = c.y[pk.k], yp = c.y[pk.k + 1];
    const den = ym - 2 * y0 + yp;
    if (den < 0) {
      const d = (0.5 * (ym - yp)) / den;
      if (Math.abs(d) <= 1) {
        const top = y0 - 0.25 * (ym - yp) * d;
        H += top - y0; peakX += d * c.dx;
        log.step('peak refined between samples', top, 'dB', `parabola through ${f4(ym)}, ${f4(y0)}, ${f4(yp)} dB: vertex ${f2(d)} sample from the highest`);
      }
    }
  }
  out.peakM = rm(peakX); out.heightDb = rdb(H); out.saturated = pk.saturated;
  log.step('backscatter level at the peak', pk.baseDb, 'dB', P.leftFromBack ? 'LSA line AFTER the event extrapolated back (no backscatter before it)' : 'LSA line of the left window extrapolated to the peak');
  log.step('peak height H', H, 'dB', `peak - backscatter; noise threshold ${f3(pk.thrDb)} dB`);
  const ex = Math.pow(10, H / 5) - 1;
  log.step('10^(H/5) - 1', ex, 'ratio', 'reflected over backscattered power at the peak');
  const tEx = 10 * Math.log10(ex);
  log.step('10 log10(10^(H/5) - 1)', tEx, 'dB', '');
  log.step('backscatter coefficient B (1 ns)', bsc, 'dB', bscWhy);
  const tD = 10 * Math.log10(c.pulseNs);
  log.step('10 log10(D / 1 ns)', tD, 'dB', `pulse width D = ${c.pulseNs} ns`);
  let R = bsc + tD + tEx;
  log.step('reflectance R = B + 10 log10(D) + 10 log10(10^(H/5) - 1)', R, 'dB', 'Corning WP1281 eq. (1)');
  if (pf !== 1) {
    const corr = -10 * Math.log10(pf);
    R += corr;
    log.step('receiver peak factor correction -10 log10(pf)', corr, 'dB', `pf = ${pf.toPrecision(4)}: the receiver shows ${f1(100 * pf)} % of the ideal peak`);
  }
  const dRdH = (2 * Math.pow(10, H / 5)) / ex;
  const se = dRdH * pk.seDb;
  log.step('standard error of R', se, 'dB', `dR/dH = 2 x 10^(H/5) / (10^(H/5) - 1) = ${f2(dRdH)}, times the height's ${f4(pk.seDb)} dB`);
  out.reflDb = rdb(R); out.reflSeDb = rse(se);
  if (pk.saturated) {
    out.bound = 'lower';
    log.warn(`The reflection at ${fm(xOf(c, pk.k))} is saturated (flat top, ${pk.flatRun} samples): ${f1(R)} dB is a lower bound; the real reflectance is higher (VeEX D08-00-088). Shoot with a shorter pulse or less range to read it.`);
  }
  if (c.wS < 2) log.warn(`The sample spacing (${fm(c.dx)}) is more than half the pulse width (${fm(c.W)}): the sampled peak can miss the true peak, so the reflectance can read low.`);
  if (P.leftFromBack) log.warn('There is no backscatter before this event (the front dead zone): the height is measured over the backscatter after it, so the reflectance reads high by about twice the event\'s loss.');
  if (R > -8) log.warn('The computed reflectance is above -8 dB, which no fiber event produces: check the backscatter coefficient and the pulse width in the file.');
  if (P.left && c.floorDb !== null && P.left.mean < c.floorDb + D.lowSnrDb) log.warn('The backscatter before the reflection is close to the noise floor: the height and the reflectance are uncertain.');
  return out;
}

/**
 * Reflectance of the event at xM from its peak height over the backscatter before it, the pulse width
 * and the backscatter coefficient (Corning WP1281 eq. 1). Saturated (flat-top) peaks give a lower bound.
 */
export function reflectance(sor: MeasureSor, xM: number, opts: ReflectanceOptions = {}): ReflectanceResult {
  return metered('reflectance', () => {
    const c = ctxOf(sor), log = new Log(c);
    const P = plan(c, xM, opts, log);
    return reflFromPlan(c, xM, P, opts, log);
  });
}

// ───────────────────────────── ORL

export interface OrlOptions {
  /** reference point for the incident power (display m); default fromM (Anritsu "A cursor"); the start of the trace gives Anritsu's "Origin" */
  referenceM?: number;
  /** backscatter coefficient (dB, 1 ns) to use instead of the unit's setting */
  bscDb?: number;
}
export interface OrlResult extends Measured {
  fromM: number; toM: number; referenceM: number;
  /** -10 log10(return energy / incident energy) over the section (dB, positive) */
  orlDb: number | null;
  /** 'upper': part of the section is clipped, so the real ORL is at most orlDb (lower = worse) */
  bound: 'upper' | null;
  /** return energy over incident energy (linear) */
  returnFraction: number | null;
  referenceLevelDb: number | null;
  /** display level of the backscatter for unit incident power: (B + 10 log10(D / 1 ns)) / 2 */
  backscatterLevelDb: number;
  samplesUsed: number; samplesInNoise: number;
  bscDb: number; bscAssumed: boolean;
  reason: string | null;
}

/**
 * Optical return loss over [fromM, toM] from the samples: the display trace is put on an absolute
 * scale with the backscatter coefficient at the reference point, and the returned energy is summed
 * in linear power. Null (with the reason) when that scale cannot be set from the trace.
 */
export function orl(sor: MeasureSor, fromM: number, toM: number, opts: OrlOptions = {}): OrlResult {
  return metered('orl', () => orlCore(sor, fromM, toM, opts));
}
function orlCore(sor: MeasureSor, fromM: number, toM: number, opts: OrlOptions): OrlResult {
  const c = ctxOf(sor), log = new Log(c);
  let from = fromM, to = toM;
  if (from > to) { [from, to] = [to, from]; log.warn(`The section was given end first; measured from ${fm(from)} to ${fm(to)}.`); }
  let bsc = c.bsc, bscAssumed = c.bscAssumed, bscWhy: string;
  if (opts.bscDb !== undefined && Number.isFinite(opts.bscDb)) { bsc = opts.bscDb; bscAssumed = false; bscWhy = 'given'; } else bscWhy = bscNote(c, log);
  let ref = opts.referenceM !== undefined && Number.isFinite(opts.referenceM) ? opts.referenceM : from;
  if (ref < c.x0 && ref > c.x0 - 10 * c.W - 1000) {
    log.warn(`The reference point ${fm(ref)} is before the first sample; the start of the trace (${fm(c.x0)}) is used.`);
    ref = c.x0;
  }
  const Lbs = 0.5 * (bsc + 10 * Math.log10(c.pulseNs));
  const out: OrlResult = { fromM: rm(from), toM: rm(to), referenceM: rm(ref), orlDb: null, bound: null, returnFraction: null, referenceLevelDb: null, backscatterLevelDb: rdb(Lbs), samplesUsed: 0, samplesInNoise: 0, bscDb: bsc, bscAssumed, reason: null, steps: log.steps, warnings: log.warnings };
  const fail = (m: string) => { out.reason = m; log.warn(m); return out; };
  if (overBudget()) return fail(WORK_REFUSED);
  stepPulse(c, log);
  const a = Math.max(0, Math.ceil(kOf(c, from) - 1e-9)), b = Math.min(c.n - 1, Math.floor(kOf(c, to) + 1e-9));
  if (from < c.x0 - 1e-6 || to > c.xLast + 1e-6) log.warn(`The section (${fm(from)} to ${fm(to)}) runs off the trace; only the samples on it are summed.`);
  if (b - a + 1 < 2) return fail('The section has no samples on the trace.');
  const kr = kOf(c, ref);
  if (!(kr >= 0 && kr <= c.n - 1)) return fail(`The reference point ${fm(ref)} is off the trace.`);
  // the incident power: clean backscatter at (or just after) the reference point, extrapolated back to it
  const LwS = capWindowS(c, defaultWindowS(c));
  if (LwS < defaultWindowS(c)) log.warn(`The reference window by default (${fm(defaultWindowS(c) * c.dx)}) is more than ${MEASURE_LIMITS.maxWindowSamples} samples at this sample spacing; it is limited to ${fm(LwS * c.dx)} to bound the work, so the power scale is a little less certain.`);
  // (the reference window stays clear of the next event in the file's table, like a splice's right window)
  const selfTol = D.selfPulses * c.W + D.gapSamples * c.dx;
  const nextEv = c.events.map((e) => e.xM).filter((v) => v > ref + selfTol).sort((p, q) => p - q)[0];
  let roomEnd = nextEv !== undefined ? Math.floor(kOf(c, nextEv)) - Math.ceil((c.W + D.gapSamples * c.dx) / c.dx) : c.n - 1;
  if (roomEnd - Math.ceil(kr) + 1 < minWinS(c)) roomEnd = c.n - 1;
  let s = settleFrom(c, Math.ceil(kr), roomEnd, LwS);
  if (!s.settled && roomEnd < c.n - 1) { roomEnd = c.n - 1; s = settleFrom(c, Math.ceil(kr), roomEnd, LwS); }
  if (!s.settled) return fail(`No clean backscatter within ${fm(Math.max(D.settleSearchPulses * c.W, D.settleSearchMinM))} of the reference point ${fm(ref)} to set the power scale from; move the reference (cursor A) onto plain backscatter.`);
  let rf = fitLine(c.y, s.j, Math.min(roomEnd, s.j + LwS - 1));
  if (!rf || rf.n < minWinS(c)) return fail('Not enough backscatter after the reference point to set the power scale.');
  if (inNoise(c, rf)) return fail(`The backscatter at the reference point is in the noise${c.floorDb !== null ? ` (noise floor ${f1(c.floorDb)} dB)` : ''}: no power scale.`);
  let fd = scanWindow(c, rf.a, rf.b, rf);
  if (fd.spike) {
    // a reflection in the reference window: read the backscatter after it instead
    const gapR = c.W + Math.max(D.settlePulses * c.W, D.settleMinM) + D.gapSamples * c.dx;
    const s2 = settleFrom(c, fd.spike.end + Math.ceil(gapR / c.dx), c.n - 1, LwS);
    const rf2 = s2.settled ? fitLine(c.y, s2.j, Math.min(c.n - 1, s2.j + LwS - 1)) : null;
    const fd2 = rf2 ? scanWindow(c, rf2.a, rf2.b, rf2) : null;
    if (!rf2 || !fd2 || fd2.spike || inNoise(c, rf2)) return fail(`The backscatter after the reference point ${fm(ref)} holds a reflection (near ${fm(xOf(c, fd.spike.k))}) and no clean window follows it: no power scale. Move the reference (cursor A) onto plain backscatter.`);
    log.warn(`The backscatter just after the reference point holds a reflection (near ${fm(xOf(c, fd.spike.k))}); the power scale is read after it, so the incident power is referenced past that event.`);
    s = { j: s2.j, settled: true, moved: s2.j - Math.ceil(kr) };
    rf = rf2; fd = fd2;
  }
  if (fd.step) log.warn(`The reference window (${fm(xOf(c, rf.a))} to ${fm(xOf(c, rf.b))}) holds a step; the power scale is less certain.`);
  const yRef = fitValue(rf, kr);
  out.referenceLevelDb = rdb(yRef);
  log.step('reference window', rf.n, 'samples', `${fm(xOf(c, rf.a))} to ${fm(xOf(c, rf.b))}${s.moved ? `, ${fm(s.moved * c.dx)} past the reference to clear an event` : ''}`);
  log.step('backscatter level at the reference', yRef, 'dB', `LSA line extrapolated to ${fm(ref)}; standard error ${f4(fitValueSe(rf, kr))} dB`);
  const between = c.events.filter((e) => e.xM > ref + c.W && e.xM < xOf(c, rf.a));
  if (between.length) log.warn(`The reference level is read past the event(s) at ${between.map((e) => fm(e.xM)).join(', ')}: the incident power is referenced after them.`);
  log.step('backscatter coefficient B (1 ns)', bsc, 'dB', bscWhy);
  log.step('backscatter level for unit incident power (B + 10 log10(D / 1 ns)) / 2', Lbs, 'dB', `display (5 log10) units, D = ${c.pulseNs} ns`);
  const offset = yRef - Lbs;
  log.step('scale offset = reference level - that level', offset, 'dB', 'subtracted from every sample to read it relative to the incident power');
  // sum the returned energy in linear power, sample x spacing / pulse width
  const floorCut = c.floorDb !== null ? c.floorDb + D.noiseMarginDb : -Infinity;
  let sum = 0, used = 0, noise = 0, clipped = 0, flat = 0;
  const K = Math.LN10 / 5;
  charge(40 * (b - a + 1));
  for (let k = a; k <= b; k++) {
    const v = c.y[k];
    if (v < floorCut) { noise++; continue; }
    sum += Math.exp(K * (v - offset));
    used++;
    if (isSatAt(c, k)) clipped++;
  }
  // flat tops (local clipping) well above the backscatter
  for (let k = a + 1; k <= b; k++) {
    if (c.y[k] - offset > Lbs + 6 && Math.abs(c.y[k] - c.y[k - 1]) <= D.flatTopDb * 0.5 && k + 1 <= b && Math.abs(c.y[k + 1] - c.y[k]) <= D.flatTopDb * 0.5) flat++;
  }
  out.samplesUsed = used; out.samplesInNoise = noise;
  log.step('samples summed', used, 'samples', `${fm(xOf(c, a))} to ${fm(xOf(c, b))}${noise ? `; ${noise} sample(s) within ${D.noiseMarginDb} dB of the noise floor left out` : ''}`);
  if (!used) return fail('Every sample in the section is in the noise: nothing returns from it that the trace can show.');
  const E = (sum * c.dx) / c.W;
  log.step('return energy / incident energy = sum(10^((y - offset)/5)) x spacing / W', E, 'ratio', `${sum.toPrecision(6)} x ${fmFine(c.dx)} / ${fmFine(c.W)}`);
  const ORL = -10 * Math.log10(E);
  log.step('ORL = -10 log10(return / incident)', ORL, 'dB', 'Anritsu MT9083: ratio of reflected energy to input energy');
  out.orlDb = rdb(ORL); out.returnFraction = Number(E.toPrecision(6));
  if (noise) {
    const maxMiss = (noise * Math.exp(K * (floorCut - offset)) * c.dx) / c.W;
    log.step('most return the noise samples could hide', maxMiss, 'ratio', `${noise} samples at the ${f1(floorCut)} dB cut`);
    if (maxMiss > 0.02 * E) log.warn(`Part of the section is in the noise and was left out; it could hide up to ${f1((100 * maxMiss) / E)} % more return (the ORL could be up to ${f2(10 * Math.log10(1 + maxMiss / E))} dB lower).`);
  }
  if (clipped || flat >= 1) {
    out.bound = 'upper';
    log.warn(`Part of the section is saturated (${clipped || flat} clipped sample(s)): the clipped energy is missing, so the real ORL is at most ${f2(ORL)} dB, probably less (Anritsu shows this as "<", "S").`);
  }
  if (c.wS < 2) log.warn(`Fewer than 2 samples per pulse width (${f2(c.wS)}): the sum may miss the reflection peaks (Anritsu marks this "<").`);
  log.warn(`The ORL moves 1:1 with the backscatter coefficient (${f1(bsc)} dB${bscAssumed ? ', assumed' : ''}); a wrong setting makes it wrong by the same amount (VeEX D08-00-088, note 2).`);
  return out;
}

// ───────────────────────────── a hand-added event

export type EventOptions = ReflectanceOptions;
export interface ManualEvent extends Measured {
  xM: number;
  type: TraceEventType;
  lossDb: number | null;
  reflDb: number | null;
  saturated: boolean;
  attBeforeDbPerKm: number | null;
  flags: string[];
  lossSeDb: number | null;
  peakM: number | null;
  splice: SpliceResult;
  reflectance: ReflectanceResult;
  /** the section before the event (previous event, or start of the trace, to the left window end) */
  section: SectionResult | null;
}

/**
 * What a tech gets when adding an event by hand at a cursor: the 5-point loss, the reflectance when
 * there is a peak, and the attenuation before it, in a shape close to TraceEvent (id, source and
 * index are left to the caller).
 */
export function measureEventAt(sor: MeasureSor, xM: number, opts: EventOptions = {}): ManualEvent {
  return metered('event', () => eventCore(sor, xM, opts));
}
function eventCore(sor: MeasureSor, xM: number, opts: EventOptions): ManualEvent {
  const c = ctxOf(sor);
  const logS = new Log(c), logR = new Log(c), logA = new Log(c);
  const P = plan(c, xM, opts, logS);
  const splice = spliceFromPlan(c, xM, P, logS);
  // the reflectance reuses the same plan (same windows); its own log starts with the peak
  const refl = reflFromPlan(c, xM, P, opts, logR);
  // attenuation before: from where the previous event (or the front) has settled to the left window end
  let section: SectionResult | null = null;
  let att: number | null = null;
  const flags = ['user-marked'];
  if (P.left && P.flags.indexOf('past-end') < 0) {
    const a = P.prevClearK ?? P.left.a;
    let s = sectionCore(c, xOf(c, Math.min(a, P.left.a)), xOf(c, P.left.b), false, logA, 'section before');
    if (s.spike && s.attenuationDbPerKm === null) {
      // an unlisted reflection in the section: the section after it, up to this event
      const gapR = c.W + Math.max(D.settlePulses * c.W, D.settleMinM) + D.gapSamples * c.dx;
      const from2 = s.spike.xM + gapR;
      if (kOf(c, xOf(c, P.left.b)) - kOf(c, from2) >= D.minSectionSamples) {
        const s2 = sectionCore(c, from2, xOf(c, P.left.b), false, logA, 'section before (after the unlisted reflection)');
        if (s2.attenuationDbPerKm !== null) { s = s2; flags.push('att-after-unlisted-reflection'); }
      }
    }
    section = s;
    if (s.attenuationDbPerKm !== null && s.seDbPerKm !== null && s.seDbPerKm <= D.attSeMaxDbPerKm) att = s.attenuationDbPerKm;
    else {
      const seL = (fitSlopeSe(P.left) / c.dx) * 1000;
      if (seL <= D.attSeMaxDbPerKm) {
        att = rdb((-P.left.slope / c.dx) * 1000);
        flags.push('att-from-lsa-window');
        logA.step('attenuation before, from the left LSA window', att, 'dB/km', `the section before could not be used (${s.refused ?? `standard error ${f3(s.seDbPerKm ?? Number.NaN)} dB/km`}); standard error ${f3(seL)} dB/km`);
      } else {
        flags.push('att-imprecise');
        logA.warn(`The attenuation before the event is not reported: the section before it is too short or noisy (standard error over ${D.attSeMaxDbPerKm} dB/km).`);
      }
    }
  }
  let type: TraceEventType;
  const loss = splice.lossDb, se = splice.lossSeDb ?? 0;
  if (P.endOfFiber) type = 'end';
  else if (refl.reflDb !== null || refl.saturated) type = 'reflective';
  else if (loss !== null && loss < 0 && -loss > 2 * se) type = 'gain';
  else if (loss !== null) type = 'nonreflective';
  else type = 'unknown';
  if (refl.saturated) flags.push('saturated', 'reflectance-lower-bound');
  for (const f of P.flags) if (flags.indexOf(f) < 0) flags.push(f);
  if (loss !== null && Math.abs(loss) < 2 * se) flags.push('loss-within-noise');
  if (c.bscAssumed && refl.reflDb !== null) flags.push('reflectance-corrected-for-bc');
  const steps = logS.steps.map((s) => ({ ...s, step: 'loss: ' + s.step }))
    .concat(logR.steps.map((s) => ({ ...s, step: 'reflectance: ' + s.step })), logA.steps.map((s) => ({ ...s, step: 'attenuation before: ' + s.step })));
  const warnings: string[] = [];
  for (const w of logS.warnings.concat(logR.warnings, logA.warnings)) if (warnings.indexOf(w) < 0) warnings.push(w);
  if (type === 'end') warnings.push(`Marked as the end of the fiber at ${fm(xM)}, with no loss.`);
  return {
    xM, type, lossDb: type === 'end' ? null : loss, reflDb: refl.reflDb, saturated: refl.saturated, attBeforeDbPerKm: att, flags,
    lossSeDb: type === 'end' ? null : splice.lossSeDb, peakM: refl.peakM, splice, reflectance: refl, section, steps, warnings,
  };
}

// ───────────────────────────── nearest-event helpers

/** The event nearest to xM (optionally within maxDistanceM), with its index and distance. */
export function nearestEvent<T extends { xM: number }>(events: readonly T[], xM: number, maxDistanceM = Infinity): { event: T; index: number; distanceM: number } | null {
  let best: { event: T; index: number; distanceM: number } | null = null;
  events.forEach((e, i) => {
    const d = Math.abs(e.xM - xM);
    if (Number.isFinite(d) && d <= maxDistanceM && (!best || d < best.distanceM)) best = { event: e, index: i, distanceM: d };
  });
  return best;
}

/** The events before and after xM (by position), for cursor stepping. */
export function eventsAround<T extends { xM: number }>(events: readonly T[], xM: number): { before: T | null; after: T | null } {
  let before: T | null = null, after: T | null = null;
  for (const e of events) {
    if (e.xM < xM && (!before || e.xM > before.xM)) before = e;
    if (e.xM > xM && (!after || e.xM < after.xM)) after = e;
  }
  return { before, after };
}

/** How close two cursors / events can be before the tools treat them as one event: 1.5 W + 2 samples (display m). */
export function resolutionM(sor: MeasureSor): number {
  const c = ctxOf(sor);
  return D.selfPulses * c.W + D.gapSamples * c.dx;
}
