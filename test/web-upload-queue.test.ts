// Multi-file upload: the page's queue (pure code between markers in app.js), the per-key trace limit and the
// status fields the page reads, and several real fixtures through the API at once.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { buildApp } from '../src/http/app.js';
import { defaultDeps } from '../src/tools/deps.js';

const js = readFileSync(join(process.cwd(), 'src/web/static/app.js'), 'utf8');
const queueSource = /\/\/ <queue>([\s\S]*?)\/\/ <\/queue>/.exec(js)?.[1] ?? '';
it('app.js has the queue markers', () => {
  assert.ok(queueSource, 'queue markers in app.js');
});

type Item = { qid: number; fileName: string; state: string; err: string | null; note: string; progress: number; tries: number; final: boolean; result: unknown };
type Ctx = { signal: AbortSignal; progress: (f: number) => void; analyzing: () => void };
type Queue = {
  items: Item[]; active: () => number; waiting: () => number; pending: () => number; pausedFor: () => number;
  add: (f: { name: string; size: number }) => Item; cancel: (i: Item) => void; cancelAll: () => void; retry: (i: Item) => void; remove: (i: Item) => void;
};
type Opts = {
  max?: number; maxTries?: number; check?: (f: { name: string; size: number }) => string | null;
  send: (it: Item, ctx: Ctx) => Promise<unknown>; setTimer: (f: () => void, ms: number) => number; clearTimer: (t: number) => void;
  onChange?: (items: Item[]) => void; onIdle?: (done: Item[]) => void; onAuthError?: (e: unknown) => void;
  paceMs?: () => number; paceBurst?: number; now?: () => number;
};
const make = (o: Opts): Queue => (new Function(`${queueSource}\nreturn makeUploadQueue;`)() as (o: Opts) => Queue)(o);

// A send() the test settles by hand, and a clock it advances by hand.
function rig(extra: Partial<Opts> = {}) {
  type Call = { it: Item; ctx: Ctx; resolve: (v: unknown) => void; reject: (e: unknown) => void };
  const calls: Call[] = [];
  const timers = new Map<number, { f: () => void; ms: number }>();
  let tid = 0;
  const idle: Item[][] = [];
  const clock = { t: 1_000_000 };
  const q = make({
    now: () => clock.t,
    max: 2,
    send: (it, ctx) => new Promise((resolve, reject) => {
      calls.push({ it, ctx, resolve, reject });
      ctx.signal.addEventListener('abort', () => reject(Object.assign(new Error('Canceled'), { name: 'AbortError' })));
    }),
    setTimer: (f, ms) => { timers.set(++tid, { f, ms }); return tid; },
    clearTimer: (t) => { timers.delete(t); },
    onIdle: (d) => idle.push(d),
    ...extra,
  });
  const file = (n: string, size = 10) => ({ name: n, size });
  const tick = () => new Promise((r) => setImmediate(r));
  const fire = () => { const [id, t] = [...timers.entries()][0]!; timers.delete(id); t.f(); };
  return { q, calls, timers, idle, file, tick, fire, clock };
}
const states = (q: Queue) => q.items.map((i) => i.state).join(',');
const rateLimited = (s = 3) => Object.assign(new Error('Too many requests'), { status: 429, code: 'rate_limited', retryAfter: s });

