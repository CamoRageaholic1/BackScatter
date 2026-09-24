// (e) VETRO adapter, gated and mapping-driven. Everything here runs against a LOCAL FAKE HTTP server
// with a FAKE mapping. Neither the endpoints, the field names nor the auth header below are VETRO's:
// they are invented for the test double. The real mapping is written from the tenant API docs.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VetroProvider, VETRO_MAPPING_SKELETON, checkMapping, VetroMappingSchema, placeholdersIn, encodePathSegment, isSafeId } from '../src/plant/providers/vetro.js';
import { defaultRoutesDir } from '../src/plant/providers/file.js';
import { validateRoute } from '../src/plant/schema.js';
import { locate } from '../src/locate/locate.js';
import { expectedDisplayM } from '../src/locate/forward.js';
import type { PlantRoute } from '../src/contract.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
const TOKEN = 'fake-TOKEN-7f3a9c1e5b';
const example = (): PlantRoute => validateRoute(JSON.parse(readFileSync(join(defaultRoutesDir(), 'fictional-harrow-ridge-to-kettle-brook.route.json'), 'utf8')));
const EX = example();
const KIND_CODE: Record<string, string> = { hut: 'CO', pole: 'WP', handhole: 'HH', cabinet: 'CAB' };

// ---- the FAKE server (a test double; nothing here describes VETRO)
let server: Server;
let base = '';
let flaky = 0;
const seen: string[] = [];
function json(res: ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}
function handler(req: IncomingMessage, res: ServerResponse) {
  const u = new URL(req.url ?? '/', 'http://x');
  seen.push(`${req.method} ${u.pathname}${u.search}`);
  const p = u.pathname;
  if (p === '/fakeapi/v0/echo') return json(res, 500, { error: `bad request ${req.url} auth=${req.headers['x-fake-auth']}` });
  if (req.headers['x-fake-auth'] !== `FakeToken ${TOKEN}` && u.searchParams.get('api_key') !== TOKEN) return json(res, 401, { error: 'unauthorized' });
  if (p === '/fakeapi/v0/flaky') {
    flaky++;
    if (flaky <= 2) return json(res, 503, { error: 'busy' });
    return json(res, 200, { data: [{ fid: 'c-12', props: { cable_name: 'F12 96ct', from_site: 'Harrow Ridge hut', to_site: 'FDH-KB', len_m: 2857 } }] });
  }
  if (p === '/fakeapi/v0/slow') {
    setTimeout(() => json(res, 200, { data: [] }), 1500);
    return;
  }
  if (p === '/fakeapi/v0/huge') return json(res, 200, { data: [], pad: 'x'.repeat(300000) });
  if (p === '/fakeapi/v0/redirect') {
    res.writeHead(302, { location: 'http://elsewhere.invalid/steal' });
    return res.end();
  }
  if (p === '/fakeapi/v0/cables' && u.searchParams.get('q') === 'evil') {
    const evil = [{ fid: '../evil', props: { cable_name: 'Evil' } }, { fid: 'a/b', props: { cable_name: 'Slash' } }, { fid: 'ok-1', props: { cable_name: 'Fine' } }];
    return json(res, 200, { data: Number(u.searchParams.get('page') ?? 1) > 1 ? [] : evil });
  }
  if (p === '/fakeapi/v0/cables/c-66') {
    return json(res, 200, { result: { fid: 'c-66', key: '../admin', props: { cable_name: 'F66', from_site: 'X', to_site: 'Y', first_struct: 'HRG-HUT' }, shape: null } });
  }
  if (p === '/fakeapi/v0/cables') {
    const all = [
      { fid: 'c-12', props: { cable_name: 'F12 96ct loose tube, lashed', from_site: 'Harrow Ridge hut', to_site: 'FDH-KB (Kettle Brook Rd)', len_m: 2856.9 } },
      { fid: 'c-07', props: { cable_name: 'F7 48ct', from_site: 'Mill Pond hut', to_site: 'FDH-MP', len_m: 5000 } },
      { fid: 'c-03', props: { cable_name: 'F3 24ct', from_site: 'Cedar hut', to_site: 'FDH-CD', len_m: 1200 } },
    ].filter((c) => !u.searchParams.get('q') || JSON.stringify(c).toLowerCase().includes(String(u.searchParams.get('q')).toLowerCase()));
    const page = Number(u.searchParams.get('page') ?? 1);
    const per = Number(u.searchParams.get('per_page') ?? 100);
    return json(res, 200, { data: all.slice((page - 1) * per, page * per) });
  }
  if (p === '/fakeapi/v0/cables/c-12') {
    return json(res, 200, { result: { fid: 'c-12', key: 'K12', props: { cable_name: 'F12 96ct loose tube, lashed', fiber: 'G.652.D', strands: 96, from_site: 'Harrow Ridge hut', to_site: 'FDH-KB (Kettle Brook Rd)', first_struct: 'HRG-HUT' }, shape: { type: 'LineString', coordinates: [...EX.structures].reverse().map((s) => [s.lon, s.lat]) } } });
  }
  if (p === '/fakeapi/v0/structures' && u.searchParams.get('cable') === 'K12') {
    const items = EX.structures.map((s, i) => ({ sid: s.id, kind_code: KIND_CODE[s.kind], label: s.label ?? null, loc: { type: 'Point', coordinates: [s.lon, s.lat] }, riser: s.riserFt ?? 0, place: i === 0 ? null : s.spanType === 'aerial' ? 'A' : 'U', marks: { in: s.mark ?? null, out: s.markOut ?? null } }));
    const half = Math.ceil(items.length / 2);
    const cur = u.searchParams.get('cursor');
    return json(res, 200, cur === 'second-half' ? { items: items.slice(half), next: null } : { items: items.slice(0, half).reverse(), next: 'second-half' });
  }
  if (p === '/fakeapi/v0/slack' && u.searchParams.get('cable') === 'K12') {
    return json(res, 200, { items: EX.structures.filter((s) => s.slackFt).map((s) => ({ at_struct: s.id, length_m: (s.slackFt as number) * 0.3048 })) });
  }
  if (p === '/fakeapi/v0/closures' && u.searchParams.get('cable') === 'K12') {
    return json(res, 200, { items: EX.structures.filter((s) => s.splice).map((s) => ({ closure_id: s.splice!.id, pt: { type: 'Point', coordinates: [(s.lon as number) + 0.00005, s.lat] }, coil_total: 2 * (s.splice!.coilFtEachSide as number), new_reel: s.splice!.reelAfter, reel_start: s.splice!.markStart, reel_dir: s.splice!.markDir === -1 ? 'down' : 'up' })) });
  }
  return json(res, 404, { error: 'no such fake endpoint' });
}

