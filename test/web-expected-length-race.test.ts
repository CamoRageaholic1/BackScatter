/**
 * The length box against a slow link and a second tab (test/page-dom.ts: the real app.js against the real server; the `link`
 * option holds a request back or answers it with an error). The rules:
 *   - the box of the open trace never shows another trace's length, at any reply delay and in any click order;
 *   - a box the person has not edited sends no length, and shows the length the server used (so a stored length the person has
 *     not seen is never dropped); a box the person emptied sends null;
 *   - the change of the box is a plain write (PUT /v1/traces/:id/expected-length), and a failed write is sent again at the next
 *     action, before anything is computed from the old length;
 *   - a cable summary on screen is made again after a length change.
 * Simulated shots only: cut-a and cut-b end at 2,000 m, so 4,000 m expected is a break (Fail) and no length is a Pass.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildApp } from '../src/http/app.js';
import { defaultDeps } from '../src/tools/deps.js';
import { loadPage, type Page, type PageOptions } from './page-dom.js';
import { cutShot } from './page-shots.js';
import { KEY, testConfig } from './service-doubles.js';

type App = Awaited<ReturnType<typeof buildApp>>;
const auth = { authorization: `Bearer ${KEY}` };
const A = cutShot('A', 21);
const B = cutShot('B', 22);

async function withApp(run: (a: App) => Promise<void>) {
  const config = testConfig({ RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000' });
  const a = await buildApp({ config, deps: defaultDeps(config), logger: false });
  try { await run(a); } finally { await a.close(); }
}
async function upload(a: App, s: { file: string; bytes: Uint8Array }): Promise<string> {
  const r = await a.inject({ method: 'POST', url: '/v1/traces?name=' + s.file, headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from(s.bytes) });
  assert.equal(r.statusCode, 201, r.body);
  return (r.json() as { id: string }).id;
}
const kept = async (a: App, id: string): Promise<number | null> => (await a.inject({ method: 'GET', url: `/v1/traces/${id}`, headers: auth })).json().expected_length_m;
async function keepOnServer(a: App, id: string, m: number | null) {
  const r = await a.inject({ method: 'PUT', url: `/v1/traces/${id}/expected-length`, headers: auth, payload: { expected_length_m: m } });
  assert.equal(r.statusCode, 200, r.body);
}
function setBox(page: Page, v: string) {
  const ex = page.byId('expected');
  ex.value = v;
  ex.dispatch('input');
  ex.dispatch('change');
}
/** Two traces, cut-a used last (so a page opens it), and `bKeeps` kept for cut-b. */
async function twoTraces(a: App, bKeeps: number | null = null): Promise<{ idA: string; idB: string }> {
  const idA = await upload(a, A);
  const idB = await upload(a, B);
  if (bKeeps !== null) await keepOnServer(a, idB, bKeeps);
  await a.inject({ method: 'GET', url: `/v1/traces/${idA}`, headers: auth });
  return { idA, idB };
}
/** A slow link for the length's write: the PUT, and the asks (the page before this route wrote the length with an ask). */
const holdPut = (id: string, ms: number): PageOptions['link'] => (method, url) => ((method === 'PUT' && url === `/v1/traces/${id}/expected-length`) || (method === 'POST' && url === '/v1/ask') ? { delayMs: ms } : undefined);

