/**
 * A label for the end of the fiber decides the grade: on a broken fiber it can turn the break into the end. So no message
 * tells a person to set it before the expected length is given: with a length, a label short of it is a break.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { AnalyzedTrace } from '../src/contract.js';
import { simShot } from '../src/multi/sim.js';
import { gradeSays } from '../src/span/grade.js';
import { defaultDeps } from '../src/tools/deps.js';
import { noEventSteps } from '../src/tools/finding.js';
import { analyzeBytes } from '../src/tools/service.js';
import { gradeStored } from '../src/tools/workbench.js';
import { fmtDist, withUnits } from '../src/units.js';
import { testConfig, testCtx } from './service-doubles.js';

const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? files(join(dir, d.name)) : /\.(ts|js|html)$/.test(d.name) ? [join(dir, d.name)] : []));

it('every message that says to label the end says first to enter the expected length', () => {
  let found = 0;
  for (const f of files('src')) for (const m of readFileSync(f, 'utf8').matchAll(/(.{0,150})\blabel (?:it|this|that|the event|the reflection) as (?:the|its) (?:far )?end\b/gi)) {
    found++;
    assert.match(m[1], /enter the expected length first/i, `${f}: ${m[0]}`);
  }
  assert.equal(found, 4);
});

/** The reason of a fiber PDF and a next step of the answer are cut at this many characters. */
const CUT = 300;
const FAR = 399_999.9;

describe('what a cut takes away is the label, never the safer advice', () => {
  for (const units of ['m', 'ft'] as const) it(`the longest distances, in ${units}`, async () => {
    const ctx = testCtx({}, defaultDeps(testConfig({})));
    const shot = simShot({ elements: [{ t: 'fiber', len: 700 }, { t: 'connector', loss: 0.2, refl: -40 }, { t: 'fiber', len: 1300 }, { t: 'end', refl: -14.7 }] }, { lambda: 1550, pulseNs: 30, seed: 4 }).bytes;
    const st = (await analyzeBytes(ctx, shot, 'e.sor')).stored, last = st.trace.events.find((e) => e.type === 'end')!;
    await withUnits(units, async () => {
      // (a short trace, its places written as the longest a file can hold)
      const long = (s: string) => s.replace(/\b[\d,]+(?:\.\d+)? (?:km|m|ft|mi)\b/g, fmtDist(FAR)).replace(/\b(?:sor|eng)-\d+\b/g, 'sor-1000');
      const g = async (trace: AnalyzedTrace) => (await gradeStored({ ...st, trace }, {})).grade;
      const tail = await g({ ...st.trace, lightProvenToM: 1200, lightReflectedAtM: undefined, maybeTail: { fromM: 1500 }, events: [...st.trace.events, { ...last, id: 'sor-9', source: 'sor' as const, xM: 1500, type: 'reflective' as const, lossDb: 0.2, reflDb: -20, saturated: false, flags: [] }].sort((a, b) => a.xM - b.xM) });
      const goesOn = await g({ ...st.trace, events: st.trace.events.map((e) => (e.type === 'end' ? { ...e, reflDb: -14.7, saturated: false, flags: [...e.flags, 'light-maybe-past'] } : e)) });
      const past = await g({ ...st.trace, reflectionPastEndM: 3000 });
      for (const [what, grade, safer] of [['a tail', tail, /shoot again with a longer range/i], ['light may go on', goesOn, /shoot again with a longer range or from the far end/i], ['a reflection past the end', past, /enter the expected length first/i]] as const) {
        const reason = grade.reasons.find((x) => /label it as the end/.test(x));
        assert.ok(reason, `${what}: ${grade.summary} ${grade.reasons.join(' | ')}`);
        for (const text of [long(reason), long(gradeSays(grade)!.step)]) assert.match(text.slice(0, CUT), safer, `${what}, ${text.length} characters: ${text.slice(0, CUT)}`);
      }
      for (const step of noEventSteps({ ...st.trace, darkFromPort: undefined }).filter((x) => /label it/.test(x))) assert.ok(long(step).length <= CUT, step);
    });
  });
});
