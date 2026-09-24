/**
 * Reports and exports (src/report): the fiber and cable PDFs parse and carry the event ids and the
 * verdict, stay small, survive hostile text; the CSVs are RFC 4180 with the OWASP formula guard; the
 * .sor with a replaced event table round-trips through parseSor on a simulated trace and on every
 * public fixture. All traces are simulated or public samples; all plant names are fictional.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { inflateSync } from 'node:zlib';
import { parseSor } from '../src/sor/parse.js';
import { analyzeTrace, traceToSor } from '../src/trace/analyze.js';
import { applyLabels } from '../src/trace/labels.js';
import { BSEngine } from '../src/engine.js';
import type { SorFile, TraceEvent } from '../src/contract.js';
import {
  fiberReportPdf, cableReportPdf, eventsCsv, cableCsv, csvField, guardCell, sorWithEvents, fiberInputFromTrace,
  safeDownloadName, EVENTS_CSV_HEADER, CABLE_CSV_HEADER,
  type FiberReportInput, type CableReportInput, type ReportEvent, type SorExportEvent,
} from '../src/report/index.js';
import { pdfText, winAnsi, fmt } from '../src/report/text.js';

const here = dirname(fileURLToPath(import.meta.url));
const FIX = join(here, 'fixtures', 'sor');
const EM = String.fromCharCode(0x2014);

// ------------------------- a small PDF reader for the checks

interface PdfFacts { pages: number; pageObjects: number; text: string; xrefOk: boolean; bytes: number }

function readPdf(b: Uint8Array): PdfFacts {
  const s = Buffer.from(b).toString('latin1');
  assert.ok(s.startsWith('%PDF-1.'), 'PDF header');
  assert.ok(s.trimEnd().endsWith('%%EOF'), 'PDF trailer');
  const count = /\/Type \/Pages\s*\/Count (\d+)/.exec(s);
  assert.ok(count, 'page tree with a count');
  const pageObjects = (s.match(/\/Type \/Page\s/g) ?? []).length;
  // every xref entry points at its object
  const sx = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(s);
  let xrefOk = !!sx && s.slice(Number(sx![1]), Number(sx![1]) + 4) === 'xref';
  if (xrefOk) {
    const lines = s.slice(Number(sx![1])).split('\n');
    const [, n] = lines[1].split(' ').map(Number);
    for (let i = 1; i < n; i++) {
      const [off, , kind] = lines[2 + i].trim().split(' ');
      if (kind !== 'n') continue;
      if (!s.startsWith(`${i} 0 obj`, Number(off))) { xrefOk = false; break; }
    }
  }
  // text: every Flate stream inflated, every TJ / Tj string decoded (kerning numbers dropped)
  const texts: string[] = [];
  const re = /\/Length (\d+)\s*\/Filter \/FlateDecode\s*>>\s*stream\n/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    const start = m.index + m[0].length;
    const raw = inflateSync(Buffer.from(b.subarray(start, start + Number(m[1])))).toString('latin1');
    const hex = (h: string) => Buffer.from(h.length % 2 ? h + '0' : h, 'hex').toString('latin1');
    for (const t of raw.matchAll(/\[((?:<[0-9a-fA-F]*>|[-\d.\s])*)\]\s*TJ/g)) texts.push([...t[1].matchAll(/<([0-9a-fA-F]*)>/g)].map((x) => hex(x[1])).join(''));
    for (const t of raw.matchAll(/<([0-9a-fA-F]*)>\s*Tj/g)) texts.push(hex(t[1]));
  }
  return { pages: Number(count![1]), pageObjects, text: texts.join('\n'), xrefOk, bytes: b.length };
}

function have(cmd: string): boolean {
  try { execFileSync(cmd, ['-v'], { stdio: 'ignore', timeout: 10000 }); return true; } catch (e) { return (e as { status?: number }).status !== undefined && (e as { code?: string }).code !== 'ENOENT'; }
}
function tmpFile(name: string, b: Uint8Array): string {
  const dir = mkdtempSync(join(tmpdir(), 'bsx-report-'));
  const p = join(dir, name);
  writeFileSync(p, b);
  return p;
}

// ------------------------- inputs

/** A 15 km simulated shot with 48 splices, two connectors, a bend and a break (Backscatter engine); simulated once. */
let simCache: ReturnType<typeof simulate> | null = null;
function simulated() { return (simCache ??= simulate()); }
function simulate() {
  let a = 11;
  const rnd = () => { a = (a * 1103515245 + 12345) >>> 0; return a / 4294967296; };
  const el: Array<Record<string, unknown>> = [{ t: 'fiber', len: 500 }, { t: 'connector', loss: 0.3, refl: -50 }];
  const truth: Array<{ x: number; loss: number; refl: number | null; kind: string }> = [];
  let x = 500;
  for (let i = 0; i < 48; i++) {
    const len = 250 + 80 * rnd();
    x += len;
    el.push({ t: 'fiber', len });
    const e = i === 20 ? { t: 'connector', loss: 0.5, refl: -42 } : i === 31 ? { t: 'bend', loss: 0.9 } : { t: 'splice', loss: 0.04 + 0.3 * rnd() };
    el.push(e);
    truth.push({ x, loss: e.loss as number, refl: (e.refl as number) ?? null, kind: e.t as string });
  }
  el.push({ t: 'fiber', len: 400 }, { t: 'break', refl: -30 });
  const res = BSEngine.simulate({ elements: el }, { lambda: 1550, pulseNs: 100, rangeM: 30000, avgSec: 30, seed: 4 });
  res.timestamp = 1790000000;
  return { res, truth, endX: x + 400 };
}

