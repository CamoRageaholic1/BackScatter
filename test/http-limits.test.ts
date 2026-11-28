// Request and connection timeouts, and /v1/ask holding an ask slot only once its upload has arrived.
import assert from 'node:assert/strict';
import { connect, type Socket } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { startAnthropicMockServer } from '../src/agent/anthropicMockServer.js';
import type { MockServer } from '../src/agent/mockServer.js';
import { buildApp } from '../src/http/app.js';
import { fakeDeps, fakeSor, KEY, testConfig } from './service-doubles.js';

const ANTHROPIC_KEY = 'sk-ant-mock-limits-0123456789';
const NOPE = '0000000000000000';
const auth = { authorization: `Bearer ${KEY}` };
const JSON_H = { ...auth, 'content-type': 'application/json' };

let mock: MockServer;
before(async () => {
  mock = await startAnthropicMockServer({ apiKey: ANTHROPIC_KEY });
});
after(async () => mock.close());

const env = (extra: Record<string, string> = {}) => ({
  AI_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: ANTHROPIC_KEY, ANTHROPIC_BASE_URL: mock.url, AGENT_ALLOW_NON_AWS: 'true', AGENT_RETRIES: '1',
  ASK_MAX_PER_KEY: '1', ASK_MAX_CONCURRENT: '1', RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000', ...extra,
});

describe('request and connection timeouts', () => {
  it('have defaults that fit a 20 MB upload on a slow link, and the server uses them', async () => {
    const config = testConfig();
    assert.equal(config.http.requestTimeoutMs, 300000);
    // 20 MB in 300 s is about 0.55 Mbit/s.
    assert.ok((20 * 1024 * 1024 * 8) / (config.http.requestTimeoutMs / 1000) < 0.6e6);
    // The longest AI deadline (90 s), the analysis queue and time (10 s x (16 / 2 + 1) = 90 s) and 30 s.
    assert.equal(config.http.connectionTimeoutMs, 210000);
    const app = await buildApp({ config, deps: fakeDeps(), logger: false });
    try {
      assert.equal(app.server.requestTimeout, 300000);
      assert.equal(app.server.timeout, 210000);
    } finally {
      await app.close();
    }
  });

  it('REQUEST_TIMEOUT_MS and CONNECTION_TIMEOUT_MS reach the server', async () => {
    const config = testConfig({ REQUEST_TIMEOUT_MS: '45000', CONNECTION_TIMEOUT_MS: '200000' });
    const app = await buildApp({ config, deps: fakeDeps(), logger: false });
    try {
      assert.equal(app.server.requestTimeout, 45000);
      assert.equal(app.server.timeout, 200000);
    } finally {
      await app.close();
    }
  });

  it('an idle connection outlives the longest ask: the default and the floor follow the AI deadlines and the analysis queue', () => {
    // deadline + ANALYZE_TIMEOUT_MS x (ceil(ANALYZE_QUEUE / ANALYZE_WORKERS) + 1) + 30 s
    assert.equal(testConfig({ AGENT_DEADLINE_MS: '300000' }).http.connectionTimeoutMs, 300000 + 90000 + 30000);
    assert.equal(testConfig({ REVIEW_DEADLINE_MS: '600000' }).http.connectionTimeoutMs, 600000 + 90000 + 30000);
    assert.equal(testConfig({ ANALYZE_TIMEOUT_MS: '30000' }).http.connectionTimeoutMs, 90000 + 30000 * 9 + 30000);
    assert.equal(testConfig({ ANALYZE_QUEUE: '24', ANALYZE_WORKERS: '4' }).http.connectionTimeoutMs, 90000 + 10000 * 7 + 30000);
    // a long queue on few workers: a measurement (MEASURE_TIMEOUT_MS 7 s a tool x (3 x 40 / 4 + 1) = 217 s) waits longer than an ask (200 s)
    assert.equal(testConfig({ ANALYZE_QUEUE: '40', ANALYZE_WORKERS: '4' }).http.connectionTimeoutMs, 7000 * 31 + 30000);
    // a smaller explicit value is refused, down to the floor (deadline + analysis + 5 s = 185 s)
    assert.throws(() => testConfig({ CONNECTION_TIMEOUT_MS: '95000' }), /CONNECTION_TIMEOUT_MS=95000 would close the connection of a running ask.*ANALYZE_QUEUE=16/);
    assert.throws(() => testConfig({ CONNECTION_TIMEOUT_MS: '184999' }), /CONNECTION_TIMEOUT_MS/);
    assert.equal(testConfig({ CONNECTION_TIMEOUT_MS: '185000' }).http.connectionTimeoutMs, 185000);
    assert.throws(() => testConfig({ CONNECTION_TIMEOUT_MS: '200000', ANALYZE_TIMEOUT_MS: '30000' }), /CONNECTION_TIMEOUT_MS/);
  });

  it('rejects values that are not numbers in range', () => {
    assert.throws(() => testConfig({ REQUEST_TIMEOUT_MS: '0' }), /REQUEST_TIMEOUT_MS/);
    assert.throws(() => testConfig({ REQUEST_TIMEOUT_MS: 'soon' }), /REQUEST_TIMEOUT_MS/);
    assert.throws(() => testConfig({ CONNECTION_TIMEOUT_MS: '-5' }), /CONNECTION_TIMEOUT_MS/);
  });
});