describe('upload queue: concurrency', () => {
  it('runs two at a time and starts the next as one finishes', async () => {
    const r = rig();
    for (const n of ['a.sor', 'b.sor', 'c.sor', 'd.sor']) r.q.add(r.file(n));
    assert.equal(r.q.active(), 2);
    assert.equal(r.q.waiting(), 2);
    assert.equal(r.calls.length, 2);
    r.calls[0]!.resolve({ id: 'a' });
    await r.tick();
    assert.equal(r.calls.length, 3, 'c started');
    assert.equal(r.q.active(), 2);
    assert.deepEqual(r.q.items.map((i) => i.fileName), ['b.sor', 'c.sor', 'd.sor'], 'done items leave the queue');
    r.calls[1]!.resolve({ id: 'b' });
    r.calls[2]!.resolve({ id: 'c' });
    await r.tick();
    r.calls[3]!.resolve({ id: 'd' });
    await r.tick();
    assert.equal(r.q.pending(), 0);
    assert.equal(r.idle.length, 1, 'one idle call for the whole batch');
    assert.deepEqual(r.idle[0]!.map((i) => (i.result as { id: string }).id), ['a', 'c', 'b', 'd'].sort((x, y) => x.localeCompare(y)).length ? ['a', 'b', 'c', 'd'] : []);
  });

  it('never has more than max in flight over a long run', async () => {
    const r = rig();
    let top = 0;
    for (let i = 0; i < 12; i++) r.q.add(r.file(`f${i}.sor`));
    for (let k = 0; k < 12; k++) {
      top = Math.max(top, r.q.active());
      r.calls[k]!.resolve({ id: String(k) });
      await r.tick();
    }
    assert.equal(top, 2);
    assert.equal(r.idle.length, 1);
  });

  it('moves through uploading and analyzing, with progress', () => {
    const r = rig();
    const it = r.q.add(r.file('a.sor'));
    assert.equal(it.state, 'uploading');
    r.calls[0]!.ctx.progress(0.4);
    assert.equal(it.progress, 0.4);
    r.calls[0]!.ctx.analyzing();
    assert.equal(it.state, 'analyzing');
    assert.equal(r.q.active(), 1, 'analyzing still holds a slot');
  });

  it('skips files the check refuses, with the reason, and never sends them', () => {
    const r = rig({ check: (f) => (f.name.endsWith('.sor') ? null : 'Skipped: this is not a .sor file.') });
    const bad = r.q.add(r.file('notes.txt'));
    assert.equal(bad.state, 'skipped');
    assert.equal(bad.err, 'Skipped: this is not a .sor file.');
    assert.equal(r.calls.length, 0);
    r.q.retry(bad);
    assert.equal(bad.state, 'skipped', 'a skipped file cannot be retried');
    assert.equal(r.idle.length, 1, 'a batch of skipped files still ends');
  });
});

describe('upload queue: retry-after', () => {
  it('waits for Retry-After on a 429, holds the other files, then sends again', async () => {
    const r = rig();
    r.q.add(r.file('a.sor')); r.q.add(r.file('b.sor')); r.q.add(r.file('c.sor'));
    r.calls[0]!.reject(rateLimited(7));
    await r.tick();
    assert.equal(r.calls.length, 2, 'nothing new starts during the pause');
    assert.equal([...r.timers.values()][0]!.ms, 7000);
    assert.equal(r.q.items[0]!.state, 'queued');
    assert.match(r.q.items[0]!.note, /7 s/);
    r.fire();
    assert.equal(r.calls.length, 3);
    assert.equal(r.calls[2]!.it.fileName, 'a.sor', 'the file that was refused goes first');
    assert.equal(r.q.items[0]!.note, '');
  });

  it('caps the wait at 30 s, uses 2 s when the header is missing, and retries a busy analyzer', async () => {
    const r = rig();
    r.q.add(r.file('a.sor'));
    r.calls[0]!.reject(rateLimited(500));
    await r.tick();
    assert.equal([...r.timers.values()][0]!.ms, 30000);
    r.fire();
    r.calls[1]!.reject(Object.assign(new Error('Busy'), { status: 429 }));
    await r.tick();
    assert.equal([...r.timers.values()][0]!.ms, 2000);
    r.fire();
    r.calls[2]!.reject(Object.assign(new Error('busy'), { status: 503, code: 'analyzer_busy', retryAfter: 1 }));
    await r.tick();
    assert.equal([...r.timers.values()][0]!.ms, 1000);
  });

  it('retries a server that is receiving as many uploads as it can hold (503 uploads_busy), after its Retry-After', async () => {
    const r = rig();
    const it = r.q.add(r.file('a.sor'));
    r.calls[0]!.reject(Object.assign(new Error('The server is receiving as many uploads as it can hold right now.'), { status: 503, code: 'uploads_busy', retryAfter: 5 }));
    await r.tick();
    assert.equal(it.state, 'queued', 'waiting to be sent again, not an error');
    assert.equal([...r.timers.values()][0]!.ms, 5000);
    r.fire();
    assert.equal(r.calls.length, 2, 'sent again');
  });

  it('gives up after maxTries and shows the server message', async () => {
    const r = rig({ maxTries: 2 });
    const it = r.q.add(r.file('a.sor'));
    for (let k = 0; k < 3; k++) {
      r.calls[k]!.reject(rateLimited(1));
      await r.tick();
      if (k < 2) r.fire();
    }
    assert.equal(it.state, 'error');
    assert.equal(it.err, 'Too many requests');
    assert.equal(r.idle.length, 1);
  });

  it('does not retry other errors, and a 401 fails the waiting files and tells the page', async () => {
    const seen: unknown[] = [];
    const r = rig({ onAuthError: (e) => seen.push(e) });
    r.q.add(r.file('a.sor')); r.q.add(r.file('b.sor')); r.q.add(r.file('c.sor'));
    r.calls[0]!.reject(Object.assign(new Error('Not a .sor file'), { status: 415, code: 'not_sor' }));
    await r.tick();
    assert.equal(r.q.items[0]!.state, 'error');
    assert.equal(r.timers.size, 0);
    assert.equal(r.calls.length, 3, 'c took the free slot');
    r.calls[1]!.reject(Object.assign(new Error('Unauthorized'), { status: 401 }));
    await r.tick();
    assert.equal(seen.length, 1);
    assert.equal(states(r.q), 'error,error,uploading');
  });
});

