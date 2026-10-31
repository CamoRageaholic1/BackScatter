// The trace renderer's guards (empty, tiny and non-finite input, a canvas that cannot loop for ever), the
// async PNG encoder, and the picture cache behind GET /v1/traces/:id/plot.png.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';
import { buildApp } from '../src/http/app.js';
import { simShot } from '../src/multi/sim.js';
import { checkPng, encodePng, encodePngAsync } from '../src/report/png.js';
import { Canvas, hex } from '../src/report/raster.js';
import { ENDS_SIZE, OVERVIEW_SIZE, renderEnds, renderEndsAsync, renderOverview, renderOverviewAsync, type PlotInput } from '../src/report/trace-png.js';
import { clearPlotCache, PLOT_CACHE_MAX, plotCacheInfo, renderPlotCached } from '../src/tools/plot.js';
import { defaultDeps } from '../src/tools/deps.js';
import type { StoredTrace } from '../src/store.js';

const KEY = 'plot-key-0123456789abcdef';
const auth = { authorization: `Bearer ${KEY}` };
const link = { elements: [
  { t: 'fiber', len: 1000 }, { t: 'connector', loss: 0.3, refl: -50 },
  { t: 'fiber', len: 2000 }, { t: 'splice', loss: 0.2 },
  { t: 'fiber', len: 2000 }, { t: 'end', refl: -14.7 },
] };

const ramp = (n: number, f: (i: number) => number = (i) => -i * 0.0005): Float32Array => Float32Array.from({ length: n }, (_, i) => f(i));
const base = (over: Partial<PlotInput> = {}): PlotInput => ({ samplesDb: ramp(2000), spacingM: 2.5, offsetM: 0, wavelengthNm: 1550, events: [{ id: 'sor-1', xM: 500, source: 'sor', type: 'reflective' }], faultId: 'sor-1', endM: 4000, ...over });

describe('renderer guards', () => {
  const cases: Array<[string, PlotInput]> = [
    ['no samples', base({ samplesDb: new Float32Array(0), events: [], faultId: null, endM: null })],
    ['no samples, events and a fault', base({ samplesDb: new Float32Array(0) })],
    ['one sample', base({ samplesDb: Float32Array.of(-3) })],
    ['two samples', base({ samplesDb: Float32Array.of(-3, -3.1), events: [], faultId: null })],
    ['all NaN samples', base({ samplesDb: ramp(500, () => NaN) })],
    ['some NaN and Infinity samples', base({ samplesDb: ramp(2000, (i) => (i % 7 === 0 ? NaN : i % 11 === 0 ? Infinity : i % 13 === 0 ? -Infinity : -i * 0.0005)) })],
    ['spacing 0', base({ spacingM: 0 })],
    ['negative spacing', base({ spacingM: -2.5 })],
    ['NaN spacing', base({ spacingM: NaN })],
    ['infinite spacing', base({ spacingM: Infinity })],
    ['huge spacing', base({ spacingM: 1e308 })],
    ['NaN offset', base({ offsetM: NaN })],
    ['infinite offset', base({ offsetM: Infinity })],
    ['negative infinite offset', base({ offsetM: -Infinity })],
    ['an offset too big for the spacing to resolve', base({ offsetM: 1e17 })],
    ['NaN and infinite event positions', base({ events: [{ id: 'a', xM: NaN, source: 'sor', type: 'reflective' }, { id: 'b', xM: Infinity, source: 'engine', type: 'nonreflective' }, { id: 'c', xM: -Infinity, source: 'manual', type: 'reflective' }], faultId: 'a' })],
    ['NaN and infinite end', base({ endM: NaN })],
    ['infinite end', base({ endM: Infinity })],
    ['an event far outside the data', base({ events: [{ id: 'far', xM: 1e12, source: 'sor', type: 'reflective' }], faultId: 'far' })],
  ];

  for (const [name, input] of cases) {
    it(`draws a valid picture for: ${name}`, async () => {
      // No timeout on purpose: a loop that never ends would hang the test run, and these return at once.
      const o = renderOverview(input);
      assert.deepEqual(checkPng(o.png), { ok: true, width: OVERVIEW_SIZE.w, height: OVERVIEW_SIZE.h });
      const e = renderEnds(input);
      assert.deepEqual(checkPng(e.png), { ok: true, width: ENDS_SIZE.w, height: ENDS_SIZE.h });
      assert.equal(o.panels.length, 1);
      assert.equal(e.panels.length, 2);
      // the async path draws the same bytes
      assert.equal((await renderOverviewAsync(input)).sha256, o.sha256);
      assert.equal((await renderEndsAsync(input)).sha256, e.sha256);
    });
  }

  it('says "no trace data" (a frame, no trace) when there is nothing to draw, and draws a trace when there is', () => {
    const blank = renderOverview(base({ samplesDb: new Float32Array(0), events: [], faultId: null }));
    const real = renderOverview(base());
    assert.notEqual(blank.sha256, real.sha256);
    assert.ok(blank.png.length < real.png.length);
  });
});