function fiberInput(): FiberReportInput {
  const { res, truth, endX } = simulated();
  const events: ReportEvent[] = [{ id: 'sor-1', xM: 0, type: 'front', lossDb: null, reflDb: -50, attBeforeDbPerKm: null, source: 'sor' },
    { id: 'sor-2', xM: 500, type: 'reflective', role: 'launch', lossDb: 0.3, reflDb: -50, attBeforeDbPerKm: 0.19, source: 'sor', checks: [{ name: 'loss', value: 0.3, limit: 0.75, unit: 'dB', pass: true }] }];
  truth.forEach((t, i) => {
    const lim = t.kind === 'connector' ? 0.75 : 0.3;
    events.push({
      id: i % 9 === 4 ? `eng-${i + 3}` : `sor-${i + 3}`, xM: t.x, type: t.refl !== null ? 'reflective' : 'nonreflective', role: i === 20 ? 'patch' : i === 31 ? 'bend' : null,
      lossDb: t.loss, reflDb: t.refl, attBeforeDbPerKm: 0.19, source: i % 9 === 4 ? 'engine' : 'sor',
      checks: [{ name: 'loss', value: t.loss, limit: lim, unit: 'dB', pass: t.loss <= lim }].concat(t.refl !== null ? [{ name: 'refl', value: t.refl, limit: -35, unit: 'dB', pass: t.refl <= -35 }] : []),
    });
  });
  events.push({ id: 'man-1', xM: 7777.7, type: 'nonreflective', lossDb: 0.12, reflDb: null, attBeforeDbPerKm: null, source: 'manual', checks: [{ name: 'loss', value: 0.12, limit: 0.3, unit: 'dB', pass: true }] });
  events.push({ id: 'sor-51', xM: endX, type: 'end', role: 'fault', lossDb: null, reflDb: -30, attBeforeDbPerKm: 0.19, source: 'sor' });
  return {
    job: { title: 'Acceptance test', company: 'Northline Fiber (fictional)', tech: 'J. Tester', date: '2026-09-24', profileName: 'TIA-568 backbone' },
    file: { name: 'nl-f12-007-1550.sor', cableId: 'NL-F12', fiberId: '7', locationA: 'Belfast hut', locationB: 'Searsmont cabinet', wavelengthNm: 1550, pulseNs: 100, ior: 1.4682, rangeM: 30000, dateIso: '2026-09-21T14:13:20.000Z' },
    trace: { spacingM: res.dx, offsetM: 0, samplesDb: res.trace },
    events,
    span: { startM: 500, endM: endX, lengthM: endX - 500, lossDb: 9.87, dbPerKm: 0.21 },
    verdict: { pass: false, reasons: ['sor-34 bend loss 0.90 dB is over the 0.30 dB splice limit.', 'The fiber breaks before the far end.'] },
    fault: { summary: 'Break at pole P-117, 212 ft past P-116 toward P-118.', where: 'Span P-116 to P-118, aerial', answer: 'The trace ends in a reflective break; the locator puts it in the span P-116 to P-118.', eventId: 'sor-51' },
    notes: ['Shot from the Belfast hut with a 500 m launch box.', 'Confirm with a bidirectional shot.'],
    generatedAt: '2026-09-24T15:00:00Z',
  };
}