/** FAKE mapping for the fake server above. Clearly labelled; refused unless allowFake. */
function fakeMapping(over: { list?: Record<string, unknown>; http?: Record<string, unknown> } = {}) {
  return {
    version: 1,
    fake: true,
    label: 'FAKE test double (not VETRO)',
    headers: { 'x-fake-auth': 'FakeToken {{token}}' },
    http: { timeoutMs: 1000, retries: 2, retryBaseMs: 1, maxPages: 10, maxResponseBytes: 1000000, minIntervalMs: 0, ...(over.http ?? {}) },
    operations: {
      listRoutes: {
        request: { path: 'fakeapi/v0/cables', query: { q: '{{query}}' } },
        pagination: { style: 'page', pageParam: 'page', sizeParam: 'per_page', pageSize: 2, firstPage: 1 },
        items: 'data',
        fields: { id: 'fid', name: 'props.cable_name', cableName: 'props.cable_name', aEnd: 'props.from_site', bEnd: 'props.to_site', lengthFt: { path: 'props.len_m', units: 'm' } },
        ...(over.list ?? {}),
      },
      getRoute: {
        cable: {
          request: { path: 'fakeapi/v0/cables/{{id}}' },
          root: 'result',
          vars: { key: 'key' },
          fields: { name: 'props.cable_name', fiberType: 'props.fiber', count: 'props.strands', aEndName: 'props.from_site', bEndName: 'props.to_site', aEndStructureId: 'props.first_struct', geometry: 'shape' },
        },
        structures: {
          request: { path: 'fakeapi/v0/structures', query: { cable: '{{vars.key}}' } },
          pagination: { style: 'cursor', cursorParam: 'cursor', nextCursor: 'next' },
          items: 'items',
          fields: { id: 'sid', kind: 'kind_code', label: 'label', geometry: 'loc', riserFt: 'riser', spanType: 'place', mark: 'marks.in', markOut: 'marks.out' },
          kindMap: { WP: 'pole', HH: 'handhole', CO: 'hut', CAB: 'cabinet' },
          spanTypeMap: { A: 'aerial', U: 'ug' },
        },
        slack: {
          request: { path: 'fakeapi/v0/slack', query: { cable: '{{vars.key}}' } },
          items: 'items',
          fields: { structureRef: 'at_struct', lengthFt: { path: 'length_m', units: 'm' } },
          attach: { by: 'structureRef' },
        },
        splices: {
          request: { path: 'fakeapi/v0/closures', query: { cable: '{{vars.key}}' } },
          items: 'items',
          fields: { id: 'closure_id', geometry: 'pt', coilFtTotal: 'coil_total', reelAfter: 'new_reel', markStart: 'reel_start', markDir: { path: 'reel_dir', map: { down: -1, up: 1 } } },
          attach: { by: 'nearest', maxDistanceFt: 50 },
        },
        order: 'geometry',
        defaults: { helixFactorPct: 1.4, sagPct: 0.2, groupIndex: { '1310': 1.4676, '1550': 1.4682, '1625': 1.4686 }, ifcFt: 120, entranceCoilFt: 50, markTolPct: 1 },
      },
    },
  };
}