describe('/v1/ask takes its ask slot only after the request body has arrived', () => {
  async function appWith(extra: Record<string, string> = {}) {
    const app = await buildApp({ config: testConfig(env(extra)), deps: fakeDeps(), logger: false });
    await app.listen({ port: 0, host: '127.0.0.1' });
    return { app, port: (app.server.address() as { port: number }).port };
  }
  const askJson = (port: number) => fetch(`http://127.0.0.1:${port}/v1/ask`, { method: 'POST', headers: JSON_H, body: JSON.stringify({ trace_id: NOPE }) });
  const form = (bytes: Uint8Array) => {
    const f = new FormData();
    f.set('file', new Blob([Buffer.from(bytes)], { type: 'application/octet-stream' }), 'shot.sor');
    return f;
  };
  /** A multipart ask whose body never finishes: the headers and the first bytes of the file, then silence. */
  function stalledUpload(port: number): Socket {
    const boundary = 'stall0123456789';
    const head = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.sor"\r\nContent-Type: application/octet-stream\r\n\r\nabc`;
    const s = connect(port, '127.0.0.1');
    s.on('error', () => undefined);
    s.write(`POST /v1/ask HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${KEY}\r\nContent-Type: multipart/form-data; boundary=${boundary}\r\nContent-Length: 5000000\r\n\r\n${head}`);
    return s;
  }

  it('a stalled upload holds no slot: with one slot, other asks are answered, not refused', async () => {
    const { app, port } = await appWith();
    const sockets = [stalledUpload(port), stalledUpload(port), stalledUpload(port)];
    try {
      await new Promise((r) => setTimeout(r, 400));
      for (let i = 0; i < 3; i++) {
        const r = await askJson(port);
        assert.equal(r.status, 404, `ask ${i}: ${await r.text()}`);
      }
    } finally {
      for (const s of sockets) s.destroy();
      await app.close();
    }
  });

  it('a client that hangs up mid-upload leaves the slot free', async () => {
    const { app, port } = await appWith();
    try {
      const s = stalledUpload(port);
      await new Promise((r) => setTimeout(r, 200));
      s.destroy();
      await new Promise((r) => setTimeout(r, 200));
      assert.equal((await askJson(port)).status, 404);
    } finally {
      await app.close();
    }
  });

  it('once the upload has arrived the slot is held for the whole model call, then given back', async () => {
    const { app, port } = await appWith({ ANTHROPIC_MODEL: 'mock-slow' });
    const ac = new AbortController();
    try {
      const first = fetch(`http://127.0.0.1:${port}/v1/ask`, { method: 'POST', headers: auth, body: form(fakeSor()), signal: ac.signal }).catch(() => null);
      await new Promise((r) => setTimeout(r, 400));
      const held = await askJson(port);
      assert.equal(held.status, 429, 'the slot is held while the model call runs');
      assert.equal(((await held.json()) as { error: { code: string } }).error.code, 'too_many_asks');
      ac.abort();
      await first;
      const t0 = Date.now();
      for (;;) {
        const r = await askJson(port);
        if (r.status !== 429) {
          assert.equal(r.status, 404);
          break;
        }
        assert.ok(Date.now() - t0 < 2500, 'the slot is still held after the client left');
        await new Promise((r2) => setTimeout(r2, 50));
      }
    } finally {
      ac.abort();
      await app.close();
    }
  });

  it('a multipart ask that finds no free slot is refused before its upload is read, and the connection is closed', async () => {
    const { app, port } = await appWith({ ANTHROPIC_MODEL: 'mock-slow' });
    const ac = new AbortController();
    let s: Socket | null = null;
    try {
      const first = fetch(`http://127.0.0.1:${port}/v1/ask`, { method: 'POST', headers: auth, body: form(fakeSor()), signal: ac.signal }).catch(() => null);
      await new Promise((r) => setTimeout(r, 400));
      // 20 MB announced, a few bytes sent: the answer must come without the rest.
      const boundary = 'early0123456789';
      s = connect(port, '127.0.0.1');
      s.on('error', () => undefined);
      let got = '';
      s.on('data', (d) => (got += d.toString('latin1')));
      s.write(`POST /v1/ask HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${KEY}\r\nContent-Type: multipart/form-data; boundary=${boundary}\r\nContent-Length: 20971520\r\n\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.sor"\r\n\r\nabc`);
      const t0 = Date.now();
      while (!got.includes('\r\n\r\n') && Date.now() - t0 < 2000) await new Promise((r) => setTimeout(r, 20));
      assert.match(got, /^HTTP\/1\.1 429 /, got.slice(0, 200));
      assert.match(got, /retry-after: 5/i);
      assert.match(got, /connection: close/i);
      assert.match(got, /too_many_asks/);
      ac.abort();
      await first;
    } finally {
      s?.destroy();
      ac.abort();
      await app.close();
    }
  });

  it('a multipart ask while the slot is taken is refused with 429 and Retry-After', async () => {
    const { app, port } = await appWith({ ANTHROPIC_MODEL: 'mock-slow' });
    const ac = new AbortController();
    try {
      const first = fetch(`http://127.0.0.1:${port}/v1/ask`, { method: 'POST', headers: auth, body: form(fakeSor()), signal: ac.signal }).catch(() => null);
      await new Promise((r) => setTimeout(r, 400));
      const second = await fetch(`http://127.0.0.1:${port}/v1/ask`, { method: 'POST', headers: auth, body: form(fakeSor({ comment: 'second' })) });
      assert.equal(second.status, 429);
      assert.equal(second.headers.get('retry-after'), '5');
      ac.abort();
      await first;
    } finally {
      ac.abort();
      await app.close();
    }
  });
});
