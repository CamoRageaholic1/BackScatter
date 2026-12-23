/**
 * The answer never says "over the limit" of a reading the grade excused or did not check: it gives the grade's reason. Before, a
 * NOT GRADED fiber could read "Its loss reads 17.57 dB, over the 0.75 dB limit". Simulated records only.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { templateAnswer } from '../src/agent/deterministic.js';
import { notHeldAgainst, type Check, type GradeResult } from '../src/span/grade.js';
import { defaultDeps } from '../src/tools/deps.js';
import { findFault } from '../src/tools/finding.js';
import { analyzeBytes } from '../src/tools/service.js';
import { reflectiveBeforeFamily } from './end-grid-cases.js';
import { testConfig, testCtx } from './service-doubles.js';

const ctx = testCtx({ DEFAULT_UNITS: 'm' }, defaultDeps(testConfig({ DEFAULT_UNITS: 'm' })));

describe('a reading the grade does not hold against the fiber', () => {
  it('a connector the receiver recovers from: the open end, not the limit', async () => {
    const cells = reflectiveBeforeFamily(1).filter((c) => /a 3 dB -45 dB connector 3 W before a -45 dB break at 3000 m, 100 ns, table end (4\.5|6) W past/.test(c.name));
    assert.equal(cells.length, 2);
    for (const c of cells) {
      const st = (await analyzeBytes(ctx, c.bytes(), 'c.sor')).stored;
      const f = await findFault(ctx, { traceId: st.id, expectedLengthM: c.expectedEndM }), text = templateAnswer(f);
      // (the grade can learn to fail these: then the answer says the limit again)
      if (f.grade?.pass === false) {
        assert.match(text, /over the/);
        continue;
      }
      assert.equal(f.concern?.over, true);
      assert.match(text, /Its loss reads 17\.57 dB, not graded: it may be the open end of the fiber\./);
      assert.doesNotMatch(text, /over the 0\.75 dB limit/);
    }
  });

  const e = { id: 'e', type: 'nonreflective', role: null, xM: 500 };
  const span = { start: { xM: 0 }, end: { xM: 1000 } };
  const say = (checks: Partial<Check>[] | null, o: object = {}, gradedAs = 'splice', sp: object | null = span) => {
    const events = checks ? [{ eventId: 'e', gradedAs, checks: checks.map((c) => ({ name: 'splice loss', value: 2, limit: 0.3, why: '', ...c })) }] : [];
    return notHeldAgainst({ events } as unknown as GradeResult, sp as never, { ...e, ...o } as never, 'loss');
  };
  it('one reason per kind, and none where the check fails', () => {
    assert.equal(say([{ pass: false }]), null);
    assert.equal(say([{ pass: null, tooNoisy: true }]), 'not graded: it is over the limit by less than the noise of the reading');
    assert.equal(say([{ pass: null, onTail: true, why: 'x' }]), 'not graded: it may be the instrument recovering from a reflection');
    assert.match(say([{ pass: null }], {}, 'splitter')!, /takes it for a splitter/);
    assert.equal(say([{ pass: null }], { role: 'splitter' }, 'splitter'), 'not graded: it is labeled as a splitter');
    assert.equal(say([{ pass: true, limit: 17.5 }]), 'within the 17.50 dB limit the grade uses');
    assert.equal(say(null, { xM: 1000 }), 'not graded: the graded stretch ends at this event');
    assert.equal(say(null, { xM: 1200 }), 'not graded: this event lies past the end of the graded stretch');
    assert.equal(say(null, { type: 'launch', xM: 0 }), 'not graded: this event is the launch connector');
    // (a splice in the middle of the launch cable is not its connector)
    const past = { start: { xM: 1000 }, end: { xM: 3000 } };
    assert.equal(say(null, { xM: 500 }, '', past), 'not graded: this event lies before the start of the graded stretch, in the launch cable');
    assert.equal(say(null, { xM: 1000, type: 'reflective' }, '', past), 'not graded: this event is the launch connector');
    assert.equal(say(null, {}, '', null), 'not graded: no stretch of fiber to grade was found');
  });
});
