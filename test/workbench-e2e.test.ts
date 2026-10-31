// The OTDR workbench through REST with the real modules: labels, hand-added events, cursors, pass/fail,
// shot quality, comparisons, cable batch and exports. Simulated plant only (src/multi/sim.ts).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';
import { buildApp } from '../src/http/app.js';
import { simShot } from '../src/multi/sim.js';
import { parseSor } from '../src/sor/parse.js';
import { defaultDeps } from '../src/tools/deps.js';

const KEY = 'workbench-key-0123456789abcdef';
const RO = 'readonly-key-0123456789abcdef';
const auth = { authorization: `Bearer ${KEY}` };

// 1 km launch; an APC connector at 3,000 m that reads non-reflective with 0.45 dB (a bad splice by the
// 0.3 dB limit, a good connector by the 0.75 dB limit); a small splice at 5,000 m; far end at 8,000 m.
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

async function app() {
  const config = loadConfig({ AUTH_MODE: 'apikey', API_KEYS: `${KEY},${RO}:read`, LOG_LEVEL: 'silent', RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000' });
  return buildApp({ config, deps: defaultDeps(config), logger: false });
}
type App = Awaited<ReturnType<typeof app>>;
async function upload(a: App, bytes: Uint8Array): Promise<{ id: string; trace: { events: Array<{ id: string; xM: number; type: string; lossDb: number | null; reflDb: number | null; role?: string; source: string }> } }> {
  const r = await a.inject({ method: 'POST', url: '/v1/traces', headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from(bytes) });
  assert.equal(r.statusCode, 201, r.body);
  return r.json();
}
const post = (a: App, url: string, payload: unknown, headers: Record<string, string> = auth) => a.inject({ method: 'POST', url, headers, payload: payload as object });
const near = <T extends { xM: number }>(evs: T[], x: number, tol = 30) => evs.find((e) => Math.abs(e.xM - x) <= tol);

describe('workbench: labels', () => {
  it('an APC connector read as a bad splice passes once a person labels it a connector; clearing restores the engine reading', async () => {
    const a = await app();
    try {
      const up = await upload(a, simShot(apcLink, { lambda: 1550, seed: 3 }).bytes);
      const apc = near(up.trace.events, 3000)!;
      assert.ok(apc, 'the connector is in the event table');
      assert.equal(apc.reflDb, null, 'it reads non-reflective');
      const before = (await post(a, `/v1/traces/${up.id}/grade`, {})).json();
      const chk = (g: any) => g.grade.events.find((e: any) => e.eventId === apc.id);
      assert.equal(chk(before).gradedAs, 'splice');
      assert.equal(chk(before).checks.find((c: any) => /loss/i.test(c.name)).pass, false, 'fails the 0.3 dB splice limit');

      const l = await post(a, `/v1/traces/${up.id}/labels`, { event_id: apc.id, role: 'patch' });
      assert.equal(l.statusCode, 200, l.body);
      assert.equal(l.json().trace.events.find((e: any) => e.id === apc.id).role, 'patch');
      assert.deepEqual(l.json().labels.map((x: any) => [x.eventId, x.role]), [[apc.id, 'patch']]);
      const after = (await post(a, `/v1/traces/${up.id}/grade`, {})).json();
      assert.equal(chk(after).gradedAs, 'connector');
      assert.equal(chk(after).checks.find((c: any) => /loss/i.test(c.name)).pass, true, 'passes the 0.75 dB connector limit');

      // the label is part of the stored trace
      const got = (await a.inject({ method: 'GET', url: `/v1/traces/${up.id}`, headers: auth })).json();
      assert.equal(got.trace.events.find((e: any) => e.id === apc.id).role, 'patch');

      const cleared = await a.inject({ method: 'DELETE', url: `/v1/traces/${up.id}/labels`, headers: auth });
      assert.equal(cleared.statusCode, 200);
      assert.equal(cleared.json().trace.events.find((e: any) => e.id === apc.id).role, undefined);
      assert.equal(chk((await post(a, `/v1/traces/${up.id}/grade`, {})).json()).gradedAs, 'splice');
    } finally {
      await a.close();
    }
  });

  it('one launch end at a time; invalid labels are refused with the reason; a read-only key cannot label', async () => {
    const a = await app();
    try {
      const up = await upload(a, simShot(apcLink, { lambda: 1550, seed: 3 }).bytes);
      const launch = near(up.trace.events, 1000)!;
      const apc = near(up.trace.events, 3000)!;
      await post(a, `/v1/traces/${up.id}/labels`, { event_id: launch.id, role: 'launch' });
      const moved = (await post(a, `/v1/traces/${up.id}/labels`, { event_id: apc.id, role: 'launch' })).json();
      assert.deepEqual(moved.labels.map((x: any) => [x.eventId, x.role]), [[apc.id, 'launch']], 'setting a second launch moves it');
      const bad = await post(a, `/v1/traces/${up.id}/labels`, { event_id: launch.id, role: 'fault' });
      assert.equal(bad.statusCode, 400);
      assert.equal(bad.json().error.code, 'invalid_label');
      assert.match(bad.json().error.message, /past the end of the launch cable/);
      assert.equal((await post(a, `/v1/traces/${up.id}/labels`, { event_id: 'sor-99', role: 'patch' })).statusCode, 400);
      assert.equal((await post(a, `/v1/traces/${up.id}/labels`, { event_id: apc.id, role: 'banana' })).statusCode, 400);
      const ro = await post(a, `/v1/traces/${up.id}/labels`, { event_id: apc.id, role: 'patch' }, { authorization: `Bearer ${RO}` });
      assert.equal(ro.statusCode, 403, 'labels change the answer: locate scope');
    } finally {
      await a.close();
    }
  });
});

describe('workbench: hand-added events and cursors', () => {
  it('adds an event at a cursor with its measured loss, labels it, removes it; file events cannot be removed', async () => {
    const a = await app();
    try {
      const shot = simShot(apcLink, { lambda: 1550, seed: 5 });
      const up = await upload(a, shot.bytes);
      const r = await post(a, `/v1/traces/${up.id}/events`, { x_m: 5000 });
      assert.equal(r.statusCode, 201, r.body);
      const ev = r.json().event;
      assert.equal(ev.id, 'man-1');
      assert.equal(ev.source, 'manual');
      assert.ok(Math.abs(ev.xM - 5000) < 30);
      assert.ok(ev.lossDb !== null && Math.abs(ev.lossDb - 0.08) < 0.05, `measured ${ev.lossDb} dB for a 0.08 dB splice`);
      assert.ok(r.json().trace.events.some((e: any) => e.id === 'man-1'));
      const l = await post(a, `/v1/traces/${up.id}/labels`, { event_id: 'man-1', role: 'splice' });
      assert.equal(l.statusCode, 200, l.body);
      const second = (await post(a, `/v1/traces/${up.id}/events`, { x_m: 6500 })).json();
      assert.equal(second.event.id, 'man-2');
      const del = await a.inject({ method: 'DELETE', url: `/v1/traces/${up.id}/events/man-1`, headers: auth });
      assert.equal(del.statusCode, 200, del.body);
      assert.ok(!del.json().trace.events.some((e: any) => e.id === 'man-1'));
      assert.deepEqual(del.json().labels, [], 'its label went with it');
      assert.equal((await a.inject({ method: 'DELETE', url: `/v1/traces/${up.id}/events/sor-2`, headers: auth })).statusCode, 400);
      assert.equal((await post(a, `/v1/traces/${up.id}/events`, { x_m: 999999 })).statusCode, 400);
    } finally {
      await a.close();
    }
  });

  it('cursor tools: section dB/km, 5-point splice loss, two-point loss; measuring needs only the read scope', async () => {
    const a = await app();
    try {
      const up = await upload(a, simShot(apcLink, { lambda: 1550, seed: 5 }).bytes);
      const s = (await post(a, `/v1/traces/${up.id}/measure`, { tool: 'section', a_m: 1200, b_m: 2800 })).json();
      assert.ok(Math.abs(s.attenuationDbPerKm - 0.19) < 0.02, `${s.attenuationDbPerKm} dB/km at 1550`);
      assert.ok(Array.isArray(s.steps) && s.steps.length > 0, 'worked steps');
      const sp = (await post(a, `/v1/traces/${up.id}/measure`, { tool: 'splice', x_m: 3000 })).json();
      assert.ok(Math.abs(sp.lossDb - 0.45) < 0.06, `${sp.lossDb} dB`);
      const tp = (await post(a, `/v1/traces/${up.id}/measure`, { tool: 'two_point', a_m: 1500, b_m: 2500 })).json();
      assert.ok(Math.abs(tp.distanceM - 1000) < 1 && tp.lossDb > 0.15 && tp.lossDb < 0.25, `${tp.lossDb} dB over ${tp.distanceM} m`);
      // measuring needs only the read scope; the trace still belongs to the key that uploaded it
      const ro = await post(a, `/v1/traces/${up.id}/measure`, { tool: 'two_point', a_m: 1500, b_m: 2500 }, { authorization: `Bearer ${RO}` });
      assert.equal(ro.statusCode, 404, 'not 403: the scope allows it, ownership does not');
      assert.equal((await post(a, `/v1/traces/${up.id}/measure`, { tool: 'section', a_m: 1200 })).statusCode, 400);
    } finally {
      await a.close();
    }
  });
});

describe('workbench: several traces, quality and exports', () => {
  it('two wavelengths find the bend; the cable batch rows every fiber; quality lists findings; profiles are listed', async () => {
    const a = await app();
    try {
      const s = await upload(a, simShot(bendLink, { lambda: 1310, seed: 7 }).bytes);
      const l = await upload(a, simShot(bendLink, { lambda: 1550, seed: 7 }).bytes);
      const c = await post(a, '/v1/compare', { kind: 'wavelengths', a: l.id, b: s.id });
      assert.equal(c.statusCode, 200, c.body);
      assert.equal(c.json().short, s.id, 'ordered by wavelength');
      const bend = (c.json().result.events as any[]).find((e) => Math.abs(e.xM - 5300) < 40);
      assert.equal(bend?.verdict, 'macrobend');
      assert.equal((await post(a, '/v1/compare', { kind: 'wavelengths', a: s.id, b: s.id })).statusCode, 400);

      const k = await post(a, '/v1/cable', { trace_ids: [s.id, l.id] });
      assert.equal(k.statusCode, 200, k.body);
      assert.equal(k.json().summary.rows.length, 2);
      assert.ok(Object.keys(k.json().grades).length === 2);

      const q = await a.inject({ method: 'GET', url: `/v1/traces/${s.id}/quality?other_wavelengths_nm=1550`, headers: auth });
      assert.equal(q.statusCode, 200);
      assert.ok(Array.isArray(q.json().findings));
      const p = (await a.inject({ method: 'GET', url: '/v1/profiles', headers: auth })).json();
      assert.ok(p.profiles.some((x: any) => x.id === p.default));
    } finally {
      await a.close();
    }
  });

  it('exports: fiber PDF, events CSV, and a .sor that carries the labeled and hand-added events', async () => {
    const a = await app();
    try {
      const up = await upload(a, simShot(apcLink, { lambda: 1550, seed: 3 }).bytes);
      const apc = near(up.trace.events, 3000)!;
      await post(a, `/v1/traces/${up.id}/labels`, { event_id: apc.id, role: 'patch' });
      await post(a, `/v1/traces/${up.id}/events`, { x_m: 5000 });
      const pdf = await a.inject({ method: 'GET', url: `/v1/traces/${up.id}/report.pdf?tech=A.%20Tech`, headers: auth });
      assert.equal(pdf.statusCode, 200);
      assert.equal(pdf.headers['content-type'], 'application/pdf');
      assert.match(String(pdf.headers['content-disposition']), /^attachment; filename="[A-Za-z0-9._-]+\.pdf"$/);
      assert.equal(pdf.rawPayload.subarray(0, 5).toString(), '%PDF-');
      const csv = await a.inject({ method: 'GET', url: `/v1/traces/${up.id}/events.csv`, headers: auth });
      assert.equal(csv.statusCode, 200);
      assert.match(csv.body.split('\n')[0], /id/i);
      assert.ok(csv.body.includes('man-1'));
      const sor = await a.inject({ method: 'GET', url: `/v1/traces/${up.id}/labeled.sor`, headers: auth });
      assert.equal(sor.statusCode, 200);
      const back = parseSor(new Uint8Array(sor.rawPayload));
      assert.ok(back.events.some((e) => e.origin === 'added' && Math.abs(e.distanceM - 5000) < 30), 'the hand-added event is marked added');
      assert.ok(back.events.some((e) => Math.abs(e.distanceM - apc.xM) < 1 && /patch|connector/i.test(e.comment)), 'the label is in the event comment');
      const cab = await post(a, '/v1/cable/report.pdf', { trace_ids: [up.id, (await upload(a, simShot(apcLink, { lambda: 1310, seed: 3 }).bytes)).id] });
      assert.equal(cab.statusCode, 200, cab.body.slice(0, 200));
      assert.equal(cab.rawPayload.subarray(0, 5).toString(), '%PDF-');
    } finally {
      await a.close();
    }
  });
});

describe('workbench: review fixes', () => {
  it('clearing labels keeps the hand-added events; a batch measurement answers every tool in order', async () => {
    const a = await app();
    try {
      const up = await upload(a, simShot(apcLink, { lambda: 1550, seed: 5 }).bytes);
      await post(a, `/v1/traces/${up.id}/events`, { x_m: 5000 });
      await post(a, `/v1/traces/${up.id}/labels`, { event_id: 'man-1', role: 'splice' });
      const cleared = (await a.inject({ method: 'DELETE', url: `/v1/traces/${up.id}/labels`, headers: auth })).json();
      assert.ok(cleared.trace.events.some((e: any) => e.id === 'man-1' && !e.role), 'the hand-added event stays, unlabeled');
      const b = await post(a, `/v1/traces/${up.id}/measure`, { tools: [{ tool: 'section', a_m: 1200, b_m: 2800 }, { tool: 'splice', x_m: 3000 }, { tool: 'section', a_m: 1200 }] });
      assert.equal(b.statusCode, 200, b.body);
      const r = b.json().results;
      assert.equal(r.length, 3);
      assert.ok(Math.abs(r[0].attenuationDbPerKm - 0.19) < 0.02);
      assert.ok(Math.abs(r[1].lossDb - 0.45) < 0.06);
      assert.equal(r[2].error.code, 'invalid_request', 'a bad one is an error entry, not a failed call');
    } finally {
      await a.close();
    }
  });

  it('locate fields are refused; another key\'s traces are not found; a bad cable profile is a 400; a fiber that ends short fails', async () => {
    const config = loadConfig({ AUTH_MODE: 'apikey', API_KEYS: `${KEY},${RO}:read`, LOG_LEVEL: 'silent', RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000' });
    const a = await buildApp({ config, deps: defaultDeps(config), logger: false });
    try {
      const x = await upload(a, simShot(apcLink, { lambda: 1550, seed: 3 }).bytes);
      const y = await upload(a, simShot(apcLink, { lambda: 1550, seed: 4 }).bytes);
      const ro = { authorization: `Bearer ${RO}` };
      assert.equal((await post(a, '/v1/compare', { kind: 'baseline', a: x.id, b: y.id }, ro)).statusCode, 404, 'another key\'s traces are not found');
      assert.equal((await post(a, '/v1/compare', { kind: 'baseline', a: x.id, b: y.id })).statusCode, 200);
      const c = await post(a, '/v1/compare', { kind: 'baseline', a: x.id, b: y.id, locate: true });
      assert.equal(c.statusCode, 400, 'no placing on a route any more: unknown field');
      assert.equal((await a.inject({ method: 'GET', url: `/v1/traces/${x.id}/report.pdf`, headers: auth })).statusCode, 200);
      assert.equal((await post(a, '/v1/cable', { trace_ids: [x.id, y.id], locate: true })).statusCode, 400);
      assert.equal((await post(a, '/v1/cable', { trace_ids: [x.id, y.id], profile: 'no-such-profile' })).json().error.code, 'invalid_profile');

      const broken = { elements: [...apcLink.elements.slice(0, 3), { t: 'fiber', len: 1000 }, { t: 'break', refl: null }] };
      const ids = [x.id, y.id, (await upload(a, simShot(apcLink, { lambda: 1550, seed: 6 }).bytes)).id, (await upload(a, simShot(broken, { lambda: 1550, seed: 7 }).bytes)).id];
      const k = (await post(a, '/v1/cable', { trace_ids: ids })).json();
      const shortRow = k.summary.rows.find((r: any) => r.status === 'short');
      assert.ok(shortRow, 'the broken fiber is short of the others');
      assert.equal(k.grades[shortRow.traceId].pass, false);
      assert.match(k.grades[shortRow.traceId].reasons[0], /short/);
      // The reason names its basis: past the launch cable with the OTDR's reading labeled, or one plain number with no launch cable.
      const why: string = k.grades[shortRow.traceId].reasons[0];
      if (shortRow.startM > 0.5) assert.match(why, /^Ends at .+ past the end of the launch cable \(the OTDR reads .+\), short of the other fibers/);
      else assert.ok(/^Ends at /.test(why) && !/OTDR reads|launch cable/.test(why), why);
      assert.equal(k.locate, undefined, 'no placement on a route');
    } finally {
      await a.close();
    }
  });
});
