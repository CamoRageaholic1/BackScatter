/** The allowance for records a little off is 2 % of the expected length, as the answer says: a launch cable is no part of it (2.4.1). */
import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { AnalyzedTrace } from '../src/contract.js';
import { simShot } from '../src/multi/sim.js';
import { defaultDeps } from '../src/tools/deps.js';
import { findFault } from '../src/tools/finding.js';
import { analyzeBytes } from '../src/tools/service.js';
import { endAllowance } from '../src/trace/continuity.js';
import { testConfig, testCtx } from './service-doubles.js';

const trace = (launchM: number | null) => ({ meta: { pulseNs: 100, ior: 1.4682, spacingM: 1 }, events: [], launch: { detected: launchM !== null, xM: launchM } }) as unknown as AnalyzedTrace;

it('counts from the end of the launch cable, and from the port without one', () => {
  assert.ok(Math.abs(endAllowance(trace(1541), 8486).recordsM - 0.02 * (8486 - 1541)) < 1e-9);
  assert.ok(Math.abs(endAllowance(trace(null), 8486).recordsM - 0.02 * 8486) < 1e-9);
});
it('is never under 50 m', () => {
  assert.equal(endAllowance(trace(1541), 2600).recordsM, 50);
});

it('the verdict and the fault pick use the same one: a break between the two ways of counting is named at the break', async () => {
  const ctx = testCtx({}, defaultDeps(testConfig({})));
  const shot = simShot({ elements: [{ t: 'fiber', len: 2000 }, { t: 'connector', loss: 0.55, refl: -45 }, { t: 'fiber', len: 6000 }, { t: 'break', refl: -30 }] }, { lambda: 1550, pulseNs: 100, seed: 3 });
  const st = (await analyzeBytes(ctx, shot.bytes, 'allow.sor', { launchM: 2000 })).stored, launchM = st.trace.launch.xM;
  assert.ok(st.trace.launch.detected && launchM !== null && Math.abs(launchM - 2000) < 20, 'the launch cable is known');
  // 155 m short: inside 2 % counted from the port (163 m), past 2 % of the fiber's own length (123 m)
  const q = await findFault(ctx, { traceId: st.id, expectedLengthM: 8155 - launchM });
  assert.equal(q.continuity, 'break');
  assert.equal(q.outcome, 'break');
  assert.ok(q.point && Math.abs(q.point.displayM - 8000) < 25, `named at ${q.point?.displayM} m`);
});