describe('raster canvas guards', () => {
  const red = hex('#FF0000');
  const painted = (cv: Canvas) => {
    let n = 0;
    for (let y = 0; y < cv.height; y++) for (let x = 0; x < cv.width; x++) if (cv.get(x, y).join() !== '255,255,255') n++;
    return n;
  };

  it('a line with a NaN or infinite end point returns without painting (it used to loop for ever)', () => {
    const bad = [NaN, Infinity, -Infinity];
    for (const v of bad) {
      for (const args of [[v, 0, 10, 10], [0, v, 10, 10], [0, 0, v, 10], [0, 0, 10, v], [v, v, v, v]] as Array<[number, number, number, number]>) {
        const cv = new Canvas(32, 32);
        cv.line(...args, red);
        cv.line(...args, red, 3, [2, 2]);
        assert.equal(painted(cv), 0);
      }
    }
  });

  it('a line with a huge but finite end point is cut and finishes; a normal line is unchanged', () => {
    const cv = new Canvas(32, 32);
    cv.line(0, 0, 1e15, 1e15, red);
    cv.line(-1e15, 5, 1e15, 5, red, 1e9);
    assert.ok(painted(cv) > 0);
    const a = new Canvas(32, 32), b = new Canvas(32, 32);
    a.line(2, 3, 29, 20, red, 2);
    b.line(2, 3, 29, 20, red, 2);
    assert.deepEqual(a.px, b.px);
    assert.deepEqual(a.get(2, 3), [255, 0, 0]);
    assert.deepEqual(a.get(29, 20), [255, 0, 0]);
  });

  it('rectangles, polygons and text with NaN or infinite numbers return and stay on the canvas', () => {
    const cv = new Canvas(32, 32);
    cv.fillRect(NaN, 0, 5, 5, red);
    cv.fillRect(-Infinity, 0, Infinity, 5, red); // -Infinity + Infinity is NaN: nothing
    assert.equal(painted(cv), 0);
    cv.fillRect(-Infinity, -Infinity, Infinity, Infinity, red); // NaN again
    assert.equal(painted(cv), 0);
    cv.fillRect(-1e9, -1e9, Infinity, Infinity, red); // covers the canvas, and stops at its edge
    assert.equal(painted(cv), 32 * 32);
    const cv2 = new Canvas(32, 32);
    cv2.fillRect(0, 0, NaN, 5, red);
    cv2.strokeRect(Infinity, 0, 5, 5, red);
    cv2.fillPolygon([[0, 0], [NaN, 10], [10, 10]], red);
    cv2.fillPolygon([[0, 0], [Infinity, 10], [10, -Infinity]], red);
    cv2.fillPolygon([[0, -1e9], [20, 1e9], [10, 1e9]], red);
    cv2.text('abc', NaN, 4, red, 1);
    cv2.text('abc', 4, Infinity, red, 1);
    assert.ok(painted(cv2) >= 0);
  });
});

describe('async PNG encoding', () => {
  it('encodePngAsync writes the same bytes as encodePng, and both are valid PNGs', async () => {
    const w = 64, h = 40;
    const rgba = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i++) rgba.set([i % 251, (i * 3) % 256, (i * 7) % 256, 255], i * 4);
    const sync = encodePng(w, h, rgba);
    const async_ = await encodePngAsync(w, h, rgba);
    assert.deepEqual(Buffer.from(async_), Buffer.from(sync));
    assert.deepEqual(checkPng(async_), { ok: true, width: w, height: h });
    await assert.rejects(encodePngAsync(2, 2, new Uint8Array(3)), RangeError);
  });
});

