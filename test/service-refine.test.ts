/**
 * refinePick: the expected-length refinements of the one-shot fault pick, tested with a stand-in for
 * pickFaultEvent that follows its documented contract (auto + expectedEndM: an end short of the far
 * end is a break, else the largest loss >= threshold, else the end; largest-loss honours thresholdDb).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AnalyzedTrace, FaultPick, TraceEvent } from '../src/contract.js';
import { refinePick, undetectedLaunchCandidate } from '../src/tools/service.js';

let n = 0;
const ev = (xM: number, type: TraceEvent['type'], lossDb: number | null, reflDb: number | null = null, flags: string[] = []): TraceEvent => ({
  id: `sor-${++n}`, source: 'sor', index: n, xM, type, lossDb, reflDb, saturated: false, attBeforeDbPerKm: 0.2, flags,
});

function trace(events: TraceEvent[], launchM: number | null = 1000): AnalyzedTrace {
  return {
    id: 'x', fileName: 'x.sor', sha256: '',
    meta: { wavelengthNm: 1550, pulseNs: 30, ior: 1.4682, bscDb: -81.7, rangeM: 20000, spacingM: 0.4, n: 50000, averages: 1, averagingTimeS: 30, dateIso: '', cableId: '', fiberId: '', locationA: '', locationB: '', operator: '', comment: '', supplier: '', mainframe: '', softwareRev: '' },
    events, sorEvents: events, engineEvents: [], endM: events.find((e) => e.type === 'end')?.xM ?? null, totalLossDb: null,
    launch: { detected: launchM !== null, xM: launchM, note: '' }, noiseFloorDb: -60, warnings: [],
  };
}

const deps = {
  pickFaultEvent(t: AnalyzedTrace, o: { prefer?: unknown; expectedEndM?: number; thresholdDb?: number } = {}): FaultPick {
    const thr = o.thresholdDb ?? 0.5;
    const L = t.launch.detected ? (t.launch.xM as number) : -1;
    const usable = t.events.filter((e) => e.type !== 'front' && e.type !== 'launch' && !(e.xM <= L + 5 && e.type !== 'end'));
    const end = usable.find((e) => e.type === 'end')!;
    const lossy = usable.filter((e) => e.type !== 'end' && e.type !== 'gain' && (e.lossDb ?? 0) >= thr).sort((a, b) => (b.lossDb ?? 0) - (a.lossDb ?? 0));
    if (o.prefer === 'largest-loss' && lossy.length) return { event: lossy[0], why: 'largest', alternatives: [] };
    if (o.expectedEndM !== undefined && end.xM < o.expectedEndM - 100) return { event: end, why: 'break', alternatives: [] };
    if (lossy.length) return { event: lossy[0], why: 'largest', alternatives: [] };
    return { event: end, why: 'no clear fault', alternatives: [] };
  },
};

describe('refinePick (refinements of the fault pick with the expected length)', () => {
  it('leaves a break short of the far end alone', () => {
    const t = trace([ev(0, 'front', null, -50), ev(1000, 'launch', 0.2, -55), ev(3000, 'nonreflective', 0.8), ev(4000, 'end', null)]);
    const r = refinePick(deps, t, 9000)!;
    assert.equal(r.fault.event.xM, 4000);
    assert.deepEqual(r.notes, []);
  });

  it('a step at the expected far end is far-end equipment; a bad FDP connector is the fault', () => {
    const t = trace([ev(0, 'front', null, -50), ev(1000, 'launch', 1.32, -37), ev(3337, 'nonreflective', 0.07), ev(4080, 'nonreflective', 9.64), ev(4430, 'end', null)]);
    const r = refinePick(deps, t, 4080)!;
    assert.equal(r.fault.event.type, 'launch');
    assert.match(r.notes.join(' '), /far-end equipment/);
    assert.match(r.notes.join(' '), /FDP port/);
  });

  it('a mid-route loss is still preferred over the far-end splitter', () => {
    const t = trace([ev(0, 'front', null, -50), ev(1000, 'launch', 0.1, -55), ev(3944, 'reflective', 4.19, -22.6), ev(12662, 'nonreflective', 9.74), ev(13224, 'end', null)]);
    const r = refinePick(deps, t, 12662)!;
    assert.equal(r.fault.event.xM, 3944);
    assert.equal(r.lowSignal, false);
  });

  it('without the fiber types it takes one-way losses as read (a dissimilar splice needs a bidirectional average)', () => {
    const t = trace([ev(0, 'front', null, -50), ev(1000, 'launch', 0.3, -55), ev(3529.8, 'nonreflective', 0.22), ev(4335.8, 'nonreflective', 0.31), ev(5697.6, 'end', null, -58)]);
    const r = refinePick(deps, t, 5697.6)!;
    assert.equal(r.fault.event.xM, 4335.8, 'the larger one-way reading');
    assert.equal(r.lowSignal, true);
  });

  it('reports a small loss with low confidence when nothing reaches 0.5 dB', () => {
    const t = trace([ev(0, 'front', null, -50), ev(500, 'launch', 0.08, -55), ev(6931, 'nonreflective', 0.4), ev(8335, 'end', null)], 500);
    const r = refinePick(deps, t, 8335)!;
    assert.equal(r.fault.event.xM, 6931);
    assert.equal(r.lowSignal, true);
  });

  it('an end that fades into the noise is not called a break', () => {
    const t = trace([ev(0, 'front', null, -50), ev(1000, 'launch', 0.1, -55), ev(9000, 'nonreflective', 0.9), ev(12000, 'end', null, null, ['in-noise'])]);
    const r = refinePick(deps, t, 13000)!;
    assert.equal(r.fault.event.xM, 9000);
    assert.match(r.notes.join(' '), /fades into the noise/);
  });

  it('without an expected end it is the plain pick', () => {
    const t = trace([ev(0, 'front', null, -50), ev(1000, 'launch', 0.1, -55), ev(4000, 'end', null)]);
    assert.equal(refinePick(deps, t, null)!.fault.event.xM, 4000);
  });

  it('finds a launch-end candidate when none was detected', () => {
    const t = trace([ev(0, 'front', null, -50), ev(2000.5, 'reflective', 0.33, -52), ev(10707, 'nonreflective', 0.1), ev(73480, 'end', null)], null);
    assert.equal(undetectedLaunchCandidate(t)?.xM, 2000.5);
    const none = trace([ev(0, 'front', null, -50), ev(10707, 'nonreflective', 0.1), ev(73480, 'end', null)], null);
    assert.equal(undetectedLaunchCandidate(none), null);
  });
});