describe('page: a trace switched while its length is on the way', () => {
  for (const delay of [0, 150, 600]) {
    for (const bKeeps of [null, 9000]) {
      it(`reply after ${delay} ms, cut-b keeps ${bKeeps ?? 'nothing'}: cut-a opened again shows its own 4000, and Grade keeps it`, async () => {
        await withApp(async (a) => {
          const { idA, idB } = await twoTraces(a, bKeeps);
          const page = loadPage(a, KEY, { link: holdPut(idA, delay) });
          await page.settle();
          assert.equal(page.byId('expected').value, '', 'cut-a has no length yet');
          setBox(page, '4000');
          await page.settle({ held: false });
          page.openRow('cut-b.sor');
          await page.settle({ held: false });
          assert.equal(page.byId('expected').value, bKeeps === null ? '' : String(bKeeps), 'cut-b shows its own length');
          page.openRow('cut-a.sor');
          await page.settle({ held: false });
          assert.equal(page.byId('expected').value, '4000', 'cut-a shows its own length (the one on its way), never cut-b\'s');
          page.byId('res-grade').click();
          await page.settle();
          assert.equal(await kept(a, idA), 4000, 'the server keeps 4,000 m for cut-a');
          assert.equal(await kept(a, idB), bKeeps, 'and cut-b\'s length is untouched');
          assert.equal(page.byId('expected').value, '4000');
          assert.equal(page.byId('res-word').textContent, 'Fail', 'a break at 4,000 m');
          assert.equal(page.listBadge('cut-a.sor'), 'Fail');
          const grades = page.requests.filter((r) => r.said === `POST /v1/traces/${idA}/grade`);
          assert.ok(grades.every((r) => [undefined, 4000].includes((r.body as { expected_length_m?: number }).expected_length_m)), 'no grade sent another length for cut-a');
        });
      });
    }
  }

  it('the person types on cut-b while cut-a\'s length is on the way: each keeps its own, and each box shows its own', async () => {
    await withApp(async (a) => {
      const { idA, idB } = await twoTraces(a);
      const page = loadPage(a, KEY, { link: holdPut(idA, 600) });
      await page.settle();
      setBox(page, '4000');
      await page.settle({ held: false });
      page.openRow('cut-b.sor');
      await page.settle({ held: false });
      setBox(page, '1990');
      await page.settle({ held: false });
      page.openRow('cut-a.sor');
      await page.settle({ held: false });
      assert.equal(page.byId('expected').value, '4000');
      await page.settle();
      page.openRow('cut-b.sor');
      await page.settle();
      assert.equal(page.byId('expected').value, '1990');
      assert.equal(await kept(a, idA), 4000);
      assert.equal(await kept(a, idB), 1990);
    });
  });
});

describe('page: a second tab changes the length', () => {
  async function tabs(a: App) {
    const { idA } = await twoTraces(a);
    const tabA = loadPage(a, KEY);
    await tabA.settle();
    tabA.byId('res-grade').click();
    await tabA.settle();
    assert.equal(tabA.byId('res-word').textContent, 'Pass, length not checked', 'tab A: no length, a clean fiber (the honest verdict words)');
    const tabB = loadPage(a, KEY);
    await tabB.settle();
    setBox(tabB, '4000');
    await tabB.settle();
    assert.equal(await kept(a, idA), 4000, 'tab B set 4,000 m');
    return { idA, tabA, tabB };
  }

  it('tab A presses Grade with its untouched empty box: it sends no length, shows 4000 and Fail, and never clears the length', async () => {
    await withApp(async (a) => {
      const { idA, tabA } = await tabs(a);
      const n = tabA.requests.length;
      tabA.byId('res-grade').click();
      await tabA.settle();
      const g = tabA.requests.slice(n).find((r) => r.said === `POST /v1/traces/${idA}/grade`);
      assert.ok(g && !('expected_length_m' in (g.body as object)), 'an untouched box sends no length');
      assert.ok(!tabA.requests.slice(n).some((r) => r.said.endsWith('/expected-length')), 'and writes none');
      assert.equal(await kept(a, idA), 4000, 'tab B\'s length stands');
      assert.equal(tabA.byId('expected').value, '4000', 'tab A shows the length the server used');
      assert.equal(tabA.byId('res-word').textContent, 'Fail');
      assert.equal(tabA.listBadge('cut-a.sor'), 'Fail');
      // The answer on screen was made with no length: it is found again at 4,000 m (the AI is off), and it is the break.
      const asks = tabA.requests.slice(n).filter((r) => r.said === 'POST /v1/ask');
      assert.ok(asks.length > 0 && asks.every((r) => !('expected_length_m' in (r.body as object))), 'found again, sending no length');
      assert.equal(JSON.parse(asks[asks.length - 1].raw.toString('utf8')).outcome, 'break');
      // Now that tab A shows it, the person can clear it.
      setBox(tabA, '');
      await tabA.settle();
      assert.equal(await kept(a, idA), null, 'an emptied box sends null');
      assert.equal(tabA.byId('res-word').textContent, 'Pass, length not checked');
    });
  });

  it('tab A summarizes the cable: its row says Fail, its box shows 4000 and its bar follows', async () => {
    await withApp(async (a) => {
      const { idA, tabA } = await tabs(a);
      tabA.byId('tl-cable').click();
      await tabA.settle();
      assert.equal(tabA.cableBadge('A'), 'Fail');
      assert.equal(tabA.byId('expected').value, '4000');
      assert.equal(tabA.byId('res-word').textContent, 'Fail', 'the Pass on screen was graded again at 4,000 m');
      assert.equal(tabA.listBadge('cut-a.sor'), 'Fail');
      assert.equal(await kept(a, idA), 4000);
    });
  });

  it('tab A saves the CSV: the file and the box both say 4,000 m, and the bar follows', async () => {
    await withApp(async (a) => {
      const { idA, tabA } = await tabs(a);
      const n = tabA.requests.length;
      tabA.byId('dl-csv').click();
      await tabA.settle();
      const csv = tabA.requests.slice(n).find((r) => r.url.includes('/events.csv'));
      assert.ok(csv);
      assert.match(csv.raw.toString('utf8'), /length past launch [0-9]+ m limit 4000 fail/);
      assert.equal(tabA.byId('expected').value, '4000', 'the box shows the length the file used');
      assert.equal(tabA.byId('res-word').textContent, 'Fail');
      assert.equal(await kept(a, idA), 4000);
    });
  });
});

