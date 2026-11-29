/**
 * Golden capture for the trace store seam (backbone step I1: an async TraceRepo in front of the synchronous TraceStore).
 * Not a test file: it records what the service does, so the same script run on two trees proves they behave the same.
 *
 *   node --import tsx test/repo-goldens.ts <out.json>
 *
 * Run it on the tree before a change to the store seam and on the tree after, then compare the two files byte for byte
 * (`cmp a.json b.json`). A change that drops a needless read changes only `store_calls`; then compare `responses` and
 * `audit` alone, and check that the new call list is the old one with get() calls removed and no write moved (the
 * grade-from-the-entry-read fix did that: 25 re-reads in the cable batch and its reports). It records, with a frozen clock and the real SOR and trace modules on simulated plant:
 *  - every HTTP response (status, the headers that carry meaning, the JSON body, or the sha256 and length of a file body)
 *    for the trace, list, samples, plot, label, hand-added event, measure, grade, quality, compare, cable, export, ask,
 *    review, terms and status routes, including the 400, 403 and 404 answers and another key's trace ids;
 *  - every MCP tool output over /mcp;
 *  - every audit line;
 *  - every call the service makes on the TraceStore (method, owner, trace id), in order: same calls in the same order
 *    means the same TTL refreshes, LRU order, evictions and persisted writes. A get repeated at once for the same trace
 *    is listed once: the clock only moves between requests here, so the repeat finds the entry at the end of the LRU
 *    order with the same lastAccess and the same expiry, and changes nothing;
 *  - the persisted files (metadata as JSON, trace files as sha256) and a restart on the same PERSIST_DIR;
 *  - TTL expiry and the per-key cap.
 * Request ids (random UUIDs) are replaced by their order of first appearance; time-taken fields (latencyMs, latency_ms)
 * are replaced by a marker. Nothing else is normalized. It works on both sides of the seam: it passes the store to
 * buildApp as `repo` (wrapped in MemoryTraceRepo) when src/trace-repo.ts exists, else as `store`.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { FastifyInstance } from 'fastify';

/* eslint-disable @typescript-eslint/no-explicit-any */

// ── a frozen clock: Date.now() and new Date() read T; the script moves T forward itself ──
const RealDate = Date;
let T = RealDate.UTC(2026, 10, 20, 12, 0, 0);
class FrozenDate extends RealDate {
  constructor(...a: any[]) {
    if (a.length === 0) super(T);
    else super(...(a as [any]));
  }
  static now(): number {
    return T;
  }
}
globalThis.Date = FrozenDate as unknown as DateConstructor;
const tick = (ms = 7) => {
  T += ms;
};

const ROOT = resolve(import.meta.dirname, '..');
const out = process.argv[2];
if (!out) {
  process.stderr.write('usage: node --import tsx test/repo-goldens.ts <out.json>\n');
  process.exit(2);
}

const { loadConfig } = await import('../src/config.js');
const { buildApp } = await import('../src/http/app.js');
const { TraceStore } = await import('../src/store.js');
const { simShot, reverseLink } = await import('../src/multi/sim.js');
const { defaultDeps } = await import('../src/tools/deps.js');
const { makeAnalyzer } = await import('../src/tools/service.js');
const { startMockModelServer } = await import('../src/agent/mockServer.js');
const { startAnthropicMockServer } = await import('../src/agent/anthropicMockServer.js');
const { TERMS_VERSION } = await import('../src/web/terms.js');
const repoPath = join(ROOT, 'src/trace-repo.ts');
const repoMod: any = existsSync(repoPath) ? await import('../src/trace-repo.js' as string) : null;

// ── the store call log: every TraceStore method call, with owner and id (never bytes) ──
const calls: string[] = [];
const STORE_METHODS = ['put', 'reuse', 'putAnalyzed', 'get', 'setLabels', 'setGraded', 'setExpected', 'clearGraded', 'list', 'listRows', 'setManual', 'delete', 'heldBy', 'stats', 'sweep'];
const proto = TraceStore.prototype as any;
for (const m of STORE_METHODS) {
  const orig = proto[m];
  if (typeof orig !== 'function') continue;
  proto[m] = function (this: unknown, ...args: unknown[]) {
    const shown = args.slice(0, 2).map((a) => (typeof a === 'string' ? a : a instanceof Uint8Array ? `bytes:${a.byteLength}` : typeof a === 'number' || typeof a === 'boolean' || a === null ? String(a) : typeof a));
    calls.push(`${m}(${shown.join(',')})`);
    return orig.apply(this, args);
  };
}

const KEY = 'golden-full-key-0123456789abcdef';
const RO = 'golden-read-key-0123456789abcdef';
const K2 = 'golden-other-key-0123456789abcdef';
const ASKER = 'golden-ask-key-0123456789abcdef';
const H = (k: string) => ({ authorization: `Bearer ${k}` });

const sha = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');

