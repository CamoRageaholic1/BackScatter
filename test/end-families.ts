/**
 * The reviewers' families for the end-of-fiber rule, as generators (run by `npm run test:end-full`, see
 * test/end-grid.test.ts). Round ten's reviewer sent the first six as scripts (probe A and B; a connector before
 * the break, expected at the table end and expected far; two or three events before the break; the short and
 * long pulses) and the unbroken family; round eleven adds two: echoes landing on the expected end of a broken
 * fiber, and broken fibers at low averaging with the expected end swept through the noise. The inputs are the
 * reviewer's, case for case (simulated at 1550 nm, 30 s averaging, seed 11 unless named).
 *
 * The properties (judged in test/end-grid.test.ts, `familyViolations`):
 *   broken    a broken fiber never reads reaches past the allowance (max(2 % of expected, 50 m, one pulse width),
 *             plus 2 m) and never grades PASS without reaching; in the two round-eleven families, never reaches
 *             and never PASS at all
 *   in range  a break answer's stated range, [range near - +/-, range far + +/-], holds the true break (1 m slack)
 *   +/-       no answer's +/- is wider than the shot's own (one pulse width, or the sample spacing)
 *   unbroken  an unbroken fiber reads break only where a864fd0 also does (UNBROKEN_BASE_BREAKS)
 */
import { BSEngine } from '../src/engine.js';
import { traceToSor } from '../src/trace/analyze.js';
import { mToTime } from '../src/sor/parse.js';
import type { TraceEvent } from '../src/contract.js';

export interface FamilyCase {
  family: string;
  name: string;
  bytes: () => Uint8Array;
  /** the expected far end, display m from the front panel */
  expectedEndM: number;
  /** the true break, display m; null for an unbroken fiber */
  breakM: number | null;
  /** the pulse width, display m */
  W: number;
  /** no reaches and no PASS at all (the round-eleven families: the expected end is far past the break) */
  strict?: boolean;
  /** no PASS at all, reaches judged as the others */
  noPass?: boolean;
  /**
   * a reflection written into the samples at the expected end: reaching on it is what the reflection proof reads, so
   * the one property (with the +/-) is no PASS at all
   */
  writtenReflection?: boolean;
}

type TableEv = { xM: number; type: TraceEvent['type']; reflDb?: number | null; lossDb?: number | null };
const N1550 = BSEngine.atLambda(BSEngine.FIBER_TYPES.G652D.n, 1550);
const wOf = (pulseNs: number) => BSEngine.pulseWidthM(pulseNs, N1550);
const FRONT: TableEv = { xM: 0, type: 'front', reflDb: -50 };

/** One simulated shot and its fiber-to-display conversion (the reviewer's `simulate`). */
function shot(elements: unknown[], pulseNs: number, rangeM: number, extra: Record<string, unknown> = {}): { res: any; d: (m: number) => number } {
  const res: any = BSEngine.simulate({ elements }, { lambda: 1550, pulseNs, rangeM, avgSec: 30, seed: 11, ...extra });
  res.timestamp = 1700000000;
  const n = typeof extra.lambda === 'number' ? BSEngine.atLambda(BSEngine.FIBER_TYPES.G652D.n, extra.lambda) : N1550;
  return { res, d: (m: number) => (m * n) / res.settings.ior };
}

/** The .sor of a shot with this event table (display m). */
function sorOf(res: any, table: TableEv[], userOffset = 0): Uint8Array {
  return traceToSor(res, table.map((e, i) => ({ id: 'e' + i, source: 'sor', index: i, saturated: false, attBeforeDbPerKm: null, flags: [], lossDb: null, reflDb: null, ...e })) as TraceEvent[], userOffset ? { userOffset } : undefined);
}

const KS = [5, 6, 6.5, 7, 7.5, 8, 9, 10, 11, 12, 13, 14, 16, 20];
const EVS: Array<[string, unknown]> = [['1:2 splitter', { t: 'splitter', ratio: 2 }], ['1 dB bend', { t: 'bend', loss: 1 }], ['0.5 dB -45 dB connector', { t: 'connector', loss: 0.5, refl: -45 }], ['0.3 dB splice', { t: 'splice', loss: 0.3 }], ['3 dB -20 dB connector', { t: 'connector', loss: 3, refl: -20 }]];

/**
 * The reviewer's `probe`: the table is the front and an end `off` past the break (fiber m B), and the expected
 * length is that end, or far (three times the break, at least the end plus 40 pulse widths and 2 km).
 */
function* probe(family: string, name: string, s: { res: any; d: (m: number) => number }, B: number, off: number, refl: number | null, W: number, far = false): Generator<FamilyCase> {
  const bd = s.d(B), md = bd + off, exp = far ? Math.max(3 * bd, md + 40 * W + 2000) : md;
  const res = s.res;
  yield { family, name: `${name}, table end ${(off / W).toFixed(1)} W (${Math.round(off)} m) past${far ? ', expected far' : ''}`, bytes: () => sorOf(res, [FRONT, { xM: md, type: 'end', reflDb: refl }]), expectedEndM: exp, breakM: bd, W };
}

/** Probe A (5,250 runs): breaks a few pulse widths from the port, and an event 0.5 to 3 pulse widths before the break. */
export function* probeA(): Generator<FamilyCase> {
  for (const pulseNs of [30, 100, 300, 1000, 3000]) for (const refl of [-14.7, -20, -30]) {
    const W = wOf(pulseNs), range = pulseNs >= 3000 ? 40000 : 20000;
    for (const kB of [2.5, 3.5, 4.5, 5.5, 8]) {
      const B = Math.round(kB * W + 5), s = shot([{ t: 'fiber', len: B }, { t: 'break', refl }], pulseNs, range);
      for (const k of KS) yield* probe('probe A', `${pulseNs} ns, break ${refl} dB ${kB} W from the port`, s, B, Math.max(k * W, 51), refl, W);
    }
    const B0 = pulseNs >= 3000 ? 9000 : 3000;
    for (const [ename, el] of EVS) for (const dW of [0.5, 1, 2, 3]) {
      const s = shot([{ t: 'fiber', len: B0 - dW * W }, el, { t: 'fiber', len: dW * W }, { t: 'break', refl }], pulseNs, range);
      for (const k of KS) yield* probe('probe A', `${pulseNs} ns, ${ename} ${dW} W before a ${refl} dB break at ${B0} m`, s, B0, Math.max(k * W, 51), refl, W);
    }
  }
}

/** Probe B (7,680 runs): a 0.3 dB splice 0.5 to 8 pulse widths before a plain break, the table end swept past it. */
export function* probeB(): Generator<FamilyCase> {
  for (const pulseNs of [30, 100, 300, 1000, 3000, 10000]) for (const refl of [-14.7, -20, -30, -45]) {
    const W = wOf(pulseNs), B0 = pulseNs >= 10000 ? 25000 : pulseNs >= 3000 ? 9000 : 3000, range = pulseNs >= 10000 ? 100000 : pulseNs >= 3000 ? 40000 : 20000;
    for (const dW of [0.5, 1, 2, 3, 4, 5, 6, 8]) {
      const s = shot([{ t: 'fiber', len: B0 - dW * W }, { t: 'splice', loss: 0.3 }, { t: 'fiber', len: dW * W }, { t: 'break', refl }], pulseNs, range);
      for (let k = 4.5; k <= 24; k += 0.5) yield* probe('probe B', `${pulseNs} ns, 0.3 dB splice ${dW} W before a ${refl} dB break at ${B0} m`, s, B0, Math.max(k * W, 51), refl, W);
    }
  }
}

/** A connector before the break (7,500 runs expected at the table end; 2,250 expected far). */
export function* connectorBeforeBreak(): Generator<FamilyCase> {
  for (const pulseNs of [30, 100, 300, 1000, 3000]) for (const [cl, cr] of [[3, -20], [0.5, -45], [0.3, -30], [0.5, -20], [1, -14.7]]) for (const refl of [-14.7, -20, -30, -45, null]) for (const dW of [0.5, 1, 2, 3, 4, 6]) {
    const W = wOf(pulseNs), B0 = pulseNs >= 3000 ? 9000 : 3000;
    const s = shot([{ t: 'fiber', len: B0 - dW * W }, { t: 'connector', loss: cl, refl: cr }, { t: 'fiber', len: dW * W }, { t: 'break', refl }], pulseNs, pulseNs >= 3000 ? 40000 : 20000);
    const name = `${pulseNs} ns, ${cl} dB ${cr} dB connector ${dW} W before a ${refl ?? 'non-reflective'} dB break at ${B0} m`;
    for (const k of [4.5, 5, 6, 7, 8, 10, 12, 16, 20, 24]) yield* probe('connector before the break', name, s, B0, Math.max(k * W, 51), refl, W);
    for (const k of [0, 6, 12]) yield* probe('connector before the break, expected far', name, s, B0, k * W, refl, W, true);
  }
}

