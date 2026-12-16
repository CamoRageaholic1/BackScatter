/**
 * One rule, walked across every way a trace becomes the open trace and every way the length box changes:
 *
 *   the box always shows the length the server keeps for the open trace, and any change of the box, emptying it included,
 *   reaches the server before anything else is computed from the old length; every surface then reads that one length.
 *
 * Ways in: an upload, a re-upload of the same file, a press in the trace list, a reload, a press in the cable table.
 * Changes: typing a length, emptying the box, switching between feet and meters.
 * Surfaces: the cable row (its badge and its spoken label), the list badge, the fiber PDF and the events CSV the page
 * saves, then the bar (word and colour) and the fault card once graded and asked. The real app.js against the real server
 * (test/page-dom.ts), simulated shots only: cut-a ends at 2,000 m, so at 4,000 m expected it is a break (Fail), and with no
 * length it is a clean fiber (Pass).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { inflateSync } from 'node:zlib';
import { buildApp } from '../src/http/app.js';
import { defaultDeps } from '../src/tools/deps.js';
import { legalFacts, termsVersionOf } from '../src/web/legal.js';
import { loadPage, said, type Page } from './page-dom.js';
import { cutShot } from './page-shots.js';
import { KEY, testConfig } from './service-doubles.js';

type App = Awaited<ReturnType<typeof buildApp>>;
const auth = { authorization: `Bearer ${KEY}` };
const A = cutShot('A', 21);
const B = cutShot('B', 22);
const FT = 0.3048;
/** The terms version the served page shows for this configuration (src/web/legal.ts, termsVersionOf). */
const SHOWN_TERMS = termsVersionOf(legalFacts(testConfig({ RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000' })));

async function withApp(run: (a: App) => Promise<void>) {
  const config = testConfig({ RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000' });
  const a = await buildApp({ config, deps: defaultDeps(config), logger: false });
  try { await run(a); } finally { await a.close(); }
}
async function apiUpload(a: App, s: { file: string; bytes: Uint8Array }): Promise<string> {
  const r = await a.inject({ method: 'POST', url: '/v1/traces?name=' + s.file, headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from(s.bytes) });
  assert.equal(r.statusCode, 201, r.body);
  return (r.json() as { id: string }).id;
}
const kept = async (a: App, id: string): Promise<number | null> => (await a.inject({ method: 'GET', url: `/v1/traces/${id}`, headers: auth })).json().expected_length_m;
/** What another tab (or an earlier visit) left on the server: the length kept for the trace. */
async function keepOnServer(a: App, id: string, m: number | null) {
  const r = await a.inject({ method: 'POST', url: '/v1/ask', headers: auth, payload: { trace_id: id, expected_length_m: m, deterministic_only: true } });
  assert.equal(r.statusCode, 200, r.body);
}
function pdfText(bytes: Buffer): string {
  const s = bytes.toString('latin1');
  let out = '';
  const re = /stream\r?\n/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    const from = m.index + m[0].length;
    let body = '';
    try { body = inflateSync(bytes.subarray(from, s.indexOf('endstream', from))).toString('latin1'); } catch { continue; }
    for (const tj of body.matchAll(/\[([^\]]*)\]\s*TJ/g)) for (const h of tj[1].matchAll(/<([0-9a-f]*)>/g)) out += Buffer.from(h[1], 'hex').toString('latin1');
    out += '\n';
  }
  return out;
}
/** The box in meters, read the way the page reads it (the meters it was filled from, while its text is unchanged). */
function boxM(page: Page, unit: 'ft' | 'm'): number | null {
  const el = page.byId('expected');
  if (el.value.trim() === '') return null;
  if (el.dataset.m && el.dataset.shown === el.value) return Number(el.dataset.m);
  return Math.round(Number(el.value) * (unit === 'ft' ? FT : 1) * 1000) / 1000;
}
function setBox(page: Page, v: string) {
  const ex = page.byId('expected');
  ex.value = v;
  ex.dispatch('input');
  ex.dispatch('change');
}
const shown = (m: number, unit: 'ft' | 'm') => String(Math.round((unit === 'ft' ? m / FT : m) * 10) / 10);

/** Every surface against the one length the server keeps; `want` is null (no length: Pass) or 4000 (a break: Fail). */
async function assertAgree(a: App, page: Page, id: string, unit: 'ft' | 'm', want: number | null, why: string) {
  // At once, as a person can: the change of the box must already be first in line.
  page.byId('tl-cable').click();
  await page.settle();
  const k = await kept(a, id);
  const box = boxM(page, unit);
  if (want === null) {
    assert.equal(k, null, `${why}: the server forgot the length`);
    assert.equal(box, null, `${why}: the box is empty, as the server's length`);
  } else {
    assert.ok(k !== null && Math.abs(k - want) < 0.1, `${why}: the server keeps about ${want} m (it keeps ${k})`);
    assert.ok(box !== null && Math.abs(box - k) < 1e-6, `${why}: the box shows the server's ${k} m (it shows ${page.byId('expected').value} ${unit})`);
  }
  // No length: Pass, said as not checked against a length (the honest verdict words).
  const word = want === null ? 'Pass, length not checked' : 'Fail';
  const tone = want === null ? /\bb-neutral\b/ : /\bb-bad\b/;
  assert.equal(page.cableBadge('A'), word, `${why}: the cable row`);
  assert.match(page.cableBadgeClass('A'), tone, `${why}: the cable row's colour`);
  assert.match(page.cableRowLabel('A'), new RegExp(`, ${word.toLowerCase()}\\. Press Enter`), `${why}: the cable row's spoken label`);
  assert.equal(page.listBadge('cut-a.sor'), word, `${why}: the list badge`);
  assert.match(page.listBadgeClass('cut-a.sor'), tone, `${why}: the list badge's colour`);

  const before = page.requests.length;
  page.byId('dl-pdf').click();
  await page.settle();
  page.byId('dl-csv').click();
  await page.settle();
  const pdf = page.requests.slice(before).find((r) => r.url.includes('/report.pdf'));
  const csv = page.requests.slice(before).find((r) => r.url.includes('/events.csv'));
  assert.ok(pdf && csv, `${why}: the page saved both files`);
  const pdfWords = pdfText(pdf.raw);
  if (want === null) assert.ok(!/no continuity/.test(pdfWords), `${why}: the PDF has no break`);
  else assert.match(pdfWords, /no continuity/, `${why}: the PDF says the break`);
  const csvText = csv.raw.toString('utf8');
  if (want === null) assert.ok(!/length past launch/.test(csvText), `${why}: the CSV has no break`);
  else assert.match(csvText, /length past launch [0-9]+ (ft|m) limit [0-9]+ fail/, `${why}: the CSV fails the end row`);

  page.byId('res-grade').click();
  await page.settle();
  assert.equal(page.byId('res-word').textContent, word, `${why}: the bar`);
  assert.match(page.byId('res-word').className, want === null ? /\bv-none\b/ : /\bv-fail\b/, `${why}: the bar's word colour`);
  if (want === null) assert.doesNotMatch(page.byId('result').className, /\bis-(pass|fail)\b/, `${why}: the bar is neither colour`);
  else assert.match(page.byId('result').className, /\bis-fail\b/, `${why}: the bar's colour`);
  assert.equal(page.listBadge('cut-a.sor'), word, `${why}: the list badge after the grade`);
  assert.deepEqual((await a.inject({ method: 'GET', url: '/v1/traces', headers: auth })).json().traces.find((t: { id: string }) => t.id === id).graded, { pass: want === null }, `${why}: the recorded grade`);

  page.byId('ask').click();
  await page.settle();
  const card = page.cardVerdict();
  assert.ok(card, `${why}: the fault card has a verdict`);
  assert.equal(card.text, word, `${why}: the fault card`);
  assert.match(card.cls, tone, `${why}: the fault card's colour`);
}

type Way = 'upload' | 're-upload' | 'list' | 'reload' | 'cable table';
type Change = 'type a length' | 'empty the box' | 'switch the unit';
const WAYS: Way[] = ['upload', 're-upload', 'list', 'reload', 'cable table'];
const CHANGES: Change[] = ['type a length', 'empty the box', 'switch the unit'];

/**
 * Open cut-a the given way, with `start` kept on the server (or typed in the page, for a first upload, which cannot have
 * one yet), and check the box shows it. Returns the page with cut-a open.
 */
async function openWay(a: App, way: Way, start: number | null, unit: 'ft' | 'm'): Promise<{ page: Page; id: string }> {
  if (way === 'upload') {
    await apiUpload(a, B);
    const page = loadPage(a, KEY, { units: unit });
    await page.settle();
    page.upload(A.file, A.bytes);
    await page.settle();
    const id = (await a.inject({ method: 'GET', url: '/v1/traces', headers: auth })).json().traces.find((t: { file_name: string }) => t.file_name === A.file).id;
    assert.equal(page.byId('expected').value, '', 'a new file has no length');
    if (start !== null) { setBox(page, shown(start, unit)); await page.settle(); }
    return { page, id };
  }
  const id = await apiUpload(a, A);
  await apiUpload(a, B);
  await keepOnServer(a, id, start);
  let page: Page;
  if (way === 're-upload') {
    page = loadPage(a, KEY, { units: unit });
    await page.settle();
    page.upload(A.file, A.bytes);
  } else if (way === 'list') {
    page = loadPage(a, KEY, { units: unit });
    await page.settle();
    page.openRow('cut-b.sor');
    await page.settle();
    page.openRow('cut-a.sor');
  } else if (way === 'reload') {
    await a.inject({ method: 'GET', url: `/v1/traces/${id}`, headers: auth });
    page = loadPage(a, KEY, { units: unit });
  } else {
    page = loadPage(a, KEY, { units: unit });
    await page.settle();
    page.openRow('cut-b.sor');
    await page.settle();
    page.byId('tl-cable').click();
    await page.settle();
    page.openCableRow('A');
  }
  await page.settle();
  const box = boxM(page, unit);
  if (start === null) assert.equal(box, null, `${way}: the box is empty`);
  else assert.ok(box !== null && Math.abs(box - start) < 1e-6, `${way}: the box shows the kept ${start} m (it shows ${page.byId('expected').value})`);
  return { page, id };
}

describe('page: the length box and the server hold one length, and every surface reads it', () => {
  for (const way of WAYS) {
    for (const change of CHANGES) {
      const unit: 'ft' | 'm' = change === 'switch the unit' ? 'ft' : way === 'reload' || way === 'cable table' ? 'ft' : 'm';
      it(`${way}, then ${change} (${unit}), with no grade on screen`, async () => {
        await withApp(async (a) => {
          const start = change === 'type a length' ? null : 4000;
          const { page, id } = await openWay(a, way, start, unit);
          let want: number | null;
          if (change === 'type a length') { setBox(page, shown(4000, unit)); want = 4000; }
          else if (change === 'empty the box') { setBox(page, ''); want = null; }
          else {
            page.setUnit(unit === 'ft' ? 'm' : 'ft');
            await page.settle();
            page.setUnit(unit);
            want = 4000;
          }
          const before = await kept(a, id);
          await assertAgree(a, page, id, unit, want, `${way}, ${change}`);
          if (change === 'switch the unit') assert.equal(await kept(a, id), before, 'a unit switch does not change the length by rounding');
        });
      });
    }
  }

  it('an emptied box reaches the server before the cable summary, with no grade and no answer on screen', async () => {
    await withApp(async (a) => {
      const id = await apiUpload(a, A);
      await apiUpload(a, B);
      await keepOnServer(a, id, 4000);
      await a.inject({ method: 'GET', url: `/v1/traces/${id}`, headers: auth });
      const page = loadPage(a, KEY);
      await page.settle();
      assert.equal(page.byId('expected').value, '4000');
      setBox(page, '');
      page.byId('tl-cable').click();
      await page.settle();
      assert.equal(await kept(a, id), null);
      const i = page.requests.findIndex((r) => r.said === `PUT /v1/traces/${id}/expected-length` && (r.body as { expected_length_m?: unknown })?.expected_length_m === null);
      const j = page.requests.findIndex((r) => r.url.startsWith('/v1/cable'));
      assert.ok(i >= 0 && j > i, 'the null went first, then the summary');
      assert.equal(page.cableBadge('A'), 'Pass, length not checked');
      assert.equal(page.listBadge('cut-a.sor'), 'Pass, length not checked');
    });
  });

  it('the open trace uploaded again after another tab changed its length: the box shows the server, not what it showed', async () => {
    await withApp(async (a) => {
      const id = await apiUpload(a, A);
      await apiUpload(a, B);
      await keepOnServer(a, id, 4000);
      await a.inject({ method: 'GET', url: `/v1/traces/${id}`, headers: auth });
      const page = loadPage(a, KEY);
      await page.settle();
      assert.equal(page.byId('expected').value, '4000');
      await keepOnServer(a, id, null);
      page.upload(A.file, A.bytes);
      await page.settle();
      assert.equal(page.byId('expected').value, '', 'the box follows the server');
      await assertAgree(a, page, id, 'm', null, 'the open trace uploaded again');
    });
  });

  it('before the terms are agreed a change of the box sends nothing; once agreed the box fills from the server', async () => {
    await withApp(async (a) => {
      const id = await apiUpload(a, A);
      await apiUpload(a, B);
      await keepOnServer(a, id, 4000);
      await a.inject({ method: 'GET', url: `/v1/traces/${id}`, headers: auth });
      // the shell carries the server's terms version (so the agreement is recorded), and this browser has not agreed yet
      const page = loadPage(a, KEY, { storage: { 'bs-units': 'm' }, before: (byId) => { byId('tg-ver').textContent = SHOWN_TERMS; } });
      await page.settle();
      assert.equal(page.byId('terms-gate').open, true, 'a first visit: the terms dialog is up');
      setBox(page, '');
      setBox(page, '1990');
      page.byId('tl-cable').click();
      page.byId('dl-pdf').click();
      await page.settle();
      assert.deepEqual([...new Set(said(page.requests))].sort(), ['GET /v1/profiles', 'GET /v1/status'], 'nothing but the reads that draw the page');
      assert.equal(await kept(a, id), 4000, 'the server still keeps the length');
      page.byId('tg-form').dispatch('submit');
      await page.settle();
      assert.equal(page.storage['bs-terms'], SHOWN_TERMS);
      assert.ok(said(page.requests).includes('GET /v1/traces'), 'the list is read once the terms are agreed');
      assert.equal(page.byId('expected').value, '4000', 'the box shows the length the server keeps, not what was typed behind the dialog');
      assert.equal(await kept(a, id), 4000);
    });
  });

  it('a length out of range is not sent, and nothing is computed from the old one', async () => {
    await withApp(async (a) => {
      const id = await apiUpload(a, A);
      await apiUpload(a, B);
      await keepOnServer(a, id, 4000);
      await a.inject({ method: 'GET', url: `/v1/traces/${id}`, headers: auth });
      const page = loadPage(a, KEY);
      await page.settle();
      setBox(page, '999999');
      const before = page.requests.length;
      page.byId('dl-pdf').click();
      page.byId('tl-cable').click();
      await page.settle();
      assert.ok(!page.requests.slice(before).some((r) => r.url.includes('/report.pdf') || r.url.startsWith('/v1/cable')), 'no file and no summary at the old length');
      assert.match(page.byId('dl-msg').textContent, /Fiber length must be/);
      assert.equal(await kept(a, id), 4000, 'the server keeps the last valid length');
    });
  });
});

describe('page with the AI on: nothing finds the fault by itself, so the box alone must reach the server', () => {
  // A model provider that is never called (the page only asks it on a press of Find the fault, and this test does not
  // press it): with the AI on, the page does not find the fault again after a change of the box, so no other request
  // carries the new length.
  async function withAiApp(run: (a: App) => Promise<void>) {
    const config = testConfig({ RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000', AI_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'sk-test-not-used', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9', AGENT_ALLOW_NON_AWS: 'true' });
    const a = await buildApp({ config, deps: defaultDeps(config), logger: false });
    try { await run(a); } finally { await a.close(); }
  }
  it('the open trace uploaded again after another tab cleared its length: no list badge or cable row keeps the old break', async () => {
    await withAiApp(async (a) => {
      const id = await apiUpload(a, A);
      await apiUpload(a, B);
      await keepOnServer(a, id, 4000);
      await a.inject({ method: 'GET', url: `/v1/traces/${id}`, headers: auth });
      const page = loadPage(a, KEY);
      await page.settle();
      page.byId('res-grade').click();
      await page.settle();
      assert.equal(page.listBadge('cut-a.sor'), 'Fail', 'graded at the kept 4,000 m: a break');
      await keepOnServer(a, id, null);
      page.upload(A.file, A.bytes);
      await page.settle();
      assert.equal(page.byId('expected').value, '', 'the box follows the server');
      assert.notEqual(page.listBadge('cut-a.sor'), 'Fail', 'the list forgot the break found at the old length');
      page.byId('tl-cable').click();
      await page.settle();
      assert.match(page.cableBadge('A'), /^Pass/, 'the cable row');
      assert.equal(page.listBadge('cut-a.sor'), page.cableBadge('A'), 'the list badge says what the cable row says');
    });
  });

  it('a trace opened from the list after another tab cleared its length: its badge no longer says the old break', async () => {
    await withAiApp(async (a) => {
      const id = await apiUpload(a, A);
      await apiUpload(a, B);
      await keepOnServer(a, id, 4000);
      await a.inject({ method: 'GET', url: `/v1/traces/${id}`, headers: auth });
      const page = loadPage(a, KEY);
      await page.settle();
      page.byId('res-grade').click();
      await page.settle();
      assert.equal(page.listBadge('cut-a.sor'), 'Fail');
      page.openRow('cut-b.sor');
      await page.settle();
      await keepOnServer(a, id, null);
      page.openRow('cut-a.sor');
      await page.settle();
      assert.equal(page.byId('expected').value, '', 'the box follows the server');
      // Nothing was graded at the new length: neither the old Fail nor a Pass read from the grade made at the old one.
      assert.match(page.listBadge('cut-a.sor'), /^Not graded/, 'the list forgot the grade made at the old length');
      assert.match(page.byId('res-word').textContent, /^Not graded/, 'and so does the bar');
      page.openRow('cut-b.sor');
      await page.settle();
      assert.match(page.listBadge('cut-a.sor'), /^Not graded/, 'still, once another trace is open');
    });
  });

  for (const [label, m] of [['empty the box', ''], ['type a length', '1990']] as const) {
    it(`reload, ${label}, then at once the cable summary, the PDF and the CSV: the length goes first, and every one reads it`, async () => {
      await withAiApp(async (a) => {
        const id = await apiUpload(a, A);
        await apiUpload(a, B);
        await keepOnServer(a, id, 4000);
        await a.inject({ method: 'GET', url: `/v1/traces/${id}`, headers: auth });
        const page = loadPage(a, KEY);
        await page.settle();
        assert.equal(page.byId('expected').value, '4000', 'the box shows the kept length');
        const before = page.requests.length;
        setBox(page, m);
        page.byId('tl-cable').click();
        page.byId('dl-pdf').click();
        page.byId('dl-csv').click();
        await page.settle();
        const want = m === '' ? null : Number(m);
        assert.equal(await kept(a, id), want, 'the server holds the box');
        const sent = page.requests.slice(before);
        const i = sent.findIndex((r) => r.said === `PUT /v1/traces/${id}/expected-length` && (r.body as { expected_length_m?: unknown } | null)?.expected_length_m === want);
        const later = sent.findIndex((r) => r.url.startsWith('/v1/cable') || r.url.includes('/report.pdf') || r.url.includes('/events.csv'));
        assert.ok(i >= 0 && later > i, 'the length went first, then the summary and the files');
        // (the summary opens a fiber afterwards, and an opened fiber that has a grade is graded again: that is not the change)
        assert.ok(!sent.slice(0, later).some((r) => r.url.startsWith('/v1/ask') || r.url.includes('/grade')), 'a plain write: no ask and no grade was sent for the change');
        // 1990 m is short of the 2,000 m fiber, so both lengths are a clean pass, and the break at 4,000 m is gone everywhere.
        assert.match(page.cableBadge('A'), /^Pass/, 'the cable row');
        assert.equal(page.listBadge('cut-a.sor'), page.cableBadge('A'), 'the list badge says what the cable row says');
        const pdf = sent.find((r) => r.url.includes('/report.pdf'));
        const csv = sent.find((r) => r.url.includes('/events.csv'));
        assert.ok(pdf && csv, 'both files were saved');
        assert.ok(!/no continuity/.test(pdfText(pdf.raw)), 'the PDF has no break');
        assert.ok(!/length past launch/.test(csv.raw.toString('utf8')), 'the CSV has no break');
      });
    });
  }
});
