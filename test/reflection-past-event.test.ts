/**
 * An event is excused as the fiber's own open end only where no light is shown past it (2.4.1). The answer took a reflection
 * after the event as proof that the light goes on, and the grade excused the same event's 17.57 dB as the open end.
 */
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { defaultDeps } from '../src/tools/deps.js';
import { analyzeBytes } from '../src/tools/service.js';
import { gradeTrace } from '../src/tools/workbench.js';
import { allGridCasesFull } from './end-grid-cases.js';
import { testConfig, testCtx } from './service-doubles.js';

for (const k of ['4.5', '6']) {
  it(`a loss with a proven reflection past it stays a FAIL (table end ${k} W past the break)`, async () => {
    const name = `reflective before: a 3 dB -45 dB connector 3 W before a -45 dB break at 3000 m, 100 ns, table end ${k} W past`;
    const c = allGridCasesFull().find((x) => x.name === name);
    assert.ok(c, 'the grid has the cell: ' + name);
    const ctx = testCtx({}, defaultDeps(testConfig({}))), st = (await analyzeBytes(ctx, c.bytes(), 'past.sor')).stored;
    const e = st.trace.events.find((x) => (x.lossDb ?? 0) > 10);
    assert.ok(e && (st.trace.lightReflectedAtM ?? 0) > e.xM, 'the shape: a loss, and a proven reflection past it');
    const { grade } = await gradeTrace(ctx, st.id, { expected_length_m: c.expectedEndM });
    assert.equal(grade.pass, false);
    assert.ok(!grade.notGraded, grade.reasons[0]);
  });
}
