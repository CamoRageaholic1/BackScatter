/**
 * The trace list keeps the latest grade outcome, so a reloaded page never shows a stale Pass. A pass or a fail is recorded; a
 * grade with no verdict (not graded, or cannot tell whether the fiber reaches its expected length) clears the one before. The
 * list's `graded` field keeps its shape ({ pass: boolean } or null). Simulated shots only.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildApp } from '../src/http/app.js';
import { defaultDeps } from '../src/tools/deps.js';
import { loadPage } from './page-dom.js';
import { simShot } from '../src/multi/sim.js';
import { mateShot, notGradedShot, passShot } from './page-shots.js';
import { KEY, testConfig } from './service-doubles.js';

const auth = { authorization: `Bearer ${KEY}` };
async function withApp(run: (a: Awaited<ReturnType<typeof buildApp>>) => Promise<void>) {
  const config = testConfig({ RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000' });
  const a = await buildApp({ config, deps: defaultDeps(config), logger: false });
  try { await run(a); } finally { await a.close(); }
}
const upload = async (a: Awaited<ReturnType<typeof buildApp>>, file: string, bytes: Uint8Array) =>
  ((await a.inject({ method: 'POST', url: '/v1/traces?name=' + file, headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from(bytes) })).json() as { id: string }).id;
const grade = async (a: Awaited<ReturnType<typeof buildApp>>, id: string, body: Record<string, unknown>) => {
  const r = await a.inject({ method: 'POST', url: `/v1/traces/${id}/grade`, headers: auth, payload: body });
  assert.equal(r.statusCode, 200, r.body);
  return (r.json() as { grade: { pass: boolean; notGraded?: boolean; continuity?: string } }).grade;
};
const listed = async (a: Awaited<ReturnType<typeof buildApp>>, id: string) =>
  ((await a.inject({ method: 'GET', url: '/v1/traces', headers: auth })).json() as { traces: Array<{ id: string; graded: unknown }> }).traces.find((t) => t.id === id)?.graded;

describe('the trace list keeps the latest grade outcome', () => {
  // (a 10 km fiber at 1 us that ends where it is seen to: a Pass alone, and cannot tell against 10.35 km, which is inside what the pulse cannot resolve)
  it('grade with no length (Pass, recorded), then with a longer one (cannot tell), then reload: no stale Pass', async () => {
    await withApp(async (a) => {
      await upload(a, 'mate.sor', mateShot().bytes);
      const id = await upload(a, 'cannot-tell.sor', simShot({ elements: [{ t: 'fiber', len: 10000 }, { t: 'end', refl: -45 }] }, { lambda: 1550, pulseNs: 1000, seed: 5 }, { fiberId: '7' }).bytes);
      const first = await grade(a, id, {});
      assert.equal(first.pass, true, 'the trace shows its end, and every check passes');
      assert.deepEqual(await listed(a, id), { pass: true }, 'step 1: Pass recorded');
      const second = await grade(a, id, { expected_length_m: 10350 });
      assert.deepEqual([second.pass, second.notGraded, second.continuity], [false, true, 'cannot_tell']);
      assert.equal(await listed(a, id), null, 'step 2: the old Pass is cleared, the field keeps its shape');
      // step 3: a reload. The page lists the traces again, opens this one and answers at the length the server kept.
      const page = loadPage(a, KEY);
      await page.settle();
      assert.equal(page.listBadge('cannot-tell.sor'), 'Cannot tell', 'never the stale Pass');
    });
  });

  it('a not-graded grade clears an earlier one too; a pass or a fail after it is recorded again', async () => {
    await withApp(async (a) => {
      const id = await upload(a, 'pass.sor', passShot().bytes);
      await grade(a, id, {});
      assert.deepEqual(await listed(a, id), { pass: true });
      const ng = await upload(a, 'not-graded.sor', notGradedShot().bytes);
      assert.equal((await grade(a, ng, {})).notGraded, true);
      assert.equal(await listed(a, ng), null);
      await grade(a, id, { expected_length_m: 4000 });
      assert.deepEqual(await listed(a, id), { pass: true });
    });
  });
});