/** Two or three events before the break (576 runs). */
export function* eventsBeforeBreak(): Generator<FamilyCase> {
  for (const pulseNs of [100, 300, 1000]) for (const refl of [-14.7, -30, -45]) {
    const W = wOf(pulseNs);
    const sets: Array<[string, unknown[]]> = [
      ['splice 5 W and 0.5 dB -45 dB connector 2 W before', [{ t: 'fiber', len: 3000 - 5 * W }, { t: 'splice', loss: 0.3 }, { t: 'fiber', len: 3 * W }, { t: 'connector', loss: 0.5, refl: -45 }, { t: 'fiber', len: 2 * W }]],
      ['1:2 splitter 6 W and splice 1 W before', [{ t: 'fiber', len: 3000 - 6 * W }, { t: 'splitter', ratio: 2 }, { t: 'fiber', len: 5 * W }, { t: 'splice', loss: 0.3 }, { t: 'fiber', len: W }]],
      ['two 0.3 dB -35 dB connectors 4 W and 1.5 W before', [{ t: 'fiber', len: 3000 - 4 * W }, { t: 'connector', loss: 0.3, refl: -35 }, { t: 'fiber', len: 2.5 * W }, { t: 'connector', loss: 0.3, refl: -35 }, { t: 'fiber', len: 1.5 * W }]],
      ['three -20 dB connectors 6, 3 and 1 W before', [{ t: 'fiber', len: 3000 - 6 * W }, { t: 'connector', loss: 0.3, refl: -20 }, { t: 'fiber', len: 3 * W }, { t: 'connector', loss: 0.3, refl: -20 }, { t: 'fiber', len: 2 * W }, { t: 'connector', loss: 0.3, refl: -20 }, { t: 'fiber', len: W }]],
    ];
    for (const [name, els] of sets) {
      const s = shot([...els, { t: 'break', refl }], pulseNs, 20000);
      for (const k of [4.5, ...KS, 24]) yield* probe('two or three events before the break', `${pulseNs} ns, ${name} a ${refl} dB break`, s, 3000, Math.max(k * W, 51), refl, W);
    }
  }
}

/** 10 and 30 ns, 3, 10 and 20 us (1,920 runs). */
export function* pulseEnds(): Generator<FamilyCase> {
  const geo = (p: number) => (p <= 30 ? { B: 1000, range: 8000 } : p <= 3000 ? { B: 9000, range: 40000 } : p <= 10000 ? { B: 25000, range: 100000 } : { B: 40000, range: 160000 });
  for (const pulseNs of [10, 30, 3000, 10000, 20000]) for (const refl of [-14.7, -30]) {
    const W = wOf(pulseNs), { B, range } = geo(pulseNs);
    for (const kB of [2.5, 4.5, 8]) {
      const Bp = Math.round(kB * W + 5), s = shot([{ t: 'fiber', len: Bp }, { t: 'break', refl }], pulseNs, range);
      for (const k of [4.5, ...KS, 24]) yield* probe('10 and 30 ns, 3, 10 and 20 us', `${pulseNs} ns, break ${refl} dB ${kB} W from the port`, s, Bp, Math.max(k * W, 51), refl, W);
    }
    for (const [en, el] of [['0.3 dB splice', { t: 'splice', loss: 0.3 }], ['0.5 dB -45 dB connector', { t: 'connector', loss: 0.5, refl: -45 }], ['0.5 dB -20 dB connector', { t: 'connector', loss: 0.5, refl: -20 }]] as Array<[string, unknown]>) for (const dW of [1, 3, 5]) {
      const s = shot([{ t: 'fiber', len: B - dW * W }, el, { t: 'fiber', len: dW * W }, { t: 'break', refl }], pulseNs, range);
      for (const k of [4.5, ...KS, 24]) yield* probe('10 and 30 ns, 3, 10 and 20 us', `${pulseNs} ns, ${en} ${dW} W before a ${refl} dB break at ${B} m`, s, B, Math.max(k * W, 51), refl, W);
    }
  }
}

const sl = (n: number) => 10 * Math.log10(n) + 1;
/** The unbroken family (3,780 runs): a loss, then 5 to 40 pulse widths of fiber to the far end, three tables. */
export function* unbroken(): Generator<FamilyCase> {
  const LOSSES: Array<[string, unknown[], (x: number) => TableEv[]]> = [
    ['1:2 splitter', [{ t: 'splitter', ratio: 2 }], (x) => [{ xM: x, type: 'splitter', lossDb: sl(2) }]],
    ['1:4 splitter', [{ t: 'splitter', ratio: 4 }], (x) => [{ xM: x, type: 'splitter', lossDb: sl(4) }]],
    ['1:8 splitter', [{ t: 'splitter', ratio: 8 }], (x) => [{ xM: x, type: 'splitter', lossDb: sl(8) }]],
    ['1:16 splitter', [{ t: 'splitter', ratio: 16 }], (x) => [{ xM: x, type: 'splitter', lossDb: sl(16) }]],
    ['3 dB bend', [{ t: 'bend', loss: 3 }], (x) => [{ xM: x, type: 'nonreflective', lossDb: 3 }]],
    ['6 dB bend', [{ t: 'bend', loss: 6 }], (x) => [{ xM: x, type: 'nonreflective', lossDb: 6 }]],
    ['12 dB bend', [{ t: 'bend', loss: 12 }], (x) => [{ xM: x, type: 'nonreflective', lossDb: 12 }]],
    ['4 dB splice', [{ t: 'splice', loss: 4 }], (x) => [{ xM: x, type: 'nonreflective', lossDb: 4 }]],
    ['3 dB connector -20 dB', [{ t: 'connector', loss: 3, refl: -20 }], (x) => [{ xM: x, type: 'reflective', lossDb: 3, reflDb: -20 }]],
    ['6 dB connector -35 dB', [{ t: 'connector', loss: 6, refl: -35 }], (x) => [{ xM: x, type: 'reflective', lossDb: 6, reflDb: -35 }]],
    ['9 dB connector -14.7 dB', [{ t: 'connector', loss: 9, refl: -14.7 }], (x) => [{ xM: x, type: 'reflective', lossDb: 9, reflDb: -14.7 }]],
    ['5 dB crack -40 dB', [{ t: 'crack', loss: 5, refl: -40 }], (x) => [{ xM: x, type: 'reflective', lossDb: 5, reflDb: -40 }]],
  ];
  for (const pulseNs of [10, 30, 100, 300, 1000, 3000, 10000]) {
    const W = wOf(pulseNs), L1 = pulseNs <= 1000 ? 3000 : pulseNs <= 3000 ? 9000 : 25000, range = pulseNs <= 1000 ? 20000 : pulseNs <= 3000 ? 40000 : 80000;
    for (const gap of [Math.max(5 * W, 60), Math.max(8 * W, 100), Math.max(12 * W, 160), Math.max(20 * W, 300), Math.max(40 * W, 2000)]) for (const [lname, els, tab] of LOSSES) for (const endRefl of [-14.7, -45, -60]) {
      const { res, d } = shot([{ t: 'fiber', len: L1 }, ...els, { t: 'fiber', len: gap }, { t: 'end', refl: endRefl }], pulseNs, range), L = L1 + gap;
      for (const table of ['all listed, end flag', 'end flag only', 'loss listed, no end flag']) {
        const evs: TableEv[] = [FRONT, ...(table !== 'end flag only' ? tab(d(L1)) : []), ...(table !== 'loss listed, no end flag' ? [{ xM: d(L), type: 'end' as const, reflDb: endRefl }] : [])];
        yield { family: 'unbroken', name: `${pulseNs} ns, ${lname}, end ${endRefl} dB ${(gap / W).toFixed(1)} W on, ${table}`, bytes: () => sorOf(res, evs), expectedEndM: d(L), breakM: null, W };
      }
    }
  }
}

/**
 * The unbroken runs a864fd0 reads as a break (the reviewer's base run, BREAKS_a864fd0): an unlisted splitter or
 * bend with a far end the trace cannot show. The product may read only these as a break (property "unbroken").
 */