const logs: string[] = [];
function provider(mapping: unknown, env: Record<string, string> = {}) {
  return new VetroProvider({ env: { VETRO_BASE_URL: base, VETRO_TOKEN: TOKEN, ...env }, mapping, allowFake: true, log: (_l, m) => logs.push(m) });
}

before(async () => {
  server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const a = server.address();
  base = `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}/`;
});
after(() => new Promise<void>((r) => server.close(() => r())));

test('vetro: ready=false with an honest status until base URL, token and a valid mapping are all present', async () => {
  const none = new VetroProvider({ env: {} });
  assert.equal(none.ready, false);
  for (const want of ['VETRO_BASE_URL', 'VETRO_TOKEN', 'VETRO_MAPPING', 'docs/vetro-adapter.md', 'VETRO v3 Integrations API', 'no endpoints of its own']) assert.ok(none.status.includes(want), `${want} in: ${none.status}`);
  await assert.rejects(none.listRoutes(), /VETRO unavailable/);
  await assert.rejects(none.getRoute('vetro:x'), /VETRO unavailable/);

  const skel = new VetroProvider({ env: { VETRO_BASE_URL: 'https://tenant.example', VETRO_TOKEN: TOKEN }, mapping: VETRO_MAPPING_SKELETON });
  assert.equal(skel.ready, false);
  assert.match(skel.status, /still has "<from tenant docs>" values/);
  assert.ok(placeholdersIn(VETRO_MAPPING_SKELETON).length > 40, 'the skeleton ships with every value to be filled from the tenant docs');

  const fakeRefused = new VetroProvider({ env: { VETRO_BASE_URL: base, VETRO_TOKEN: TOKEN }, mapping: fakeMapping() });
  assert.equal(fakeRefused.ready, false);
  assert.match(fakeRefused.status, /marked fake/);

  const http = new VetroProvider({ env: { VETRO_BASE_URL: 'http://tenant.example', VETRO_TOKEN: TOKEN }, mapping: fakeMapping(), allowFake: true });
  assert.equal(http.ready, false);
  assert.match(http.status, /must be https/);

  const dir = mkdtempSync(join(tmpdir(), 'bsx-vetro-'));
  writeFileSync(join(dir, 'm.json'), '{ nope');
  const badJson = new VetroProvider({ env: { VETRO_BASE_URL: 'https://tenant.example', VETRO_TOKEN: TOKEN, VETRO_MAPPING: join(dir, 'm.json') } });
  assert.match(badJson.status, /not valid JSON/);
  writeFileSync(join(dir, 'token'), `${TOKEN}\n`);
  writeFileSync(join(dir, 'fake.json'), JSON.stringify(fakeMapping()));
  const fromFiles = new VetroProvider({ env: { VETRO_BASE_URL: base, VETRO_TOKEN_FILE: join(dir, 'token'), VETRO_MAPPING: join(dir, 'fake.json') }, allowFake: true });
  assert.equal(fromFiles.ready, true, fromFiles.status);

  for (const p of [none, skel, fakeRefused, http, badJson, fromFiles]) assert.ok(!p.status.includes(TOKEN), 'status never shows the token');
});

