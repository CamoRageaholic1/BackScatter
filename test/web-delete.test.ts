/**
 * Deleting a trace from the page (whole-branch audit, web finding 2): each loaded row of the trace list has a Delete that
 * asks in the row first (Delete it, or Keep it), then sends DELETE /v1/traces/:id (the locate scope); the row leaves the
 * list, and when it was the open trace the next one opens, or nothing is open when none is left. The real app.js against
 * the real server (test/page-dom.ts), simulated shots only. The database page test (at the quota, delete, then upload) is
 * in test/suites/http-db.ts.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildApp } from '../src/http/app.js';
import { defaultDeps } from '../src/tools/deps.js';
import { simShot } from '../src/multi/sim.js';
import { loadPage, said, type Page } from './page-dom.js';
import { KEY, testConfig } from './service-doubles.js';

type App = Awaited<ReturnType<typeof buildApp>>;
/* eslint-disable @typescript-eslint/no-explicit-any */
const LINK = { elements: [{ t: 'fiber', len: 500 }, { t: 'connector', loss: 0.3, refl: -50 }, { t: 'fiber', len: 1500 }, { t: 'end', refl: -14.7 }] } as any;
const shot = (fiberId: string, seed: number, cableId = 'NF-TEST') => simShot(LINK, { lambda: 1550, seed }, { cableId, fiberId }).bytes;
const auth = (k: string) => ({ authorization: `Bearer ${k}` });