function cableInput(n = 30): CableReportInput {
  return {
    job: { title: 'Cable acceptance', company: 'Northline Fiber (fictional)', tech: 'J. Tester', date: '2026-09-24', profileName: 'TIA-568 backbone' },
    cable: { id: 'NL-F12', name: 'Belfast to Searsmont feeder' },
    fibers: Array.from({ length: n }, (_, i) => ({
      fiberId: String(i + 1), fileName: `nl-f12-${String(i + 1).padStart(3, '0')}-1550.sor`, wavelengthNm: [1310, 1550], lengthM: 14234.5 + i, lossDb: 4.2 + (i % 5) * 0.3, dbPerKm: 0.21,
      events: 46 + (i % 3), worst: { id: 'sor-12', xM: 9876.5, lossDb: 0.9 }, faultM: i === 6 || i === 7 ? 9876.5 : null,
      pass: i === 6 || i === 7 ? false : i === 12 ? null : true, reasons: i === 6 || i === 7 ? ['bend loss 0.90 dB over 0.30 dB'] : [],
    })),
    clusters: [{ distanceM: 9876.5, fibers: ['7', '8'], note: 'Two fibers bend at the same distance: likely a crushed cable near P-88.' }],
    notes: ['All fibers shot from the Belfast hut.'],
    generatedAt: '2026-09-24T15:00:00Z',
  };
}

// ------------------------- fiber report

test('fiberReportPdf: a 50 event fiber is a valid two page PDF under 500 KB with every id and the verdict', () => {
  const input = fiberInput();
  assert.ok(input.events.length >= 50);
  const pdf = fiberReportPdf(input);
  const f = readPdf(pdf);
  assert.ok(f.xrefOk, 'cross-reference table points at every object');
  assert.equal(f.pages, 2, 'one page of header, trace and table, one for the rest');
  assert.equal(f.pageObjects, f.pages);
  assert.ok(f.bytes < 500 * 1024, `size ${f.bytes} bytes`);
  for (const e of input.events) assert.ok(f.text.includes(e.id), 'event id in the content: ' + e.id);
  for (const s of ['Verdict', 'FAIL', 'PASS', 'sor-34 bend loss 0.90 dB is over the 0.30 dB splice limit.', 'Break at pole P-117', 'marked by hand', 'added by hand', 'FAULT', 'Belfast hut', 'NL-F12', '1550 nm', 'Page 1 of 2', 'Page 2 of 2', 'loss 0.90 dB, limit 0.3: FAIL']) {
    assert.ok(f.text.includes(s), 'content has: ' + s);
  }
  assert.ok(!f.text.includes(EM) && !f.text.includes('\x97'), 'no em dash in the PDF text');
  assert.deepEqual(fiberReportPdf(input), pdf, 'byte-identical for the same input and generatedAt');
});

test('fiberReportPdf: readable by independent tools when present (qpdf --check, pdftotext)', (t) => {
  const pdf = fiberReportPdf(fiberInput());
  const p = tmpFile('fiber.pdf', pdf);
  if (!have('qpdf') || !have('pdftotext')) { t.skip('qpdf / pdftotext not installed'); return; }
  const check = execFileSync('qpdf', ['--check', p], { encoding: 'utf8', timeout: 30000 });
  assert.match(check, /No syntax or stream encoding errors/);
  const txt = execFileSync('pdftotext', ['-layout', p, '-'], { encoding: 'utf8', timeout: 30000 });
  assert.match(txt, /FAIL/);
  assert.match(txt, /sor-34/);
  assert.match(txt, /Break at pole P-117/);
});

test('fiberReportPdf: a 262144 sample trace is decimated for the page and the file stays small', () => {
  const input = fiberInput();
  const n = 262144, y = new Float32Array(n);
  let a = 3;
  for (let i = 0; i < n; i++) { a = (a * 1103515245 + 12345) >>> 0; y[i] = -0.00019 * i * 0.08 - 3 + (a / 4294967296 - 0.5) * (i > 200000 ? 20 : 0.05); }
  input.trace = { spacingM: 0.08, samplesDb: y };
  const f = readPdf(fiberReportPdf(input));
  assert.ok(f.bytes < 500 * 1024, `size ${f.bytes}`);
  // the decimated min/max series from src/tools/service.ts decimate() works as input too
  const bins = 4000, bs = Math.ceil(n / bins), mn: number[] = [], mx: number[] = [];
  for (let i = 0; i < n; i += bs) { let lo = Infinity, hi = -Infinity; for (let j = i; j < Math.min(n, i + bs); j++) { lo = Math.min(lo, y[j]); hi = Math.max(hi, y[j]); } mn.push(lo); mx.push(hi); }
  const g = readPdf(fiberReportPdf({ ...input, trace: { spacingM: 0.08, binSamples: bs, min: mn, max: mx } }));
  assert.ok(g.xrefOk && g.pages === 2);
});