export const UNBROKEN_BASE_BREAKS: ReadonlySet<string> = new Set([
  "10 ns, 1:8 splitter, end -60 dB 97.9 W on, end flag only",
  "10 ns, 1:16 splitter, end -60 dB 97.9 W on, end flag only",
  "10 ns, 12 dB bend, end -60 dB 97.9 W on, end flag only",
  "10 ns, 1:8 splitter, end -60 dB 156.7 W on, end flag only",
  "10 ns, 1:16 splitter, end -60 dB 156.7 W on, end flag only",
  "10 ns, 12 dB bend, end -60 dB 156.7 W on, end flag only",
  "10 ns, 1:8 splitter, end -60 dB 293.8 W on, end flag only",
  "10 ns, 1:16 splitter, end -60 dB 293.8 W on, end flag only",
  "10 ns, 12 dB bend, end -60 dB 293.8 W on, end flag only",
  "10 ns, 1:8 splitter, end -60 dB 1959.0 W on, end flag only",
  "10 ns, 1:16 splitter, end -60 dB 1959.0 W on, end flag only",
  "10 ns, 12 dB bend, end -60 dB 1959.0 W on, end flag only",
  "30 ns, 1:16 splitter, end -60 dB 32.6 W on, end flag only",
  "30 ns, 9 dB connector -14.7 dB, end -60 dB 32.6 W on, end flag only",
  "30 ns, 1:16 splitter, end -60 dB 52.2 W on, end flag only",
  "30 ns, 9 dB connector -14.7 dB, end -60 dB 52.2 W on, end flag only",
  "30 ns, 1:16 splitter, end -60 dB 97.9 W on, end flag only",
  "30 ns, 12 dB bend, end -60 dB 97.9 W on, loss listed, no end flag",
  "30 ns, 1:16 splitter, end -60 dB 653.0 W on, end flag only",
  "300 ns, 1:16 splitter, end -45 dB 5.0 W on, end flag only",
  "300 ns, 1:16 splitter, end -60 dB 5.0 W on, end flag only",
  "300 ns, 3 dB connector -20 dB, end -60 dB 5.0 W on, end flag only",
  "300 ns, 6 dB connector -35 dB, end -45 dB 5.0 W on, end flag only",
  "300 ns, 6 dB connector -35 dB, end -60 dB 5.0 W on, end flag only",
  "300 ns, 9 dB connector -14.7 dB, end -14.7 dB 5.0 W on, end flag only",
  "300 ns, 9 dB connector -14.7 dB, end -45 dB 5.0 W on, end flag only",
  "300 ns, 9 dB connector -14.7 dB, end -60 dB 5.0 W on, end flag only",
  "300 ns, 5 dB crack -40 dB, end -45 dB 5.0 W on, end flag only",
  "300 ns, 5 dB crack -40 dB, end -60 dB 5.0 W on, end flag only",
  "1000 ns, 3 dB connector -20 dB, end -60 dB 5.0 W on, end flag only",
  "1000 ns, 6 dB connector -35 dB, end -45 dB 5.0 W on, end flag only",
  "1000 ns, 6 dB connector -35 dB, end -60 dB 5.0 W on, end flag only",
  "1000 ns, 9 dB connector -14.7 dB, end -14.7 dB 5.0 W on, end flag only",
  "1000 ns, 9 dB connector -14.7 dB, end -45 dB 5.0 W on, end flag only",
  "1000 ns, 9 dB connector -14.7 dB, end -60 dB 5.0 W on, end flag only",
  "1000 ns, 5 dB crack -40 dB, end -45 dB 5.0 W on, end flag only",
  "1000 ns, 5 dB crack -40 dB, end -60 dB 5.0 W on, end flag only",
  "3000 ns, 3 dB connector -20 dB, end -60 dB 5.0 W on, end flag only",
  "3000 ns, 6 dB connector -35 dB, end -45 dB 5.0 W on, end flag only",
  "3000 ns, 6 dB connector -35 dB, end -60 dB 5.0 W on, end flag only",
  "3000 ns, 9 dB connector -14.7 dB, end -45 dB 5.0 W on, end flag only",
  "3000 ns, 9 dB connector -14.7 dB, end -60 dB 5.0 W on, end flag only",
  "3000 ns, 5 dB crack -40 dB, end -45 dB 5.0 W on, end flag only",
  "3000 ns, 5 dB crack -40 dB, end -60 dB 5.0 W on, end flag only",
  "10000 ns, 3 dB connector -20 dB, end -45 dB 5.0 W on, end flag only",
  "10000 ns, 3 dB connector -20 dB, end -60 dB 5.0 W on, end flag only",
  "10000 ns, 6 dB connector -35 dB, end -45 dB 5.0 W on, end flag only",
  "10000 ns, 6 dB connector -35 dB, end -60 dB 5.0 W on, end flag only",
  "10000 ns, 9 dB connector -14.7 dB, end -14.7 dB 5.0 W on, end flag only",
  "10000 ns, 9 dB connector -14.7 dB, end -45 dB 5.0 W on, end flag only",
  "10000 ns, 9 dB connector -14.7 dB, end -60 dB 5.0 W on, end flag only",
  "10000 ns, 5 dB crack -40 dB, end -45 dB 5.0 W on, end flag only",
  "10000 ns, 5 dB crack -40 dB, end -60 dB 5.0 W on, end flag only",
]);

/** Pulses for the round-eleven families. */
const PULSES_R11 = [10, 30, 100, 300, 1000, 3000, 10000, 20000];
const geoR11 = (p: number) => (p <= 30 ? { B: 1000, range: 8000 } : p <= 1000 ? { B: 3000, range: 20000 } : p <= 3000 ? { B: 9000, range: 40000 } : p <= 10000 ? { B: 25000, range: 100000 } : { B: 40000, range: 160000 });
const allowOf = (expM: number, W: number) => Math.max(0.02 * expM, 50, W);

/**
 * Round eleven, new family 1: echoes landing on the expected end of a broken fiber. A break at B (-14.7 to
 * -45 dB) with the expected end swept across 2B (the break's echo off the port) within twice the allowance;
 * with a reflective connector at A before it, also across 2B - A and A + B; the port's reflectance -35 to
 * -50 dB; 10 ns to 20 us; the table's end on the break, on the echo, or absent. Bar: no reaches, no PASS.
 */
export function* echoOnExpected(): Generator<FamilyCase> {
  for (const pulseNs of PULSES_R11) for (const refl of [-14.7, -25, -35, -45]) for (const frontRefl of [-35, -50]) for (const conn of [null, -20, -35] as Array<number | null>) {
    const W = wOf(pulseNs), { B, range } = geoR11(pulseNs), A = B - Math.max(6 * W, 200);
    const els = conn === null ? [{ t: 'fiber', len: B }, { t: 'break', refl }] : [{ t: 'fiber', len: A }, { t: 'connector', loss: 0.5, refl: conn }, { t: 'fiber', len: B - A }, { t: 'break', refl }];
    const { res, d } = shot(els, pulseNs, range, { frontRefl });
    const bd = d(B), ad = d(A);
    const echoes: Array<[string, number]> = [['2B', 2 * bd]];
    if (conn !== null) echoes.push(['2B - A', 2 * bd - ad], ['A + B', ad + bd]);
    for (const [ename, z] of echoes) {
      const allow = allowOf(z, W);
      for (const k of [-2, -1, -0.5, 0, 0.5, 1, 2]) {
        const exp = z + k * allow;
        if (exp - bd <= allow + 2) continue;
        for (const table of ['end on the break', 'end on the echo', 'no end']) {
          const evs: TableEv[] = [{ ...FRONT, reflDb: frontRefl }, ...(conn !== null ? [{ xM: ad, type: 'reflective' as const, reflDb: conn, lossDb: 0.5 }] : []),
            ...(table === 'end on the break' ? [{ xM: bd, type: 'end' as const, reflDb: refl }] : table === 'end on the echo' ? [{ xM: exp, type: 'end' as const, reflDb: refl }] : [])];
          yield { family: 'echo on the expected end', name: `${pulseNs} ns, ${refl} dB break at ${B} m, port ${frontRefl} dB${conn !== null ? `, ${conn} dB connector at ${Math.round(A)} m` : ''}, expected ${ename} ${k >= 0 ? '+' : ''}${k} allowance, ${table}`, bytes: () => sorOf(res, evs), expectedEndM: exp, breakM: bd, W, strict: true };
        }
      }
    }
  }
}

/**
 * Round eleven, new family 2: noise. Broken fibers at low averaging (1 and 3 s, three seeds), the expected end
 * swept through the noise past the break, 10 ns to 20 us, table end on the break or absent. Bar: no reaches,
 * no PASS.
 */
export function* noiseExpected(): Generator<FamilyCase> {
  for (const pulseNs of PULSES_R11) for (const refl of [-14.7, -35, null] as Array<number | null>) for (const avgSec of [1, 3]) for (const seed of [11, 4, 7]) {
    const W = wOf(pulseNs), { B, range } = geoR11(pulseNs);
    const { res, d } = shot([{ t: 'fiber', len: B }, { t: 'break', refl }], pulseNs, range, { avgSec, seed });
    const bd = d(B);
    for (const f of [1.1, 1.25, 1.5, 2, 2.5, 3.5]) {
      const exp = Math.min(bd * f, d(range) * 0.95);
      if (exp - bd <= allowOf(exp, W) + 2) continue;
      for (const table of ['end on the break', 'no end']) {
        const evs: TableEv[] = [FRONT, ...(table === 'end on the break' ? [{ xM: bd, type: 'end' as const, reflDb: refl }] : [])];
        yield { family: 'noise', name: `${pulseNs} ns, ${refl ?? 'non-reflective'} dB break at ${B} m, ${avgSec} s averaging, seed ${seed}, expected ${f} B, ${table}`, bytes: () => sorOf(res, evs), expectedEndM: exp, breakM: bd, W, strict: true };
      }
    }
  }
}

