/**
 * Small local test doubles for the SOR / trace / plant / locate modules, so the service, HTTP, MCP
 * and agent layers can be tested on their own. The real modules are covered by the e2e and eval tests.
 * Fake .sor format: the 4 bytes "Map\0" followed by JSON.
 */
import type { AnalyzedTrace, FaultPick, LocateInput, LocateResult, PlantProvider, PlantRoute, RouteHint, RouteSummary, SorFile, TraceEvent } from '../src/contract.js';
import { loadConfig, type Config } from '../src/config.js';
import { TraceStore } from '../src/store.js';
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
    supplier: { name: 'Fake', mainframeId: 'F1', mainframeSn: '1', moduleId: '', moduleSn: '', softwareRev: '1', other: '' },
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
      cableId: j.cableId, fiberId: j.fiberId, locationA: j.locationA, locationB: j.locationB, operator: j.operator, comment: j.comment, supplier: 'Fake', mainframe: 'F1', softwareRev: '1',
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

export function testRoute(id = 'test:route-1', n = 10, span = 200): PlantRoute {
  const structures = [{ id: 'HUT', kind: 'hut' as const, spanFt: 0 }];
  for (let i = 1; i <= n; i++) structures.push({ id: `P-${i}`, kind: 'pole' as const, spanFt: span, ...(i === 5 ? { slackFt: 50 } : {}), ...(i === 3 ? { splice: { id: 'SC-3', coilFt: 40 } } : {}) } as never);
  return {
    id,
    name: `Test route ${id}`,
    provider: 'file',
    cable: { name: 'TC1 24ct', fiberType: 'G652D', count: 24, helixFactorPct: 1.0, groupIndex: { 1550: 1.468 } },
    insidePlant: { ifcFt: 50 },
    structures,
    aEnd: { id: 'HUT', name: 'Test hut' },
    bEnd: { id: `P-${n}`, name: `Pole ${n}` },
  };
}

const ROUTES = [testRoute('test:route-1'), testRoute('test:route-2', 6, 300)];

export function fakeLocate(input: LocateInput): LocateResult {
  const r = input.route;
  const launch = input.launchM ?? 0;
  const fiberM = ((input.displayM - launch) * input.iorUsed) / 1.468;
  const groundTotal = fiberM / 0.3048 / 1.01;
  const ground = input.direction === 'B' ? r.structures.reduce((a, s) => a + s.spanFt, 0) - groundTotal : groundTotal;
  let g = 0;
  let where: LocateResult['where'] = { kind: 'past-end', spanFrom: r.structures[r.structures.length - 1].id, spanTo: null, offsetFt: 0 };
  if (ground <= 0) where = { kind: 'inside-plant', spanFrom: r.structures[0].id, spanTo: null, offsetFt: 0 };
  else
    for (let i = 1; i < r.structures.length; i++) {
      const s = r.structures[i];
      if (ground <= g + s.spanFt) {
        where = { kind: 'span', spanFrom: r.structures[i - 1].id, spanTo: s.id, offsetFt: Math.round((ground - g) * 10) / 10 };
        break;
      }
      g += s.spanFt;
    }
  return {
    fiberM,
    cableFt: groundTotal * 1.002,
    groundFt: Math.round(ground * 10) / 10,
    where,
    position: {},
    uncertaintyFt: { minus: 12, plus: 14, sources: [{ name: 'pulse', ft: 10 }] },
    searchWindow: { fromStructure: where.spanFrom, toStructure: where.spanTo ?? where.spanFrom, fromGroundFt: ground - 12, toGroundFt: ground + 14 },
    corrections: [
      { step: 'OTDR display distance', value: input.displayM, unit: 'm', note: 'from the trace' },
      { step: 'minus launch cable', value: input.displayM - launch, unit: 'm', note: '' },
      { step: 'IOR correction', value: fiberM, unit: 'm fiber', note: '' },
    ],
    calibration: { used: true, helixFactorPct: 1.0, matched: [{ structureId: 'P-3', displayM: 1400, expectedDisplayM: 1400.5, residualM: 0.5 }], note: 'fake calibration' },
    nearestMark: { structureId: 'P-5', mark: 12000, deltaFt: 100, expectedMarkAtFault: 12100 },
    summary: `Fault ${where.kind === 'span' ? `in the span ${where.spanFrom} to ${where.spanTo}, ${where.offsetFt} ft past ${where.spanFrom}` : where.kind}.`,
    warnings: [],
  };
}

export class FakeProvider implements PlantProvider {
  readonly status: string;
  constructor(
    readonly name: string,
    readonly ready: boolean,
    private routes: PlantRoute[],
  ) {
    this.status = ready ? `${routes.length} test routes` : 'not configured';
  }
  private summary(r: PlantRoute): RouteSummary {
    return { id: r.id, name: r.name, provider: r.provider, aEnd: r.aEnd.name, bEnd: r.bEnd.name, lengthFt: r.structures.reduce((a, s) => a + s.spanFt, 0), structures: r.structures.length, cableName: r.cable.name };
  }
  async listRoutes(q?: string): Promise<RouteSummary[]> {
    return this.routes.filter((r) => !q || r.name.toLowerCase().includes(q.toLowerCase())).map((r) => this.summary(r));
  }
  async getRoute(id: string): Promise<PlantRoute> {
    const r = this.routes.find((x) => x.id === id);
    if (!r) throw new Error('no route ' + id);
    return structuredClone(r);
  }
  async findRoutes(h: RouteHint): Promise<RouteSummary[]> {
    const out: RouteSummary[] = [];
    for (const r of this.routes) {
      let score = 0;
      if (h.cableId && r.cable.name.startsWith(h.cableId)) score += 0.5;
      if (h.locationA && h.locationA === r.aEnd.name) score += 0.2;
      if (h.text && r.name.toLowerCase().includes(h.text.toLowerCase())) score += 0.15;
      if (r.id === 'test:route-2') score *= 0.5;
      if (score > 0) out.push({ ...this.summary(r), matchScore: score, matchWhy: 'test match' });
    }
    return out;
  }
}

export function fakeDeps(opts: { routes?: PlantRoute[] } = {}): Deps {
  const ready = new FakeProvider('file', true, opts.routes ?? ROUTES);
  const vetro = new FakeProvider('vetro', false, []);
  const providers = () => [ready, vetro];
  return {
    parseSor: fakeParseSor,
    analyzeTrace: fakeAnalyzeTrace,
    pickFaultEvent: fakePick,
    providers,
    async findRoutesAcross(h) {
      return (await ready.findRoutes(h)).sort((a, b) => (b.matchScore ?? 0) - (a.matchScore ?? 0));
    },
    async getRouteAcross(id) {
      return ready.getRoute(id);
    },
    locate: fakeLocate,
  };
}

export function testConfig(env: Record<string, string> = {}): Config {
  return loadConfig({ AUTH_MODE: 'apikey', API_KEYS: `${KEY},${KEY2}`, LOG_LEVEL: 'silent', ...env });
}

export function testCtx(env: Record<string, string> = {}, deps: Deps = fakeDeps()): ServiceCtx {
  const config = testConfig(env);
  const store = new TraceStore({ ttlMs: config.traceTtlMs, maxEntries: 100, maxBytes: 1 << 28, analyze: makeAnalyzer(deps), sweepIntervalMs: 0 });
  return { config, store, deps, owner: 'test' };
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