describe('page: a second tab, while this box shows an older length', () => {
  it('tab A shows 4000 (untouched); tab B sets 9000; tab A saves the PDF: the file is at 9,000 m, and the box shows it', async () => {
    await withApp(async (a) => {
      const { idA } = await twoTraces(a);
      await keepOnServer(a, idA, 4000);
      const tabA = loadPage(a, KEY);
      await tabA.settle();
      assert.equal(tabA.byId('expected').value, '4000');
      await keepOnServer(a, idA, 9000);
      const n = tabA.requests.length;
      tabA.byId('dl-pdf').click();
      await tabA.settle();
      const pdf = tabA.requests.slice(n).find((r) => r.url.includes('/report.pdf'));
      assert.ok(pdf && !/expected_length_m=/.test(pdf.url), 'the untouched box puts no length in the file\'s address');
      assert.equal(tabA.byId('expected').value, '9000', 'the box shows the length the file used');
      assert.equal(await kept(a, idA), 9000, 'and the server keeps it');
    });
  });
});

describe('page: units and the AI', () => {
  it('a length typed in meters, then the unit switched before leaving the box: the server keeps the meters typed', async () => {
    await withApp(async (a) => {
      const { idA } = await twoTraces(a);
      const page = loadPage(a, KEY);
      await page.settle();
      const ex = page.byId('expected');
      ex.value = '4000';
      ex.dispatch('input');
      page.setUnit('ft');
      await page.settle();
      assert.equal(ex.value, '13123.4');
      ex.dispatch('change');
      await page.settle();
      assert.equal(await kept(a, idA), 4000, 'exactly 4,000 m, not the 4,000.012 m that 13,123.4 ft reads back as');
    });
  });

  it('with the AI on (nothing finds the fault by itself), a re-upload of a trace with a kept length shows it at once', async () => {
    const config = testConfig({ RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000', AI_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'sk-test-not-used', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9', AGENT_ALLOW_NON_AWS: 'true' });
    const a = await buildApp({ config, deps: defaultDeps(config), logger: false });
    try {
      const idB = await upload(a, B);
      const idA = await upload(a, A);
      await keepOnServer(a, idA, 4000);
      await a.inject({ method: 'GET', url: `/v1/traces/${idB}`, headers: auth });
      const page = loadPage(a, KEY);
      await page.settle();
      assert.equal(page.byId('expected').value, '', 'cut-b is open, with no length');
      const n = page.requests.length;
      page.upload(A.file, A.bytes);
      await page.settle();
      assert.equal(page.byId('expected').value, '4000', 'the upload reply carries the kept length');
      assert.ok(!page.requests.slice(n).some((r) => r.url.startsWith('/v1/ask') || r.url.includes('/grade')), 'from the upload reply alone');
    } finally {
      await a.close();
    }
  });
});