test('vetro: the mapping is checked (token only in headers or query, relative paths, known placeholders)', () => {
  const m = fakeMapping();
  (m.operations.getRoute.cable.request as any).path = 'fakeapi/{{token}}/cables/{{id}}';
  (m.operations.listRoutes.request as any).path = 'https://elsewhere.invalid/cables';
  (m.operations.getRoute.structures.request as any).query.cable = '{{vars.key}}{{secret}}';
  const errs = checkMapping(VetroMappingSchema.parse(m));
  assert.ok(errs.some((e) => /\{\{token\}\} may only be used in headers or query/.test(e)));
  assert.ok(errs.some((e) => /must be relative to VETRO_BASE_URL/.test(e)));
  assert.ok(errs.some((e) => /unknown placeholder \{\{secret\}\}/.test(e)));
  const p = new VetroProvider({ env: { VETRO_BASE_URL: base, VETRO_TOKEN: TOKEN }, mapping: m, allowFake: true });
  assert.equal(p.ready, false);
});

test('vetro: with the fake mapping, list / find / get map the responses into validated routes', async () => {
  const p = provider(fakeMapping());
  assert.equal(p.ready, true, p.status);
  assert.match(p.status, /FAKE mapping, tests only/);
  seen.length = 0;
  const list = await p.listRoutes();
  assert.deepEqual(list.map((r) => r.id), ['vetro:c-12', 'vetro:c-07', 'vetro:c-03']);
  assert.ok(seen.filter((s) => s.startsWith('GET /fakeapi/v0/cables?')).length === 2, 'two pages');
  assert.ok(Math.abs(list[0].lengthFt - 9373) < 1, String(list[0].lengthFt));
  const found = await p.findRoutes({ cableId: 'F12', locationA: 'Harrow Ridge hut', locationB: 'FDH-KB' });
  assert.equal(found[0].id, 'vetro:c-12');
  assert.ok((found[0].matchScore as number) > 0.6);

  const r = await p.getRoute('vetro:c-12');
  assert.equal(r.provider, 'vetro');
  assert.equal(r.id, 'vetro:c-12');
  assert.deepEqual(r.structures.map((s) => s.id), EX.structures.map((s) => s.id), 'line digitized B to A, structures in two cursor pages, still A to B');
  r.structures.forEach((s, i) => {
    const e = EX.structures[i];
    assert.ok(Math.abs(s.spanFt - e.spanFt) < 1.5, `${s.id} span ${s.spanFt} vs ${e.spanFt}`);
    assert.ok(Math.abs((s.slackFt ?? 0) - (e.slackFt ?? 0)) < 1e-6, `${s.id} slack attached by reference`);
    assert.equal(s.splice?.id, e.splice?.id, `${s.id} closure attached to the nearest structure`);
    assert.equal(s.kind, e.kind);
  });
  const sp = r.structures.find((s) => s.splice)!;
  assert.equal(sp.splice!.markDir, -1);
  assert.equal(sp.splice!.coilFtTotal, 120, 'the fake closure reports its total coil');
  assert.equal(r.cable.helixFactorPct, 1.4, 'from the mapping defaults (the cable data sheet)');
  const shot = { iorUsed: 1.4682, lambdaNm: 1550, launchM: 1000 };
  const d = expectedDisplayM(EX, { groundFt: 7000 }, shot);
  const a = locate({ route: EX, displayM: d, ...shot });
  const b = locate({ route: r, displayM: d, ...shot });
  assert.equal(b.where.spanFrom, a.where.spanFrom);
  assert.ok(Math.abs(a.groundFt - b.groundFt) < 2);
  await assert.rejects(p.getRoute('vetro:c-99'), /HTTP 404/);
});

test('vetro: bounded retries with jitter on 503, then success; gives up after the limit', async () => {
  flaky = 0;
  logs.length = 0;
  const ok = provider(fakeMapping({ list: { request: { path: 'fakeapi/v0/flaky' }, pagination: { style: 'none' } } }));
  const list = await ok.listRoutes();
  assert.equal(list.length, 1);
  assert.equal(flaky, 3, 'two 503s and a 200');
  assert.equal(logs.filter((l) => /retry \d of 2/.test(l)).length, 2);
  flaky = 0;
  const gives = provider(fakeMapping({ list: { request: { path: 'fakeapi/v0/flaky' }, pagination: { style: 'none' } }, http: { retries: 1 } }));
  await assert.rejects(gives.listRoutes(), /HTTP 503.*after 2 attempts/);
});