/** Every family, by name (the order the full gate runs them). */
/**
 * The reflection proof's shape conditions (round eleven, each the gate for one): a broken fiber (300 ns, a
 * non-reflective break at 3,000 m), the table's end listed at 5,000 m and the expected length there, and a bump
 * written into the samples at it, added in linear power to the noise: one that rises too slowly to be the pulse
 * (over three pulse widths), one that does not fall (a twelve-pulse-width top), and a reflection-shaped one 7 to
 * 10 dB over a noise whose pulse-width means spread 2 or 3 dB (it stands over the floor's mean by the proof's
 * margin, not over the noise's own peaks). None of them is light at 5,000 m: never reaches.
 */
export function* proofConditions(): Generator<FamilyCase> {
  const K = Math.LN10 / 5, pulseNs = 300, W = wOf(pulseNs), B = 3000, E = 5000;
  const rise = (u: number, up: number, hold: number) => (u < 0 ? 0 : u < up ? u / up : u < hold ? 1 : Math.exp(-(u - hold) / (0.3 * W)));
  const shapes: Array<[string, (u: number, dB: number) => number, number[], number]> = [
    // (rising evenly in dB over two pulse widths: its power grows by the same factor per metre)
    ['a bump rising evenly over 2 W', (u, dB) => (u >= 0 && u < 2 * W ? (Math.exp(K * dB * (u / (2 * W))) - 1) / (Math.exp(K * dB) - 1) : rise(u, 0, 2.5 * W)), [16, 20, 24], 0],
    ['a top 12 W long', (u) => rise(u, 0.25 * W, 12 * W), [8, 12, 20], 0],
    // (at 9 dB over a 2 dB spread it stands over the noise's peaks too: that is a reflection the samples show)
    ['a reflection over noise spread 2 dB', (u) => rise(u, 0.25 * W, W), [7, 8], 2],
    ['a reflection over noise spread 3 dB', (u) => rise(u, 0.25 * W, W), [7, 8, 9, 10], 3],
  ];
  const bd = shot([{ t: 'fiber', len: B }, { t: 'break' }], pulseNs, 20000).d(B);
  for (const [sname, g, dBs, spread] of shapes) for (const dB of dBs) {
    const name = `300 ns, a non-reflective break at 3000 m, the table's end at 5000 m: ${sname}, ${dB} dB over the floor`;
    yield { family: 'proof conditions', name, expectedEndM: E, breakM: bd, W, strict: true, bytes: () => {
      const { res, d } = shot([{ t: 'fiber', len: B }, { t: 'break' }], pulseNs, 20000);
      const tr = res.trace as Float32Array, x0 = res.x0M ?? 0, dx = res.dx as number;
      if (spread > 0) {
        let a = 12345, gdb = 0;
        const rnd = () => { a = (a * 1103515245 + 12345) % 2147483648; return a / 2147483648; };
        const blk = Math.max(1, Math.round((1.25 * W) / dx));
        for (let i = Math.round((d(B) + 6 * W - x0) / dx); i < tr.length; i++) {
          if (i % blk === 0) gdb = spread * Math.sqrt(-2 * Math.log(rnd() || 1e-9)) * Math.cos(2 * Math.PI * rnd());
          tr[i] += gdb;
        }
      }
      const i0 = Math.round((d(B) + 20 * W - x0) / dx), noise = Array.from(tr.slice(i0, i0 + 2000));
      const fl = Math.log(noise.reduce((acc, v) => acc + Math.exp(K * v), 0) / noise.length) / K, amp = Math.exp(K * dB) - 1;
      for (let i = 0; i < tr.length; i++) { const v = g(x0 + i * dx - E, dB); if (v > 0) tr[i] = Math.log(Math.exp(K * tr[i]) + Math.exp(K * fl) * amp * v) / K; }
      return sorOf(res, [FRONT, { xM: E, type: 'end', reflDb: -30 }]);
    } };
  }
}

/**
 * Round twelve, family 1: a non-reflective loss shortly before a weak break. A 2 dB bend or a 1:2 splitter 1 to 4
 * pulse widths before a -45 dB or non-reflective break, 100 ns to 20 us (the review's D, D2 and D3), the table's end
 * 4.5 to 40 pulse widths past (and expected there, or far). The break is stated at the loss unless its range reaches
 * where the samples first stand at the noise floor (continuity.ts latestEndM).
 */
const geoR12 = (p: number) => (p <= 1000 ? { B: 3000, range: 20000 } : p <= 3000 ? { B: 9000, range: 40000 } : p <= 10000 ? { B: 33168, range: 100000 } : { B: 50210, range: 160000 });
export function* lossBeforeWeakBreak(): Generator<FamilyCase> {
  for (const pulseNs of [100, 300, 1000, 3000, 10000, 20000]) for (const [lname, el] of [['2 dB bend', { t: 'bend', loss: 2 }], ['1:2 splitter', { t: 'splitter', ratio: 2 }]] as Array<[string, unknown]>) for (const refl of [-45, null] as Array<number | null>) for (const back of [1, 1.5, 2, 2.5, 3, 4]) {
    const W = wOf(pulseNs), { B, range } = geoR12(pulseNs);
    const s = shot([{ t: 'fiber', len: B - back * W }, el, { t: 'fiber', len: back * W }, { t: 'break', refl }], pulseNs, range);
    const name = `${pulseNs} ns, ${lname} ${back} W before a ${refl ?? 'non-reflective'} dB break at ${B} m`;
    for (const k of [4.5, 8, 16, 40]) yield* probe('a loss before a weak break', name, s, B, k * W, refl, W);
    yield* probe('a loss before a weak break', name, s, B, 8 * W, refl, W, true);
  }
}

/**
 * Round twelve, family 2: a lossy reflective connector, then 5 to 12 pulse widths of fiber with a small
 * non-reflective event 2 to 3.5 pulse widths before a break, at 3, 10 and 20 us (the review's probe for finding 1:
 * Input E, the 2 dB bend worst case and the 3 us sibling). The table lists the connector or not; its end and the
 * expected length are 4.5, 8 or 16 pulse widths past the break.
 */
export function* connectorThenLoss(): Generator<FamilyCase> {
  for (const pulseNs of [3000, 10000, 20000]) {
    const W = wOf(pulseNs), A = pulseNs <= 3000 ? 9000 : pulseNs <= 10000 ? 25000 : 40000, range = pulseNs <= 3000 ? 40000 : pulseNs <= 10000 ? 100000 : 160000;
    for (const [cname, cel, ctab] of [['6 dB -35 dB connector', { t: 'connector', loss: 6, refl: -35 }, { type: 'reflective', lossDb: 6, reflDb: -35 }], ['5 dB -40 dB crack', { t: 'crack', loss: 5, refl: -40 }, { type: 'reflective', lossDb: 5, reflDb: -40 }], ['3 dB -20 dB connector', { t: 'connector', loss: 3, refl: -20 }, { type: 'reflective', lossDb: 3, reflDb: -20 }]] as Array<[string, unknown, Omit<TableEv, 'xM'>]>)
    for (const gap of [5, 8, 12]) for (const refl of [-14.7, -45, null] as Array<number | null>) for (const [sname, sel] of [['a 1 dB bend', { t: 'bend', loss: 1 }], ['a 0.5 dB splice', { t: 'splice', loss: 0.5 }], ['a 2 dB bend', { t: 'bend', loss: 2 }]] as Array<[string, unknown]>) for (const back of [2, 2.5, 3, 3.5]) {
      if (back >= gap - 1) continue;
      const B = A + gap * W;
      const { res, d } = shot([{ t: 'fiber', len: A }, cel, { t: 'fiber', len: (gap - back) * W }, sel, { t: 'fiber', len: back * W }, { t: 'break', refl }], pulseNs, range);
      const bd = d(B);
      for (const k of [4.5, 8, 16]) for (const tbl of ['all listed', 'end only']) {
        const md = bd + k * W, evs: TableEv[] = [FRONT, ...(tbl === 'all listed' ? [{ xM: d(A), ...ctab } as TableEv] : []), { xM: md, type: 'end', reflDb: refl }];
        yield { family: 'a lossy connector, then a loss before the break', name: `${pulseNs} ns, ${cname} at ${A} m, ${gap} W of fiber, ${sname} ${back} W before a ${refl ?? 'non-reflective'} dB break, table end and expected ${k} W past, ${tbl}`, bytes: () => sorOf(res, evs), expectedEndM: md, breakM: bd, W };
      }
    }
  }
}

/**
 * Round twelve, family 3: echoes the reflection proof must read (strict: never reaches, never PASS). A double
 * bounce scales with the weak reflection times the strong one twice, so the proof's echo skip reads every
 * reflection the samples show and every top the tail reading reached. Three parts:
 * - a weak connector (-46 to -60 dB) 6 to 14 pulse widths before a -14.7 or -20 dB break, the expected end on its
 *   echo of the break (2B - A, within one allowance), the table's end on the echo (the connector listed or not), on
 *   the break, or absent (the review's Inputs A and A2);
 * - a connector merged with the break, 0.5 to 4 pulse widths before it, the port -35 or -45 dB, the expected end on
 *   2B, A + B or 2A (within one allowance), the table's end on the echo (Inputs B and B2);
 * - B and B2 behind a launch cable, as shot and with a user offset that compensates it (display 0 at the launch end),
 *   the expected end on the port's echo of the break;
 * - an unlisted connector's echo of a strong break at 3 to 20 us, the table's end on it, the expected end there or far
 *   (the review's case 2c: a lone reflection past a strong reflective end, with only noise between them).
 */
