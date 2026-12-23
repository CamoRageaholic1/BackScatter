/**
 * Where the trace after a strong reflection can be the instrument recovering from it, that reflection is very likely the open
 * end of the fiber: it is not failed as a connector (2.4.1). A second reflection as strong further on is light that got past
 * it, so it is a connector and its reflectance still fails. A person's label and light seen past it win. Simulated only.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { AnalyzedTrace, TraceEvent } from '../src/contract.js';
import { makeCases } from '../src/eval/make-cases.js';
import { simShot } from '../src/multi/sim.js';
import { grade } from '../src/span/grade.js';
import { DEFAULT_PROFILE_ID, resolveProfile } from '../src/span/profiles.js';
import { defineSpan } from '../src/span/span.js';
import { defaultDeps } from '../src/tools/deps.js';
import { analyzeBytes } from '../src/tools/service.js';
import { gradeStored } from '../src/tools/workbench.js';
import { testConfig, testCtx } from './service-doubles.js';

const stored = async () => {
  const ctx = testCtx({}, defaultDeps(testConfig({})));
  return (await analyzeBytes(ctx, simShot({ elements: [{ t: 'fiber', len: 2000 }, { t: 'event', loss: 0.05 }, { t: 'fiber', len: 3000 }, { t: 'end', refl: -45 }] }, { lambda: 1550, pulseNs: 100, seed: 4 }).bytes, 'e.sor')).stored;
};
const { trace: whole, sor } = await stored();
// (light is proven up to the reflection a tail starts from and not past it)
const base: AnalyzedTrace = { ...whole, lightProvenToM: 4700 };
const event = (xM: number, lossDb: number | null, more: Partial<TraceEvent> = {}): TraceEvent => ({ ...base.events[base.events.length - 1], id: 'sor-9', source: 'sor', xM, type: 'nonreflective', lossDb, lossSeDb: undefined, reflDb: null, saturated: false, flags: [], ...more } as TraceEvent);
// (the events are put into a real trace by hand: its own end's reflection, proven at 4,997 m, would show light past them)
const graded = (t: AnalyzedTrace) => grade({ ...t, lightReflectedAtM: undefined }, defineSpan(t, { sor }), resolveProfile(DEFAULT_PROFILE_ID), 1550, {});

describe('a reflection the receiver may be recovering from', () => {
  const at = (e: TraceEvent, tail: AnalyzedTrace['maybeTail']) => graded({ ...base, events: [...base.events, e].sort((a, b) => a.xM - b.xM), maybeTail: tail });
  const bad = (more: Partial<TraceEvent> = {}) => event(4800, 0.2, { type: 'reflective', reflDb: -20, ...more });
  it('is not failed: NOT GRADED, and the reason says why and what to do', () => {
    const g = at(bad(), { fromM: 4800 });
    assert.deepEqual([g.pass, g.notGraded], [false, true], g.summary);
    assert.match(g.reasons.join(' '), /very likely the open end of the fiber and not a connector: it is not failed\. Shoot again with a longer range \(1\.5 to 2 times the fiber length\); or, if the fiber ends there, enter the expected length first .*, then label it as the end\./s);
  });
  it('an event further on in the recovery is not failed either', () => assert.equal(at(bad(), { fromM: 4700 }).notGraded, true));
  it('a reflection proven past it is light that got past it: not the open end, and it stays a FAIL', () => {
    const t: AnalyzedTrace = { ...base, events: [...base.events, bad()].sort((a, b) => a.xM - b.xM), maybeTail: { fromM: 4800 } };
    assert.ok((t.lightReflectedAtM ?? 0) > 4900, 'the real end of the trace, proven by its reflection');
    assert.match(grade(t, defineSpan(t, { sor }), resolveProfile(DEFAULT_PROFILE_ID), 1550, {}).summary, /^FAIL.*reflectance at 4,800/);
  });
  it('stays a FAIL: a second strong reflection further on, light seen past it, a label, an event before the tail, no tail', () => {
    for (const [e, tail] of [[bad(), { fromM: 4800, litPast: true }], [bad({ flags: ['light-seen-past'] }), { fromM: 4800 }], [bad({ role: 'splice' }), { fromM: 4800 }], [bad({ xM: 4500 }), { fromM: 4800 }], [bad(), undefined]] as const)
      assert.match(at(e, tail).summary, /^FAIL/, JSON.stringify([e.flags, e.role, e.xM, tail]));
  });
  it('fiber proven well past the reflection, as behind a launch cable: it is not the open end, and what is bad stays a FAIL', () => {
    const on = (provenM: number) => graded({ ...base, lightProvenToM: provenM, events: [...base.events, bad({ xM: 4500, lossDb: 3, reflDb: -20 })].sort((a, b) => a.xM - b.xM), maybeTail: { fromM: 1000 } });
    assert.match(on(4700).summary, /^FAIL/);
    // (the open end behind it has a tail of its own: what lies past the last proven light is not failed, review of d2cee23)
    assert.equal(on(4400).notGraded, true, on(4400).summary);
    assert.equal(on(1010).notGraded, true, on(1010).summary);
  });
  it('the eval case with 1 km of launch cable and a 9.64 dB splice 3 km further on stays a FAIL', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bsx-open-end-'));
    try {
      const { cases } = makeCases({ outDir: dir, scenarios: ['first-light'] }), c = cases.find((x) => x.id === 'first-light-s4-1550-seed2');
      assert.ok(c, 'the case exists');
      const st = (await analyzeBytes(testCtx({}, defaultDeps(testConfig({}))), new Uint8Array(readFileSync(join(dir, c.file))), 'x.sor')).stored;
      assert.match((await gradeStored(st, {})).grade.summary, /^FAIL.*splice loss/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('a drop in the samples past it can be the recovery too, and the text says so', () => {
    const g = (tail: AnalyzedTrace['maybeTail']) => { const r = graded({ ...base, unlistedLoss: { xM: 4900, lossDb: 5, seDb: 0.05 }, maybeTail: tail }); return [r.summary, ...r.reasons, ...r.notes].join(' '); };
    assert.match(g({ fromM: 4800 }), /5\.0 dB at 4,900.*can also be the instrument recovering from the strong reflection at 4,800/);
    const both = graded({ ...base, events: [...base.events, bad()].sort((a, b) => a.xM - b.xM), unlistedLoss: { xM: 3000, lossDb: 3.4, seDb: 0.05 }, maybeTail: { fromM: 4800 } });
    assert.match(both.reasons[0], /^A loss of about 3\.4 dB at 3,000/, 'where to look comes first');
    assert.ok(both.reasons.length > 1 && both.notGraded);
    for (const t of [undefined, { fromM: 4950 }, { fromM: 4800, litPast: true as const }]) assert.doesNotMatch(g(t), /can also be the instrument/);
  });
});