test('vetro: timeouts, response size limit, redirects refused', async () => {
  const slow = provider(fakeMapping({ list: { request: { path: 'fakeapi/v0/slow' }, pagination: { style: 'none' } }, http: { timeoutMs: 200, retries: 0 } }));
  await assert.rejects(slow.listRoutes(), /timed out after 200 ms/);
  const huge = provider(fakeMapping({ list: { request: { path: 'fakeapi/v0/huge' }, pagination: { style: 'none' } }, http: { maxResponseBytes: 100000 } }));
  await assert.rejects(huge.listRoutes(), /over the 100000 byte limit/);
  const redir = provider(fakeMapping({ list: { request: { path: 'fakeapi/v0/redirect' }, pagination: { style: 'none' } } }));
  await assert.rejects(redir.listRoutes(), /redirect not followed/);
  const pages = provider(fakeMapping({ http: { maxPages: 1 } }));
  await assert.rejects(pages.listRoutes(), /more than 1 pages/);
});

test('vetro: the token never appears in errors or logs, even when the server echoes it back', async () => {
  logs.length = 0;
  const errors: string[] = [];
  const echoHeader = provider(fakeMapping({ list: { request: { path: 'fakeapi/v0/echo' }, pagination: { style: 'none' } }, http: { retries: 1 } }));
  const echoQuery = provider(fakeMapping({ list: { request: { path: 'fakeapi/v0/echo', query: { api_key: '{{token}}' } }, pagination: { style: 'none' } }, http: { retries: 1 } }));
  const wrongToken = new VetroProvider({ env: { VETRO_BASE_URL: base, VETRO_TOKEN: 'not-the-right-token-x' }, mapping: fakeMapping(), allowFake: true, log: (_l, m) => logs.push(m) });
  for (const p of [echoHeader, echoQuery, wrongToken]) {
    try {
      await p.listRoutes();
      assert.fail('should fail');
    } catch (e) {
      errors.push((e as Error).message);
    }
  }
  assert.match(errors[0], /HTTP 500/);
  assert.match(errors[0], /\*\*\*/, 'the echoed token was redacted');
  assert.match(errors[2], /HTTP 401/);
  for (const s of [...errors, ...logs]) {
    assert.ok(!s.includes(TOKEN), `token leaked: ${s}`);
  }
  assert.ok(logs.length >= 2, 'the retries were logged (without the token)');
});

test('vetro: route ids and path values are restricted and strictly encoded', async () => {
  const p = provider(fakeMapping());
  assert.equal(p.ready, true);
  for (const bad of ['vetro:..', 'vetro:.', '..', 'vetro:a/b', 'vetro:a%2Fb', 'vetro:', 'vetro:c 12', 'vetro:../x', 'vetro:c-12?x=1', 'vetro:c-12#f', `vetro:${'x'.repeat(201)}`]) {
    seen.length = 0;
    await assert.rejects(p.getRoute(bad), /invalid route id/, bad);
    assert.equal(seen.length, 0, `no request for ${bad}`);
  }
  // a legal id with a colon is percent-encoded into one path segment
  seen.length = 0;
  await assert.rejects(p.getRoute('vetro:ns:c-12'), /HTTP 404/);
  assert.equal(seen[0], 'GET /fakeapi/v0/cables/ns%3Ac-12');
  // a value from a tenant response is checked before it goes into a path
  const m = fakeMapping();
  (m.operations.getRoute.structures.request as any) = { path: 'fakeapi/v0/structures/{{vars.key}}' };
  seen.length = 0;
  await assert.rejects(provider(m).getRoute('vetro:c-66'), /unsafe value for \{\{vars\.key\}\} in a request path/);
  assert.ok(!seen.some((x) => /admin/.test(x)), seen.join(' | '));
  // list items whose ids could not be requested safely are not listed
  const listed = await p.listRoutes('evil');
  assert.deepEqual(listed.map((r) => r.id), ['vetro:ok-1']);
  // a literal dot segment or encoded slash in the mapping's own path is refused too
  const dots = fakeMapping({ list: { request: { path: 'fakeapi/v0/../v0/cables' }, pagination: { style: 'none' } } });
  await assert.rejects(provider(dots).listRoutes(), /dot segment or an encoded slash/);
  assert.equal(encodePathSegment("a:b(c)!*'"), 'a%3Ab%28c%29%21%2A%27');
  assert.ok(isSafeId('c-12.v2:ns_1') && !isSafeId('..') && !isSafeId('a b') && !isSafeId('a%2F'));
});