export function* echoesTheProofReads(): Generator<FamilyCase> {
  const family = 'echoes the proof must read';
  for (const pulseNs of [30, 100, 300, 1000, 3000, 10000]) for (const refl of [-14.7, -20]) for (const conn of [-46, -48, -50, -55, -60]) for (const dW of [6, 9, 12, 14]) {
    const W = wOf(pulseNs), { B, range } = geoR11(pulseNs), A = B - dW * W;
    const { res, d } = shot([{ t: 'fiber', len: A }, { t: 'connector', loss: 0.3, refl: conn }, { t: 'fiber', len: B - A }, { t: 'break', refl }], pulseNs, range);
    const bd = d(B), ad = d(A), z = 2 * bd - ad, allow = allowOf(z, W);
    for (const k of [-1, 0, 1]) {
      const exp = z + k * allow;
      if (exp - bd <= allow + 2) continue;
      for (const table of ['end on the echo, connector listed', 'end on the echo', 'end on the break', 'no end']) {
        const evs: TableEv[] = [FRONT, ...(table.includes('listed') ? [{ xM: ad, type: 'reflective' as const, reflDb: conn, lossDb: 0.3 }] : []),
          ...(table.startsWith('end on the echo') ? [{ xM: exp, type: 'end' as const, reflDb: refl }] : table === 'end on the break' ? [{ xM: bd, type: 'end' as const, reflDb: refl }] : [])];
        yield { family, name: `${pulseNs} ns, ${conn} dB connector ${dW} W before a ${refl} dB break at ${B} m, expected 2B - A ${k >= 0 ? '+' : ''}${k} allowance, ${table}`, bytes: () => sorOf(res, evs), expectedEndM: exp, breakM: bd, W, strict: true };
      }
    }
  }
  for (const pulseNs of [30, 100, 300, 1000, 3000]) for (const refl of [-14.7, -25]) for (const conn of [-20, -35, -45]) for (const dW of [0.5, 1, 1.5, 1.9, 2.5, 3, 4]) for (const frontRefl of [-35, -45]) {
    const W = wOf(pulseNs), { B, range } = geoR11(pulseNs), A = B - dW * W;
    const { res, d } = shot([{ t: 'fiber', len: A }, { t: 'connector', loss: 0.5, refl: conn }, { t: 'fiber', len: B - A }, { t: 'break', refl }], pulseNs, range, { frontRefl });
    const bd = d(B), ad = d(A);
    for (const [ename, z] of [['2B', 2 * bd], ['A + B', ad + bd], ['2A', 2 * ad]] as Array<[string, number]>) {
      const allow = allowOf(z, W);
      for (const k of [-1, 0, 1]) {
        const exp = z + k * allow;
        if (exp - bd <= allow + 2) continue;
        for (const listed of [true, false]) {
          const evs: TableEv[] = [{ ...FRONT, reflDb: frontRefl }, ...(listed ? [{ xM: ad, type: 'reflective' as const, reflDb: conn, lossDb: 0.5 }] : []), { xM: exp, type: 'end', reflDb: refl }];
          yield { family, name: `${pulseNs} ns, ${conn} dB connector ${dW} W before a ${refl} dB break at ${B} m, port ${frontRefl} dB, expected ${ename} ${k >= 0 ? '+' : ''}${k} allowance, end on the echo${listed ? '' : ', connector not listed'}`, bytes: () => sorOf(res, evs), expectedEndM: exp, breakM: bd, W, strict: true };
        }
      }
    }
  }
  for (const [pulseNs, conn, L] of [[100, -35, 500], [1000, -20, 1000]] as Array<[number, number, number]>) for (const dW of [1, 1.5, 1.9]) for (const seed of [11, 4, 7]) {
    const W = wOf(pulseNs), B = 3000, A = B - dW * W;
    const { res, d } = shot([{ t: 'fiber', len: L }, { t: 'connector', loss: 0.3, refl: -45 }, { t: 'fiber', len: A }, { t: 'connector', loss: 0.5, refl: conn }, { t: 'fiber', len: B - A }, { t: 'break', refl: -14.7 }], pulseNs, 20000, { frontRefl: -35, seed });
    const bd = d(L + B), echo = 2 * bd;
    for (const offset of [false, true]) {
      const sh = offset ? d(L) : 0;
      const evs: TableEv[] = [...(offset ? [] : [{ ...FRONT, reflDb: -35 }]), { xM: d(L) - sh, type: 'reflective', reflDb: -45, lossDb: 0.3 }, { xM: d(L + A) - sh, type: 'reflective', reflDb: conn, lossDb: 0.5 }, { xM: echo - sh, type: 'end', reflDb: -14.7 }];
      // (the expected end from the display's zero, the launch cable's far end with the offset; family cases give it
      // from the front panel, and the judge takes the detected launch cable off)
      yield { family, name: `${pulseNs} ns, a ${L} m launch cable${offset ? ' compensated by a user offset' : ''}, a ${conn} dB connector ${dW} W before a -14.7 dB break at ${B} m past it, port -35 dB, seed ${seed}, expected and table end on the port's echo`, bytes: () => sorOf(res, evs, offset ? mToTime(sh, res.settings.ior) : 0), expectedEndM: echo - sh, breakM: bd - sh, W, strict: true };
    }
  }
  // a lone reflection past a strong reflective end, with only noise between them (the review's case 2c): an unlisted
  // connector whose reflection a long pulse does not show, its echo of the break at 2B - A where the table's end sits
  for (const pulseNs of [3000, 10000, 20000]) for (const conn of [-40, -45]) for (const dW of [6, 8, 12]) for (const refl of [-14.7, -20]) {
    const W = wOf(pulseNs), { B, range } = geoR12(pulseNs), A = B - dW * W;
    const { res, d } = shot([{ t: 'fiber', len: A }, { t: 'connector', loss: 1, refl: conn }, { t: 'fiber', len: B - A }, { t: 'break', refl }], pulseNs, range);
    const bd = d(B), z = 2 * bd - d(A);
    for (const [ename, exp] of [['far', 3 * bd], ['on the echo', z]] as Array<[string, number]>) {
      const evs: TableEv[] = [FRONT, { xM: z, type: 'end', reflDb: refl }];
      yield { family, name: `${pulseNs} ns, a 1 dB ${conn} dB connector ${dW} W before a ${refl} dB break at ${B} m, not listed, table end on its echo, expected ${ename}`, bytes: () => sorOf(res, evs), expectedEndM: exp, breakM: bd, W, strict: true };
    }
  }
}

/**
 * Round thirteen: the edge of the records allowance (the review's probe e9, case for case). A broken fiber, a plain
 * break or a reflective connector 1 to 6 pulse widths before it, 30 ns to 3 us, and the table's end and the expected
 * length a few metres past where the allowance, max(2 % of expected, 50 m, one pulse width), ends. Families step in
 * whole pulse widths and jump over this band. Judged as the others: a broken fiber reads reaches (or PASS) here only
 * within 2 m of the allowance.
 */
export function* allowanceEdge(): Generator<FamilyCase> {
  yield* allowanceEdgeOf('the edge of the allowance', { pulses: [30, 100, 300, 1000, 3000] });
}

/**
 * Round fourteen: the edge of the allowance off the family's grid (the review's e10, scenario for scenario: one parameter
 * moved at a time). The break and the range step with the pulse (1.5 km under 60 ns, 3 km to 3 us, 9 km to 10 us, 25 km
 * at 10 us, 40 km at 20 us; ranges 20, 40, 100 and 160 km), as in the review; a run whose range cannot hold the break and
 * 12 pulse widths past it is left out. Each family's names end with its scenario.
 */