// ── normalization: request ids by order of first appearance, time-taken fields marked ──
const uuids = new Map<string, string>();
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const normText = (s: string) => s.replace(UUID_RE, (u) => {
  if (!uuids.has(u)) uuids.set(u, `<uuid-${uuids.size + 1}>`);
  return uuids.get(u)!;
});
const TIMING_KEYS = new Set(['latencyMs', 'latency_ms', 'ms']);
const normValue = (v: unknown): unknown => {
  if (typeof v === 'string') return normText(v);
  if (Array.isArray(v)) return v.map(normValue);
  if (v && typeof v === 'object') {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) o[k] = TIMING_KEYS.has(k) && typeof x === 'number' ? '<ms>' : normValue(x);
    return o;
  }
  return v;
};

const record: Array<Record<string, unknown>> = [];
const audit: string[] = [];
const auditStream = { write: (s: string) => void audit.push(s) };
const KEEP_HEADERS = ['content-type', 'content-disposition', 'cache-control', 'retry-after', 'x-image-sha256', 'x-expected-length-m', 'www-authenticate', 'x-request-id', 'allow'];

type Inj = { method: string; url: string; headers?: Record<string, string>; payload?: unknown };
async function call(app: FastifyInstance, name: string, r: Inj): Promise<any> {
  tick();
  const res = await app.inject(r as any);
  const headers: Record<string, unknown> = {};
  for (const h of KEEP_HEADERS) if (res.headers[h] !== undefined) headers[h] = res.headers[h];
  const ct = String(res.headers['content-type'] ?? '');
  let body: unknown;
  let parsed: any = null;
  if (ct.startsWith('application/json')) {
    parsed = res.json();
    body = parsed;
  } else if (res.rawPayload.byteLength === 0) {
    body = null;
  } else if (ct.startsWith('text/csv') || ct.startsWith('text/plain')) {
    body = res.body;
  } else {
    body = { sha256: sha(res.rawPayload), bytes: res.rawPayload.byteLength };
  }
  record.push(normValue({ name, method: r.method, url: r.url, status: res.statusCode, headers, body }) as Record<string, unknown>);
  return parsed;
}