test('fiberReportPdf: untrusted text is plain data: control, bidi and zero width characters gone, long strings capped', () => {
  const input = fiberInput();
  const nasty = 'Hut\u0000\u0007\u001b[31m A\u202eevil\u200b B\u2028C (paren) \\back\\ \u4e2d\u6587 Montr\u00e9al \u2014 dash';
  input.file = { ...input.file, cableId: nasty, locationA: nasty, name: 'x'.repeat(5000) + '.sor' };
  input.job = { title: nasty, company: 'y'.repeat(100000), tech: nasty };
  input.notes = [nasty, 'z'.repeat(50000), ''];
  input.verdict = { pass: true, reasons: [nasty, 'w'.repeat(10000)] };
  input.events = input.events.map((e, i) => (i === 3 ? { ...e, id: nasty, type: nasty, checks: [{ name: nasty, value: nasty, limit: nasty, unit: nasty, pass: false }] } : e));
  const f = readPdf(fiberReportPdf(input));
  assert.ok(f.xrefOk);
  assert.ok(f.pages <= 3, 'long strings are capped, not paginated forever: ' + f.pages);
  assert.ok(!/[\x00-\x1f\x7f-\x9f]/.test(f.text.replace(/\n/g, '')), 'no control characters or C1 codes in the text');
  assert.ok(!f.text.includes('\u202e') && !f.text.includes(EM));
  // controls become spaces, format characters (bidi override, zero width) vanish, CJK is outside WinAnsi
  assert.ok(f.text.includes('Hut [31m Aevil B C (paren) \\back\\ ?? Montr\u00e9al - dash'), 'cleaned text printed literally');
  assert.ok(f.text.includes('...'), 'long strings end in an ellipsis');
  assert.ok(f.text.includes('PASS'));
});

test('fiberReportPdf: empty or partial input still gives a valid one page report', () => {
  const f = readPdf(fiberReportPdf({} as FiberReportInput));
  assert.ok(f.xrefOk);
  assert.equal(f.pages, 1);
  for (const s of ['No trace data', 'No events.', 'Not graded', 'trace.sor']) assert.ok(f.text.includes(s), s);
  const g = readPdf(fiberReportPdf({ file: { name: 'a.sor' }, trace: { spacingM: 1, samplesDb: [NaN, -1, Infinity] }, events: [{ id: 'sor-1', xM: NaN }] } as unknown as FiberReportInput));
  assert.ok(g.xrefOk && g.pages === 1);
});

test('fiberInputFromTrace: a labeled analysis maps onto the report input', () => {
  const { res } = simulated();
  const sor = parseSor(traceToSor(res, undefined, { cableId: 'NL-F12', fiberId: '7' }));
  const t0 = analyzeTrace(sor, { fileName: 'sim.sor' });
  const t = applyLabels(t0, { [t0.events[2].id]: 'splice' });
  const base = fiberInputFromTrace(t, sor);
  assert.equal(base.events.length, t.events.length);
  assert.equal(base.events[2].role, 'splice');
  assert.equal(base.file.cableId, 'NL-F12');
  const f = readPdf(fiberReportPdf({ ...base, generatedAt: '2026-09-24T15:00:00Z' }));
  assert.ok(f.text.includes(t.events[2].id + '*') && f.text.includes('splice, marked by hand'));
});

// ------------------------- cable report

test('cableReportPdf: one page per 30 fiber cable with rows, clusters and totals', () => {
  const input = cableInput(30);
  const f = readPdf(cableReportPdf(input));
  assert.ok(f.xrefOk);
  assert.equal(f.pages, 1);
  for (const s of ['Cable acceptance', 'NL-F12', 'nl-f12-030-1550.sor', '1310/1550', '27 pass, 2 fail, 1 not graded', '2 FAIL', 'Likely cable damage', 'likely a crushed cable near', '9,876.5', 'bend loss 0.90 dB over 0.30 dB', 'min 4.20, avg 4.80, max 5.40']) {
    assert.ok(f.text.includes(s), 'content has: ' + s);
  }
  const big = readPdf(cableReportPdf(cableInput(288)));
  assert.ok(big.xrefOk && big.pages >= 5 && big.pages <= 8, 'a 288 fiber cable continues on more pages: ' + big.pages);
  assert.ok(big.text.includes('nl-f12-288-1550.sor') && big.text.includes('Fibers (continued)'));
  assert.ok(big.bytes < 500 * 1024);
  const empty = readPdf(cableReportPdf({} as CableReportInput));
  assert.ok(empty.xrefOk && empty.pages === 1 && empty.text.includes('No fibers.'));
});

