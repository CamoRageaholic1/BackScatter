/**
 * Small local test doubles for the SOR and trace modules, so the service, HTTP, MCP
 * and agent layers can be tested on their own. The real modules are covered by the e2e and eval tests.
 * Fake .sor format: the 4 bytes "Map\0" followed by JSON.
 */
import type { AnalyzedTrace, FaultPick, SorFile, TraceEvent } from '../src/contract.js';
import { loadConfig, type Config } from '../src/config.js';
import { principalFor } from '../src/principal.js';
import { TraceStore } from '../src/store.js';
import { MemoryTraceRepo } from '../src/trace-repo.js';
import { makeAnalyzer } from '../src/tools/service.js';
import type { Deps, ServiceCtx } from '../src/tools/types.js';

export const KEY = 'test-key-0123456789abcdef';
export const KEY2 = 'second-key-0123456789abcdef';

export interface FakeSorSpec {
  cableId?: string;
  fiberId?: string;
  locationA?: string;
  locationB?: string;
  comment?: string;
  operator?: string;
  supplier?: string;
  endM?: number;
  ior?: number;
  launchM?: number;
  wavelengthNm?: number;
  pad?: number;
}

export function fakeSor(spec: FakeSorSpec = {}): Uint8Array {
  const body = JSON.stringify({
    cableId: spec.cableId ?? 'TC1',
    fiberId: spec.fiberId ?? 'TC1 001',
    locationA: spec.locationA ?? 'Test hut',
    locationB: spec.locationB ?? 'Pole 10',
    comment: spec.comment ?? 'INC-1',
    operator: spec.operator ?? 'tech',
    endM: spec.endM ?? 1400,
    ior: spec.ior ?? 1.468,
    launchM: spec.launchM ?? 1000,
    wavelengthNm: spec.wavelengthNm ?? 1550,
    pad: 'x'.repeat(spec.pad ?? 0),
    // (only when set, so every other fake file keeps its bytes, hash and trace id)
    ...(spec.supplier !== undefined ? { supplier: spec.supplier } : {}),
  });
  const enc = new TextEncoder().encode(body);
  const out = new Uint8Array(4 + enc.length);
  out.set([0x4d, 0x61, 0x70, 0x00]);
  out.set(enc, 4);
  return out;
}

function parseFake(buf: Uint8Array): Record<string, any> {
  if (buf[0] !== 0x4d || buf[1] !== 0x61 || buf[2] !== 0x70 || buf[3] !== 0) throw new Error('not a fake sor');
  return JSON.parse(new TextDecoder().decode(buf.subarray(4)));
}

export function fakeParseSor(buf: Uint8Array): SorFile {
  const j = parseFake(buf);
  const n = 2000;
  const spacingM = 2;
  const samples = new Float32Array(n);
  for (let i = 0; i < n; i++) samples[i] = i * spacingM < j.endM ? -i * spacingM * 0.0002 - (i * spacingM > j.launchM ? 0.3 : 0) : -30 - (i % 7);
  return {
    version: 2,
    mapRevision: 200,
    blocks: [],
    general: { language: 'EN', cableId: j.cableId, fiberId: j.fiberId, fiberType: 652, wavelengthNm: j.wavelengthNm, locationA: j.locationA, locationB: j.locationB, cableCode: '', buildCondition: 'CC', userOffset: 0, userOffsetDistance: null, operator: j.operator, comment: j.comment },
    supplier: { name: j.supplier ?? 'Fake', mainframeId: 'F1', mainframeSn: '1', moduleId: '', moduleSn: '', softwareRev: '1', other: '' },
    fixed: {
      timestamp: 0, dateIso: '2026-01-01T00:00:00Z', units: 'mt', actualWavelengthNm: j.wavelengthNm, acquisitionOffset: 0, acquisitionOffsetDistance: null,
      pulseWidthsNs: [100], dataSpacing: [0], pointsPerPulse: [n], groupIndex: j.ior, backscatterCoefDb: -81.7, averages: 1000, averagingTimeS: 30,
      acquisitionRange: 0, acquisitionRangeDistance: null, frontPanelOffset: 0, noiseFloorLevel: 0, noiseFloorScale: 0, powerOffsetFirstPoint: 0,
      lossThresholdDb: 0.05, reflThresholdDb: -65, eofThresholdDb: 3, traceType: 'ST', window: null,
    },
    events: [],
    eventSummary: { totalLossDb: 1, fiberStartM: 0, fiberLengthM: j.endM, orlDb: 40, orlStartM: 0, orlEndM: j.endM },
    data: { traces: [{ points: n, scale: 1 }], samplesDb: samples, spacingM, n },
    checksum: { stored: null, computed: 0, ok: null },
    vendorBlocks: [],
    warnings: [],
    // test-only fields
    ...({ _fake: j } as object),
  } as SorFile;
}