async function withApp(env: Record<string, string>, run: (a: App) => Promise<void>) {
  const config = testConfig({ RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000', ...env });
  const a = await buildApp({ config, deps: defaultDeps(config), logger: false });
  try { await run(a); } finally { await a.close(); }
}
const list = async (a: App, k = KEY): Promise<string[]> => (await a.inject({ method: 'GET', url: '/v1/traces', headers: auth(k) })).json().traces.map((t: { file_name: string }) => t.file_name).sort();
const press = (page: Page, label: string) => {
  // (the stand-in DOM's selectors split on spaces: match the label by hand)
  const b = page.byId('session-list').all().find((e) => e.getAttribute('aria-label') === label);
  if (!b) throw new Error('no button ' + label);
  assert.equal(b.disabled, false, label);
  b.click();
};
const deletes = (page: Page) => said(page.requests).filter((s) => s.startsWith('DELETE /v1/traces/'));

describe('page: delete a trace from its row', () => {
  it('asks in the row; Keep it keeps it; Delete it deletes it, the list follows, and the next trace opens', async () => {
    await withApp({}, async (a) => {
      const page = loadPage(a, KEY);
      await page.settle();
      for (const [f, s] of [['one.sor', 1], ['two.sor', 2], ['three.sor', 3]] as const) {
        page.upload(f, shot(String(s), 10 + s));
        await page.settle();
      }
      page.openRow('two.sor');
      await page.settle();
      assert.equal(page.byId('trace-file').textContent, 'two.sor');
      // first press: a question in the row, nothing sent
      press(page, 'Delete two.sor from the server');
      await page.settle();
      assert.match(page.byId('session-list').textContent, /Delete it from the server, with its labels, events and length\? This cannot be undone\./);
      assert.deepEqual(deletes(page), []);
      press(page, 'Keep two.sor');
      await page.settle();
      assert.doesNotMatch(page.byId('session-list').textContent, /cannot be undone/);
      assert.deepEqual(deletes(page), [], 'Keep it sends nothing');
      assert.deepEqual(await list(a), ['one.sor', 'three.sor', 'two.sor']);
      // second time, through to Delete it
      press(page, 'Delete two.sor from the server');
      await page.settle();
      press(page, 'Delete two.sor now');
      await page.settle();
      assert.equal(deletes(page).length, 1, 'one DELETE');
      assert.deepEqual(await list(a), ['one.sor', 'three.sor'], 'gone from the server');
      assert.doesNotMatch(page.byId('session-list').textContent, /two\.sor/, 'gone from the list');
      assert.notEqual(page.byId('trace-file').textContent, 'two.sor', 'another trace is open');
      assert.match(page.byId('trace-file').textContent, /^(one|three)\.sor$/);
      assert.match(page.byId('file-msg').textContent, /Deleted two\.sor from the server\./);
    });
  });

  it('deleting the last trace leaves nothing open', async () => {
    await withApp({}, async (a) => {
      const page = loadPage(a, KEY);
      await page.settle();
      page.upload('only.sor', shot('1', 11));
      await page.settle();
      assert.equal(page.byId('trace-file').textContent, 'only.sor');
      page.byId('note').value = 'tech note for the gone trace';
      assert.equal(page.byId('dl-pdf').disabled, false);
      press(page, 'Delete only.sor from the server');
      await page.settle();
      press(page, 'Delete only.sor now');
      await page.settle();
      assert.deepEqual(await list(a), []);
      assert.equal(page.byId('trace-file').textContent, '');
      assert.equal(page.byId('file-details').hidden, true);
      assert.equal(page.byId('ask').disabled, true);
      assert.equal(page.byId('result-h').textContent, 'No trace loaded');
      assert.match(page.byId('session-list').textContent, /No traces yet/);
      // nothing of it is left behind (web recheck c)
      assert.equal(page.byId('dl-pdf').disabled, true, 'no report of a trace that is gone');
      assert.equal(page.byId('dl-csv').disabled, true);
      assert.equal(page.byId('note').value, '');
      assert.equal(page.byId('expected').value, '');
      assert.equal(page.byId('screen').getAttribute('aria-label'), 'OTDR trace plot. Load a .sor file to see it.');
      assert.equal(page.byId('ev-hint').textContent, 'Select a row to zoom to that event');
      assert.equal(page.byId('lg-trace').textContent, 'Trace', "no legend for a trace that is gone (it said '1550 nm')");
    });
  });

  it('the trace with cable ID "constructor" (web finding 1) can be deleted from the page', async () => {
    await withApp({}, async (a) => {
      const page = loadPage(a, KEY);
      await page.settle();
      page.upload('poison.sor', shot('1', 11, 'constructor'));
      await page.settle();
      page.upload('fine.sor', shot('2', 12));
      await page.settle();
      press(page, 'Delete poison.sor from the server');
      await page.settle();
      press(page, 'Delete poison.sor now');
      await page.settle();
      assert.deepEqual(await list(a), ['fine.sor']);
      assert.doesNotMatch(page.byId('session-list').textContent, /poison\.sor/);
    });
  });

  it('a refused delete (403, as a key without the locate scope gets) says why, and the row and the trace stay', async () => {
    await withApp({}, async (a) => {
      const page = loadPage(a, KEY, { link: (m, url) => (m === 'DELETE' && url.includes('/v1/traces/') ? { status: 403 } : undefined) });
      await page.settle();
      page.upload('mine.sor', shot('1', 11));
      await page.settle();
      press(page, 'Delete mine.sor from the server');
      await page.settle();
      press(page, 'Delete mine.sor now');
      await page.settle();
      assert.match(page.byId('file-msg').textContent, /^Not deleted: /);
      assert.match(page.byId('session-list').textContent, /mine\.sor/, 'the row stays');
      assert.equal(page.byId('trace-file').textContent, 'mine.sor', 'still open');
      assert.deepEqual(await list(a), ['mine.sor'], 'still on the server');
    });
  });

  it('when the next trace fails to open, nothing of the deleted one stays on screen, and the note and the error are both shown (web recheck b)', async () => {
    await withApp({}, async (a) => {
      let failNext = '';
      const page = loadPage(a, KEY, { link: (m, url) => (m === 'GET' && failNext && url.endsWith('/v1/traces/' + failNext) ? { status: 500 } : undefined) });
      await page.settle();
      page.upload('one.sor', shot('1', 11));
      await page.settle();
      page.upload('two.sor', shot('2', 12));
      await page.settle();
      page.openRow('one.sor');
      await page.settle();
      failNext = (await a.inject({ method: 'GET', url: '/v1/traces', headers: auth(KEY) })).json().traces.find((t: { file_name: string }) => t.file_name === 'two.sor').id;
      press(page, 'Delete one.sor from the server');
      await page.settle();
      press(page, 'Delete one.sor now');
      await page.settle();
      assert.equal(page.byId('trace-file').textContent, '', 'the deleted trace is not shown');
      assert.equal(page.byId('result-h').textContent, 'No trace loaded');
      assert.match(page.byId('file-msg').textContent, /The test link answered 500\./, 'the error opening the next one is shown');
      assert.match(page.byId('file-msg').textContent, /Deleted one\.sor from the server\./, 'and so is the note');
    });
  });

  it('a trace already gone (404) keeps its name in the note, and the neighbour opens, not the first trace (web recheck d)', async () => {
    await withApp({}, async (a) => {
      let gone = '';
      const page = loadPage(a, KEY, { link: (m, url) => (m === 'DELETE' && gone && url.endsWith('/v1/traces/' + gone) ? { status: 404, json: { error: { code: 'trace_not_found', message: `No trace ${gone}.` } } } : undefined) });
      await page.settle();
      for (const [f, s] of [['one.sor', 1], ['two.sor', 2], ['three.sor', 3]] as const) {
        page.upload(f, shot(String(s), 10 + s));
        await page.settle();
      }
      const rows = (await a.inject({ method: 'GET', url: '/v1/traces', headers: auth(KEY) })).json().traces as Array<{ id: string; file_name: string }>;
      page.openRow('two.sor');
      await page.settle();
      gone = rows.find((t) => t.file_name === 'two.sor')!.id;
      const order = page.byId('session-list').all().filter((e) => e.className.split(/\s+/).includes('tname')).map((e) => e.textContent);
      const at = order.indexOf('two.sor');
      press(page, 'Delete two.sor from the server');
      await page.settle();
      press(page, 'Delete two.sor now');
      await page.settle();
      assert.match(page.byId('file-msg').textContent, /Deleted two\.sor from the server\./, 'the name stays');
      assert.equal(page.byId('trace-file').textContent, order[at + 1] ?? order[at - 1], 'the neighbour opens');
    });
  });

  it('deleting a trace whose length was not saved turns the leave-page prompt off (web recheck a)', async () => {
    await withApp({}, async (a) => {
      const page = loadPage(a, KEY, { link: (m, url) => (m === 'PUT' && url.endsWith('/expected-length') ? { status: 500 } : undefined) });
      await page.settle();
      page.upload('only.sor', shot('1', 11));
      await page.settle();
      const ex = page.byId('expected');
      ex.value = '4000';
      ex.dispatch('input');
      ex.dispatch('change');
      await page.settle();
      assert.equal(page.windowListeners('beforeunload'), 1, 'a length is unsaved: the prompt is on');
      press(page, 'Delete only.sor from the server');
      await page.settle();
      press(page, 'Delete only.sor now');
      await page.settle();
      assert.deepEqual(await list(a), []);
      assert.equal(page.windowListeners('beforeunload'), 0, 'the trace and its unsent length are gone: no prompt');
    });
  });

  it('Delete is offered only with the locate scope; a 401 asks for the key, as every other action does (web recheck e)', async () => {
    await withApp({}, async (a) => {
      const status = (await a.inject({ method: 'GET', url: '/v1/status', headers: auth(KEY) })).json();
      assert.ok(status.auth.scopes.includes('locate'));
      const readOnly = { ...status, auth: { ...status.auth, scopes: status.auth.scopes.filter((x: string) => x !== 'locate') } };
      const up = await a.inject({ method: 'POST', url: '/v1/traces?name=kept.sor', headers: { ...auth(KEY), 'content-type': 'application/octet-stream' }, payload: Buffer.from(shot('1', 11)) });
      assert.equal(up.statusCode, 201, up.body);
      const ro = loadPage(a, KEY, { link: (m, url) => (m === 'GET' && url.endsWith('/v1/status') ? { json: readOnly } : undefined) });
      await ro.settle();
      assert.match(ro.byId('session-list').textContent, /kept\.sor/, 'the row is listed');
      assert.equal(ro.byId('session-list').all().some((e) => /^Delete /.test(e.getAttribute('aria-label') ?? '')), false, 'no Delete without locate');
      const page = loadPage(a, KEY, { link: (m, url) => (m === 'DELETE' && url.includes('/v1/traces/') ? { status: 401 } : undefined) });
      await page.settle();
      page.byId('keyform').hidden = true;
      press(page, 'Delete kept.sor from the server');
      await page.settle();
      press(page, 'Delete kept.sor now');
      await page.settle();
      assert.equal(page.byId('keyform').hidden, false, 'the key box is shown');
      assert.equal(page.byId('file-msg').textContent, '', 'no error box on top of it');
      assert.deepEqual(await list(a), ['kept.sor']);
    });
  });

  it('a comparison with the deleted trace and a Restored callout for it are cleared (web recheck g)', async () => {
    await withApp({}, async (a) => {
      const page = loadPage(a, KEY);
      await page.settle();
      const one = shot('1', 11), two = shot('2', 12);
      page.upload('one.sor', one);
      await page.settle();
      page.upload('two.sor', two);
      await page.settle();
      const rows = (await a.inject({ method: 'GET', url: '/v1/traces', headers: auth(KEY) })).json().traces as Array<{ id: string; file_name: string }>;
      const idTwo = rows.find((t) => t.file_name === 'two.sor')!.id;
      // a hand-added event on two.sor, then two.sor again: the page says what came back, with Undo
      assert.equal((await a.inject({ method: 'POST', url: `/v1/traces/${idTwo}/events`, headers: auth(KEY), payload: { x_m: 1200 } })).statusCode, 201);
      page.upload('two.sor', two);
      await page.settle();
      assert.notEqual(page.byId('restore-msg').textContent, '', 'the Restored callout is up');
      // one.sor open, compared with two.sor
      page.openRow('one.sor');
      await page.settle();
      page.byId('cmp-with').value = idTwo;
      page.byId('cmp-form').dispatch('submit');
      await page.settle();
      assert.notEqual(page.byId('cmp-out').textContent, '', 'a comparison is shown');
      press(page, 'Delete two.sor from the server');
      await page.settle();
      press(page, 'Delete two.sor now');
      await page.settle();
      assert.equal(page.byId('trace-file').textContent, 'one.sor', 'the open trace stays');
      assert.equal(page.byId('cmp-out').textContent, '', 'the comparison with the deleted trace is gone');
      assert.equal(page.byId('restore-msg').textContent, '', 'so is its Restored callout');
    });
  });

  it('a successful comparison with the deleted trace is cleared, and its overlay (web recheck of 1dfc106, g)', async () => {
    await withApp({}, async (a) => {
      const page = loadPage(a, KEY);
      await page.settle();
      // two wavelengths of one fiber: the bend check compares them
      page.upload('a1310.sor', simShot(LINK, { lambda: 1310, seed: 11 }, { cableId: 'NF-TEST', fiberId: '1' }).bytes);
      await page.settle();
      page.upload('a1550.sor', simShot(LINK, { lambda: 1550, seed: 12 }, { cableId: 'NF-TEST', fiberId: '1' }).bytes);
      await page.settle();
      const rows = (await a.inject({ method: 'GET', url: '/v1/traces', headers: auth(KEY) })).json().traces as Array<{ id: string; file_name: string }>;
      page.openRow('a1550.sor');
      await page.settle();
      page.byId('cmp-with').value = rows.find((t) => t.file_name === 'a1310.sor')!.id;
      page.byId('cmp-form').dispatch('submit');
      await page.settle();
      const shown = page.byId('cmp-out').textContent;
      assert.notEqual(shown, '');
      assert.doesNotMatch(shown, /The test link|failed|not the same fiber/i, `a successful comparison: ${shown.slice(0, 200)}`);
      press(page, 'Delete a1310.sor from the server');
      await page.settle();
      press(page, 'Delete a1310.sor now');
      await page.settle();
      assert.equal(page.byId('trace-file').textContent, 'a1550.sor');
      assert.equal(page.byId('cmp-out').textContent, '', 'the comparison with the deleted trace is gone');
      assert.equal(page.byId('lg-ovl').hidden, true, 'and its overlay on the plot');
    });
  });

  it('a Restored callout for the deleted trace is cleared, its Undo with it (web recheck of 1dfc106, g)', async () => {
    await withApp({}, async (a) => {
      const page = loadPage(a, KEY);
      await page.settle();
      const two = shot('2', 12);
      page.upload('one.sor', shot('1', 11));
      await page.settle();
      page.upload('two.sor', two);
      await page.settle();
      const idTwo = ((await a.inject({ method: 'GET', url: '/v1/traces', headers: auth(KEY) })).json().traces as Array<{ id: string; file_name: string }>).find((t) => t.file_name === 'two.sor')!.id;
      assert.equal((await a.inject({ method: 'POST', url: `/v1/traces/${idTwo}/events`, headers: auth(KEY), payload: { x_m: 1200 } })).statusCode, 201);
      page.upload('two.sor', two);
      await page.settle();
      assert.match(page.byId('restore-msg').textContent, /Undo/, 'the Restored callout, with Undo');
      press(page, 'Delete two.sor from the server');
      await page.settle();
      press(page, 'Delete two.sor now');
      await page.settle();
      assert.equal(page.byId('restore-msg').textContent, '', 'cleared with the trace');
    });
  });
});