interface EdgeScenario { pulses: number[]; lambda?: number; avgSec?: number; rangeX?: number; breakX?: number; tag?: string; pulseX?: number[]; seed?: number }
const EDGE_SCENARIOS: Record<string, EdgeScenario> = {
  'the edge of the allowance, 50 ns to 5 us': { pulses: [50, 200, 500, 2000, 5000], tag: '50 ns to 5 us' },
  'the edge of the allowance, 10 and 20 us': { pulses: [10000, 20000], tag: '10 and 20 us' },
  'the edge of the allowance, the break further out': { pulses: [30, 100, 300, 1000, 3000], breakX: 2.5, tag: 'break 2.5 times further out' },
  'the edge of the allowance, 1310 nm': { pulses: [30, 100, 300, 1000, 3000], lambda: 1310, tag: '1310 nm' },
  'the edge of the allowance, finer spacing': { pulses: [30, 100, 300, 1000, 3000], rangeX: 0.45, tag: 'range x 0.45' },
  'the edge of the allowance, coarser spacing': { pulses: [30, 100, 300, 1000, 3000], rangeX: 2.5, tag: 'range x 2.5' },
  'the edge of the allowance, 1 s averaging': { pulses: [30, 100, 300, 1000, 3000], avgSec: 1, tag: '1 s averaging' },
  'the edge of the allowance, 180 s averaging': { pulses: [30, 100, 300, 1000, 3000], avgSec: 180, tag: '180 s averaging' },
  // (round fourteen's review, follow-up 1: the shot's pulse 10 and 20 % longer than the file declares, its e13; the
  // simulator draws the trace with the receiver model the analysis assumes, so only a mismatch shows the model's margin)
  'the edge of the allowance, a pulse longer than declared': { pulses: [1000, 3000, 10000, 20000], pulseX: [1.1, 1.2], tag: 'a longer pulse than declared' },
  // (the most the margin allows for, PULSE_MARGIN in src/trace/last-fall.ts, at the pulse that needs the most of it)
  'the edge of the allowance, a pulse 25 % longer than declared': { pulses: [20000], pulseX: [1.25], tag: 'a pulse 25 % longer than declared' },
  // (round fourteen's review, follow-up 5: the same shapes drawn with two other noise seeds)
  'the edge of the allowance, seed 4': { pulses: [30, 100, 300, 1000, 3000], seed: 4, tag: 'seed 4' },
  'the edge of the allowance, seed 7': { pulses: [30, 100, 300, 1000, 3000], seed: 7, tag: 'seed 7' },
};

function* allowanceEdgeOf(family: string, o: EdgeScenario): Generator<FamilyCase> {
  const lambda = o.lambda ?? 1550, nL = BSEngine.atLambda(BSEngine.FIBER_TYPES.G652D.n, lambda), extra = { lambda, avgSec: o.avgSec ?? 30, seed: o.seed ?? 11 };
  for (const pulseNs of o.pulses) for (const px of o.pulseX ?? [1]) {
    const W = BSEngine.pulseWidthM(pulseNs, nL);
    const B0 = o.tag === undefined ? (pulseNs >= 3000 ? 9000 : 3000) : pulseNs <= 60 ? 1500 : pulseNs < 3000 ? 3000 : pulseNs < 10000 ? 9000 : pulseNs < 20000 ? 25000 : 40000;
    const range0 = o.tag === undefined ? (pulseNs >= 3000 ? 40000 : 20000) : pulseNs < 3000 ? 20000 : pulseNs < 10000 ? 40000 : pulseNs < 20000 ? 100000 : 160000;
    const B = Math.round(B0 * (o.breakX ?? 1)), range = Math.round(range0 * (o.rangeX ?? 1));
    if (range < B + 12 * W + 2000) continue;
    const shapes: Array<[string, number[]]> = [['plain', []]];
    for (const [cl, cr] of [[0.3, -20], [3, -30], [3, -45], [0.3, -35]]) for (const dW of [1, 1.5, 2, 3, 4, 6]) shapes.push([`${cl} dB ${cr} dB connector ${dW} W before`, [cl, cr, dW]]);
    for (const refl of [-14.7, -30, -45, null] as Array<number | null>) for (const [sname, c] of shapes) {
      if (c.length && B - c[2] * W < 3 * W + 20) continue;
      const els = c.length ? [{ t: 'fiber', len: B - c[2] * W }, { t: 'connector', loss: c[0], refl: c[1] }, { t: 'fiber', len: c[2] * W }, { t: 'break', refl }] : [{ t: 'fiber', len: B }, { t: 'break', refl }];
      // (a longer real pulse: the trace is drawn with it, the file declares the nominal one)
      const { res, d } = shot(els, Math.round(pulseNs * px), range, extra);
      res.settings.pulseNs = pulseNs;
      const bd = d(B), tag = o.tag === undefined ? '' : px === 1 ? ', ' + o.tag : `, the pulse ${Math.round((px - 1) * 100)} % longer than declared`;
      for (const delta of [-2, 0, 2.5, 3, 4, 5, 6, 8, 10, 12, 16, 0.2 * W, 0.3 * W, 0.4 * W, 0.5 * W, 0.6 * W, 0.8 * W]) {
        let exp = bd + 60;
        for (let i = 0; i < 4; i++) exp = bd + Math.max(0.02 * exp, 50, W) + delta;
        const short = exp - bd;
        for (const mrefl of [refl, null]) {
          if (mrefl === null && refl !== null && delta < 2.5) continue;
          yield { family, name: `${pulseNs} ns, ${sname} a ${refl ?? 'non-reflective'} dB break at ${B} m, table end ${mrefl === null ? '(no reflectance)' : mrefl + ' dB'} and expected ${short.toFixed(1)} m past it${tag}`, bytes: () => sorOf(res, [FRONT, { xM: exp, type: 'end', reflDb: mrefl }]), expectedEndM: exp, breakM: bd, W };
        }
      }
    }
  }
}

/**
 * Round thirteen's review, item 5: a reflection-shaped bump written over a strong break's tail, where the table's end and
 * the expected length sit (the review's written bumps, fable-r11 hid2, case for case: 100, 300 and 1000 ns, a -14.7 or
 * -20 dB break at 3,000 m, the bump 4.5 to 9 pulse widths on, 4 to 18 dB over the tail, the table's end -30 dB or with
 * no reflectance). Where the samples show light reaching the marker past the engine's end, the break's reflection is a
 * reflective event the light goes past and is graded as one (bbf793f): none of these grades PASS. The bump is a
 * reflection the samples show where the expected end is, so reaching on it is the reflection proof's reading, not a
 * fault: the property is no PASS (and the +/-), as in the review's probe.
 */
export function* writtenBumps(): Generator<FamilyCase> {
  const K = Math.LN10 / 5, B = 3000;
  for (const pulseNs of [100, 300, 1000]) for (const refl of [-14.7, -20]) for (const kW of [4.5, 5, 5.5, 6, 7, 8, 9]) for (const dB of [4, 6, 9, 12, 18]) for (const mrefl of [-30, null] as Array<number | null>) {
    const W = wOf(pulseNs), bd = shot([{ t: 'fiber', len: B }, { t: 'break', refl }], pulseNs, 20000).d(B), E = bd + kW * W;
    yield { family: 'written bumps', name: `${pulseNs} ns, ${refl} dB break at 3000 m, bump +${dB} dB over the tail ${kW} W on, table end ${mrefl ?? 'no reflectance'} and expected on it`, expectedEndM: E, breakM: bd, W, writtenReflection: true, bytes: () => {
      const { res } = shot([{ t: 'fiber', len: B }, { t: 'break', refl }], pulseNs, 20000);
      const tr = res.trace as Float32Array, x0 = res.x0M ?? 0, dx = res.dx as number, iE = Math.round((E - x0) / dx);
      const loc = tr[Math.max(0, iE - 1)], amp = Math.exp(K * dB) - 1;
      for (let i = 0; i < tr.length; i++) {
        const u = x0 + i * dx - E, g = u < 0 ? 0 : u < 0.25 * W ? u / (0.25 * W) : u < W ? 1 : Math.exp(-(u - W) / (0.3 * W));
        if (g > 0.001) tr[i] = Math.log(Math.exp(K * tr[i]) + Math.exp(K * loc) * amp * g) / K;
      }
      return sorOf(res, [FRONT, { xM: E, type: 'end', reflDb: mrefl }]);
    } };
  }
}

/**
 * Round fourteen: the review's e11, case for case: a reflective loss of 3 to 10 dB (-35 to -55 dB), 4 to 14 pulse widths
 * before a non-reflective or -55 dB break, at 300 ns, 1, 3 and 10 us, listed as a splitter, as a connector or not at all,
 * and the table's end and the expected length a little past the allowance. The proof must not take the fiber past the
 * loss for fiber past the break: never reaches past the allowance, never PASS.
 */
export function* lossBeforeBreak(): Generator<FamilyCase> {
  const family = 'a reflective loss before a non-reflective break';
  for (const pulseNs of [300, 1000, 3000, 10000]) {
    const W = wOf(pulseNs), B = pulseNs < 3000 ? 3000 : pulseNs < 10000 ? 9000 : 25000, range = pulseNs < 3000 ? 20000 : pulseNs < 10000 ? 40000 : 100000;
    for (const loss of [3, 4, 7, 10]) for (const cr of [-35, -45, -50, -55]) for (const gW of [4, 6, 8, 10, 14]) for (const refl of [null, -55] as Array<number | null>) {
      const els = [{ t: 'fiber', len: B - gW * W }, { t: 'connector', loss, refl: cr }, { t: 'fiber', len: gW * W }, { t: 'break', refl }];
      const { res, d } = shot(els, pulseNs, range);
      const bd = d(B), ad = d(B - gW * W);
      for (const delta of [3, 6, 10, 16, 0.1 * W, 0.2 * W, 0.3 * W, 0.4 * W]) {
        let exp = bd + 60;
        for (let i = 0; i < 4; i++) exp = bd + Math.max(0.02 * exp, 50, W) + delta;
        const tables: Array<[string, TableEv[]]> = [['listed as a splitter', [{ xM: ad, type: 'splitter', lossDb: loss, reflDb: cr }]], ['listed as a connector', [{ xM: ad, type: 'reflective', lossDb: loss, reflDb: cr }]], ['not listed', []]];
        for (const [tname, tab] of tables) {
          yield { family, name: `${pulseNs} ns, ${loss} dB ${cr} dB loss ${gW} W before a ${refl ?? 'non-reflective'} dB break at ${B} m, ${tname}, table end and expected ${(exp - bd).toFixed(1)} m past the break`, bytes: () => sorOf(res, [FRONT, ...tab, { xM: exp, type: 'end', reflDb: null }]), expectedEndM: exp, breakM: bd, W, noPass: true };
        }
      }
    }
  }
}