describe('page: what a length change makes again', () => {
  it('a cable summary on screen is made again after the box changes, with no second press', async () => {
    await withApp(async (a) => {
      const { idA } = await twoTraces(a);
      const page = loadPage(a, KEY);
      await page.settle();
      page.byId('tl-cable').click();
      await page.settle();
      assert.equal(page.cableBadge('A'), 'Pass, length not checked');
      const n = page.requests.length;
      setBox(page, '4000');
      await page.settle();
      // The summary opened cut-a with its grade, so the new length rides on a new grade (with no grade on screen it is the PUT).
      const sent = page.requests.slice(n);
      const w = sent.findIndex((r) => (r.said === `PUT /v1/traces/${idA}/expected-length` || r.said === `POST /v1/traces/${idA}/grade`) && (r.body as { expected_length_m?: number }).expected_length_m === 4000);
      const c = sent.map((r) => r.said).lastIndexOf('POST /v1/cable');
      assert.ok(w >= 0 && c > w, 'the length went to the server, then the summary was made again');
      assert.equal(page.cableBadge('A'), 'Fail');
    });
  });

  it('a failed write shows the error, blocks the file, and is sent again at the next action', async () => {
    await withApp(async (a) => {
      const { idA } = await twoTraces(a);
      let fails = 1;
      const page = loadPage(a, KEY, { link: (method, url) => (method === 'PUT' && url === `/v1/traces/${idA}/expected-length` && fails-- > 0 ? { status: 500 } : undefined) });
      await page.settle();
      setBox(page, '4000');
      await page.settle();
      assert.equal(await kept(a, idA), null, 'the write failed');
      assert.match(page.byId('gr-hint').textContent, /500/);
      assert.equal(page.byId('expected').value, '4000', 'the edit stays in the box');
      const n = page.requests.length;
      page.byId('dl-pdf').click();
      await page.settle();
      const sent = page.requests.slice(n).map((r) => r.said);
      const put = sent.indexOf(`PUT /v1/traces/${idA}/expected-length`), pdf = sent.findIndex((x) => x.endsWith('/report.pdf'));
      assert.ok(put >= 0 && pdf > put, 'the write went again, before the file');
      assert.equal(await kept(a, idA), 4000);
    });
  });
});

