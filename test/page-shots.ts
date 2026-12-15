/**
 * Simulated shots for the page's verdict tests: one per verdict state, all on cable NF-TEST so the page can summarize them
 * as a cable. Simulated plant only (the Backscatter engine); no customer data.
 */
import { BSEngine } from '../src/engine.js';
import { simShot } from '../src/multi/sim.js';
import { traceToSor } from '../src/trace/analyze.js';
import type { TraceEvent } from '../src/contract.js';

const LAMBDA = 1550;
const N = BSEngine.atLambda(BSEngine.FIBER_TYPES.G652D.n, LAMBDA);

/* eslint-disable @typescript-eslint/no-explicit-any */
type Ev = { xM: number; type: TraceEvent['type']; lossDb: number | null; reflDb: number | null };
/** A 10 ns shot of a long fiber (the engine's simulation), with the OTDR's own event table given, as in test/end-grid-cases.ts. */
function longShot(elements: any[], table: (d: (m: number) => number) => Ev[], fiberId: string): Uint8Array {
  const res = BSEngine.simulate({ elements }, { lambda: LAMBDA, pulseNs: 10, rangeM: 70000, avgSec: 30, seed: 3 });
  res.timestamp = 1700000000;
  const d = (m: number) => (m * N) / res.settings.ior;
  const evs: TraceEvent[] = table(d).map((e, i) => ({ id: 'e' + i, source: 'sor', index: i, xM: e.xM, type: e.type, lossDb: e.lossDb, reflDb: e.reflDb, saturated: false, attBeforeDbPerKm: null, flags: [] }));
  return traceToSor(res, evs, { cableId: 'NF-TEST', fiberId, locationA: 'Test hut', locationB: 'Test cabinet' } as any);
}
const front: Ev = { xM: 0, type: 'front', lossDb: null, reflDb: -50 };

export interface VerdictShot { name: string; file: string; bytes: Uint8Array; expectedM?: number }

/** Pass: a clean fiber that reaches its expected length. */
export const passShot = (): VerdictShot => ({
  name: 'pass', file: 'pass.sor', expectedM: 4000,
  bytes: simShot({ elements: [{ t: 'fiber', len: 500 }, { t: 'connector', loss: 0.3, refl: -50 }, { t: 'fiber', len: 3000 }, { t: 'splice', loss: 0.1 }, { t: 'fiber', len: 1000 }, { t: 'end', refl: -14.7 }] } as any, { lambda: 1550, seed: 1 }, { fiberId: '1' }).bytes,
});
/** Fail: a fiber that reaches its expected length with a 1.5 dB, -20 dB connector in it. */
export const failShot = (): VerdictShot => ({
  name: 'fail', file: 'fail.sor', expectedM: 4500,
  bytes: simShot({ elements: [{ t: 'fiber', len: 500 }, { t: 'connector', loss: 0.3, refl: -50 }, { t: 'fiber', len: 2000 }, { t: 'connector', loss: 1.5, refl: -20 }, { t: 'fiber', len: 2500 }, { t: 'end', refl: -14.7 }] } as any, { lambda: 1550, seed: 4 }, { fiberId: '2' }).bytes,
});
/** Cannot tell: a healthy 60 km fiber that fades into the noise at about 46 km, its angled far end not visible. */
export const cannotTellShot = (): VerdictShot => ({
  name: 'cannot tell', file: 'cannot-tell.sor', expectedM: 60000,
  bytes: longShot([{ t: 'fiber', len: 60000 }, { t: 'end', refl: -60 }], (d) => [front, { xM: d(60000), type: 'end', lossDb: null, reflDb: -60 }], '3'),
});
/** Fail with the far end not confirmed: the same fading fiber with a 1.5 dB, -20 dB connector at 2 km. */
export const failCannotTellShot = (): VerdictShot => ({
  name: 'fail, far end not confirmed', file: 'fail-far-end.sor', expectedM: 60000,
  bytes: longShot([{ t: 'fiber', len: 2000 }, { t: 'connector', loss: 1.5, refl: -20 }, { t: 'fiber', len: 58000 }, { t: 'end', refl: -60 }],
    (d) => [front, { xM: d(2000), type: 'reflective', lossDb: 1.5, reflDb: -20 }, { xM: d(60000), type: 'end', lossDb: null, reflDb: -60 }], '4'),
});
/** Not graded: a clean 1650 nm fiber; the default limits have no check at 1650 nm. */
export const notGradedShot = (): VerdictShot => ({
  name: 'not graded', file: 'not-graded.sor',
  bytes: simShot({ elements: [{ t: 'fiber', len: 5000 }, { t: 'end', refl: -14.7 }] } as any, { lambda: 1650, pulseNs: 100, seed: 2 }, { fiberId: '5' }).bytes,
});
/** A plain 2,000 m fiber (cable NF-TEST, fiber id given): with 4,000 m expected it is a break. */
export const cutShot = (fiberId: string, seed: number): VerdictShot => ({
  name: 'cut ' + fiberId, file: 'cut-' + fiberId.toLowerCase() + '.sor', expectedM: 4000,
  bytes: simShot({ elements: [{ t: 'fiber', len: 2000 }, { t: 'end', refl: -14.7 }] } as any, { lambda: 1550, seed }, { fiberId }).bytes,
});
/** A plain companion fiber on the same cable, so the page can summarize the cable. */
export const mateShot = (): VerdictShot => ({
  name: 'mate', file: 'mate.sor',
  bytes: simShot({ elements: [{ t: 'fiber', len: 3000 }, { t: 'end', refl: -14.7 }] } as any, { lambda: 1550, seed: 11 }, { fiberId: '9' }).bytes,
});