export function fakeAnalyzeTrace(sor: SorFile, opts: { fileName?: string; sha256?: string; launchM?: number } = {}): AnalyzedTrace {
  const j = (sor as unknown as { _fake: Record<string, any> })._fake;
  const launchM = opts.launchM ?? j.launchM;
  const ev = (id: string, source: 'sor' | 'engine', index: number, xM: number, type: TraceEvent['type'], lossDb: number | null, reflDb: number | null): TraceEvent => ({
    id, source, index, xM, type, lossDb, reflDb, saturated: false, attBeforeDbPerKm: 0.2, flags: source === 'engine' ? ['engine-only'] : ['confirmed-by-engine'],
  });
  const sorEvents = [ev('sor-1', 'sor', 1, launchM, 'launch', 0.3, -50), ev('sor-2', 'sor', 2, launchM + 150, 'nonreflective', 0.1, null), ev('sor-3', 'sor', 3, j.endM, 'end', null, -45)];
  const engineEvents = [ev('eng-1', 'engine', 1, launchM + 300, 'nonreflective', 0.06, null)];
  const events = [...sorEvents, ...engineEvents].sort((a, b) => a.xM - b.xM);
  return {
    id: '',
    fileName: opts.fileName ?? 'x.sor',
    sha256: opts.sha256 ?? '',
    meta: {
      wavelengthNm: j.wavelengthNm, pulseNs: 100, ior: j.ior, bscDb: -81.7, rangeM: 4000, spacingM: 2, n: 2000, averages: 1000, averagingTimeS: 30, dateIso: '2026-01-01T00:00:00Z',
      cableId: j.cableId, fiberId: j.fiberId, locationA: j.locationA, locationB: j.locationB, operator: j.operator, comment: j.comment, supplier: j.supplier ?? 'Fake', mainframe: 'F1', softwareRev: '1',
    },
    events,
    sorEvents,
    engineEvents,
    endM: j.endM,
    totalLossDb: 1.2,
    launch: { detected: launchM > 0, xM: launchM > 0 ? launchM : null, note: 'fake launch' },
    noiseFloorDb: -30,
    warnings: [],
  };
}

export function fakePick(t: AnalyzedTrace): FaultPick {
  const end = t.events.find((e) => e.type === 'end') ?? t.events[t.events.length - 1];
  const alt = t.events.find((e) => e.id === 'sor-2');
  return { event: end, why: 'end of fiber, no far-end reflection expected', alternatives: alt ? [{ event: alt, why: 'largest splice loss' }] : [] };
}

export function fakeDeps(): Deps {
  return {
    parseSor: fakeParseSor,
    analyzeTrace: fakeAnalyzeTrace,
    pickFaultEvent: fakePick,
  };
}

export function testConfig(env: Record<string, string> = {}): Config {
  return loadConfig({ AUTH_MODE: 'apikey', API_KEYS: `${KEY},${KEY2}`, LOG_LEVEL: 'silent', ...env });
}

/** A service context over this store, for this owner (the store's owner id; one organization). */
export function ctxOver(config: Config, store: TraceStore, deps: Deps, owner: string): ServiceCtx {
  return { config, repo: new MemoryTraceRepo(store), deps, principal: principalFor(owner) };
}

/** The TraceStore under a context built by testCtx or ctxOver (memory driver only), for tests that set it up by hand. */
export function storeOf(ctx: ServiceCtx): TraceStore {
  if (!(ctx.repo instanceof MemoryTraceRepo)) throw new Error('not the memory trace store');
  return ctx.repo.store;
}

export function testCtx(env: Record<string, string> = {}, deps: Deps = fakeDeps()): ServiceCtx {
  const config = testConfig(env);
  const store = new TraceStore({ ttlMs: config.traceTtlMs, maxEntries: 100, maxBytes: 1 << 28, analyze: makeAnalyzer(deps), sweepIntervalMs: 0 });
  return ctxOver(config, store, deps, 'test');
}

export function multipart(fields: Record<string, string>, file?: { name: string; data: Uint8Array; field?: string }): { body: Buffer; headers: Record<string, string> } {
  const boundary = '----bsxtest' + Math.random().toString(16).slice(2);
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  }
  if (file) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${file.field ?? 'file'}"; filename="${file.name}"\r\nContent-Type: application/octet-stream\r\n\r\n`));
    parts.push(Buffer.from(file.data));
    parts.push(Buffer.from('\r\n'));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

/**
 * Makes the checks that run after the model reports fail, for the "no cross-check" tests. Pass the result as
 * runAgent's onEvent. 'cross-check': find_fault (the deterministic pick) fails, describe_event still works, so the
 * model's pick can be rebuilt at the caller's expected length. 'both': the trace is gone, so the rebuild fails too.
 */
export function failAfterReport(ctx: ServiceCtx, what: 'cross-check' | 'both'): (e: { type: string; detail?: string }) => void {
  let broken = false;
  const pick = ctx.deps.pickFaultEvent;
  ctx.deps.pickFaultEvent = (...a: Parameters<typeof pick>) => {
    if (broken) throw new Error('pick failed');
    return pick(...a);
  };
  const get = ctx.repo.get.bind(ctx.repo);
  if (what === 'both') ctx.repo.get = ((...a: Parameters<typeof get>) => (broken ? Promise.resolve(null) : get(...a))) as typeof ctx.repo.get;
  return (e) => {
    if (e.type === 'tool' && (e.detail ?? '').startsWith('report_finding')) broken = true;
  };
}
