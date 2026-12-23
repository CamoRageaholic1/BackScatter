// The cable PDF gave the reasons of a fiber one line: what did not fit was cut in the middle, and with it what to do about a failing
// splice ("label it Connector / patch ..."). Every reason now stands there whole, or not at all and counted. The longest reasons the
// server writes are used here, on 40 fibers, and nothing may run over the edge of the page or into the next row.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, it } from 'node:test';
import { cableReportPdf } from '../src/report/cable.js';
import { CONTENT_W, PAGE, Pdf } from '../src/report/pdf.js';

const splice = (k: number) => `sor-${k} at ${k + 11}.345 km, graded as a splice: 0.6${k} dB is over the 0.30 dB splice limit: re-splice it. If this is a connector (an angled one can show no reflection), label it Connector / patch: then up to 0.75 dB is allowed. Found by the independent analysis only (the OTDR did not list it).`;
const KIND = '0.55 dB at 14.232 km (sor-2) is over the 0.30 dB splice limit and within the 0.75 dB connector limit, and this file does not say which it is: the OTDR calls it non-reflective but gives a reflectance, and the trace does not show clearly whether it reflects. Label it as a splice or as a connector; the fiber is not graded without it.';
const FAR = 'The trace does not show the fiber reaching its expected length (22.850 km past the end of the launch cable): no light is seen past 21.004 km past the end of the launch cable, and that is not proof of a break either. The far end is not confirmed, so the fiber is not graded. Shoot again with a longer pulse or more averaging, or test from the other end.';
const OK = 'All 5 graded checks pass against TIA-568.3-E, outside plant (OS2) single-mode and multimode at 1550 nm (2 note(s): some items were not graded).';

interface Drawn { s: string; x: number; y: number; size: number; page: number; width: number }
let drawn: Drawn[] = [], page = 0;
const text = Pdf.prototype.text, newPage = Pdf.prototype.newPage;
beforeEach(() => {
  drawn = []; page = 0;
  Pdf.prototype.newPage = function (this: Pdf) { page++; return newPage.call(this); };
  Pdf.prototype.text = function (this: Pdf, ...a: Parameters<typeof text>) {
    const [s, x, y, st, w] = a;
    drawn.push({ s, x, y, size: st?.size ?? 9, page, width: this.width(s, st) });
    if (st?.italic) assert.ok(w === undefined || this.width(s, st) <= w + 0.01, `clipped: ${s}`);
    return text.apply(this, a);
  };
});
afterEach(() => { Pdf.prototype.text = text; Pdf.prototype.newPage = newPage; });

const build = (fibers: Array<{ pass: boolean | null; reasons: string[]; rangeWords?: string }>) => cableReportPdf({
  job: {}, cable: { id: 'NF-144-0001' }, clusters: [], notes: [], created: new Date(0),
  fibers: fibers.map((f, i) => ({ fiberId: String(i + 1), fileName: `fiber-${i + 1}.sor`, wavelengthNm: 1550, lengthM: 22850, lossDb: 7.1, dbPerKm: 0.21, events: 5, worst: null, faultM: null, ...f })),
} as never);
/** the reason lines of each fiber, joined: what stands between its row and the next */
function reasonsOf(count: number): string[] {
  const rows = Array.from({ length: count }, (_, i) => drawn.findIndex((d) => d.s === `fiber-${i + 1}.sor`));
  return rows.map((from, i) => drawn.slice(from, rows[i + 1] ?? drawn.length).filter((d) => d.size === 6.8 && d.x > PAGE.left + 10 && d.s.length > 12).map((d) => d.s).join(' '));
}

it('40 fibers with the longest reasons: each stands whole or not at all, inside the page and inside its row', () => {
  const all = [[splice(1), splice(2), splice(3), splice(4)], [KIND], [FAR], [splice(1), FAR]];
  const fibers = Array.from({ length: 40 }, (_, i) => ({ pass: i % 4 === 1 || i % 4 === 2 ? null : false, reasons: all[i % 4] }));
  build(fibers);
  const said = reasonsOf(40);
  fibers.forEach((f, i) => {
    assert.ok(said[i].includes(f.reasons[0]), `fiber ${i + 1}: ${said[i]}`);
    let shown = 0;
    for (const r of f.reasons) {
      if (said[i].includes(r)) { shown++; continue; }
      assert.ok(!said[i].includes(r.slice(0, 40)), `cut in the middle: ${r}`);
    }
    if (shown < f.reasons.length) assert.ok(said[i].includes(`and ${f.reasons.length - shown} more: open this fiber`), said[i]);
    else assert.doesNotMatch(said[i], /more: open this fiber/);
  });
  for (const d of drawn) {
    if (d.size === 6.8) assert.ok(d.x + d.width <= PAGE.left + CONTENT_W + 0.5, `over the edge: ${d.s}`);
    if (d.size === 6.8) assert.ok(d.y + d.size <= PAGE.bottom + 0.5, `under the page: ${d.s}`);
  }
  // (a line of a reason never reaches the next line below it on the same page)
  const lines = drawn.filter((d) => d.size === 6.8 || d.size === 7.5);
  for (const a of lines) for (const b of lines) if (a.page === b.page && b.y > a.y + 0.01 && b.x < a.x + a.width && a.x < b.x + b.width) assert.ok(b.y - a.y >= a.size, `${a.s} runs into ${b.s}`);
});

it('a fiber that passes keeps its one line, with whole reasons only', () => {
  build([{ pass: true, reasons: [OK, 'This PASS does not prove the fiber is whole: no expected length was given, and a clean break looks like the end of a shorter fiber. Enter the expected length to check.'] }, { pass: true, reasons: [OK] }]);
  const row = drawn.filter((d) => d.size === 6.8 && d.x > PAGE.left + 10 && d.s.startsWith('All 5'));
  assert.deepEqual(row.map((d) => d.s), [OK, OK]);
});

it('what the list already leaves out is counted together with what the page leaves out', () => {
  build([{ pass: false, reasons: [splice(1), splice(2), splice(3), splice(4), splice(5), 'and 3 more: open this fiber'] }]);
  const said = reasonsOf(1)[0], shown = [1, 2, 3, 4, 5].filter((k) => said.includes(splice(k))).length;
  assert.ok(shown >= 1 && shown < 5);
  assert.ok(said.includes(`and ${8 - shown} more: open this fiber`) && said.split('more: open').length === 2, said);
});