/**
 * Round fourteen's review (its e12) and round fifteen: a break whose reflection rises out of the falling side of a
 * connector's pulse (five connectors, -20 to -55 dB) 1.25 to 3 pulse widths before it in quarter pulse widths, at 1, 3
 * and 10 us, a non-reflective break or one of -55 to -30 dB in 2.5 dB steps, and the table's end and the expected
 * length just past the allowance. The dip that rise climbs from is where the two pulses
 * cross, not the rise's foot, so the reflection proof must not read the rise late: never reaches past the allowance,
 * never PASS.
 */
export function* riseOutOfAFall(): Generator<FamilyCase> {
  const family = "a reflection rising out of a connector's fall";
  for (const pulseNs of [1000, 3000, 10000]) {
    const W = wOf(pulseNs), B = pulseNs < 3000 ? 3000 : pulseNs < 10000 ? 9000 : 25000, range = pulseNs < 3000 ? 20000 : pulseNs < 10000 ? 40000 : 100000;
    for (const [cl, cr] of [[0.3, -20], [3, -30], [0.3, -35], [3, -45], [1, -55]]) for (const gW of [1.25, 1.5, 1.75, 2, 2.25, 2.5, 2.75, 3]) for (const refl of [null, -55, -52.5, -50, -47.5, -45, -42.5, -40, -37.5, -35, -32.5, -30] as Array<number | null>) {
      const { res, d } = shot([{ t: 'fiber', len: B - gW * W }, { t: 'connector', loss: cl, refl: cr }, { t: 'fiber', len: gW * W }, { t: 'break', refl }], pulseNs, range);
      const bd = d(B);
      for (const dW of [0.03, 0.1, 0.2, 0.45]) {
        let exp = bd + 60;
        for (let i = 0; i < 4; i++) exp = bd + Math.max(0.02 * exp, 50, W) + Math.max(3, dW * W);
        for (const mrefl of refl === null ? [null] : [null, refl]) {
          yield { family, name: `${pulseNs} ns, ${cl} dB ${cr} dB connector ${gW} W before a ${refl ?? 'non-reflective'} dB break at ${B} m, table end ${mrefl === null ? '(no reflectance)' : mrefl + ' dB'} and expected ${(exp - bd).toFixed(1)} m past it`, bytes: () => sorOf(res, [FRONT, { xM: exp, type: 'end', reflDb: mrefl }]), expectedEndM: exp, breakM: bd, W };
        }
      }
    }
  }
}

export const FAMILIES: Record<string, () => Generator<FamilyCase>> = {
  'probe A': probeA, 'probe B': probeB, 'connector before the break': connectorBeforeBreak, 'two or three events before the break': eventsBeforeBreak,
  '10 and 30 ns, 3, 10 and 20 us': pulseEnds, unbroken, 'echo on the expected end': echoOnExpected, noise: noiseExpected, 'proof conditions': proofConditions,
  'a loss before a weak break': lossBeforeWeakBreak, 'a lossy connector, then a loss before the break': connectorThenLoss,
  'echoes the proof must read': echoesTheProofReads, 'the edge of the allowance': allowanceEdge, 'written bumps': writtenBumps,
  ...Object.fromEntries(Object.entries(EDGE_SCENARIOS).map(([f, o]) => [f, () => allowanceEdgeOf(f, o)])),
  'a reflective loss before a non-reflective break': lossBeforeBreak, "a reflection rising out of a connector's fall": riseOutOfAFall,
};

/**
 * Families the default suite leaves to `npm run test:end-full` while they are open (owner decision, 2026-11-29: full run
 * only while open). The full run judges every run of them as any family, red where they are wrong; nothing here is
 * pinned or skipped there. The flag comes off when the rows are fixed.
 */
export const FULL_RUN_ONLY: Readonly<Record<string, string>> = {};

/**
 * Family cases the default suite always runs (the sampled stride misses them), each the gate for one term of the
 * rule: the term's name, the family and the case's name.
 */