describe('upload queue: pacing and the shared pause', () => {
  it('spaces starts by paceMs after the burst, so a big batch does not meet the limit', async () => {
    const r = rig({ paceMs: () => 1000, paceBurst: 2, max: 4 });
    for (const n of ['a.sor', 'b.sor', 'c.sor', 'd.sor']) r.q.add(r.file(n));
    assert.equal(r.calls.length, 2, 'the burst goes at once, the rest wait');
    assert.equal([...r.timers.values()][0]!.ms, 1000);
    r.clock.t += 1000;
    r.fire();
    assert.equal(r.calls.length, 3);
    assert.equal([...r.timers.values()][0]!.ms, 1000, 'the next start is one gap later');
    r.clock.t += 1000;
    r.fire();
    assert.equal(r.calls.length, 4);
  });

  it('a 429 pauses the whole line, counts down, never becomes an error, and slows the pace', async () => {
    const r = rig({ paceMs: () => 1000, paceBurst: 2, max: 2 });
    for (const n of ['a.sor', 'b.sor', 'c.sor']) r.q.add(r.file(n));
    r.calls[0]!.reject(rateLimited(7));
    await r.tick();
    assert.equal(r.q.pausedFor(), 7);
    r.clock.t += 3000;
    assert.equal(r.q.pausedFor(), 4);
    assert.ok(r.q.items.every((i) => i.state !== 'error'), 'a retried 429 is a wait, not a failure');
    assert.equal(r.calls.length, 2, 'nothing starts during the pause');
    r.clock.t += 4000;
    r.fire();
    assert.equal(r.q.pausedFor(), 0);
    assert.equal(r.calls.length, 2, 'after the pause the pace gap applies again (no burst)');
    const gap = [...r.timers.values()][0]!.ms;
    assert.ok(gap >= 1500, `the gap widened after a 429 (${gap} ms)`);
  });

  it('a shorter Retry-After does not cut a longer pause short', async () => {
    const r = rig();
    r.q.add(r.file('a.sor')); r.q.add(r.file('b.sor'));
    r.calls[0]!.reject(rateLimited(20));
    await r.tick();
    r.calls[1]!.reject(rateLimited(2));
    await r.tick();
    assert.equal(r.q.pausedFor(), 20);
  });
});

