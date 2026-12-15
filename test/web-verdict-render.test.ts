/**
 * What the page puts on screen for each verdict state, read from the rendered elements (test/page-dom.ts runs the real
 * app.js against the real server in-process). One simulated shot per state (test/page-shots.ts):
 *   Pass                          a clean fiber that reaches its expected length
 *   Fail                          a 1.5 dB, -20 dB connector, the fiber reaches its expected length
 *   Fail, far end not confirmed   the same connector on a fiber that fades before its angled far end (grade fails, cannot tell)
 *   Cannot tell                   a healthy fiber that fades before its angled far end (no verdict)
 *   Not graded                    a clean 1650 nm fiber: no check applies
 * A failing grade stays Fail; Cannot tell takes the place of a Pass only; Not graded is never Fail. Every surface that shows a
 * verdict is read: the result area, the trace list badge, the tally, the Grade settings hint and panel, the cable row.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildApp } from '../src/http/app.js';
import { defaultDeps } from '../src/tools/deps.js';
import { loadPage, type Page } from './page-dom.js';
import { cannotTellShot, failCannotTellShot, failShot, mateShot, notGradedShot, passShot, type VerdictShot } from './page-shots.js';
import { KEY, testConfig } from './service-doubles.js';

interface Screen { word: string; area: string; list: string; tally: string; hint: string; panel: string; panelAll: string; cable: string }

/** Upload a companion fiber and the shot, open the page, give the expected length, grade, summarize the cable; read the screen. */
async function screenFor(shot: VerdictShot): Promise<Screen> {
  const config = testConfig({ RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000' });
  const app = await buildApp({ config, deps: defaultDeps(config), logger: false });
  try {
    const auth = { authorization: `Bearer ${KEY}` };
    for (const s of [mateShot(), shot]) {
      const r = await app.inject({ method: 'POST', url: '/v1/traces?name=' + s.file, headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from(s.bytes) });
      assert.equal(r.statusCode, 201, r.body);
    }
    const page: Page = loadPage(app, KEY);
    await page.settle();
    assert.ok(page.byId('trace-file').textContent.includes(shot.file), 'the page opened the shot: ' + page.byId('trace-file').textContent);
    if (shot.expectedM) {
      const ex = page.byId('expected');
      ex.value = String(shot.expectedM);
      ex.dispatch('input');
      ex.dispatch('change');
      await page.settle();
    }
    page.byId('res-grade').click();
    await page.settle();
    const out: Screen = {
      word: page.byId('res-word').textContent,
      area: page.byId('result-h').textContent + ' | ' + page.byId('res-why').textContent,
      list: page.listBadge(shot.file),
      tally: page.byId('tl-tally').textContent,
      hint: page.byId('gr-hint').textContent,
      panel: page.byId('grade-out').children[0]?.textContent ?? '',
      panelAll: page.byId('grade-out').textContent,
      cable: '',
    };
    page.byId('tl-cable').click();
    await page.settle();
    out.cable = page.cableBadge();
    return out;
  } finally {
    await app.close();
  }
}

const FAR_END = 'The far end is not confirmed: this trace cannot show whether the fiber reaches its expected length.';

describe('page: what each verdict state puts on screen (real server, rendered text)', () => {
  it('Pass', async () => {
    const s = await screenFor(passShot());
    assert.equal(s.word, 'Pass');
    assert.equal(s.list, 'Pass');
    assert.equal(s.tally, '1 pass1 not graded', 'the companion fiber is not graded yet');
    assert.equal(s.hint, 'Pass');
    assert.match(s.panel, /^Pass: all 7 graded checks pass \(/);
    assert.equal(s.cable, 'Pass');
    assert.doesNotMatch(s.area, /Fail|far end is not confirmed|Cannot tell/);
  });

  it('Fail', async () => {
    const s = await screenFor(failShot());
    assert.equal(s.word, 'Fail');
    assert.equal(s.list, 'Fail');
    assert.equal(s.tally, '1 fail1 not graded');
    assert.equal(s.hint, 'Fail');
    assert.match(s.panel, /^Fail: 2 of 8 checks fail \(/);
    assert.equal(s.cable, 'Fail');
    assert.doesNotMatch(s.area + s.panelAll, /far end is not confirmed|Cannot tell/);
  });

  it('Fail, far end not confirmed: the failing checks stay Fail and the far end is said, neither hidden', async () => {
    const s = await screenFor(failCannotTellShot());
    assert.equal(s.word, 'Fail, far end not confirmed');
    assert.equal(s.list, 'Fail, far end not confirmed');
    assert.equal(s.tally, '1 fail1 not graded');
    assert.equal(s.hint, 'Fail, far end not confirmed');
    assert.match(s.panel, /^Fail: 2 of 5 checks fail \(/);
    assert.ok(s.panelAll.includes(FAR_END), s.panelAll.slice(0, 300));
    assert.ok(s.area.includes(FAR_END), s.area);
    assert.match(s.area, /2 of 5 graded checks fail/);
    assert.equal(s.cable, 'Fail, far end not confirmed');
    assert.doesNotMatch(s.area, /no pass or fail/);
  });

  it('Cannot tell: no Pass, no Fail', async () => {
    const s = await screenFor(cannotTellShot());
    assert.equal(s.word, 'Cannot tell');
    assert.equal(s.list, 'Cannot tell');
    assert.equal(s.tally, '1 cannot tell1 not graded');
    assert.equal(s.hint, 'Cannot tell');
    assert.match(s.panel, /^Cannot tell: this trace cannot separate a break from a healthy far end, so there is no pass or fail\./);
    assert.equal(s.cable, 'Cannot tell');
    assert.match(s.area, /Cannot tell/);
    assert.doesNotMatch(s.area + s.panelAll, /\bPass\b|\bFail\b/);
  });

  it('Not graded: never "Fail, 0 of 0" and never Pass', async () => {
    const s = await screenFor(notGradedShot());
    assert.equal(s.word, 'Not graded');
    assert.equal(s.list, 'Not graded');
    assert.equal(s.tally, '2 not graded');
    assert.equal(s.hint, 'Not graded');
    assert.match(s.panel, /^Not graded\. No check in .* applies at 1650 nm, so there is no pass or fail\.$/);
    assert.equal(s.cable, 'Not graded');
    assert.doesNotMatch(s.area + s.panelAll, /\bPass\b|\bFail\b|0 of 0/);
  });
});