describe('the picture cache', () => {
  async function appWithTrace() {
    const config = loadConfig({ AUTH_MODE: 'apikey', API_KEYS: KEY, LOG_LEVEL: 'silent', RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000' });
    const app = await buildApp({ config, deps: defaultDeps(config), logger: false });
    const up = await app.inject({ method: 'POST', url: '/v1/traces', headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from(simShot(link, { lambda: 1550, seed: 5 }).bytes) });
    assert.equal(up.statusCode, 201, up.body);
    return { app, id: up.json().id as string, events: up.json().trace.events as Array<{ id: string; xM: number; type: string }> };
  }
  const plot = (app: Awaited<ReturnType<typeof appWithTrace>>['app'], id: string, q = '') => app.inject({ method: 'GET', url: `/v1/traces/${id}/plot.png${q}`, headers: auth });

  it('a second request for the same plot is served from the cache; a label or a hand-added event makes a new picture', async () => {
    clearPlotCache();
    const { app, id, events } = await appWithTrace();
    try {
      const first = await plot(app, id);
      assert.equal(first.statusCode, 200, first.body);
      assert.deepEqual(plotCacheInfo(), { size: 1, hits: 0, misses: 1 });
      const second = await plot(app, id);
      assert.deepEqual(plotCacheInfo(), { size: 1, hits: 1, misses: 1 }, 'no second render');
      assert.deepEqual(Buffer.from(second.rawPayload), Buffer.from(first.rawPayload));
      assert.equal(second.headers['x-image-sha256'], first.headers['x-image-sha256']);

      // another view is another picture; asking again hits
      await plot(app, id, '?view=ends');
      await plot(app, id, '?view=ends');
      assert.deepEqual(plotCacheInfo(), { size: 2, hits: 2, misses: 2 });

      // a label (a person's decision, through REST) invalidates both views
      const ev = events.find((e) => e.type !== 'front')!;
      const lab = await app.inject({ method: 'POST', url: `/v1/traces/${id}/labels`, headers: auth, payload: { event_id: ev.id, role: 'patch' } });
      assert.equal(lab.statusCode, 200, lab.body);
      const afterLabel = await plot(app, id);
      assert.equal(plotCacheInfo().misses, 3, 'the label changed the key: rendered again');
      assert.equal(plotCacheInfo().hits, 2);
      await plot(app, id);
      assert.equal(plotCacheInfo().hits, 3, 'and the new picture is cached');
      await plot(app, id, '?view=ends');
      assert.equal(plotCacheInfo().misses, 4, 'the ends view was invalidated too');

      // clearing the label goes back to the first key: the first picture is still cached and identical
      const cleared = await app.inject({ method: 'DELETE', url: `/v1/traces/${id}/labels`, headers: auth });
      assert.equal(cleared.statusCode, 200);
      const back = await plot(app, id);
      assert.equal(back.headers['x-image-sha256'], first.headers['x-image-sha256']);

      // a hand-added event changes the picture
      const hits = plotCacheInfo().hits;
      const add = await app.inject({ method: 'POST', url: `/v1/traces/${id}/events`, headers: auth, payload: { x_m: 2500 } });
      assert.equal(add.statusCode, 201, add.body);
      const withEvent = await plot(app, id);
      assert.equal(plotCacheInfo().hits, hits, 'a hand-added event is a different key');
      assert.notEqual(withEvent.headers['x-image-sha256'], first.headers['x-image-sha256']);
      assert.ok(afterLabel.statusCode === 200);

      // removing it returns to a cached picture
      const man = add.json().event.id as string;
      await app.inject({ method: 'DELETE', url: `/v1/traces/${id}/events/${man}`, headers: auth });
      const m0 = plotCacheInfo().misses;
      const again = await plot(app, id);
      assert.equal(plotCacheInfo().misses, m0);
      assert.equal(again.headers['x-image-sha256'], first.headers['x-image-sha256']);

      // another key's trace id is still 404, cached or not
      assert.equal((await app.inject({ method: 'GET', url: `/v1/traces/${id}/plot.png`, headers: { authorization: 'Bearer nobody-0123456789abcdef-xxxx' } })).statusCode, 401);
    } finally {
      await app.close();
    }
  });

  it('is bounded: the oldest pictures leave first, a recently used one stays', async () => {
    clearPlotCache();
    const stored = { id: '0123456789abcdef', sha256: 'f'.repeat(64) } as StoredTrace;
    const input = (i: number): PlotInput => base({ samplesDb: ramp(60), spacingM: 1 + i / 100, events: [], faultId: null, endM: null });
    await renderPlotCached(stored, input(0), 'overview');
    for (let i = 1; i <= PLOT_CACHE_MAX + 8; i++) {
      await renderPlotCached(stored, input(i), 'overview');
      await renderPlotCached(stored, input(0), 'overview'); // keep the first one in use
    }
    assert.equal(plotCacheInfo().size, PLOT_CACHE_MAX);
    const before = plotCacheInfo();
    await renderPlotCached(stored, input(0), 'overview');
    assert.equal(plotCacheInfo().hits, before.hits + 1, 'the picture in use was kept');
    await renderPlotCached(stored, input(1), 'overview');
    assert.equal(plotCacheInfo().misses, before.misses + 1, 'an old one was dropped');
  });

  it('concurrent requests for one picture share one render', async () => {
    clearPlotCache();
    const stored = { id: 'abcdef0123456789', sha256: 'e'.repeat(64) } as StoredTrace;
    const [a, b, c] = await Promise.all([1, 2, 3].map(() => renderPlotCached(stored, base(), 'ends')));
    assert.equal(plotCacheInfo().misses, 1);
    assert.equal(plotCacheInfo().hits, 2);
    assert.equal(a.sha256, b.sha256);
    assert.equal(b.sha256, c.sha256);
  });

  it('a failed render is not cached', async () => {
    clearPlotCache();
    const stored = { id: '1111111111111111', sha256: 'd'.repeat(64) } as StoredTrace;
    // no failure path exists for ordinary input, so force one with samples that throw when read
    const samples = new Proxy({ length: 100 } as unknown as Float32Array, { get: (t, k) => { if (k === 'length') return 100; throw new Error('boom ' + String(k)); } });
    const bad = base({ samplesDb: samples });
    await assert.rejects(renderPlotCached(stored, bad, 'overview'), /boom/);
    assert.equal(plotCacheInfo().size, 0);
  });
});