// ------------------------- CSV

/** RFC 4180 reader for the checks (quoted fields, doubled quotes, CRLF records). */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], f = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { f += '"'; i++; } else if (c === '"') q = false; else f += c;
    } else if (c === '"' && f === '') q = true;
    else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\r' && text[i + 1] === '\n') { row.push(f); rows.push(row); row = []; f = ''; i++; }
    else f += c;
  }
  assert.equal(f, '', 'file ends with CRLF');
  return rows;
}

test('csvField: RFC 4180 quoting and the OWASP formula guard', () => {
  assert.equal(csvField('plain'), 'plain');
  assert.equal(csvField('a,b'), '"a,b"');
  assert.equal(csvField('say "hi"'), '"say ""hi"""');
  assert.equal(csvField('a;b'), '"a;b"', 'semicolon separators too');
  assert.equal(csvField('line1\r\nline2'), 'line1 line2', 'control characters are removed from text');
  for (const s of ['=1+1', '+1', '-1', '@SUM(A1)', '=HYPERLINK("http://x")', '\uff1d1+1', '\uff0b1', '\uff20x', '\uff0d1']) {
    const out = csvField(s);
    assert.ok(out.startsWith("'") || out.startsWith('"\''), 'guarded: ' + s + ' -> ' + out);
  }
  for (const s of ['\t=1', '\r=1', '\n=1']) assert.ok(csvField(s).startsWith("'"), 'leading tab / CR / LF then formula');
  assert.equal(guardCell('\tx'), "'\tx");
  assert.equal(guardCell('ok=1'), 'ok=1', 'only a leading character is dangerous');
  assert.equal(csvField(-42.1), '-42.1', 'numbers stay numbers');
  assert.equal(csvField(null), '');
  assert.equal(csvField(true), 'true');
});

