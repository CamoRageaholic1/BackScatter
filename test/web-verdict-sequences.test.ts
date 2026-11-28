/**
 * The page across steps, read from the rendered elements (test/page-dom.ts: the real app.js against the real server
 * in-process), with simulated shots (test/page-shots.ts). The reviewer's four sequences, each of which once showed a wrong
 * verdict:
 *   1. grade a failing fiber whose far end cannot be told, open another, summarize the cable: still Fail, far end said
 *   2. grade a break, open another fiber, summarize the cable: still Fail, and the server records Fail
 *   3. grade a break, reload: still Fail, and the length box comes back
 *   4. press Grade, then type a length before the reply: the reply is dropped, the page grades again
 * Colours are read too: Fail is never drawn in the pass colour.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildApp } from '../src/http/app.js';
import { defaultDeps } from '../src/tools/deps.js';
import { loadPage, type Page } from './page-dom.js';
import { cannotTellShot, cutShot, failCannotTellShot, mateShot, type VerdictShot } from './page-shots.js';
import { KEY, testConfig } from './service-doubles.js';

type App = Awaited<ReturnType<typeof buildApp>>;
const auth = { authorization: `Bearer ${KEY}` };
async function withApp(run: (a: App) => Promise<void>) {
  const config = testConfig({ RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000' });
  const a = await buildApp({ config, deps: defaultDeps(config), logger: false });
  try { await run(a); } finally { await a.close(); }
}
async function upload(a: App, s: VerdictShot): Promise<string> {
  const r = await a.inject({ method: 'POST', url: '/v1/traces?name=' + s.file, headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from(s.bytes) });
  assert.equal(r.statusCode, 201, r.body);
  return (r.json() as { id: string }).id;
}
/** Type a length into the box as a person does (input, then change on Enter or leaving the box). */
function typeLength(page: Page, m: number | '') {
  const ex = page.byId('expected');
  ex.value = String(m);
  ex.dispatch('input');
  ex.dispatch('change');
}
const listed = async (a: App, id: string) =>
  ((await a.inject({ method: 'GET', url: '/v1/traces', headers: auth })).json() as { traces: Array<{ id: string; graded: unknown; expected_length_m?: number | null }> }).traces.find((t) => t.id === id);

describe('page: the verdict across steps (real server, rendered text)', () => {
  it('1. a failing fiber whose far end cannot be told stays "Fail, far end not confirmed" after another fiber is opened and the cable summarized', async () => {
    await withApp(async (a) => {
      await upload(a, mateShot());
      await upload(a, failCannotTellShot());
      const page = loadPage(a, KEY);
      await page.settle();
      typeLength(page, 60000);
      await page.settle();
      page.byId('res-grade').click();
      await page.settle();
      assert.equal(page.listBadge('fail-far-end.sor'), 'Fail, far end not confirmed');
      page.openRow('mate.sor');
      await page.settle();
      page.byId('tl-cable').click();
      await page.settle();
      assert.equal(page.listBadge('fail-far-end.sor'), 'Fail, far end not confirmed', 'the list after the summary');
      assert.match(page.listBadgeClass('fail-far-end.sor'), /\bb-bad\b/);
      assert.equal(page.cableBadge('4'), 'Fail, far end not confirmed', 'the cable row of the unopened fiber');
      assert.match(page.cableBadgeClass('4'), /\bb-bad\b/);
    });
  });

  it('2. a break stays Fail after another fiber is opened and the cable summarized, and the server records Fail', async () => {
    await withApp(async (a) => {
      const idA = await upload(a, cutShot('A', 21));
      await upload(a, cutShot('B', 22));
      const page = loadPage(a, KEY);
      await page.settle();
      page.openRow('cut-a.sor');
      await page.settle();
      typeLength(page, 4000);
      await page.settle();
      page.byId('res-grade').click();
      await page.settle();
      assert.equal(page.byId('res-word').textContent, 'Fail');
      page.openRow('cut-b.sor');
      await page.settle();
      page.byId('tl-cable').click();
      await page.settle();
      assert.equal(page.listBadge('cut-a.sor'), 'Fail', 'the list after the summary');
      assert.match(page.listBadgeClass('cut-a.sor'), /\bb-bad\b/);
      assert.equal(page.cableBadge('A'), 'Fail', 'the cable row of the unopened fiber');
      assert.match(page.cableBadgeClass('A'), /\bb-bad\b/);
      const row = await listed(a, idA);
      assert.deepEqual(row?.graded, { pass: false }, 'the server recorded the length-aware Fail');
      assert.equal(row?.expected_length_m, 4000);
    });
  });

  it('3. a break stays Fail after a reload: the list, the bar once opened, and the length box restored', async () => {
    await withApp(async (a) => {
      const id = await upload(a, cutShot('A', 21));
      const mate = await upload(a, mateShot());
      let page = loadPage(a, KEY);
      await page.settle();
      page.openRow('cut-a.sor');
      await page.settle();
      typeLength(page, 4000);
      await page.settle();
      page.byId('res-grade').click();
      await page.settle();
      assert.equal(page.byId('res-word').textContent, 'Fail');
      // The other fiber was used last, so the reloaded page opens it and lists this one from the server's record.
      await a.inject({ method: 'GET', url: `/v1/traces/${mate}`, headers: auth });
      page = loadPage(a, KEY);
      await page.settle();
      assert.equal(page.listBadge('cut-a.sor'), 'Fail', 'the recorded Fail, listed after the reload');
      assert.match(page.listBadgeClass('cut-a.sor'), /\bb-bad\b/);
      page.openRow('cut-a.sor');
      await page.settle();
      assert.equal(page.byId('expected').value, '4000', 'the box comes back from the server');
      assert.equal(page.byId('res-word').textContent, 'Fail');
      assert.match(page.byId('res-word').className, /\bv-fail\b/);
      assert.equal(page.listBadge('cut-a.sor'), 'Fail');
      assert.deepEqual((await listed(a, id))?.graded, { pass: false });
    });
  });

  it('4. a length typed while a grade is on its way: the old reply is dropped and the page grades again (never Pass)', async () => {
    await withApp(async (a) => {
      await upload(a, mateShot());
      await upload(a, cannotTellShot());
      const page = loadPage(a, KEY);
      await page.settle();
      page.byId('res-grade').click();
      typeLength(page, 60000);
      await page.settle();
      assert.equal(page.byId('res-word').textContent, 'Cannot tell');
      assert.equal(page.listBadge('cannot-tell.sor'), 'Cannot tell');
      assert.doesNotMatch(page.byId('res-word').textContent + page.byId('gr-hint').textContent, /Pass/);
    });
  });
});