const json = (k: string) => ({ ...H(k), 'content-type': 'application/json' });
const octet = (k: string) => ({ ...H(k), 'content-type': 'application/octet-stream' });
function multipart(fields: Record<string, string>, file: { name: string; data: Uint8Array }): { body: Buffer; headers: Record<string, string> } {
  const boundary = '----bsxgolden0123456789';
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: application/octet-stream\r\n\r\n`));
  parts.push(Buffer.from(file.data));
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  return { body: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

// ── simulated plant (fictional): links with a known shape ──
const apcLink = { elements: [
  { t: 'fiber', len: 1000 }, { t: 'connector', loss: 0.3, refl: -50 },
  { t: 'fiber', len: 2000 }, { t: 'connector', loss: 0.45, refl: null },
  { t: 'fiber', len: 2000 }, { t: 'splice', loss: 0.08 },
  { t: 'fiber', len: 3000 }, { t: 'end', refl: -14.7 },
] };
const bendLink = { elements: [
  { t: 'fiber', len: 1000 }, { t: 'connector', loss: 0.3, refl: -50 },
  { t: 'fiber', len: 2500 }, { t: 'splice', loss: 0.08 },
  { t: 'fiber', len: 1800 }, { t: 'bend', loss: { 1310: 0.1, 1550: 1.2, 1625: 2.0 } },
  { t: 'fiber', len: 2200 }, { t: 'end', refl: -14.7 },
] };
const breakLink = { elements: [
  { t: 'fiber', len: 1000 }, { t: 'connector', loss: 0.3, refl: -50 },
  { t: 'fiber', len: 3200 }, { t: 'end', refl: -30 },
] };
const later = { elements: [
  { t: 'fiber', len: 1000 }, { t: 'connector', loss: 0.3, refl: -50 },
  { t: 'fiber', len: 2000 }, { t: 'connector', loss: 0.45, refl: null },
  { t: 'fiber', len: 2000 }, { t: 'splice', loss: 0.9 },
  { t: 'fiber', len: 3000 }, { t: 'end', refl: -14.7 },
] };
const shots = {
  apc: simShot(apcLink, { lambda: 1550, seed: 11 }, { fiberId: '1', locationA: 'Hut', locationB: 'Cabinet' }).bytes,
  apcBA: simShot(reverseLink(apcLink), { lambda: 1550, seed: 12 }, { fiberId: '1', locationA: 'Cabinet', locationB: 'Hut' }).bytes,
  bend1310: simShot(bendLink, { lambda: 1310, seed: 13 }, { fiberId: '2' }).bytes,
  bend1550: simShot(bendLink, { lambda: 1550, seed: 14 }, { fiberId: '2' }).bytes,
  brk: simShot(breakLink, { lambda: 1550, seed: 15 }, { fiberId: '3' }).bytes,
  later: simShot(later, { lambda: 1550, seed: 16 }, { fiberId: '1' }).bytes,
  fixture: new Uint8Array(readFileSync(join(ROOT, 'test/fixtures/sor/M200_Sample_005_S13.sor'))),
};

const persistDir = mkdtempSync(join(tmpdir(), 'bsx-goldens-'));
const bedrock = await startMockModelServer({ apiKey: 'mock-key' });
const anthropic = await startAnthropicMockServer({ apiKey: 'sk-ant-golden-0123456789abcdef' });

const baseEnv = {
  AUTH_MODE: 'apikey',
  API_KEYS: `${KEY},${RO}:read,${K2},${ASKER}:read+ask`,
  LOG_LEVEL: 'silent',
  RATE_LIMIT_BURST: '100000',
  RATE_LIMIT_PER_MIN: '100000',
  DEFAULT_UNITS: 'm',
};
const bedrockEnv = { AI_PROVIDER: 'bedrock_mantle', BEDROCK_API_KEY: 'mock-key', BEDROCK_MANTLE_BASE_URL: bedrock.url, BEDROCK_MODEL: 'mock-good', AGENT_ALLOW_NON_AWS: 'true', AGENT_RETRIES: '0' };

async function makeApp(env: Record<string, string>, storeOpts: { maxPerOwner?: number; persist?: boolean } = {}) {
  const config = loadConfig({ ...baseEnv, ...env });
  const deps = defaultDeps(config);
  const store = new TraceStore({
    ttlMs: config.traceTtlMs,
    maxEntries: config.traceMax,
    maxBytes: config.traceMaxBytes,
    maxPerOwner: storeOpts.maxPerOwner ?? config.traceMaxPerKey,
    persistDir: storeOpts.persist ? persistDir : null,
    analyze: makeAnalyzer(deps),
    sweepIntervalMs: 0,
  });
  const where = repoMod ? { repo: new repoMod.MemoryTraceRepo(store) } : { store };
  const app = await buildApp({ config, deps, ...where, logger: false, auditStream } as any);
  return { app, deps, store };
}

function persisted(): Record<string, unknown> {
  const o: Record<string, unknown> = {};
  for (const owner of readdirSync(persistDir).sort()) {
    for (const f of readdirSync(join(persistDir, owner)).sort()) {
      const p = join(persistDir, owner, f);
      const mode = (statSync(p).mode & 0o777).toString(8);
      o[`${owner}/${f}`] = f.endsWith('.json') ? { mode, meta: JSON.parse(readFileSync(p, 'utf8')) } : { mode, sha256: sha(readFileSync(p)) };
    }
  }
  return o;
}

const events = (t: any) => (t?.trace?.events ?? []) as Array<{ id: string; type: string; xM: number }>;

// ───────────────────────────── app A: the workbench, ask and MCP, with PERSIST_DIR ─────────────────────────────
{
  const { app, deps } = await makeApp(bedrockEnv, { persist: true });
  await call(app, 'status', { method: 'GET', url: '/v1/status', headers: H(KEY) });
  // the version the served page shows (#tg-ver): on a tree whose version carries the Privacy digest, that one
  const shownTerms = /id="tg-ver">([^<]*)</.exec((await app.inject({ method: 'GET', url: '/', headers: { host: 'localhost' } })).body)?.[1] ?? TERMS_VERSION;
  await call(app, 'terms ok', { method: 'POST', url: '/v1/terms/accept', headers: json(KEY), payload: { version: shownTerms } });
  await call(app, 'terms old', { method: 'POST', url: '/v1/terms/accept', headers: json(KEY), payload: { version: '2020-01-01' } });

  const A = await call(app, 'upload apc', { method: 'POST', url: '/v1/traces?name=apc.sor', headers: octet(KEY), payload: Buffer.from(shots.apc) });
  await call(app, 'upload apc again (reuse)', { method: 'POST', url: '/v1/traces?name=apc.sor', headers: octet(KEY), payload: Buffer.from(shots.apc) });
  const mp = multipart({ launch_m: '1000' }, { name: 'apc.sor', data: shots.apc });
  await call(app, 'upload apc multipart launch 1000', { method: 'POST', url: '/v1/traces', headers: { ...H(KEY), ...mp.headers }, payload: mp.body });
  const id = A.id as string;
  const evs = events(A);
  const end = evs.find((e) => e.type === 'end')!;
  const mid = evs.find((e) => e.type !== 'front' && e.type !== 'end' && e.type !== 'launch' && e.xM > 2000)!;
  const launchEv = evs.find((e) => e.type === 'launch' || (e.xM > 900 && e.xM < 1100))!;

  await call(app, 'get', { method: 'GET', url: `/v1/traces/${id}`, headers: H(KEY) });
  await call(app, 'samples', { method: 'GET', url: `/v1/traces/${id}/samples?max=500`, headers: H(KEY) });
  await call(app, 'plot overview', { method: 'GET', url: `/v1/traces/${id}/plot.png`, headers: H(KEY) });
  await call(app, 'plot ends ft', { method: 'GET', url: `/v1/traces/${id}/plot.png?view=ends&expected_length_m=7000&units=ft`, headers: H(KEY) });
  await call(app, 'bad id', { method: 'GET', url: '/v1/traces/zz', headers: H(KEY) });
  await call(app, 'missing id', { method: 'GET', url: '/v1/traces/0123456789abcdef', headers: H(KEY) });

  // labels
  await call(app, 'label mid splice', { method: 'POST', url: `/v1/traces/${id}/labels`, headers: json(KEY), payload: { event_id: mid.id, role: 'splice' } });
  await call(app, 'label end', { method: 'POST', url: `/v1/traces/${id}/labels`, headers: json(KEY), payload: { event_id: end.id, role: 'end' } });
  await call(app, 'label launch', { method: 'POST', url: `/v1/traces/${id}/labels`, headers: json(KEY), payload: { event_id: launchEv.id, role: 'launch' } });
  await call(app, 'label fault inside launch (400)', { method: 'POST', url: `/v1/traces/${id}/labels`, headers: json(KEY), payload: { event_id: evs[0].id, role: 'fault' } });
  await call(app, 'label unknown event', { method: 'POST', url: `/v1/traces/${id}/labels`, headers: json(KEY), payload: { event_id: 'sor-99', role: 'fault' } });
  await call(app, 'label bad role', { method: 'POST', url: `/v1/traces/${id}/labels`, headers: json(KEY), payload: { event_id: mid.id, role: 'nonsense' } });
  await call(app, 'label clear one', { method: 'POST', url: `/v1/traces/${id}/labels`, headers: json(KEY), payload: { event_id: launchEv.id, role: null } });
  await call(app, 'label read-only key (403)', { method: 'POST', url: `/v1/traces/${id}/labels`, headers: json(RO), payload: { event_id: mid.id, role: 'fault' } });

  // hand-added events
  await call(app, 'event add 2500', { method: 'POST', url: `/v1/traces/${id}/events`, headers: json(KEY), payload: { x_m: 2500 } });
  await call(app, 'event add 6100', { method: 'POST', url: `/v1/traces/${id}/events`, headers: json(KEY), payload: { x_m: 6100 } });
  await call(app, 'label man-2 fault', { method: 'POST', url: `/v1/traces/${id}/labels`, headers: json(KEY), payload: { event_id: 'man-2', role: 'fault' } });
  await call(app, 'event add off trace', { method: 'POST', url: `/v1/traces/${id}/events`, headers: json(KEY), payload: { x_m: 399000 } });
  await call(app, 'event remove man-1', { method: 'DELETE', url: `/v1/traces/${id}/events/man-1`, headers: H(KEY) });
  await call(app, 'event remove man-9 (404)', { method: 'DELETE', url: `/v1/traces/${id}/events/man-9`, headers: H(KEY) });
  await call(app, 'list after edits', { method: 'GET', url: '/v1/traces', headers: H(KEY) });

  // cursors
  await call(app, 'measure level', { method: 'POST', url: `/v1/traces/${id}/measure`, headers: json(KEY), payload: { tool: 'level', x_m: 2000 } });
  await call(app, 'measure many', { method: 'POST', url: `/v1/traces/${id}/measure`, headers: json(KEY), payload: { tools: [{ tool: 'two_point', a_m: 1500, b_m: 2800 }, { tool: 'section', a_m: 1200, b_m: 2800 }, { tool: 'splice', x_m: mid.xM }, { tool: 'reflectance', x_m: end.xM }, { tool: 'orl', a_m: 0, b_m: end.xM }, { tool: 'event', x_m: 3000 }, { tool: 'level', x_m: 390000 }] } });

  // grade, quality, expected length kept per trace
  await call(app, 'grade default', { method: 'POST', url: `/v1/traces/${id}/grade`, headers: json(KEY), payload: {} });
  await call(app, 'grade expected 7000', { method: 'POST', url: `/v1/traces/${id}/grade`, headers: json(KEY), payload: { expected_length_m: 7000 } });
  await call(app, 'list graded', { method: 'GET', url: '/v1/traces', headers: H(KEY) });
  await call(app, 'grade kept length, apc', { method: 'POST', url: `/v1/traces/${id}/grade`, headers: json(KEY), payload: { connector_kind: 'apc', units: 'ft' } });
  await call(app, 'grade bad profile', { method: 'POST', url: `/v1/traces/${id}/grade`, headers: json(KEY), payload: { profile: 'no-such-profile' } });
  await call(app, 'grade expected 9000 (cannot tell or break)', { method: 'POST', url: `/v1/traces/${id}/grade`, headers: json(KEY), payload: { expected_length_m: 9000 } });
  await call(app, 'grade clear length', { method: 'POST', url: `/v1/traces/${id}/grade`, headers: json(KEY), payload: { expected_length_m: null } });
  // PUT /v1/traces/:id/expected-length: set, the same again, clear, refused bodies, another key, a missing id, a read-only key
  const lengthUrl = (t: string) => `/v1/traces/${t}/expected-length`;
  await call(app, 'length set 6500', { method: 'PUT', url: lengthUrl(id), headers: json(KEY), payload: { expected_length_m: 6500 } });
  await call(app, 'length same again', { method: 'PUT', url: lengthUrl(id), headers: json(KEY), payload: { expected_length_m: 6500 } });
  await call(app, 'grade at the kept 6500', { method: 'POST', url: `/v1/traces/${id}/grade`, headers: json(KEY), payload: {} });
  await call(app, 'length clear', { method: 'PUT', url: lengthUrl(id), headers: json(KEY), payload: { expected_length_m: null } });
  await call(app, 'length missing field', { method: 'PUT', url: lengthUrl(id), headers: json(KEY), payload: {} });
  await call(app, 'length out of range', { method: 'PUT', url: lengthUrl(id), headers: json(KEY), payload: { expected_length_m: 0 } });
  await call(app, 'length other key', { method: 'PUT', url: lengthUrl(id), headers: json(K2), payload: { expected_length_m: 100 } });
  await call(app, 'length missing id', { method: 'PUT', url: lengthUrl('0123456789abcdef'), headers: json(KEY), payload: { expected_length_m: 100 } });
  await call(app, 'length read-only key', { method: 'PUT', url: lengthUrl(id), headers: json(RO), payload: { expected_length_m: 7000 } });
  await call(app, 'list after length changes', { method: 'GET', url: '/v1/traces', headers: H(KEY) });
  await call(app, 'quality', { method: 'GET', url: `/v1/traces/${id}/quality?expected_length_m=7000&other_wavelengths_nm=1310`, headers: H(KEY) });
  await call(app, 'profiles', { method: 'GET', url: '/v1/profiles', headers: H(KEY) });

  // more traces
  const BA = await call(app, 'upload apc BA', { method: 'POST', url: '/v1/traces?name=apc-ba.sor', headers: octet(KEY), payload: Buffer.from(shots.apcBA) });
  const B13 = await call(app, 'upload bend 1310', { method: 'POST', url: '/v1/traces?name=b1310.sor', headers: octet(KEY), payload: Buffer.from(shots.bend1310) });
  const B15 = await call(app, 'upload bend 1550', { method: 'POST', url: '/v1/traces?name=b1550.sor', headers: octet(KEY), payload: Buffer.from(shots.bend1550) });
  const BRK = await call(app, 'upload break', { method: 'POST', url: '/v1/traces?name=brk.sor', headers: octet(KEY), payload: Buffer.from(shots.brk) });
  const LAT = await call(app, 'upload later', { method: 'POST', url: '/v1/traces?name=later.sor', headers: octet(KEY), payload: Buffer.from(shots.later) });
  const FIX = await call(app, 'upload fixture', { method: 'POST', url: '/v1/traces?name=fixture.sor', headers: octet(KEY), payload: Buffer.from(shots.fixture) });

  await call(app, 'compare bidirectional', { method: 'POST', url: '/v1/compare', headers: json(KEY), payload: { kind: 'bidirectional', a: id, b: BA.id } });
  await call(app, 'compare wavelengths', { method: 'POST', url: '/v1/compare', headers: json(KEY), payload: { kind: 'wavelengths', a: B15.id, b: B13.id } });
  await call(app, 'compare baseline', { method: 'POST', url: '/v1/compare', headers: json(KEY), payload: { kind: 'baseline', a: id, b: LAT.id } });
  await call(app, 'compare not same fiber', { method: 'POST', url: '/v1/compare', headers: json(KEY), payload: { kind: 'bidirectional', a: id, b: BRK.id } });
  await call(app, 'compare same id', { method: 'POST', url: '/v1/compare', headers: json(KEY), payload: { kind: 'baseline', a: id, b: id } });
  await call(app, 'compare missing', { method: 'POST', url: '/v1/compare', headers: json(KEY), payload: { kind: 'baseline', a: id, b: '0123456789abcdef' } });

  const fibers = [id, B15.id, BRK.id, LAT.id];
  await call(app, 'cable expected 7000', { method: 'POST', url: '/v1/cable', headers: json(KEY), payload: { trace_ids: fibers, expected_length_m: 7000 } });
  await call(app, 'list after cable', { method: 'GET', url: '/v1/traces', headers: H(KEY) });
  await call(app, 'cable kept lengths', { method: 'POST', url: '/v1/cable', headers: json(KEY), payload: { trace_ids: fibers } });
  await call(app, 'cable with a missing id', { method: 'POST', url: '/v1/cable', headers: json(KEY), payload: { trace_ids: [id, '0123456789abcdef', BRK.id], expected_length_m: 5000 } });
  await call(app, 'cable report pdf', { method: 'POST', url: '/v1/cable/report.pdf', headers: json(KEY), payload: { trace_ids: fibers, job: { title: 'Golden', company: 'Northline Fiber' } } });
  await call(app, 'cable report csv', { method: 'POST', url: '/v1/cable/report.csv', headers: json(KEY), payload: { trace_ids: fibers, expected_length_m: 7000, bom: true } });

  await call(app, 'report pdf', { method: 'GET', url: `/v1/traces/${id}/report.pdf?title=Golden&expected_length_m=7000`, headers: H(KEY) });
  await call(app, 'events csv', { method: 'GET', url: `/v1/traces/${id}/events.csv?units=ft`, headers: H(KEY) });
  await call(app, 'labeled sor', { method: 'GET', url: `/v1/traces/${id}/labeled.sor`, headers: H(KEY) });
  await call(app, 'report pdf break', { method: 'GET', url: `/v1/traces/${BRK.id}/report.pdf?expected_length_m=7000`, headers: H(KEY) });
  await call(app, 'events csv fixture', { method: 'GET', url: `/v1/traces/${FIX.id}/events.csv`, headers: H(KEY) });

  // ask
  await call(app, 'ask deterministic only', { method: 'POST', url: '/v1/ask', headers: json(KEY), payload: { trace_id: id, deterministic_only: true, expected_length_m: 7000 } });
  await call(app, 'ask deterministic only ft', { method: 'POST', url: '/v1/ask', headers: json(KEY), payload: { trace_id: BRK.id, deterministic_only: true, units: 'ft' } });
  await call(app, 'ask model', { method: 'POST', url: '/v1/ask', headers: json(KEY), payload: { trace_id: id, note: 'Customer down past the cabinet.' } });
  await call(app, 'ask model break', { method: 'POST', url: '/v1/ask', headers: json(KEY), payload: { trace_id: BRK.id, note: 'x', expected_length_m: 7000 } });
  await call(app, 'ask model, ask-only key, not its trace', { method: 'POST', url: '/v1/ask', headers: json(ASKER), payload: { trace_id: BRK.id, note: 'x' } });
  const amp = multipart({ note: 'Shot from the hut, 1 km launch.', expected_length_m: '7000', units: 'ft' }, { name: 'brk2.sor', data: shots.brk });
  await call(app, 'ask multipart', { method: 'POST', url: '/v1/ask', headers: { ...H(KEY), ...amp.headers }, payload: amp.body });
  await call(app, 'ask missing', { method: 'POST', url: '/v1/ask', headers: json(KEY), payload: { trace_id: '0123456789abcdef' } });
  await call(app, 'review unavailable', { method: 'POST', url: `/v1/traces/${id}/review`, headers: json(KEY), payload: {} });

  // another key's trace ids: 404 everywhere, never 403
  for (const [n, r] of [
    ['other get', { method: 'GET', url: `/v1/traces/${id}` }],
    ['other samples', { method: 'GET', url: `/v1/traces/${id}/samples` }],
    ['other plot', { method: 'GET', url: `/v1/traces/${id}/plot.png` }],
    ['other label', { method: 'POST', url: `/v1/traces/${id}/labels`, payload: { event_id: mid.id, role: 'fault' } }],
    ['other clear labels', { method: 'DELETE', url: `/v1/traces/${id}/labels` }],
    ['other event add', { method: 'POST', url: `/v1/traces/${id}/events`, payload: { x_m: 2000 } }],
    ['other event remove', { method: 'DELETE', url: `/v1/traces/${id}/events/man-2` }],
    ['other measure', { method: 'POST', url: `/v1/traces/${id}/measure`, payload: { tool: 'level', x_m: 2000 } }],
    ['other grade', { method: 'POST', url: `/v1/traces/${id}/grade`, payload: { expected_length_m: 100 } }],
    ['other quality', { method: 'GET', url: `/v1/traces/${id}/quality` }],
    ['other compare', { method: 'POST', url: '/v1/compare', payload: { kind: 'baseline', a: id, b: LAT.id } }],
    ['other cable', { method: 'POST', url: '/v1/cable', payload: { trace_ids: [id, LAT.id], expected_length_m: 100 } }],
    ['other report', { method: 'GET', url: `/v1/traces/${id}/report.pdf` }],
    ['other csv', { method: 'GET', url: `/v1/traces/${id}/events.csv` }],
    ['other sor', { method: 'GET', url: `/v1/traces/${id}/labeled.sor` }],
    ['other ask', { method: 'POST', url: '/v1/ask', payload: { trace_id: id, deterministic_only: true, expected_length_m: 100 } }],
    ['other ask model', { method: 'POST', url: '/v1/ask', payload: { trace_id: id, note: 'x' } }],
    ['other delete', { method: 'DELETE', url: `/v1/traces/${id}` }],
    ['other list', { method: 'GET', url: '/v1/traces' }],
  ] as Array<[string, Inj]>) {
    await call(app, n, { ...r, headers: r.payload !== undefined ? json(K2) : H(K2) });
  }
  // the owner's trace is unchanged by all of that
  await call(app, 'owner get after other', { method: 'GET', url: `/v1/traces/${id}`, headers: H(KEY) });

  // MCP (Streamable HTTP): every tool, as the owner and as the other key
  await app.listen({ port: 0, host: '127.0.0.1' });
  const url = new URL(`http://127.0.0.1:${(app.server.address() as AddressInfo).port}/mcp`);
  const mcp = async (key: string, name: string, args: Record<string, unknown>) => {
    tick();
    const c = new Client({ name: 'golden', version: '1.0.0' });
    await c.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: H(key) } }));
    try {
      const r = await c.callTool({ name, arguments: args });
      const content = ((r.content ?? []) as Array<{ type: string; text?: string; data?: string }>).map((x) => (x.type === 'text' ? { type: 'text', text: x.text } : { type: x.type, sha256: sha(x.data ?? ''), bytes: (x.data ?? '').length }));
      record.push(normValue({ name: `mcp ${name}`, as: key === KEY ? 'owner' : 'other', args: { ...args, ...(args.sor_base64 ? { sor_base64: sha(String(args.sor_base64)) } : {}) }, isError: !!r.isError, content }) as Record<string, unknown>);
    } finally {
      await c.close();
    }
  };
  {
    const c = new Client({ name: 'golden', version: '1.0.0' });
    await c.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: H(KEY) } }));
    record.push(normValue({ name: 'mcp tools/list', tools: (await c.listTools()).tools }) as Record<string, unknown>);
    await c.close();
  }
  await mcp(KEY, 'analyze_trace', { sor_base64: Buffer.from(shots.bend1550).toString('base64'), file_name: 'mcp.sor' });
  await mcp(KEY, 'analyze_trace', { sor_base64: Buffer.from(shots.apc).toString('base64'), file_name: 'apc.sor', launch_m: 400 });
  await mcp(KEY, 'find_fault', { trace_id: id });
  await mcp(KEY, 'find_fault', { trace_id: id, expected_length_m: 7000 });
  await mcp(KEY, 'find_fault', { trace_id: BRK.id, expected_length_m: 7000, units: 'ft' });
  await mcp(KEY, 'describe_event', { trace_id: id, event_id: mid.id });
  await mcp(KEY, 'describe_event', { trace_id: id, event_id: 'man-2', expected_length_m: 7000 });
  await mcp(KEY, 'grade_trace', { trace_id: id, expected_length_m: 7000 });
  await mcp(KEY, 'trace_quality', { trace_id: id });
  await mcp(KEY, 'measure_trace', { trace_id: id, tool: 'splice', x_m: mid.xM });
  await mcp(KEY, 'measure_trace', { trace_id: id, tool: 'level', x_m: 999999 });
  await mcp(KEY, 'compare_traces', { kind: 'bidirectional', a: id, b: BA.id });
  await mcp(KEY, 'cable_summary', { trace_ids: fibers, expected_length_m: 7000 });
  await mcp(KEY, 'trace_plot', { trace_id: id, view: 'overview' });
  await mcp(KEY, 'find_fault', { trace_id: '0123456789abcdef' });
  await mcp(K2, 'find_fault', { trace_id: id });
  await mcp(K2, 'describe_event', { trace_id: id, event_id: mid.id });
  await mcp(K2, 'trace_plot', { trace_id: id });
  await mcp(K2, 'compare_traces', { kind: 'baseline', a: id, b: LAT.id });

  // what is left: labels cleared, a trace deleted
  await call(app, 'labels clear all', { method: 'DELETE', url: `/v1/traces/${id}/labels`, headers: H(KEY) });
  await call(app, 'delete fixture', { method: 'DELETE', url: `/v1/traces/${FIX.id}`, headers: H(KEY) });
  await call(app, 'get deleted', { method: 'GET', url: `/v1/traces/${FIX.id}`, headers: H(KEY) });
  await call(app, 'delete again', { method: 'DELETE', url: `/v1/traces/${FIX.id}`, headers: H(KEY) });
  await call(app, 'label for restart', { method: 'POST', url: `/v1/traces/${BRK.id}/labels`, headers: json(KEY), payload: { event_id: events(BRK).find((e) => e.type === 'end')!.id, role: 'fault' } });
  await call(app, 'event for restart', { method: 'POST', url: `/v1/traces/${BRK.id}/events`, headers: json(KEY), payload: { x_m: 2000 } });
  await call(app, 'grade for restart', { method: 'POST', url: `/v1/traces/${BRK.id}/grade`, headers: json(KEY), payload: { expected_length_m: 4000 } });
  await call(app, 'list before restart', { method: 'GET', url: '/v1/traces', headers: H(KEY) });
  await call(app, 'status end', { method: 'GET', url: '/v1/status', headers: H(KEY) });
  record.push({ name: 'persisted before restart', files: normValue(persisted()) });
  await app.close();
  await deps.close?.();

  // a restart on the same PERSIST_DIR: rows from the metadata, traces re-analyzed on first use, labels and events kept
  const second = await makeApp({}, { persist: true });
  await call(second.app, 'restart list', { method: 'GET', url: '/v1/traces', headers: H(KEY) });
  await call(second.app, 'restart get break', { method: 'GET', url: `/v1/traces/${BRK.id}`, headers: H(KEY) });
  await call(second.app, 'restart grade kept length', { method: 'POST', url: `/v1/traces/${BRK.id}/grade`, headers: json(KEY), payload: {} });
  await call(second.app, 'restart other key', { method: 'GET', url: `/v1/traces/${BRK.id}`, headers: H(K2) });
  const re = multipart({ launch_m: '300' }, { name: 'brk.sor', data: shots.brk });
  await call(second.app, 'restart replace with other launch (carried)', { method: 'POST', url: '/v1/traces', headers: { ...H(KEY), ...re.headers }, payload: re.body });
  await call(second.app, 'restart ask (labels would be lost: 409 or carried)', { method: 'POST', url: '/v1/ask', headers: { ...H(KEY), ...multipart({ launch_m: '0' }, { name: 'brk.sor', data: shots.brk }).headers }, payload: multipart({ launch_m: '0' }, { name: 'brk.sor', data: shots.brk }).body });
  await call(second.app, 'restart list 2', { method: 'GET', url: '/v1/traces', headers: H(KEY) });
  // past the TTL everything is gone, from memory and from disk
  tick(61 * 60_000);
  await call(second.app, 'expired get', { method: 'GET', url: `/v1/traces/${BRK.id}`, headers: H(KEY) });
  await call(second.app, 'expired list', { method: 'GET', url: '/v1/traces', headers: H(KEY) });
  await call(second.app, 'expired upload (sweeps)', { method: 'POST', url: '/v1/traces?name=apc.sor', headers: octet(KEY), payload: Buffer.from(shots.apc) });
  record.push({ name: 'persisted after expiry', files: normValue(persisted()) });
  await second.app.close();
  await second.deps.close?.();
}