describe('page: an edit the server has not accepted is never left out of a result', () => {
  const rowText = (page: Page, file: string) => (page.byId('session-list').children.find((c) => 'textContent' in c && (c as { textContent: string }).textContent.includes(file)) as { textContent: string } | undefined)?.textContent ?? '';
  const failPutFor = (id: string, times: number): PageOptions['link'] => {
    let left = times;
    return (method, url) => (method === 'PUT' && url === `/v1/traces/${id}/expected-length` && left-- > 0 ? { status: 500 } : undefined);
  };

  it('a failed write, then another trace, then Summarize cable: the length goes first, and cut-a reads Fail everywhere, its CSV row too', async () => {
    await withApp(async (a) => {
      const { idA } = await twoTraces(a);
      const page = loadPage(a, KEY, { link: failPutFor(idA, 1) });
      await page.settle();
      setBox(page, '4000');
      await page.settle();
      assert.equal(await kept(a, idA), null, 'the write failed');
      page.openRow('cut-b.sor');
      await page.settle();
      assert.match(rowText(page, 'cut-a.sor'), /Length 4,000\.0 m not saved/, "cut-a's row says its length is not saved, before anything is pressed");
      const n = page.requests.length;
      page.byId('tl-cable').click();
      await page.settle();
      const sent = page.requests.slice(n).map((r) => r.said);
      const w = sent.indexOf(`PUT /v1/traces/${idA}/expected-length`), c = sent.indexOf('POST /v1/cable');
      assert.ok(w >= 0 && c > w, "cut-a's length was sent before the summary");
      assert.equal(await kept(a, idA), 4000);
      assert.equal(page.cableBadge('A'), 'Fail', "cut-a's cable row");
      assert.equal(page.listBadge('cut-a.sor'), 'Fail', "cut-a's list badge");
      assert.doesNotMatch(rowText(page, 'cut-a.sor'), /not saved/, 'the row no longer says so');
      const row = ((await a.inject({ method: 'GET', url: '/v1/traces', headers: auth })).json() as { traces: Array<{ id: string; graded: unknown }> }).traces.find((t) => t.id === idA);
      assert.deepEqual(row?.graded, { pass: false }, 'the server records a Fail, not a Pass');
      const csvBtn = page.byId('cable-out').all().find((e) => e.tagName === 'BUTTON' && e.textContent === 'Cable CSV');
      assert.ok(csvBtn);
      const m = page.requests.length;
      csvBtn.click();
      await page.settle();
      const csv = page.requests.slice(m).find((r) => r.url.includes('/v1/cable/report.csv'));
      assert.ok(csv);
      const line = csv.raw.toString('utf8').split('\r\n').find((l) => l.includes('cut-a.sor')) ?? '';
      assert.match(line, /,fail,/, "the cable CSV's row for cut-a fails");
    });
  });

  it('a summary on screen, then a failed write, then another trace, then Cable CSV: the length goes first, the file and the rows fail', async () => {
    await withApp(async (a) => {
      const { idA } = await twoTraces(a);
      // The summary opens cut-a with its grade, so the edit may ride on a grade: once armed, the first write of either kind fails.
      let armed = false, left = 1;
      const page = loadPage(a, KEY, { link: (method, url) => (armed && ((method === 'PUT' && url === `/v1/traces/${idA}/expected-length`) || (method === 'POST' && url === `/v1/traces/${idA}/grade`)) && left-- > 0 ? { status: 500 } : undefined) });
      await page.settle();
      page.byId('tl-cable').click();
      await page.settle();
      assert.equal(page.cableBadge('A'), 'Pass, length not checked');
      page.openRow('cut-a.sor');
      await page.settle();
      armed = true;
      setBox(page, '4000');
      await page.settle();
      assert.equal(await kept(a, idA), null, 'the write failed');
      page.openRow('cut-b.sor');
      await page.settle();
      const csvBtn = page.byId('cable-out').all().find((e) => e.tagName === 'BUTTON' && e.textContent === 'Cable CSV');
      assert.ok(csvBtn, 'the summary is still on screen');
      const n = page.requests.length;
      csvBtn.click();
      await page.settle();
      const sent = page.requests.slice(n);
      const w = sent.findIndex((r) => r.said === `PUT /v1/traces/${idA}/expected-length`);
      const f = sent.findIndex((r) => r.url.includes('/v1/cable/report.csv'));
      assert.ok(w >= 0 && f > w, "cut-a's length was sent before the file");
      const line = sent[f].raw.toString('utf8').split('\r\n').find((l) => l.includes('cut-a.sor')) ?? '';
      assert.match(line, /,fail,/, "the cable CSV's row for cut-a fails");
      assert.equal(page.cableBadge('A'), 'Fail', 'and the rows on screen were made again: they say what the file says');
    });
  });

  it('when the write still fails, the summary does not run and the page names the trace whose length is not saved', async () => {
    await withApp(async (a) => {
      const { idA } = await twoTraces(a);
      const page = loadPage(a, KEY, { link: failPutFor(idA, 99) });
      await page.settle();
      setBox(page, '4000');
      await page.settle();
      page.openRow('cut-b.sor');
      await page.settle();
      const n = page.requests.length;
      page.byId('tl-cable').click();
      await page.settle();
      assert.ok(!page.requests.slice(n).some((r) => r.said === 'POST /v1/cable'), 'no summary without that length');
      assert.match(page.byId('cable-out').textContent, /expected length of cut-a\.sor is not saved/);
      assert.match(rowText(page, 'cut-a.sor'), /not saved/);
      assert.equal(page.cableBadge('A'), '(no row)', 'no cable row says Pass');
      assert.equal(await kept(a, idA), null);
    });
  });
});

describe('page: a tab seen again reads the open trace', () => {
  it('shown again after another tab set 4,000 m: one read, and the box, the bar and the list follow', async () => {
    await withApp(async (a) => {
      const { idA } = await twoTraces(a);
      const page = loadPage(a, KEY);
      await page.settle();
      page.byId('res-grade').click();
      await page.settle();
      assert.equal(page.byId('res-word').textContent, 'Pass, length not checked');
      await keepOnServer(a, idA, 4000);
      const n = page.requests.length;
      page.dispatchDoc('visibilitychange');
      await page.settle();
      const sent = page.requests.slice(n).map((r) => r.said);
      assert.equal(sent.filter((x) => x === `GET /v1/traces/${idA}`).length, 1, 'one read of the open trace');
      assert.equal(page.byId('expected').value, '4000');
      assert.equal(page.byId('res-word').textContent, 'Fail', 'the Pass made with no length was graded again');
      assert.equal(page.listBadge('cut-a.sor'), 'Fail');
      assert.ok(!sent.some((x) => x.endsWith('/expected-length')), 'and nothing was written');
    });
  });

  it('nothing is sent when no trace is open', async () => {
    await withApp(async (a) => {
      const page = loadPage(a, KEY);
      await page.settle();
      const n = page.requests.length;
      page.dispatchDoc('visibilitychange');
      await page.settle();
      assert.deepEqual(page.requests.slice(n).map((r) => r.said), []);
    });
  });
});