test('eventsCsv: header, one row per event, numbers as numbers, labels, injection guarded', () => {
  const input = fiberInput();
  input.events[3] = { ...input.events[3], id: '=cmd|"/c calc"!A1', type: '@SUM(1+1)' };
  input.file = { ...input.file, cableId: '+NL,"F12"', locationA: '-2+3' };
  const rows = parseCsv(new TextDecoder().decode(eventsCsv(input)));
  assert.deepEqual(rows[0], EVENTS_CSV_HEADER);
  assert.equal(rows.length, input.events.length + 1);
  for (const r of rows) assert.equal(r.length, EVENTS_CSV_HEADER.length);
  const col = (name: string) => EVENTS_CSV_HEADER.indexOf(name);
  const bad = rows.find((r) => r[col('event_id')].includes('cmd'))!;
  assert.equal(bad[col('event_id')], '\'=cmd|"/c calc"!A1');
  assert.equal(bad[col('type')], "'@SUM(1+1)");
  assert.equal(bad[col('cable_id')], '\'+NL,"F12"');
  const refl = rows.find((r) => r[col('event_id')] === 'sor-2')!;
  assert.equal(refl[col('reflectance_db')], '-50.00', 'a negative number is not guarded');
  assert.equal(refl[col('role')], 'launch');
  assert.equal(refl[col('marked_by_hand')], 'labeled');
  assert.equal(rows.find((r) => r[col('event_id')] === 'man-1')![col('marked_by_hand')], 'added');
  const failed = rows.filter((r) => r[col('result')] === 'fail');
  assert.ok(failed.length >= 1 && failed.every((r) => r[col('failed_checks')].length > 0));
  const bom = eventsCsv(input, { bom: true });
  assert.deepEqual([...bom.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
});

test('cableCsv: header, one row per fiber, reasons and wavelengths', () => {
  const input = cableInput(24);
  input.fibers[0].fiberId = '=1+1';
  const rows = parseCsv(new TextDecoder().decode(cableCsv(input)));
  assert.deepEqual(rows[0], CABLE_CSV_HEADER);
  assert.equal(rows.length, 25);
  assert.equal(rows[1][2], "'=1+1");
  assert.equal(rows[1][4], '1310/1550');
  assert.equal(rows[7][14], 'fail');
  assert.equal(rows[7][15], 'bend loss 0.90 dB over 0.30 dB');
  assert.equal(rows[13][14], '', 'not graded is empty');
});

// ------------------------- .sor with the event table replaced

const near = (a: number, b: number, tol: number) => Math.abs(a - b) <= tol;
/** One 100 ps step of event time at this IOR (the format's position resolution), in metres. */
const tStep = (ior: number) => (1e-4 * 299.792458) / ior;

function sameTrace(a: SorFile, b: SorFile, what: string) {
  assert.equal(b.data.n, a.data.n, what + ': sample count');
  for (let i = 0; i < a.data.n; i++) if (a.data.samplesDb[i] !== b.data.samplesDb[i]) assert.fail(`${what}: sample ${i} ${a.data.samplesDb[i]} -> ${b.data.samplesDb[i]}`);
  assert.equal(b.data.spacingM, a.data.spacingM, what + ': spacing');
  assert.equal((b.data as { offsetM?: number }).offsetM, (a.data as { offsetM?: number }).offsetM, what + ': sample frame');
  for (const k of ['timestamp', 'pulseWidthsNs', 'dataSpacing', 'groupIndex', 'backscatterCoefDb', 'averages', 'lossThresholdDb', 'reflThresholdDb', 'eofThresholdDb', 'actualWavelengthNm', 'frontPanelOffset', 'noiseFloorLevel', 'noiseFloorScale', 'acquisitionRange', 'units'] as const) {
    assert.deepEqual(b.fixed[k], a.fixed[k], `${what}: fixed.${k}`);
  }
  for (const k of ['cableId', 'fiberId', 'locationA', 'locationB', 'operator', 'comment', 'cableCode', 'wavelengthNm', 'userOffset'] as const) assert.equal(b.general[k], a.general[k], `${what}: general.${k}`);
  assert.deepEqual(b.supplier, a.supplier, what + ': supplier');
  assert.equal(b.checksum.ok, true, what + ': checksum');
}

test('sorWithEvents: simulated trace, labeled and hand-added events round-trip; samples and settings unchanged', (t) => {
  const { res } = simulated();
  const gen = { cableId: 'NL-F12 Montr\u00e9al', fiberId: '7', locationA: 'Belfast hut', locationB: 'Searsmont cabinet', operator: 'J. Tester', comment: 'simulated' };
  const sor = parseSor(traceToSor(res, undefined, gen));
  const t0 = analyzeTrace(sor, { fileName: 'sim.sor' });
  const sorEv = t0.events.filter((e) => e.source === 'sor');
  const splice = sorEv[4], fault = sorEv[sorEv.length - 2];
  const tl = applyLabels(t0, { [splice.id]: 'splice', [fault.id]: 'fault' });
  const table: SorExportEvent[] = tl.events.filter((e) => e.source === 'sor' || e.role);
  table.push({ id: 'man-1', xM: 7777.7, type: 'nonreflective', lossDb: 0.123, reflDb: null, attBeforeDbPerKm: 0.2, origin: 'added', comment: 'tech saw a kink here' });
  const out = sorWithEvents(sor, table);
  const s2 = parseSor(out);
  sameTrace(sor, s2, 'simulated');
  const want = table.slice().sort((a, b) => a.xM - b.xM);
  assert.equal(s2.events.length, want.length);
  const tol = tStep(sor.fixed.groupIndex) / 2 + 1e-9;
  want.forEach((e, i) => {
    const g = s2.events[i];
    assert.ok(near(g.distanceM, e.xM, tol), `event ${i} at ${g.distanceM} vs ${e.xM}`);
    if (e.lossDb !== null && e.lossDb !== undefined && e.type !== 'end') assert.ok(near(g.spliceLossDb!, e.lossDb, 0.0005), `loss ${i}`);
    if (e.reflDb !== null && e.reflDb !== undefined) assert.ok(near(g.reflectanceDb!, e.reflDb, 0.0005), `refl ${i}`);
    else assert.equal(g.reflectanceDb, null);
    if (e.attBeforeDbPerKm) assert.ok(near(g.slopeDbPerKm!, e.attBeforeDbPerKm, 0.0005));
  });
  const at = (x: number) => s2.events.find((e) => near(e.distanceM, x, tol))!;
  assert.equal(at(splice.xM).origin, 'manual');
  assert.equal(at(splice.xM).typeCode.slice(0, 2), splice.reflDb !== null ? '1M' : '0M');
  assert.match(at(splice.xM).comment, /^marked by hand: splice/);
  assert.equal(at(fault.xM).origin, 'manual');
  assert.equal(at(7777.7).origin, 'added');
  assert.equal(at(7777.7).typeCode, '0A9999LS');
  assert.equal(at(7777.7).comment, 'added by hand; tech saw a kink here');
  assert.equal(s2.events[s2.events.length - 1].isEnd, true, 'the end stays the end');
  assert.ok(s2.events.filter((e) => e.origin === 'software').length >= want.length - 4);
  // the re-analysis sees the hand events as the user's
  const t2 = analyzeTrace(s2);
  const marked = t2.sorEvents.filter((e) => e.flags.includes('user-marked')).map((e) => Math.round(e.xM));
  assert.deepEqual(marked.sort((a, b) => a - b), [splice.xM, fault.xM, 7777.7].map(Math.round).sort((a, b) => a - b));
  assert.ok(near(t2.endM!, t0.endM!, 0.05));
  // pyOTDR reads it: checksum matches and the added event is "manual"
  let py = false;
  try { execFileSync('python3', ['-c', 'import pyotdr'], { stdio: 'ignore', timeout: 20000 }); py = true; } catch { /* skip */ }
  if (!py) { t.diagnostic('python3 with pyotdr not available: skipping the pyotdr read'); return; }
  const p = tmpFile('sim.sor', out);
  const js = execFileSync('python3', ['-c', 'import logging,sys,json\nlogging.disable(logging.CRITICAL)\nfrom pyotdr import sorparse\nst,r,td=sorparse(sys.argv[1])\nke=r["KeyEvents"]\nprint(json.dumps([st,r["Cksum"]["match"],ke["num events"],[ke["event %d"%(i+1)]["type"] for i in range(ke["num events"])]]))', p], { encoding: 'utf8', timeout: 60000 });
  const [st, match, count, types] = JSON.parse(js);
  assert.deepEqual([st, match, count], ['ok', true, want.length]);
  assert.equal(types.filter((x: string) => x.includes('{manual}')).length, 1, 'pyOTDR shows the added event as manual');
});

test('sorWithEvents: every public fixture round-trips (frame, samples, settings, text, events)', () => {
  const files = readdirSync(FIX).filter((f) => f.endsWith('.sor')).sort();
  assert.ok(files.length >= 8);
  for (const f of files) {
    const sor = parseSor(new Uint8Array(readFileSync(join(FIX, f))));
    const t0 = analyzeTrace(sor, { fileName: f });
    const own = t0.events.filter((e) => e.source === 'sor');
    const lab = own.length > 2 ? { [own[1].id]: 'patch' as const } : {};
    const tl = applyLabels(t0, lab);
    const table: SorExportEvent[] = tl.events.filter((e) => e.source === 'sor');
    table.push({ xM: (own[own.length - 1].xM || 100) / 2 + 3.3, lossDb: 0.1, reflDb: null, source: 'manual' });
    const s2 = parseSor(sorWithEvents(sor, table));
    sameTrace(sor, s2, f);
    assert.equal(s2.events.length, table.length, f);
    const tol = tStep(sor.fixed.groupIndex >= 1.3 && sor.fixed.groupIndex <= 1.7 ? sor.fixed.groupIndex : 1.4682) / 2 + 1e-9;
    const want = table.slice().sort((a, b) => a.xM - b.xM);
    want.forEach((e, i) => assert.ok(near(s2.events[i].distanceM, e.xM, tol), `${f}: event ${i}`));
    assert.equal(s2.events.filter((e) => e.origin === 'added').length, 1, f);
    if (own.length > 2) assert.equal(s2.events.filter((e) => e.origin === 'manual' && /^marked by hand: connector \/ patch/.test(e.comment)).length, 1, f);
    assert.ok(!s2.warnings.some((w) => /do not line up/.test(w)), f + ': the header frame is consistent');
    // events nobody touched keep their own code (landmark, loss technique) and comment
    for (const e of want) {
      const m = e.id ? /^sor-(\d+)$/.exec(e.id) : null;
      if (!m || e.role) continue;
      const o = sor.events[Number(m[1]) - 1];
      const g = s2.events.find((x) => near(x.distanceM, e.xM, tol))!;
      assert.equal(g.typeCode.slice(2), o.typeCode.slice(2), `${f}: ${e.id} landmark and loss technique`);
      assert.equal(g.comment, o.comment, `${f}: ${e.id} comment`);
      if (o.isEnd === g.isEnd) assert.equal(g.typeCode.slice(0, 2), o.typeCode.slice(0, 2), `${f}: ${e.id} code`);
    }
  }
});

test('sorWithEvents: the unchanged table gives the same events back; a moved end moves the end and its loss marker', () => {
  const sor = parseSor(new Uint8Array(readFileSync(join(FIX, 'example3-anritsu-accessmastermt9085.sor'))));
  const t0 = analyzeTrace(sor);
  const own = t0.events.filter((e) => e.source === 'sor');
  const s1 = parseSor(sorWithEvents(sor, own));
  assert.deepEqual(s1.events.map((e) => e.typeCode), sor.events.map((e) => e.typeCode));
  for (let i = 0; i < sor.events.length; i++) {
    assert.ok(near(s1.events[i].distanceM, sor.events[i].distanceM, 1e-6));
    assert.equal(s1.events[i].spliceLossDb, sor.events[i].spliceLossDb);
    assert.equal(s1.events[i].reflectanceDb, sor.events[i].reflectanceDb);
  }
  assert.ok(near(s1.eventSummary.fiberLengthM!, sor.eventSummary.fiberLengthM!, 0.02));
  // a person says the second event is the far end
  const tl = applyLabels(t0, { [own[1].id]: 'end' });
  const s2 = parseSor(sorWithEvents(sor, tl.events.filter((e) => e.source === 'sor')));
  assert.equal(s2.events.filter((e) => e.isEnd).length, 1);
  assert.ok(near(s2.events.find((e) => e.isEnd)!.distanceM, own[1].xM, 0.02));
  assert.match(s2.events.find((e) => e.isEnd)!.comment, /^marked by hand: far end/);
  assert.equal(s2.events[2].typeCode.slice(0, 2), '1F', 'the old end is an ordinary event now');
  assert.ok(near(s2.eventSummary.fiberLengthM!, own[1].xM, 0.02), 'end-to-end loss marker at the new end');
});

test('sorWithEvents: what cannot be stored is refused or left out', () => {
  const sor = parseSor(new Uint8Array(readFileSync(join(FIX, 'demo_ab.sor'))));
  const ev = (x: number): SorExportEvent => ({ xM: x, lossDb: 0.1, reflDb: null });
  const s = parseSor(sorWithEvents(sor, [ev(-50), ev(-0.001), ev(100), ev(Number.NaN)]));
  assert.equal(s.events.length, 2, 'events before the start of the fiber and non-numbers are left out');
  assert.equal(parseSor(sorWithEvents(sor, [])).events.length, 0);
  assert.throws(() => sorWithEvents(sor, Array.from({ length: 1001 }, (_, i) => ev(i + 1))), RangeError);
  const bad = { ...sor, fixed: { ...sor.fixed, groupIndex: 0.5 } } as SorFile;
  assert.throws(() => sorWithEvents(bad, [ev(1)]), RangeError);
  // TraceEvent fits the input as is
  const te: TraceEvent = { id: 'eng-1', source: 'engine', index: 1, xM: 10, type: 'nonreflective', lossDb: 0.2, reflDb: null, saturated: false, attBeforeDbPerKm: null, flags: [] };
  assert.equal(parseSor(sorWithEvents(sor, [te])).events[0].typeCode, '0F9999LS');
});

// ------------------------- text helpers and the no em dash rule

test('text helpers: WinAnsi mapping, number format, download names', () => {
  assert.equal(winAnsi('a\u2013b\u2014c \u201cq\u201d \u2026 \u4e2d \u00e9'), 'a-b-c "q" ... ? \u00e9');
  assert.equal(pdfText('  x\u0000\u202e y  '), 'x y');
  assert.equal(fmt(12345.678, 1), '12,345.7');
  assert.equal(fmt(-0.04, 1), '0.0');
  assert.equal(fmt(-1234567, 0), '-1,234,567');
  assert.equal(fmt(null), '-');
  assert.equal(safeDownloadName(['NL-F12', 'fiber 7', '1550 nm', 'report'], 'pdf'), 'NL-F12-fiber_7-1550_nm-report.pdf');
  assert.equal(safeDownloadName(['../../etc/passwd', '\u0000', 'Montr\u00e9al'], 'sor'), 'etc_passwd-Montreal.sor');
  assert.equal(safeDownloadName(['\u4e2d\u6587'], 'csv', 'events'), 'events.csv');
  assert.ok(safeDownloadName(['x'.repeat(500)], 'pdf').length <= 104);
});

test('no em dash (U+2014) in the report code, tests or docs', () => {
  const root = join(here, '..');
  const docs = join(root, 'docs', 'reports.md');
  const files = readdirSync(join(root, 'src', 'report')).map((f) => join(root, 'src', 'report', f)).concat([join(here, 'report.test.ts')], existsSync(docs) ? [docs] : []);
  for (const f of files) assert.ok(!readFileSync(f, 'utf8').includes(EM), f);
});
