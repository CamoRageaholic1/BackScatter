/**
 * The trace list at scale (web-6): one key holding 200 traces, the most the drop zone offers by default ("0 of 200 traces
 * held"). The real app.js against the real server (test/page-dom.ts), simulated shots only. Every row is drawn with its
 * file name and verdict badge, the tally is right, the list scrolls in its own box, and drawing the list again costs work in
 * proportion to its rows, not to their square, and stays well inside a frame's time; opening a row draws the list a few
 * times, not once per trace.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { performance } from 'node:perf_hooks';
import { buildApp } from '../src/http/app.js';
import { defaultDeps } from '../src/tools/deps.js';
import { simShot } from '../src/multi/sim.js';
import { loadPage, type FakeEl, type Page } from './page-dom.js';
import { KEY, testConfig } from './service-doubles.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
const N = 200;
const OK = { elements: [{ t: 'fiber', len: 500 }, { t: 'connector', loss: 0.3, refl: -50 }, { t: 'fiber', len: 1500 }, { t: 'end', refl: -14.7 }] } as any;
// a connector that fails the default limits (2.5 dB, -30 dB): the one Fail among the 200
const BAD = { elements: [{ t: 'fiber', len: 500 }, { t: 'connector', loss: 2.5, refl: -30 }, { t: 'fiber', len: 1500 }, { t: 'end', refl: -14.7 }] } as any;
const FAILING = 'f008.sor';
const name = (i: number) => `f${String(i + 1).padStart(3, '0')}.sor`;
const auth = { authorization: `Bearer ${KEY}` };

describe('page: the trace list holding 200 traces', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let page: Page;
  let ul: FakeEl;
  const rows = () => ul.children.filter((c): c is FakeEl => (c as FakeEl).tagName === 'LI');
  const button = (label: string) => {
    const b = ul.all().find((e) => e.getAttribute('aria-label') === label);
    if (!b) throw new Error('no button ' + label);
    return b;
  };
  // One draw of the list: the row's Delete asks in the row (the list drawn again), Keep it puts it back (drawn again).
  const redraw = (file: string) => { button(`Delete ${file} from the server`).click(); button(`Keep ${file}`).click(); };

  before(async () => {
    const config = testConfig({ RATE_LIMIT_BURST: '100000', RATE_LIMIT_PER_MIN: '100000' });
    app = await buildApp({ config, deps: defaultDeps(config), logger: false });
    // 200 traces on the server, each graded once (the list shows the last grade), 12 cable ids among them
    for (let i = 0; i < N; i++) {
      const bytes = simShot(name(i) === FAILING ? BAD : OK, { lambda: 1550, seed: 1000 + i }, { cableId: 'NF-' + (i % 12), fiberId: String(i + 1) }).bytes;
      const up = await app.inject({ method: 'POST', url: `/v1/traces?name=${name(i)}`, headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from(bytes) });
      assert.equal(up.statusCode, 201, up.body);
      const gr = await app.inject({ method: 'POST', url: `/v1/traces/${up.json().id}/grade`, headers: auth, payload: {} });
      assert.equal(gr.statusCode, 200, gr.body);
      assert.equal(gr.json().grade.pass, name(i) !== FAILING, name(i));
    }
    page = loadPage(app, KEY);
    await page.settle();
    ul = page.byId('session-list');
  });
  after(async () => { await app.close(); });

  it('draws all 200 rows, each with its file name and a verdict badge, and the tally counts them', () => {
    assert.equal(rows().length, N);
    const names = rows().map((li) => li.all().find((e) => e.className.split(/\s+/).includes('tname'))?.textContent);
    assert.deepEqual([...names].sort(), Array.from({ length: N }, (_, i) => name(i)), 'every trace, once');
    for (const li of rows()) assert.equal(li.all().filter((e) => e.className.split(/\s+/).includes('badge')).length, 1, 'one badge a row');
    assert.equal(page.listBadge(FAILING), 'Fail');
    assert.match(page.listBadgeClass(FAILING), /\bb-bad\b/);
    const words = new Set(rows().map((li) => li.all().find((e) => e.className.split(/\s+/).includes('badge'))!.textContent));
    assert.deepEqual([...words].sort(), ['Fail', 'Pass, length not checked'], 'no expected length was given: a pass says so');
    const tally = page.byId('tl-tally').children.map((c) => c.textContent);
    assert.deepEqual(tally, ['199 pass, length not checked', '1 fail']);
    assert.match(page.byId('drop-sub').textContent, /200 of 200 traces held/);
  });

  it('scrolls in its own box, so the page around it stays put', () => {
    const css = readFileSync(join(process.cwd(), 'src/web/static/app.css'), 'utf8');
    assert.match(css, /\.tlist \{[^}]*max-height: min\(30rem, 55vh\);[^}]*overflow-y: auto;/);
    const html = readFileSync(join(process.cwd(), 'src/web/static/index.html'), 'utf8');
    assert.match(html, /<ul class="tlist" id="session-list" tabindex="0" aria-label="Traces in this tab\. The list scrolls\.">/, 'a keyboard can scroll it too');
  });

  it('drawing the list again does work in proportion to its rows, not their square', () => {
    // Every callback the array helpers run while the list is drawn once (the page's code and the stand-in DOM's).
    const names = ['filter', 'forEach', 'some', 'every', 'map', 'find', 'findIndex', 'reduce'] as const;
    const orig = names.map((k) => (Array.prototype as any)[k]);
    let calls = 0;
    names.forEach((k, i) => {
      (Array.prototype as any)[k] = function (this: unknown[], fn: (...a: unknown[]) => unknown, ...rest: unknown[]) {
        return orig[i].call(this, typeof fn === 'function' ? function (this: unknown, ...a: unknown[]) { calls++; return fn.apply(this, a); } : fn, ...rest);
      };
    });
    try {
      button(`Delete ${name(50)} from the server`).click();
    } finally {
      names.forEach((k, i) => { (Array.prototype as any)[k] = orig[i]; });
    }
    button(`Keep ${name(50)}`).click();
    assert.ok(calls < 40 * N, `${calls} callbacks to draw ${N} rows (a lookup per row over every row is ${N * N})`);
  });

  it('a draw takes well under a frame budget, and opening a row draws the list a few times', async () => {
    const ms: number[] = [];
    for (let k = 0; k < 11; k++) {
      const t = performance.now();
      redraw(name(k));
      ms.push((performance.now() - t) / 2);
    }
    ms.sort((a, b) => a - b);
    assert.ok(ms[5]! < 50, `the list of ${N} took ${ms[5]!.toFixed(1)} ms to draw (median of 11)`);
    // count the draws during an open: each draw appends every row again
    let appended = 0;
    const append = ul.appendChild.bind(ul);
    (ul as any).appendChild = (c: any) => { appended++; return append(c); };
    try {
      page.openRow(name(150));
      await page.settle();
    } finally {
      delete (ul as any).appendChild;
    }
    assert.equal(page.byId('trace-file').textContent, name(150), 'it opened');
    const draws = appended / N;
    assert.ok(draws <= 5, `opening a row drew the list ${draws} times`);
  });
});