// ───────────────────────────── app B: the per-key cap, and the AI second opinion over the Anthropic mock ─────────────────────────────
{
  const { app, deps } = await makeApp(
    { AI_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'sk-ant-golden-0123456789abcdef', ANTHROPIC_BASE_URL: anthropic.url, ANTHROPIC_MODEL: 'mock-good', AGENT_ALLOW_NON_AWS: 'true', AGENT_RETRIES: '0', REVIEW_ENABLED: 'true', ANTHROPIC_REVIEW_MODEL: 'review-good' },
    { maxPerOwner: 2 },
  );
  const a = await call(app, 'cap upload 1', { method: 'POST', url: '/v1/traces?name=1.sor', headers: octet(KEY), payload: Buffer.from(shots.apc) });
  await call(app, 'cap upload 2', { method: 'POST', url: '/v1/traces?name=2.sor', headers: octet(KEY), payload: Buffer.from(shots.brk) });
  await call(app, 'cap upload other key', { method: 'POST', url: '/v1/traces?name=o.sor', headers: octet(K2), payload: Buffer.from(shots.apc) });
  await call(app, 'cap get 1 (refreshes it)', { method: 'GET', url: `/v1/traces/${a.id}`, headers: H(KEY) });
  const c = await call(app, 'cap upload 3', { method: 'POST', url: '/v1/traces?name=3.sor', headers: octet(KEY), payload: Buffer.from(shots.bend1550) });
  await call(app, 'cap list', { method: 'GET', url: '/v1/traces', headers: H(KEY) });
  await call(app, 'cap other list', { method: 'GET', url: '/v1/traces', headers: H(K2) });
  await call(app, 'review', { method: 'POST', url: `/v1/traces/${c.id}/review`, headers: json(KEY), payload: { expected_length_m: 7000 } });
  await call(app, 'review other key', { method: 'POST', url: `/v1/traces/${c.id}/review`, headers: json(K2), payload: {} });
  await call(app, 'ask anthropic', { method: 'POST', url: '/v1/ask', headers: json(KEY), payload: { trace_id: c.id, note: 'Bend somewhere?' } });
  await call(app, 'status cap', { method: 'GET', url: '/v1/status', headers: H(KEY) });
  await app.close();
  await deps.close?.();
}