describe('upload queue: cancel and retry', () => {
  it('cancels a queued file without sending it', () => {
    const r = rig({ max: 1 });
    r.q.add(r.file('a.sor'));
    const b = r.q.add(r.file('b.sor'));
    r.q.cancel(b);
    assert.equal(b.state, 'canceled');
    r.calls[0]!.resolve({ id: 'a' });
    assert.equal(r.calls.length, 1);
  });

  it('cancels a file in flight: aborts the request, frees the slot, starts the next', async () => {
    const r = rig();
    const a = r.q.add(r.file('a.sor'));
    r.q.add(r.file('b.sor'));
    r.q.add(r.file('c.sor'));
    r.q.cancel(a);
    assert.equal(r.calls[0]!.ctx.signal.aborted, true);
    assert.equal(a.state, 'canceled');
    assert.equal(r.calls.length, 3, 'c started in the freed slot');
    await r.tick();
    assert.equal(a.state, 'canceled', 'the abort error does not turn it into an error');
    assert.equal(a.err, null);
  });

  it('ignores a late answer from a canceled upload', async () => {
    const r = rig();
    const a = r.q.add(r.file('a.sor'));
    r.q.cancel(a);
    r.calls[0]!.resolve({ id: 'late' });
    await r.tick();
    assert.equal(a.state, 'canceled');
    assert.equal(r.idle.length, 1);
    assert.equal(r.idle[0]!.length, 0, 'nothing finished');
  });

  it('cancels a file waiting out a 429', async () => {
    const r = rig();
    const a = r.q.add(r.file('a.sor'));
    r.calls[0]!.reject(rateLimited(5));
    await r.tick();
    r.q.cancel(a);
    assert.equal(a.state, 'canceled');
    r.fire();
    assert.equal(r.calls.length, 1, 'not sent after the pause');
  });

  it('cancel all stops everything and ends the batch', () => {
    const r = rig();
    for (const n of ['a.sor', 'b.sor', 'c.sor']) r.q.add(r.file(n));
    r.q.cancelAll();
    assert.equal(states(r.q), 'canceled,canceled,canceled');
    assert.ok(r.calls.every((c) => c.ctx.signal.aborted));
    assert.equal(r.idle.length, 1);
  });

  it('retry puts an error or a canceled file back in line and sends it', async () => {
    const r = rig();
    const a = r.q.add(r.file('a.sor'));
    r.calls[0]!.reject(new Error('Could not reach the server.'));
    await r.tick();
    assert.equal(a.state, 'error');
    r.q.retry(a);
    assert.equal(a.state, 'uploading');
    assert.equal(a.err, null);
    assert.equal(r.calls.length, 2);
    r.q.cancel(a);
    r.q.retry(a);
    assert.equal(a.state, 'uploading');
    r.calls[r.calls.length - 1]!.resolve({ id: 'a' });
    await r.tick();
    assert.equal(r.idle.length, 3, 'the error, the cancel and the finished retry each end a run of the line');
    assert.equal(r.idle[2]!.length, 1);
  });

  it('remove drops a file from the line, aborting it if it was running', () => {
    const r = rig();
    const a = r.q.add(r.file('a.sor'));
    r.q.remove(a);
    assert.equal(r.q.items.length, 0);
    assert.equal(r.calls[0]!.ctx.signal.aborted, true);
  });
});