describe('page: leaving while a length is not saved', () => {
  it('the browser asks before the page is left while a length is unsaved, and stops asking once it is saved; nothing is stored', async () => {
    await withApp(async (a) => {
      const { idA } = await twoTraces(a);
      let down = true;
      const page = loadPage(a, KEY, { link: (method, url) => (down && method === 'PUT' && url === `/v1/traces/${idA}/expected-length` ? { status: 500 } : undefined) });
      await page.settle();
      const keysBefore = Object.keys(page.storage).sort();
      assert.equal(page.windowListeners('beforeunload'), 0, 'nothing unsaved: no leave warning');
      setBox(page, '4000');
      await page.settle();
      assert.equal(await kept(a, idA), null, 'the write failed');
      assert.equal(page.windowListeners('beforeunload'), 1, 'a length is unsaved: the leave warning is on');
      const ev = page.dispatchWindow('beforeunload');
      assert.equal(ev.defaultPrevented, true, 'the browser is asked to confirm leaving');
      assert.equal(ev.returnValue, '');
      assert.deepEqual(Object.keys(page.storage).sort(), keysBefore, 'the unsaved length is kept in no browser storage');
      down = false;
      page.byId('tl-cable').click();
      await page.settle();
      assert.equal(await kept(a, idA), 4000, 'sent before the summary');
      assert.equal(page.windowListeners('beforeunload'), 0, 'saved: the leave warning is off');
      assert.equal(page.dispatchWindow('beforeunload').defaultPrevented, false);
    });
  });
});

describe('page: the refresh when the tab is seen again is rationed', () => {
  const reads = (page: Page, id: string, from: number) => page.requests.slice(from).filter((r) => r.said === `GET /v1/traces/${id}`).length;

  it('30 events 30 ms apart make one read; an event after the gap makes another', async () => {
    await withApp(async (a) => {
      const { idA } = await twoTraces(a);
      const page = loadPage(a, KEY);
      await page.settle();
      const n = page.requests.length;
      for (let i = 0; i < 30; i++) {
        page.dispatchDoc('visibilitychange');
        await new Promise((r) => setTimeout(r, 30));
      }
      await page.settle();
      assert.equal(reads(page, idA, n), 1, 'one read for the burst');
      await new Promise((r) => setTimeout(r, 3100));
      const m = page.requests.length;
      page.dispatchDoc('visibilitychange');
      await page.settle();
      assert.equal(reads(page, idA, m), 1, 'after the gap, another read');
    });
  });

  it('one read at a time: events while a slow read is on its way make no second read', async () => {
    await withApp(async (a) => {
      const { idA } = await twoTraces(a);
      let slow = false;
      const page = loadPage(a, KEY, { link: (method, url) => (slow && method === 'GET' && url === `/v1/traces/${idA}` ? { delayMs: 600 } : undefined) });
      await page.settle();
      slow = true;
      const n = page.requests.length;
      for (let i = 0; i < 10; i++) {
        page.dispatchDoc('visibilitychange');
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.equal(reads(page, idA, n), 1, 'the first read is still on its way, and it is the only one');
      await page.settle();
      assert.equal(reads(page, idA, n), 1);
    });
  });

  it('a refresh does not overwrite a box the person is editing: their number stays, and is what gets saved', async () => {
    await withApp(async (a) => {
      const { idA } = await twoTraces(a);
      const page = loadPage(a, KEY);
      await page.settle();
      await keepOnServer(a, idA, 4000);
      const ex = page.byId('expected');
      ex.value = '1990';
      ex.dispatch('input');
      const n = page.requests.length;
      page.dispatchDoc('visibilitychange');
      await page.settle();
      assert.equal(reads(page, idA, n), 1, 'the refresh read the trace');
      assert.equal(ex.value, '1990', 'the person\'s number stays in the box');
      ex.dispatch('change');
      await page.settle();
      assert.equal(await kept(a, idA), 1990, 'and it is what the server keeps');
    });
  });
});