// ───────────────────────────── the CLI (local context, AI off) ─────────────────────────────
{
  const dir = mkdtempSync(join(tmpdir(), 'bsx-goldens-cli-'));
  const file = join(dir, 'cli.sor');
  writeFileSync(file, shots.brk);
  const { main } = await import('../src/cli.js');
  const write = process.stdout.write.bind(process.stdout);
  for (const argv of [['analyze', file], ['analyze', file, '--json', '--units', 'ft'], ['ask', file, 'where is it', '--expected', '7000', '--json']]) {
    let text = '';
    process.stdout.write = ((s: string | Uint8Array) => {
      text += typeof s === 'string' ? s : Buffer.from(s).toString('utf8');
      return true;
    }) as typeof process.stdout.write;
    const saved = { ...process.env };
    Object.assign(process.env, { AI_PROVIDER: 'off', DEFAULT_UNITS: 'm', LOG_LEVEL: 'silent' });
    try {
      await main(argv);
    } finally {
      process.stdout.write = write;
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
    record.push(normValue({ name: `cli ${argv.filter((x) => x !== file).join(' ')}`, stdout: text.split(dir).join('<dir>') }) as Record<string, unknown>);
  }
  rmSync(dir, { recursive: true, force: true });
}

await bedrock.close();
await anthropic.close();
rmSync(persistDir, { recursive: true, force: true });

const result = {
  seam: repoMod ? 'TraceRepo' : 'TraceStore',
  responses: record,
  audit: audit.map((l) => normValue(JSON.parse(l))),
  store_calls: calls.filter((c, i) => !(c.startsWith('get(') && calls[i - 1] === c)),
};
// The seam itself differs between the two trees by design; everything below it must not.
const body = JSON.stringify({ ...result, seam: undefined }, null, 1);
writeFileSync(out, body);
process.stdout.write(`${out}: ${record.length} responses, ${audit.length} audit lines, ${calls.length} store calls, sha256 ${sha(body)} (seam ${result.seam})\n`);
process.exit(0);
