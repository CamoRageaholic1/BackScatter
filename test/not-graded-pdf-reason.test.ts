/**
 * The PDF of a fiber that is NOT GRADED gives the grade's first reason, whole. It said "no pass/fail profile was applied" on every
 * such fiber, under a header that names the profile. That sentence is for a report without a grade only. Simulated records only.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { inflateSync } from 'node:zlib';
import { fiberReportPdf } from '../src/report/index.js';
import { writeSor } from '../src/sor/write.js';
import { defaultDeps } from '../src/tools/deps.js';
import { analyzeBytes } from '../src/tools/service.js';
import { fiberFile, gradeTrace } from '../src/tools/workbench.js';
import { testConfig, testCtx } from './service-doubles.js';

const ctx = testCtx({}, defaultDeps(testConfig({})));
const NONE = 'no pass/fail profile was applied', p10 = (x: number) => 10 ** (x / 5);
/** The text of a PDF without its spaces, so that a wrapped line reads like one that is not. */
function pdfText(b: Uint8Array): string {
  const s = Buffer.from(b).toString('latin1');
  let out = '';
  for (const m of s.matchAll(/stream\r?\n/g)) {
    const from = m.index + m[0].length;
    let body = '';
    try { body = inflateSync(b.subarray(from, s.indexOf('endstream', from))).toString('latin1'); } catch { continue; }
    for (const tj of body.matchAll(/\[([^\]]*)\]\s*TJ/g)) for (const h of tj[1].matchAll(/<([0-9a-f]*)>/g)) out += Buffer.from(h[1], 'hex').toString('latin1');
  }
  return bare(out);
}
const bare = (x: string) => x.replace(/\s+/g, '');

/** 25 km; the OTDR sets its end mark at 15 km, with no loss, and the fiber goes on past it. */
const unread = () => writeSor({ wavelengthNm: 1550, pulseNs: 1000, groupIndex: 1.4682, backscatterCoefDb: -81.9, spacingM: 2.5, averagingTimeS: 30,
  samplesDb: Array.from({ length: 14000 }, (_, i) => { const x = i * 2.5; return 5 * Math.log10(p10(Math.max(-4 - 0.1 * Math.max(0, x - 100), x < 25000 ? -20 - 0.0002 * x - (x >= 15000 ? 2 : 0) : -14 - 0.3 * (x - 25000))) + p10(-34) * (1 + 0.5 * Math.sin(i * 12.9898))); }),
  events: [{ distanceM: 15000, spliceLossDb: null, reflectanceDb: null, slopeDbPerKm: 0.2, isEnd: true, kind: 'nonreflective' }] });
/** 700 m at 1310 nm behind a port whose fall reaches into the fiber: over the attenuation limit only with that stretch counted. */
const nearPort = () => writeSor({ wavelengthNm: 1310, pulseNs: 100, groupIndex: 1.4682, backscatterCoefDb: -79, spacingM: 2.5, averagingTimeS: 30,
  samplesDb: Array.from({ length: 880 }, (_, i) => { const x = i * 2.5; return 5 * Math.log10(p10(-6 - 0.4 * Math.max(0, x - 10.21)) + (x < 700 ? p10(-20 - 0.00034 * x) : p10(Math.max(-80, -12.2 - 3 * Math.max(0, x - 710.21)))) + p10(-38) * (1 + 0.2 * Math.sin(i * 12.9898))); }),
  events: [{ distanceM: 700, spliceLossDb: 0, reflectanceDb: -40, slopeDbPerKm: 0, isEnd: true, kind: 'reflective' }] });

describe('the PDF of a fiber that is not graded', () => {
  for (const [name, bytes, len, want] of [['a loss that was not read', unread, 25000, /was not read: the OTDR set its end mark here/], ['the stretch behind the port', nearPort, 700, /only with the first 7\d\.\d m after the OTDR port/]] as const) {
    it(`gives the first reason whole, once: ${name}`, async () => {
      const id = (await analyzeBytes(ctx, bytes(), 'x.sor')).stored.id, g = (await gradeTrace(ctx, id, { expected_length_m: len })).grade;
      assert.equal(g.notGraded, true, g.summary);
      assert.match(g.reasons[0], want);
      const pdf = pdfText((await fiberFile(ctx, id, 'pdf', { expected_length_m: len })).bytes);
      assert.equal(pdf.split(bare(g.reasons[0])).length - 1, 1, 'the whole reason, once');
      assert.ok(pdf.includes(bare(`Not graded against ${g.profile.name}.`)));
      assert.ok(!pdf.includes(bare(NONE)));
    });
  }
  it('says that no profile was applied only where there is no grade', () => {
    assert.ok(pdfText(fiberReportPdf({ events: [] } as never)).includes(bare(NONE)));
  });
});