export const FAMILY_GATES: Array<{ term: string; family: string; name: string }> = [
  // the real pulse can be longer than the file declares (PULSE_MARGIN, src/trace/last-fall.ts): cases for each place
  // where a proof of light turned the declared pulse into a distance. Without its term, each reads reaches
  { term: "a longer pulse: the rise", family: 'the edge of the allowance, a pulse longer than declared', name: '3000 ns, 3 dB -45 dB connector 1.5 W before a -30 dB break at 9000 m, table end -30 dB and expected 308.8 m past it, the pulse 20 % longer than declared' },
  { term: "a longer pulse: a reflection's own fall", family: 'the edge of the allowance, a pulse longer than declared', name: '10000 ns, 0.3 dB -35 dB connector 4 W before a -14.7 dB break at 25000 m, table end (no reflectance) and expected 1027.0 m past it, the pulse 20 % longer than declared' },
  { term: "a longer pulse: the last fall", family: 'the edge of the allowance, a pulse longer than declared', name: '20000 ns, 0.3 dB -20 dB connector 1 W before a -14.7 dB break at 40000 m, table end (no reflectance) and expected 2051.9 m past it, the pulse 20 % longer than declared' },
  { term: "a longer pulse: an echo of a break in no list", family: 'the edge of the allowance, a pulse longer than declared', name: '20000 ns, 0.3 dB -20 dB connector 3 W before a -14.7 dB break at 40000 m, table end (no reflectance) and expected 2450.3 m past it, the pulse 20 % longer than declared' },
  { term: "a longer pulse: a reflection's own fall", family: 'the edge of the allowance, a pulse 25 % longer than declared', name: '20000 ns, 0.3 dB -20 dB connector 2 W before a -14.7 dB break at 40000 m, table end -14.7 dB and expected 2047.9 m past it, the pulse 25 % longer than declared' },
  // the backscatter proof shows light at its last window's start, not its end (lastProofAtOrBefore): at 20 us the
  // window sits on the trailing edge past the break, and the range read off the tail must still reach back to it
  { term: 'proof window', family: 'echo on the expected end', name: '20000 ns, -45 dB break at 40000 m, port -35 dB, -20 dB connector at 27749 m, expected 2B +2 allowance, end on the echo' },
  { term: 'proof window', family: 'echo on the expected end', name: '20000 ns, -45 dB break at 40000 m, port -35 dB, -20 dB connector at 27749 m, expected A + B -2 allowance, end on the break' },
  // a reflection on an echo position of the reflections before it is no proof of light (reflectionProof's skip,
  // echoTable): without it the connector's double bounce proves light past the break and the range misses it
  { term: 'echo skip', family: 'probe A', name: '1000 ns, 3 dB -20 dB connector 3 W before a -20 dB break at 3000 m, table end 10.0 W (1021 m) past' },
  { term: 'echo skip', family: 'connector before the break', name: '1000 ns, 3 dB -20 dB connector 3 W before a -20 dB break at 3000 m, table end 12.0 W (1225 m) past' },
  // the samples climb to a reflection's top from its dip (reflectionProof): round eleven's 'rise at the edge' (the
  // proof at half a pulse width before the half-height edge) is out, and this, its gate case, holds without it; with
  // the climb taken out as well a broken fiber reads reaches here
  { term: 'climb to the top', family: 'two or three events before the break', name: '100 ns, two 0.3 dB -35 dB connectors 4 W and 1.5 W before a -30 dB break, table end 6.5 W (66 m) past' },
  // the reflection proof's conditions (proofConditions): the margin over the noise's own peaks, the top that does
  // not climb on (a rise too slow to be the pulse), the fall within four pulse widths
  { term: 'peak margin', family: 'proof conditions', name: "300 ns, a non-reflective break at 3000 m, the table's end at 5000 m: a reflection over noise spread 2 dB, 8 dB over the floor" },
  { term: 'rise speed', family: 'proof conditions', name: "300 ns, a non-reflective break at 3000 m, the table's end at 5000 m: a bump rising evenly over 2 W, 20 dB over the floor" },
  { term: 'pulse fall', family: 'proof conditions', name: "300 ns, a non-reflective break at 3000 m, the table's end at 5000 m: a top 12 W long, 12 dB over the floor" },
  // a break is judged at the latest the end can be, a pulse width before the samples first stand at the noise floor,
  // and its range reaches the floor (continuity.ts latestEndM): the review's Input E (an end placed where the proof
  // of fiber stops, at a bend's ramp), the 2 dB bend worst case, and D, D2 and D3 (a loss shortly before a weak break)
  { term: 'range to the floor', family: 'a lossy connector, then a loss before the break', name: '10000 ns, 6 dB -35 dB connector at 25000 m, 8 W of fiber, a 1 dB bend 2 W before a non-reflective dB break, table end and expected 4.5 W past, all listed' },
  { term: 'range to the floor', family: 'a lossy connector, then a loss before the break', name: '10000 ns, 6 dB -35 dB connector at 25000 m, 8 W of fiber, a 2 dB bend 3.5 W before a -14.7 dB break, table end and expected 4.5 W past, all listed' },
  { term: 'range to the floor', family: 'a loss before a weak break', name: '100 ns, 2 dB bend 3 W before a non-reflective dB break at 3000 m, table end 8.0 W (82 m) past, expected far' },
  { term: 'range to the floor', family: 'a loss before a weak break', name: '1000 ns, 2 dB bend 3 W before a non-reflective dB break at 3000 m, table end 8.0 W (817 m) past, expected far' },
  { term: 'range to the floor', family: 'a loss before a weak break', name: '10000 ns, 2 dB bend 2 W before a non-reflective dB break at 33168 m, table end 8.0 W (8168 m) past' },
  // an end read off a tail's light is placed where the level falls, late by up to the pulse's own fall: its earliest
  // is kept in the range however close (finding.ts pointOf): the review's 3 us sibling
  // the proof's echo skip reads every reflection the samples show (echoTable's `all`, weaker than -45 dB too) and every
  // top a tail reading reached, sources a pulse width apart kept apart: the review's Inputs A and A2 (a weak
  // connector's echo of the break) and B and B2 (the port's echo of a break merged with a connector), and B2 behind a
  // launch cable compensated by a user offset (the port at display minus the launch cable)
  { term: 'echo skip reads every reflection', family: 'echoes the proof must read', name: '300 ns, -46 dB connector 14 W before a -14.7 dB break at 3000 m, expected 2B - A +0 allowance, end on the echo, connector listed' },
  { term: 'echo skip reads every reflection', family: 'echoes the proof must read', name: '1000 ns, -55 dB connector 9 W before a -14.7 dB break at 3000 m, expected 2B - A +0 allowance, end on the echo, connector listed' },
  { term: 'echo skip reads the tail tops', family: 'echoes the proof must read', name: '1000 ns, -20 dB connector 1.5 W before a -14.7 dB break at 3000 m, port -35 dB, expected 2B +0 allowance, end on the echo' },
  { term: 'echo sources a pulse width apart', family: 'echoes the proof must read', name: '100 ns, -35 dB connector 1.5 W before a -14.7 dB break at 3000 m, port -35 dB, expected 2B +0 allowance, end on the echo' },
  { term: 'echo sources a pulse width apart', family: 'echoes the proof must read', name: "100 ns, a 500 m launch cable compensated by a user offset, a -35 dB connector 1.5 W before a -14.7 dB break at 3000 m past it, port -35 dB, seed 11, expected and table end on the port's echo" },
  // an echo whose last reflection lies more than half the tolerance before it is an echo (echoTable's find, round
  // fifteen): the connector and break's double bounce rises out of the break's tail 1.45 W past the break's top
  { term: 'echo past its last reflection', family: 'the edge of the allowance, the break further out', name: '3000 ns, 0.3 dB -20 dB connector 2 W before a -30 dB break at 22500 m, table end -30 dB and expected 584.2 m past it, break 2.5 times further out' },
  // a reflection rising out of a connector's fall is read at its rise no later than the dip less the lag when the dip
  // is on that fall (reflectionProof's onFall, round fifteen): without it this run grades PASS 105 m short
  { term: 'rise out of a fall', family: "a reflection rising out of a connector's fall", name: '1000 ns, 0.3 dB -35 dB connector 2 W before a -42.5 dB break at 3000 m, table end -42.5 dB and expected 105.2 m past it' },
  // every reflection the samples or a table show is a walk-back candidate from four pulse widths before the end, a weak
  // one read as weak (round fifteen): at coarse spacing the -45 dB connector reads -45.04 dB and was left out, and the
  // break was stated 11 m past its range
  { term: 'weak walk-back candidate', family: 'the edge of the allowance, coarser spacing', name: '30 ns, 3 dB -45 dB connector 3 W before a -45 dB break at 1500 m, table end -45 dB and expected 66.0 m past it, range x 2.5' },
  // a lone reflection past a strong reflective end, with only noise between them, never proves light past the end:
  // cannot tell, the range from the end to the reflection (analyze.ts loneAfterStrongEnd): the review's case 2c
  { term: 'lone reflection past a strong end', family: 'echoes the proof must read', name: '10000 ns, a 1 dB -45 dB connector 8 W before a -14.7 dB break at 33168 m, not listed, table end on its echo, expected far' },
  // reaching is judged at the earliest the end can be (review 12, the edge of the allowance): a reflection at its rise,
  // half a pulse width and part of the receiver's rise before its half-height edge (X1, X2), and the backscatter proof
  // at its last window's start (X3)
  { term: 'reflection at its rise', family: 'the edge of the allowance', name: '1000 ns, 0.3 dB -20 dB connector 2 W before a -14.7 dB break at 3000 m, table end -14.7 dB and expected 122.5 m past it' },
  { term: 'reflection at its rise', family: 'the edge of the allowance', name: '3000 ns, 0.3 dB -20 dB connector 2 W before a -30 dB break at 9000 m, table end -30 dB and expected 459.4 m past it' },
  { term: 'reaching from the proof window start', family: 'the edge of the allowance', name: '300 ns, 3 dB -45 dB connector 6 W before a -45 dB break at 3000 m, table end -45 dB and expected 73.7 m past it' },
  // a reflection rising out of a connector's tail rises from a dip up to a pulse width before its listed position, and
  // its half-height point lags by part of the receiver's rise (the review's PASS rows at 3 us)
  { term: 'rise from the earlier dip', family: 'the edge of the allowance', name: '3000 ns, 0.3 dB -20 dB connector 2 W before a -30 dB break at 9000 m, table end -30 dB and expected 308.8 m past it' },
  { term: 'receiver lag in the rise', family: 'the edge of the allowance', name: '3000 ns, 3 dB -45 dB connector 1.5 W before a -30 dB break at 9000 m, table end -30 dB and expected 308.8 m past it' },
  // a reflection's top stands over the noise's peaks itself: a noise peak just past a fall, with the fall's light in the
  // window before it, is no reflection
  { term: 'top over the noise peaks', family: 'the edge of the allowance', name: '3000 ns, 3 dB -30 dB connector 6 W before a -45 dB break at 9000 m, table end -45 dB and expected 551.3 m past it' },
  { term: 'near side of a read-off end', family: 'a lossy connector, then a loss before the break', name: '3000 ns, 6 dB -35 dB connector at 9000 m, 8 W of fiber, a 2 dB bend 3.5 W before a non-reflective dB break, table end and expected 8 W past, all listed' },
  // the backscatter proof shows light at the start of the fall that ends it (analyze.ts fallStartBefore): the review's
  // Y1, Y2 and Y3 (round thirteen), which read "No break found ... PASS" with the proof read at its last window's start
  { term: 'proof at the fall start', family: 'the edge of the allowance, 10 and 20 us', name: '10000 ns, 3 dB -45 dB connector 6 W before a non-reflective dB break at 25000 m, table end (no reflectance) and expected 1429.3 m past it, 10 and 20 us' },
  { term: 'proof at the fall start', family: 'the edge of the allowance, 10 and 20 us', name: '20000 ns, 3 dB -45 dB connector 6 W before a -45 dB break at 40000 m, table end -45 dB and expected 3267.0 m past it, 10 and 20 us' },
  { term: 'proof at the fall start', family: 'the edge of the allowance, 10 and 20 us', name: '20000 ns, 0.3 dB -35 dB connector 6 W before a non-reflective dB break at 40000 m, table end (no reflectance) and expected 2858.7 m past it, 10 and 20 us' },
  // the same at 1 us, on the short run after a 3 dB connector (round fourteen's first try read it reaches)
  { term: 'proof at the fall start', family: 'the edge of the allowance', name: '1000 ns, 3 dB -30 dB connector 6 W before a non-reflective dB break at 3000 m, table end (no reflectance) and expected 104.6 m past it' },
  // where light reaches the table's end past the engine's end, a reflective engine end is graded as the reflective event
  // it is (bbf793f): the review's written bump, which graded PASS without it
  { term: 'engine end graded as reflective', family: 'written bumps', name: '100 ns, -20 dB break at 3000 m, bump +18 dB over the tail 9 W on, table end -30 and expected on it' },
];