describe('page files: queue and CSP rules', () => {
  const css = readFileSync(join(process.cwd(), 'src/web/static/app.css'), 'utf8');
  const html = readFileSync(join(process.cwd(), 'src/web/static/index.html'), 'utf8');
  it('the page runs the queue with two uploads at once and no status dots', () => {
    assert.match(js, /makeUploadQueue\(\{\s*max: 2,/);
    assert.ok(!/border-radius:\s*50%/.test(css));
    assert.ok(!/\sstyle\s*=/.test(html));
  });
  it('Summarize cable is hidden until two traces share a cable id', () => {
    assert.match(html, /id="tl-cable" hidden/);
    assert.match(js, /\$\('tl-cable'\)\.hidden = ids\.length < 2/);
  });
});

// ── the API: the limit, the status fields, and several fixtures at once ──
const KEY = 'multiupload-key-0123456789abcdef';
const OTHER = 'multiupload-other-0123456789abc';
const auth = { authorization: `Bearer ${KEY}` };
const FIX = join(process.cwd(), 'test/fixtures/sor');
const fixtures = readdirSync(FIX).filter((f) => f.endsWith('.sor'));
async function appWith(env: Record<string, string> = {}) {
  const config = loadConfig({ AUTH_MODE: 'apikey', API_KEYS: `${KEY},${OTHER}`, LOG_LEVEL: 'silent', RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000', ...env });
  return { app: await buildApp({ config, deps: defaultDeps(config), logger: false }), config };
}
type App = Awaited<ReturnType<typeof appWith>>['app'];
const put = (app: App, name: string, headers = auth) =>
  app.inject({ method: 'POST', url: '/v1/traces', headers: { ...headers, 'content-type': 'application/octet-stream', 'x-file-name': name }, payload: readFileSync(join(FIX, name)) });
const statusOf = async (app: App, headers = auth) => (await app.inject({ method: 'GET', url: '/v1/status', headers })).json();

describe('trace limit per key', () => {
  it('defaults to 200', () => {
    assert.equal(loadConfig({ AUTH_MODE: 'apikey', API_KEYS: KEY }).traceMaxPerKey, 200);
    assert.equal(loadConfig({ AUTH_MODE: 'apikey', API_KEYS: KEY, TRACE_MAX_PER_KEY: '7' }).traceMaxPerKey, 7);
  });
  it('/v1/status says how many the calling key holds and its cap, nothing else about other keys', async () => {
    const { app } = await appWith({ TRACE_MAX_PER_KEY: '3' });
    try {
      let st = await statusOf(app);
      assert.equal(st.limits.trace_max_per_key, 3);
      assert.equal(st.store.held, 0);
      for (const f of fixtures.slice(0, 2)) assert.equal((await put(app, f)).statusCode, 201);
      st = await statusOf(app);
      assert.equal(st.store.held, 2);
      assert.equal((await statusOf(app, { authorization: `Bearer ${OTHER}` })).store.held, 0, 'held is per key');
      for (const f of fixtures.slice(2, 5)) assert.equal((await put(app, f)).statusCode, 201);
      st = await statusOf(app);
      assert.equal(st.store.held, 3, 'beyond the cap the key keeps its newest 3');
      assert.equal(st.limits.max_upload_mb, 20, 'the other limits are still there');
    } finally {
      await app.close();
    }
  });
});

describe('several fixtures through the API at once', () => {
  it('uploads every fixture with two at a time, waiting out any 429, and holds them all', async () => {
    assert.ok(fixtures.length >= 5, 'enough fixtures');
    const { app } = await appWith();
    try {
      const ids = new Set<string>();
      const queue = [...fixtures];
      let inFlight = 0, top = 0, throttled = 0;
      async function worker() {
        for (let f = queue.shift(); f; f = queue.shift()) {
          for (let tries = 0; ; tries++) {
            inFlight++; top = Math.max(top, inFlight);
            const r = await put(app, f);
            inFlight--;
            if (r.statusCode === 429 && tries < 5) { throttled++; await new Promise((x) => setTimeout(x, Number(r.headers['retry-after'] ?? 1) * 1000)); continue; }
            assert.equal(r.statusCode, 201, `${f}: ${r.body}`);
            ids.add(r.json().id);
            break;
          }
        }
      }
      await Promise.all([worker(), worker()]);
      assert.ok(top <= 2);
      assert.equal(ids.size, fixtures.length, `all ${fixtures.length} fixtures stored (${throttled} throttled)`);
      const st = await statusOf(app);
      assert.equal(st.store.held, fixtures.length);
      for (const id of ids) assert.equal((await app.inject({ method: 'GET', url: `/v1/traces/${id}`, headers: auth })).statusCode, 200);
    } finally {
      await app.close();
    }
  });

  it('answers a burst past ANALYZE_PER_KEY with 429 too_many_analyses, which the queue waits out', async () => {
    const { app } = await appWith({ ANALYZE_PER_KEY: '1' });
    try {
      const rs = await Promise.all(fixtures.slice(0, 4).map((f) => put(app, f)));
      const codes = rs.map((r) => r.statusCode);
      assert.ok(codes.includes(201));
      for (const r of rs.filter((x) => x.statusCode === 429)) {
        assert.equal(r.json().error.code, 'too_many_analyses');
        // no Retry-After on this one today: the queue falls back to 2 s (tested above)
      }
    } finally {
      await app.close();
    }
  });
});
