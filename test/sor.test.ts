/**
 * SR-4731 parser/writer tests.
 *  - goldens: every real fixture against pyotdr's output (test/fixtures/golden, from scripts/make-goldens.py)
 *  - fuzz: random truncations, byte flips and garbage never crash, hang or throw anything but SorParseError
 *  - round trip: writeSor -> parseSor, and pyotdr reads our files with a matching checksum
 *
 * Intentional differences from pyotdr (asserted explicitly below):
 *  1. Noyes/AFL units store the FxdParams actual wavelength in nm instead of 0.1 nm; pyotdr reports
 *     155.0 / 131.0 nm, we report 1550 / 1310 nm and warn.
 *  2. v2 event markers are read as signed 32-bit: EXFO writes -1 (0xFFFFFFFF) for "no previous
 *     event", which pyotdr shows as 87,729 km.
 *  3. Event code '2' is decoded as a saturated reflection (pyotdr: "multiple").
 *  4. Strings are trimmed (pyotdr keeps the vendors' padding spaces).
 *  5. pyotdr prints the averaging time rounded to whole seconds.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { parseSor, SorParseError, timeToM } from '../src/sor/parse.js';
import { writeSor } from '../src/sor/write.js';
import { crc16CcittFalse } from '../src/sor/crc.js';
import type { SorFile } from '../src/contract.js';

const here = dirname(fileURLToPath(import.meta.url));
const FIX = join(here, 'fixtures', 'sor');
const GOLD = join(here, 'fixtures', 'golden');
const files = readdirSync(FIX).filter((f) => f.endsWith('.sor')).sort();
const load = (f: string) => new Uint8Array(readFileSync(join(FIX, f)));

function near(a: number | null | undefined, b: number | null | undefined, tol: number, what: string) {
  assert.ok(a !== null && a !== undefined && b !== null && b !== undefined && Number.isFinite(a) && Number.isFinite(b), `${what}: ${a} vs ${b}`);
  assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} vs ${b} (tol ${tol})`);
}
const tr = (s: unknown) => String(s ?? '').replace(/\0/g, '').trim();

test('there are 10 real fixtures, each with a golden', () => {
  assert.equal(files.length, 10);
  for (const f of files) assert.ok(existsSync(join(GOLD, f.replace(/\.sor$/, '.json'))), 'golden for ' + f);
});

for (const f of files) {
  test(`golden: ${f} matches pyotdr field by field`, () => {
    const g = JSON.parse(readFileSync(join(GOLD, f.replace(/\.sor$/, '.json')), 'utf8'));
    const s: SorFile = parseSor(load(f));
    // format, map, blocks
    assert.equal(s.version, g.format);
    assert.equal((s.mapRevision / 100).toFixed(2), g.version);
    assert.equal(s.blocks.length - 1, g.blocks.length);
    g.blocks.forEach((b: any, i: number) => {
      const o = s.blocks[i + 1];
      assert.equal(o.name, b.name); assert.equal((o.revision / 100).toFixed(2), b.version);
      assert.equal(o.size, b.size); assert.equal(o.offset, b.pos);
    });
    const std = ['GenParams', 'SupParams', 'FxdParams', 'KeyEvents', 'LnkParams', 'DataPts', 'Cksum'];
    assert.deepEqual(s.vendorBlocks, g.blocks.map((b: any) => b.name).filter((n: string) => std.indexOf(n) < 0));
    // GenParams
    const gp = g.GenParams;
    assert.equal(s.general.language, tr(gp.language));
    assert.equal(s.general.cableId, tr(gp['cable ID']));
    assert.equal(s.general.fiberId, tr(gp['fiber ID']));
    assert.equal(s.general.locationA, tr(gp['location A']));
    assert.equal(s.general.locationB, tr(gp['location B']));
    assert.equal(s.general.cableCode, tr(gp['cable code/fiber type']));
    assert.equal(s.general.buildCondition, tr(gp['build condition']).slice(0, 2));
    assert.equal(s.general.operator, tr(gp.operator));
    assert.equal(s.general.comment, tr(gp.comments));
    assert.equal(s.general.wavelengthNm, gp.wavelength_nm);
    assert.equal(s.general.userOffset, gp['user offset']);
    if (s.version === 2) {
      assert.equal(s.general.userOffsetDistance, gp['user offset distance']);
      const ft = String(gp['fiber type']).match(/^G?\.?(\d+)/);
      assert.equal(s.general.fiberType, ft ? Number(ft[1]) : null);
    } else assert.equal(s.general.fiberType, null);
    // SupParams
    const sp = g.SupParams;
    assert.equal(s.supplier.name, tr(sp.supplier));
    assert.equal(s.supplier.mainframeId, tr(sp.OTDR));
    assert.equal(s.supplier.mainframeSn, tr(sp['OTDR S/N']));
    assert.equal(s.supplier.moduleId, tr(sp.module));
    assert.equal(s.supplier.moduleSn, tr(sp['module S/N']));
    assert.equal(s.supplier.softwareRev, tr(sp.software));
    assert.equal(s.supplier.other, tr(sp.other));
    // FxdParams
    const fx = g.FxdParams, x = s.fixed;
    assert.equal(x.timestamp, fx.timestamp);
    assert.equal(x.dateIso, new Date(fx.timestamp * 1000).toISOString());
    assert.equal(x.units, fx.unit);
    if (Math.abs(x.actualWavelengthNm - fx.wavelength_nm) > 0.05) {
      near(x.actualWavelengthNm, fx.wavelength_nm * 10, 0.05, 'actual wavelength (whole-nm vendor quirk)');
      assert.ok(s.warnings.some((w) => /actual wavelength/.test(w)), 'warned about the wavelength units');
    }
    assert.equal(x.acquisitionOffset, fx['acquisition offset']);
    assert.equal(x.acquisitionOffsetDistance, s.version === 2 ? fx['acquisition offset distance'] : null);
    assert.deepEqual(x.pulseWidthsNs, [fx['pulse width ns']]);
    near(x.dataSpacing[0] * 1e-8, fx['sample spacing us'], 1e-15, 'sample spacing');
    assert.deepEqual(x.pointsPerPulse, [fx['num data points']]);
    near(x.groupIndex, fx.index, 1e-9, 'IOR');
    near(x.backscatterCoefDb, fx.BC, 1e-9, 'BC');
    assert.equal(x.averages, fx['num averages']);
    if (s.version === 2) near(x.averagingTimeS, fx['averaging time s'], 0.5, 'averaging time');
    else assert.equal(x.averagingTimeS, null);
    near(s.data.spacingM, fx['resolution m'], 1e-9 * fx['resolution m'], 'sample spacing m');
    near((s.data.n * s.data.spacingM) / 1000, fx['range km'], 1e-9 * fx['range km'], 'range km');
    assert.equal(x.acquisitionRangeDistance, s.version === 2 ? fx['acquisition range distance'] : null);
    assert.equal(x.frontPanelOffset, fx['front panel offset']);
    assert.equal(x.noiseFloorLevel, fx['noise floor level']);
    assert.equal(x.noiseFloorScale, fx['noise floor scaling factor']);
    assert.equal(x.powerOffsetFirstPoint, fx['power offset first point']);
    near(x.lossThresholdDb, fx['loss thr'], 1e-9, 'loss thr');
    near(x.reflThresholdDb, fx['refl thr'], 1e-9, 'refl thr');
    near(x.eofThresholdDb, fx['EOT thr'], 1e-9, 'EOT thr');
    assert.equal(x.traceType, fx['trace type']);
    assert.deepEqual(x.window, fx.window);
    // KeyEvents (pyotdr rounds distances to 1 m, losses to 0.001 dB)
    const ke = g.KeyEvents;
    assert.equal(s.events.length, ke['num events']);
    const ior = x.groupIndex;
    const wrap = timeToM(2 ** 32, ior) / 1000; // km
    ke.events.forEach((ge: any, i: number) => {
      const e = s.events[i];
      const P = `event ${i + 1}: `;
      assert.ok(e.index >= 1, P + 'index as stored'); // (Anritsu numbers from 2: it does not store the front)
      assert.equal(e.typeCode, ge.type, P + 'type');
      near(e.distanceM / 1000, ge.distance_km, 0.0005 + 1e-12, P + 'distance');
      near(e.slopeDbPerKm, ge.slope, 0.0005 + 1e-12, P + 'slope');
      near(e.spliceLossDb, ge['splice loss'], 0.0005 + 1e-12, P + 'splice loss');
      near(e.reflectanceDb ?? 0, ge['refl loss'], 0.0005 + 1e-12, P + 'reflectance');
      assert.equal(e.comment, tr(ge.comments), P + 'comment');
      assert.equal(e.isEnd, ge.type[1] === 'E', P + 'end flag');
      assert.equal(e.kind, ({ '0': 'nonreflective', '1': 'reflective', '2': 'saturated' } as any)[ge.type[0]] ?? 'unknown', P + 'kind');
      if (s.version === 2) {
        const mk = e.markers!;
        const pairs: Array<[number, string]> = [[mk.endPrevM, 'end of prev_km'], [mk.startCurrM, 'start of curr_km'], [mk.endCurrM, 'end of curr_km'], [mk.startNextM, 'start of next_km'], [mk.peakM, 'peak_km']];
        for (const [ours, k] of pairs) {
          let want = ge[k];
          if (want > wrap / 2) want -= wrap; // pyotdr reads the markers unsigned (difference 2)
          near(ours / 1000, want, 0.0005 + 1e-9, P + k);
        }
      } else assert.equal(e.markers, undefined);
    });
    const sm = ke.Summary;
    near(s.eventSummary.totalLossDb, sm['total loss'], 0.0005 + 1e-12, 'total loss');
    near(s.eventSummary.orlDb, sm.ORL, 0.0005 + 1e-12, 'ORL');
    near(s.eventSummary.fiberStartM! / 1000, sm['loss start'], 5e-7 + 1e-12, 'loss start');
    near(s.eventSummary.fiberLengthM! / 1000, sm['loss end'], 5e-7 + 1e-12, 'loss end');
    near(s.eventSummary.orlStartM! / 1000, sm['ORL start'], 5e-7 + 1e-12, 'ORL start');
    near(s.eventSummary.orlEndM! / 1000, sm['ORL finish'], 5e-7 + 1e-12, 'ORL finish');
    // DataPts (pyotdr prints 6 decimals; our samples are float32)
    const dp = g.DataPts, y = s.data.samplesDb;
    assert.equal(s.data.n, dp.n);
    assert.equal(s.data.traces.length, dp['num traces']);
    assert.equal(s.data.traces[0].scale / 1000, dp['scaling factor']);
    assert.equal(s.data.traces[0].points, dp['num data points']);
    let mn = Infinity, mx = -Infinity, sum = 0;
    for (let i = 0; i < y.length; i++) { if (y[i] < mn) mn = y[i]; if (y[i] > mx) mx = y[i]; sum += y[i]; }
    near(y[0], dp.first, 1e-5, 'first sample'); near(y[y.length - 1], dp.last, 1e-5, 'last sample');
    near(mn, dp.min, 1e-5, 'min sample'); near(mx, dp.max, 1e-5, 'max sample');
    near(mx, -dp['min before offset'], 1e-5, 'max = -min raw'); near(mn, -dp['max before offset'], 1e-5, 'min = -max raw');
    near(sum, dp.sum, 1e-5 * dp.n, 'sample sum');
    for (const [i, v] of dp.probes) near(y[i], v, 1e-5, 'sample ' + i);
    near(((s.data.n - 1) * s.data.spacingM) / 1000, dp.x_last_km, 5e-7 + 1e-9, 'last sample x');
    // Cksum (same byte range as pyotdr: everything before the stored value)
    assert.equal(s.checksum.stored, g.Cksum.stored);
    assert.equal(s.checksum.computed, g.Cksum.computed);
    assert.equal(s.checksum.ok, g.Cksum.match);
  });
}

test('vendor details: Anritsu checksum is CRC-16/XMODEM, FastReporter re-save is flagged, frames confirmed', () => {
  const an = parseSor(load('example3-anritsu-accessmastermt9085.sor'));
  assert.equal(an.checksum.ok, false);
  assert.equal((an.checksum as any).variant, 'crc16-xmodem');
  const fr = parseSor(load('example1-noyes-ofl280-fastreporter-save.sor'));
  assert.equal((fr.data as any).offsetSource, 'aligned');
  assert.ok(fr.warnings.some((w) => /re-saved/.test(w)));
  const orig = parseSor(load('example1-noyes-ofl280.sor'));
  assert.equal((orig.data as any).offsetSource, 'header');
  near((orig.data as any).offsetM, -547.25, 0.1, 'OFL280 sample 0 = AO - UO (launch cable compensated)');
  for (const f of files) {
    if (/fastreporter/.test(f)) continue;
    assert.equal((parseSor(load(f)).data as any).offsetSource, 'header', f + ' frame from the header');
  }
});

// ───────────────────────── fuzz

function rng(seed: number) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) | 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function tryParse(b: Uint8Array, what: string): 'ok' | 'err' {
  const t0 = Date.now();
  try {
    const s = parseSor(b);
    assert.ok(s.data.n >= 2 && s.data.samplesDb.length === s.data.n, what + ': sample count');
    assert.ok(s.data.n <= b.length, what + ': samples bounded by file size');
    assert.ok(s.events.length <= b.length / 20, what + ': events bounded by file size');
    for (const e of s.events) assert.ok(Number.isFinite(e.distanceM), what + ': finite event distance');
    assert.ok(Number.isFinite(s.data.spacingM), what + ': finite spacing');
    return 'ok';
  } catch (e) {
    if (!(e instanceof SorParseError)) throw new Error(`${what}: threw ${(e as Error)?.name}: ${(e as Error)?.message}`);
    assert.ok(e.message.length > 10, what + ': message');
    return 'err';
  } finally {
    assert.ok(Date.now() - t0 < 2000, what + ': took too long');
  }
}

test('fuzz: truncations, byte flips and garbage give a result or a SorParseError', () => {
  const r = rng(4731);
  let ok = 0, err = 0;
  for (const f of files) {
    const b = load(f);
    // every structural truncation point (block boundaries +/- 1) and random cuts
    const cuts = new Set<number>([0, 1, 4, 11, 12, b.length - 1, b.length - 2, b.length - 3]);
    const p = parseSor(b);
    for (const bl of p.blocks) for (const d of [-1, 0, 1, 7]) cuts.add(Math.max(0, Math.min(b.length, bl.offset + d)));
    for (let i = 0; i < 40; i++) cuts.add(Math.floor(r() * b.length));
    for (const c of cuts) (tryParse(b.subarray(0, c), `${f} cut at ${c}`) === 'ok' ? ok++ : err++);
    // single and burst byte flips, concentrated on the header area where they matter most
    for (let i = 0; i < 120; i++) {
      const m = b.slice();
      const burst = 1 + Math.floor(r() * 4);
      const hdrEnd = Math.min(b.length, p.blocks.find((x) => x.name === 'DataPts')?.offset ?? b.length);
      for (let k = 0; k < burst; k++) {
        const at = r() < 0.75 ? Math.floor(r() * hdrEnd) : Math.floor(r() * b.length);
        m[at] = r() < 0.5 ? m[at] ^ (1 << Math.floor(r() * 8)) : Math.floor(r() * 256);
      }
      tryParse(m, `${f} flip #${i}`) === 'ok' ? ok++ : err++;
    }
    // absurd counts
    for (const name of ['KeyEvents', 'DataPts', 'FxdParams']) {
      const bl = p.blocks.find((x) => x.name === name);
      if (!bl) continue;
      const m = b.slice();
      const at = bl.offset + (p.version === 2 ? name.length + 1 : 0);
      m[at] = 0xff; m[at + 1] = 0xff; m[at + 2] = 0xff; m[at + 3] = 0x7f;
      tryParse(m, `${f} huge count in ${name}`) === 'ok' ? ok++ : err++;
    }
  }
  for (let i = 0; i < 200; i++) {
    const L = Math.floor(r() * 3000);
    const m = new Uint8Array(L);
    for (let k = 0; k < L; k++) m[k] = Math.floor(r() * 256);
    if (i % 3 === 0 && L > 16) { m[0] = 0x4d; m[1] = 0x61; m[2] = 0x70; m[3] = 0; }
    tryParse(m, `garbage #${i}`) === 'ok' ? ok++ : err++;
  }
  assert.ok(err > 100 && ok > 100, `both outcomes exercised (ok ${ok}, errors ${err})`);
});

test('clear errors for obviously bad input', () => {
  assert.throws(() => parseSor(new Uint8Array(0)), (e: unknown) => e instanceof SorParseError && /too short/.test(e.message));
  assert.throws(() => parseSor(new TextEncoder().encode('hello, this is not an OTDR trace at all')), SorParseError);
  const b = load('demo_ab.sor');
  assert.throws(() => parseSor(b.subarray(0, 2000)), (e: unknown) => e instanceof SorParseError && /past the end|truncated|ends early/.test(e.message));
});

// ───────────────────────── writer

function synth(n: number, dx: number) {
  const y = new Float32Array(n);
  const r = rng(7);
  for (let i = 0; i < n; i++) {
    const x = i * dx;
    y[i] = x < 3000 ? -20 - 0.00019 * x - (x > 1200 ? 0.3 : 0) + (x > 1500 && x < 1506 ? 3 : 0) : -55 + 3 * r();
  }
  return y;
}

test('round trip: writeSor -> parseSor', () => {
  const y = synth(8000, 0.5);
  const input = {
    general: { cableId: 'CBL-1', fiberId: '12', locationA: 'Hut A', locationB: 'FDH 7', operator: 'tech', comment: 'round trip' },
    supplier: { name: 'Backscatter', mainframeId: 'sim' },
    wavelengthNm: 1550, pulseNs: 30, groupIndex: 1.4682, backscatterCoefDb: -81.7, averagingTimeS: 30, timestamp: 1700000000,
    spacingM: 0.5, samplesDb: y,
    events: [
      { distanceM: 0, spliceLossDb: 0, reflectanceDb: -52.1, slopeDbPerKm: 0, isEnd: false, kind: 'reflective' as const },
      { distanceM: 1200.4, spliceLossDb: 0.3, reflectanceDb: null, slopeDbPerKm: 0.19, isEnd: false },
      { distanceM: 1500.2, spliceLossDb: 0.12, reflectanceDb: -45.5, slopeDbPerKm: 0.19, isEnd: false, comment: 'patch' },
      { distanceM: 3000.0, spliceLossDb: 0, reflectanceDb: -14.2, slopeDbPerKm: 0.19, isEnd: true, kind: 'saturated' as const },
    ],
    eventSummary: { totalLossDb: 0.99, orlDb: 31.2 },
    thresholds: { lossDb: 0.05, reflDb: -65, eofDb: 3 },
  };
  const bytes = writeSor(input);
  const s = parseSor(bytes);
  assert.equal(s.version, 2);
  assert.equal(s.checksum.ok, true);
  assert.equal(crc16CcittFalse(bytes, 0, bytes.length - 2), bytes[bytes.length - 2] | (bytes[bytes.length - 1] << 8));
  assert.deepEqual(s.blocks.map((b) => b.name), ['Map', 'GenParams', 'SupParams', 'FxdParams', 'KeyEvents', 'DataPts', 'Cksum']);
  let end = 0;
  for (const b of s.blocks) { assert.equal(b.offset, end, b.name + ' offset'); end = b.offset + b.size; }
  assert.equal(end, bytes.length, 'block sizes add up to the file');
  for (const k of ['cableId', 'fiberId', 'locationA', 'locationB', 'operator', 'comment'] as const) assert.equal(s.general[k], (input.general as any)[k]);
  assert.equal(s.general.wavelengthNm, 1550);
  assert.equal(s.fixed.actualWavelengthNm, 1550);
  assert.deepEqual(s.fixed.pulseWidthsNs, [30]);
  assert.equal(s.fixed.groupIndex, 1.4682);
  assert.equal(s.fixed.backscatterCoefDb, -81.7);
  assert.equal(s.fixed.averagingTimeS, 30);
  assert.equal(s.fixed.timestamp, 1700000000);
  near(s.data.spacingM, 0.5, 2e-6, 'spacing');
  assert.equal(s.data.n, y.length);
  for (let i = 0; i < y.length; i++) if (Math.abs(s.data.samplesDb[i] - y[i]) > 0.0006) assert.fail(`sample ${i}: ${s.data.samplesDb[i]} vs ${y[i]}`);
  assert.equal(s.events.length, 4);
  s.events.forEach((e, i) => {
    const w = input.events[i];
    near(e.distanceM, w.distanceM, 0.02, `event ${i + 1} distance`);
    near(e.spliceLossDb, w.spliceLossDb, 0.0005, `event ${i + 1} loss`);
    if (w.reflectanceDb === null) assert.equal(e.reflectanceDb, null); else near(e.reflectanceDb, w.reflectanceDb, 0.0005, 'refl');
    assert.equal(e.isEnd, w.isEnd);
  });
  assert.equal(s.events[3].kind, 'saturated');
  assert.equal(s.events[2].comment, 'patch');
  near(s.eventSummary.totalLossDb, 0.99, 0.0005, 'total loss');
  near(s.eventSummary.fiberLengthM, 3000, 0.02, 'fiber length');
  // a positive top is offset down to 0 dB, a wide span gets a larger scale factor
  const y2 = new Float32Array(1000).map((_, i) => 5 - i * 0.09);
  const s2 = parseSor(writeSor({ ...input, events: [], samplesDb: y2 }));
  near(s2.data.samplesDb[0], 0, 0.001, 'offset top');
  near(s2.data.samplesDb[999] - s2.data.samplesDb[0], y2[999] - y2[0], 0.003, 'span kept');
  assert.ok(s2.data.traces[0].scale > 1000, 'scale factor raised for a >65 dB span');
});

function havePyotdr(): boolean {
  try { execFileSync('python3', ['-c', 'import pyotdr'], { stdio: 'ignore', timeout: 20000 }); return true; } catch { return false; }
}

test('pyotdr reads our files with a matching checksum', { skip: havePyotdr() ? false : 'python3 with pyotdr not available' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'sorw-'));
  const y = synth(6000, 1.0);
  const p = join(dir, 'ours.sor');
  writeFileSync(p, writeSor({
    wavelengthNm: 1310, pulseNs: 100, groupIndex: 1.4676, backscatterCoefDb: -79.4, spacingM: 1.0, samplesDb: y,
    events: [{ distanceM: 0, spliceLossDb: 0, reflectanceDb: -50, slopeDbPerKm: 0, isEnd: false }, { distanceM: 1200, spliceLossDb: 0.3, reflectanceDb: null, slopeDbPerKm: 0.33, isEnd: false }, { distanceM: 3000, spliceLossDb: 0, reflectanceDb: -20, slopeDbPerKm: 0.33, isEnd: true }],
    general: { cableId: 'PY', fiberId: '1' },
  }));
  const py = [
    'import json,logging,sys', 'logging.disable(logging.CRITICAL)', 'from pyotdr import sorparse',
    'st,r,td=sorparse(sys.argv[1])',
    'print(json.dumps({"status":st,"match":r["Cksum"]["match"],"n":r["DataPts"]["num data points"],"ior":r["FxdParams"]["index"],"ev":[r["KeyEvents"]["event %d"%(i+1)]["distance"] for i in range(r["KeyEvents"]["num events"])],"first":td[0]}))',
  ].join('\n');
  const out = JSON.parse(execFileSync('python3', ['-c', py, p], { encoding: 'utf8', timeout: 60000 }));
  assert.equal(out.status, 'ok');
  assert.equal(out.match, true);
  assert.equal(out.n, 6000);
  assert.equal(out.ior, '1.467600');
  assert.deepEqual(out.ev, ['0.000', '1.200', '3.000']);
});
