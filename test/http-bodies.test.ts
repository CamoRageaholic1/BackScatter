// Request bodies: the 1 MB default for every route that takes no file, the in-flight body budget (per key and in all,
// checked before a body is read), JSON capped on the two upload routes, and POST /mcp paying what its tool costs.
import assert from 'node:assert/strict';
import { connect, type Socket } from 'node:net';
import { describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { ConfigError } from '../src/config.js';
import { buildApp } from '../src/http/app.js';
import { cfTok, fetchText, GATE_ENV } from './gate-tokens.js';
import { fakeDeps, fakeSor, KEY, KEY2, testConfig } from './service-doubles.js';

const MB = 1024 * 1024;

async function listen(env: Record<string, string> = {}): Promise<{ app: FastifyInstance; port: number }> {
  const app = await buildApp({ config: testConfig({ RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000', ...env }), deps: fakeDeps(), logger: false });
  await app.listen({ port: 0, host: '127.0.0.1' });
  return { app, port: (app.server.address() as { port: number }).port };
}

/** A request whose body never finishes: the head, then `first` of the body, then silence. Collects what comes back. */
function held(port: number, head: string, first = 'abc'): { socket: Socket; got: () => string } {
  let got = '';
  const socket = connect(port, '127.0.0.1');
  socket.on('error', () => undefined);
  socket.on('data', (d) => (got += d.toString('latin1')));
  socket.write(head + first);
  return { socket, got: () => got };
}

const octetHead = (path: string, key: string, length: number | null) =>
  `POST ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${key}\r\nContent-Type: application/octet-stream\r\n${length === null ? 'Transfer-Encoding: chunked' : `Content-Length: ${length}`}\r\n\r\n`;

/** Wait until the socket has a whole response head, or `ms` passes. */
async function head(h: { got: () => string }, ms = 2000): Promise<string> {
  const t0 = Date.now();
  while (!h.got().includes('\r\n\r\n') && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 20));
  return h.got();
}

const quiet = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('request bodies on routes that take no file', () => {
  it('a 19 MB octet-stream body to POST /v1/terms/accept is refused with 413 at once, before it is sent', async () => {
    const { app, port } = await listen({ MAX_UPLOAD_MB: '20' });
    const h = held(port, octetHead('/v1/terms/accept', KEY, 19 * MB));
    try {
      const t0 = Date.now();
      const got = await head(h);
      assert.match(got, /^HTTP\/1\.1 413 /, got.slice(0, 200));
      assert.ok(Date.now() - t0 < 1500, 'answered without waiting for the body');
      assert.match(got, /connection: close/i);
      assert.match(got, /payload_too_large/);
      assert.match(got, /The request body is over the 1 MB limit for this request\./);
    } finally {
      h.socket.destroy();
      await app.close();
    }
  });

  it('a 2 MB octet-stream body to another route is refused at the 1 MB default; POST /v1/traces still takes the file limit', async () => {
    const app = await buildApp({ config: testConfig({ MAX_UPLOAD_MB: '4' }), deps: fakeDeps(), logger: false });
    try {
      const big = Buffer.alloc(2 * MB, 1);
      for (const [method, url] of [['POST', '/v1/compare'], ['PUT', '/v1/traces/0000000000000000/expected-length'], ['DELETE', '/v1/traces/0000000000000000']] as const) {
        const r = await app.inject({ method, url, headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/octet-stream' }, payload: big });
        assert.equal(r.statusCode, 413, `${method} ${url}: ${r.body}`);
      }
      const sor = Buffer.from(fakeSor({ pad: 2 * MB }));
      const up = await app.inject({ method: 'POST', url: '/v1/traces', headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/octet-stream' }, payload: sor });
      assert.equal(up.statusCode, 201, up.body);
    } finally {
      await app.close();
    }
  });
});

describe('JSON on the upload routes', () => {
  it('is capped at 64 KB on POST /v1/traces and POST /v1/ask, with or without Content-Length', async () => {
    const app = await buildApp({ config: testConfig(), deps: fakeDeps(), logger: false });
    try {
      const body = JSON.stringify({ trace_id: '0000000000000000', note: 'x'.repeat(100 * 1024) });
      for (const url of ['/v1/traces', '/v1/ask']) {
        const r = await app.inject({ method: 'POST', url, headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' }, payload: body });
        assert.equal(r.statusCode, 413, `${url}: ${r.body}`);
        assert.match(r.json().error.message, /A JSON body here is at most 64 KB/);
      }
      // a small JSON body is read as before (the ask finds no such trace)
      const small = await app.inject({ method: 'POST', url: '/v1/ask', headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' }, payload: { trace_id: '0000000000000000', deterministic_only: true } });
      assert.equal(small.statusCode, 404, small.body);
    } finally {
      await app.close();
    }
    // chunked: refused once more than 64 KB has arrived
    const { app: a2, port } = await listen();
    const h = held(port, `POST /v1/traces HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${KEY}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n`, `${(80 * 1024).toString(16)}\r\n${'{'.padEnd(80 * 1024, ' ')}\r\n`);
    try {
      const got = await head(h);
      assert.match(got, /^HTTP\/1\.1 413 /, got.slice(0, 200));
      assert.match(got, /A JSON body here is at most 64 KB/);
    } finally {
      h.socket.destroy();
      await a2.close();
    }
  });
});

describe('the in-flight body budget', () => {
  // MAX_UPLOAD_MB=1: a key may hold 2 MB of bodies at once (BODY_IN_FLIGHT_PER_KEY=2), the server 3 MB (BODY_IN_FLIGHT=3).
  const env = { MAX_UPLOAD_MB: '1', BODY_IN_FLIGHT: '3', BODY_IN_FLIGHT_PER_KEY: '2' };

  it('one key holding its share of stalled uploads is refused with 429 before its next body is read, and the connection is closed', async () => {
    const { app, port } = await listen(env);
    const open: Array<{ socket: Socket; got: () => string }> = [];
    try {
      open.push(held(port, octetHead('/v1/traces', KEY, MB)), held(port, octetHead('/v1/traces', KEY, MB)));
      await quiet(300);
      for (const h of open) assert.equal(h.got(), '', 'a held upload within the budget is waited for, not refused');
      const third = held(port, octetHead('/v1/traces', KEY, MB));
      open.push(third);
      const got = await head(third);
      assert.match(got, /^HTTP\/1\.1 429 /, got.slice(0, 200));
      assert.match(got, /retry-after: 5/i);
      assert.match(got, /connection: close/i);
      assert.match(got, /too_many_uploads/);
      // /v1/ask (multipart) and /mcp count against the same budget
      const ask = held(port, `POST /v1/ask HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${KEY}\r\nContent-Type: multipart/form-data; boundary=b0123456789\r\nContent-Length: ${MB}\r\n\r\n`, '--b0123456789\r\n');
      open.push(ask);
      assert.match(await head(ask), /^HTTP\/1\.1 429 [\s\S]*too_many_uploads/);
      const mcp = held(port, `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${KEY}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: ${MB}\r\n\r\n`, '{"jsonrpc":"2.0",');
      open.push(mcp);
      assert.match(await head(mcp), /^HTTP\/1\.1 429 [\s\S]*too_many_uploads/);
      // a request that takes no file is not counted
      const status = await fetch(`http://127.0.0.1:${port}/v1/status`, { headers: { authorization: `Bearer ${KEY}` } });
      assert.equal(status.status, 200);
      // a held upload that goes away gives its share back
      open[0].socket.destroy();
      await quiet(200);
      const up = await fetch(`http://127.0.0.1:${port}/v1/traces`, { method: 'POST', headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/octet-stream' }, body: Buffer.from(fakeSor()) });
      assert.equal(up.status, 201, await up.text());
    } finally {
      for (const h of open) h.socket.destroy();
      await app.close();
    }
  });

  it('a client that closes while the request is still being checked (the gate fetching its keys) gives its share back', async () => {
    const slowFetch = async (url: string) => {
      await quiet(300);
      return fetchText(url);
    };
    const app = await buildApp({ config: testConfig({ ...env, ...GATE_ENV.cloudflare, RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000' }), deps: fakeDeps(), logger: false, gateFetch: slowFetch });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as { port: number }).port;
    const tok = cfTok({ sub: 'tech-1', email: 'tech@example.net' });
    try {
      // the first request waits for the gate's keys; the client leaves meanwhile
      const h = held(port, `POST /v1/traces HTTP/1.1\r\nHost: 127.0.0.1\r\ncf-access-jwt-assertion: ${tok}\r\nContent-Type: application/octet-stream\r\nContent-Length: ${MB}\r\n\r\n`);
      await quiet(50);
      h.socket.destroy();
      await quiet(500);
      assert.equal(app.lifecycle.bodiesHeld(), 0, 'nothing is held for a client that left');
      const up = await fetch(`http://127.0.0.1:${port}/v1/traces`, { method: 'POST', headers: { 'cf-access-jwt-assertion': tok, 'content-type': 'application/octet-stream' }, body: Buffer.from(fakeSor()) });
      assert.equal(up.status, 201, await up.text());
      assert.equal(app.lifecycle.bodiesHeld(), 0);
    } finally {
      await app.close();
    }
  });

  it('a body sent without Content-Length counts at the route limit', async () => {
    const { app, port } = await listen(env);
    const open: Array<{ socket: Socket; got: () => string }> = [];
    try {
      // 1 MB + 256 KB counted for the chunked one: with it, a second body of 1 MB is over the key's 2 MB
      open.push(held(port, octetHead('/v1/traces', KEY, null), '3\r\nabc\r\n'));
      await quiet(200);
      const second = held(port, octetHead('/v1/traces', KEY, MB));
      open.push(second);
      assert.match(await head(second), /^HTTP\/1\.1 429 [\s\S]*too_many_uploads/);
    } finally {
      for (const h of open) h.socket.destroy();
      await app.close();
    }
  });

  it('a JSON body without Content-Length on an upload route counts at the 64 KB JSON cap, not the file limit', async () => {
    const { app, port } = await listen(env);
    const open: Array<{ socket: Socket; got: () => string }> = [];
    try {
      open.push(held(port, octetHead('/v1/traces', KEY, MB)));
      await quiet(200);
      // a chunked JSON ask: 1 MB + 64 KB is within the key's 2 MB (at the route's 1.25 MB it would not be)
      const ask = held(port, `POST /v1/ask HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${KEY}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n`, '2\r\n{"\r\n');
      open.push(ask);
      await quiet(300);
      assert.equal(ask.got(), '', 'the ask is waited for, not refused');
      assert.equal(app.lifecycle.bodiesHeld(), MB + 64 * 1024);
    } finally {
      for (const h of open) h.socket.destroy();
      await app.close();
    }
  });

  it('a small body (at most 64 KB) is let in when the total is spent: slow uploads cannot hold back JSON asks and MCP calls', async () => {
    const { app, port } = await listen(env);
    const open: Array<{ socket: Socket; got: () => string }> = [];
    try {
      open.push(held(port, octetHead('/v1/traces', KEY, MB)), held(port, octetHead('/v1/traces', KEY, MB)), held(port, octetHead('/v1/traces', KEY2, MB)));
      await quiet(300);
      const ask = await fetch(`http://127.0.0.1:${port}/v1/ask`, { method: 'POST', headers: { authorization: `Bearer ${KEY2}`, 'content-type': 'application/json' }, body: JSON.stringify({ trace_id: '0123456789abcdef', deterministic_only: true }) });
      assert.equal(ask.status, 404, await ask.text());
      const mcp = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${KEY2}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
      assert.equal(mcp.status, 200, await mcp.text());
      // a large one still waits its turn
      const big = held(port, octetHead('/v1/traces', KEY2, 512 * 1024));
      open.push(big);
      assert.match(await head(big), /^HTTP\/1\.1 503 [\s\S]*uploads_busy/);
    } finally {
      for (const h of open) h.socket.destroy();
      await app.close();
    }
  });

  it('bodies to routes that take no file count against the key too: stalled 1 MB JSON bodies cannot pile up', async () => {
    const { app, port } = await listen(env);
    const open: Array<{ socket: Socket; got: () => string }> = [];
    const jsonHead = (path: string, method = 'PUT') => `${method} ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${KEY}\r\nContent-Type: application/json\r\nContent-Length: ${MB}\r\n\r\n`;
    try {
      open.push(held(port, jsonHead('/v1/traces/0123456789abcdef/expected-length'), '{"expected'), held(port, jsonHead('/v1/compare', 'POST'), '{"kind'));
      await quiet(300);
      for (const h of open) assert.equal(h.got(), '', 'within the key budget: waited for');
      assert.equal(app.lifecycle.bodiesHeld(), 2 * MB);
      const third = held(port, jsonHead('/v1/terms/accept', 'POST'), '{"ver');
      open.push(third);
      const got = await head(third);
      assert.match(got, /^HTTP\/1\.1 429 [\s\S]*too_many_uploads/, got.slice(0, 200));
      assert.match(got, /connection: close/i);
      // a request with no body is not counted, and the key's small JSON is held back only by its own budget
      assert.equal((await fetch(`http://127.0.0.1:${port}/v1/status`, { headers: { authorization: `Bearer ${KEY}` } })).status, 200);
    } finally {
      for (const h of open) h.socket.destroy();
      await app.close();
    }
  });

  it('declared bodies that send nothing are dropped after BODY_STALL_MS with 408, and a real upload then gets in', async () => {
    // four keys' worth of holders: two keys, two each, all of the 3 MB total, sending nothing after their first bytes.
    // The floor is off here (BODY_MIN_KB_PER_S=0), so only silence is judged: the drip below is kept. With the floor on it
    // is dropped too (the minimum-progress tests below).
    const { app, port } = await listen({ ...env, BODY_STALL_MS: '1000', BODY_MIN_KB_PER_S: '0' });
    const open: Array<{ socket: Socket; got: () => string }> = [];
    try {
      open.push(held(port, octetHead('/v1/traces', KEY, MB)), held(port, octetHead('/v1/traces', KEY, MB)), held(port, octetHead('/v1/traces', KEY2, MB)));
      // and one that keeps sending, a byte every 200 ms: slow, not stalled
      const slow = held(port, octetHead('/v1/ask', KEY2, 50 * 1024).replace('application/octet-stream', 'application/json'), '{');
      const drip = setInterval(() => slow.socket.write(' '), 200);
      try {
        await quiet(300);
        const blocked = held(port, octetHead('/v1/traces', KEY2, 200 * 1024));
        assert.match(await head(blocked), /^HTTP\/1\.1 503 [\s\S]*uploads_busy/, 'the holders fill the total');
        blocked.socket.destroy();
        await quiet(2500);
        for (const h of open) {
          assert.match(h.got(), /^HTTP\/1\.1 408 /, h.got().slice(0, 120));
          assert.match(h.got(), /body_stalled/);
          assert.match(h.got(), /connection: close/i);
          assert.match(h.got(), /x-content-type-options: nosniff/i);
          assert.ok(h.socket.destroyed || h.socket.readableEnded, 'the connection is closed');
        }
        assert.equal(slow.got(), '', 'a body that keeps arriving is not dropped');
        assert.equal(app.lifecycle.bodiesHeld(), 50 * 1024, 'only the slow one is still counted');
      } finally {
        clearInterval(drip);
        slow.socket.destroy();
      }
      const up = await fetch(`http://127.0.0.1:${port}/v1/traces`, { method: 'POST', headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/octet-stream' }, body: Buffer.from(fakeSor({ pad: 200 * 1024 })) });
      assert.equal(up.status, 201, await up.text());
    } finally {
      for (const h of open) h.socket.destroy();
      await app.close();
    }
  });

  it('a chunked POST /mcp reserves the JSON cap first and more as it arrives, and is cut off when its key has no more', async () => {
    const { app, port } = await listen(env);
    const open: Array<{ socket: Socket; got: () => string }> = [];
    const mcpHead = `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${KEY}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n`;
    const chunk = (n: number) => `${n.toString(16)}\r\n${'x'.repeat(n)}\r\n`;
    try {
      open.push(held(port, octetHead('/v1/traces', KEY, MB)));
      await quiet(200);
      // 1 MB + 64 KB fits the key's 2 MB (at the route's whole limit, about 1.6 MB, it would not)
      const mcp = held(port, mcpHead, chunk(1000));
      open.push(mcp);
      await quiet(300);
      assert.equal(mcp.got(), '', 'waited for');
      assert.equal(app.lifecycle.bodiesHeld(), MB + 64 * 1024);
      // past the 64 KB it reserves more: here past what the key may hold beside its upload, so it is cut off
      mcp.socket.write(chunk(200 * 1024));
      const got = await head(mcp);
      assert.match(got, /^HTTP\/1\.1 429 [\s\S]*too_many_uploads/, got.slice(0, 200));
      assert.match(got, /connection: close/i);
      await quiet(200);
      assert.equal(app.lifecycle.bodiesHeld(), MB, 'its share is given back');
    } finally {
      for (const h of open) h.socket.destroy();
      await app.close();
    }
  });

  it('a chunked POST /mcp alone grows as far as it needs and is answered', async () => {
    const { app, port } = await listen(env);
    try {
      const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'find_fault', arguments: { trace_id: '0123456789abcdef', note: 'y'.repeat(300 * 1024) } } });
      // a stream body: fetch sends it chunked, with no Content-Length
      const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(body)); c.close(); } });
      const r = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: stream, duplex: 'half' } as RequestInit);
      assert.equal(r.status, 200, await r.text());
      await quiet(100);
      assert.equal(app.lifecycle.bodiesHeld(), 0);
    } finally {
      await app.close();
    }
  });

  it('past the total, every key is refused with 503 before its body is read', async () => {
    const { app, port } = await listen(env);
    const open: Array<{ socket: Socket; got: () => string }> = [];
    try {
      open.push(held(port, octetHead('/v1/traces', KEY, MB)), held(port, octetHead('/v1/traces', KEY, MB)), held(port, octetHead('/v1/traces', KEY2, MB)));
      await quiet(300);
      for (const h of open) assert.equal(h.got(), '');
      const late = held(port, octetHead('/v1/traces', KEY2, 512 * 1024));
      open.push(late);
      const got = await head(late);
      assert.match(got, /^HTTP\/1\.1 503 /, got.slice(0, 200));
      assert.match(got, /retry-after: 5/i);
      assert.match(got, /connection: close/i);
      assert.match(got, /uploads_busy/);
    } finally {
      for (const h of open) h.socket.destroy();
      await app.close();
    }
  });
});

describe('the minimum-progress rule: BODY_MIN_KB_PER_S averaged over BODY_STALL_MS', () => {
  // A 1 s window here (BODY_STALL_MS=1000) with the default floor of 16 KB a second: 16 KB a window.
  const env = { MAX_UPLOAD_MB: '1', BODY_IN_FLIGHT: '3', BODY_IN_FLIGHT_PER_KEY: '2', BODY_STALL_MS: '1000', CORS_ORIGINS: 'https://app.example.net' };

  it('the setting: 16 KB a second by default, 0 switches the floor off, anything but a whole number from 0 to 10240 is refused at startup', () => {
    assert.equal(testConfig().bodies.minBytesPerS, 16 * 1024);
    assert.equal(testConfig({ BODY_MIN_KB_PER_S: '0' }).bodies.minBytesPerS, 0);
    assert.equal(testConfig({ BODY_MIN_KB_PER_S: '10240' }).bodies.minBytesPerS, 10240 * 1024);
    for (const bad of ['-1', '10241', '2.5', 'fast']) {
      assert.throws(() => testConfig({ BODY_MIN_KB_PER_S: bad }), (e: unknown) => e instanceof ConfigError && /BODY_MIN_KB_PER_S/.test(e.message), bad);
    }
  });

  it('bodies that trickle in under the floor are dropped like silent ones: 408 with the usual headers, audited, every share given back', async () => {
    const audit: string[] = [];
    const app = await buildApp({ config: testConfig({ RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000', ...env }), deps: fakeDeps(), logger: false, auditStream: { write: (l) => void audit.push(l) } });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as { port: number }).port;
    const trickleHead = (key: string) => octetHead('/v1/traces', key, MB).replace('\r\n\r\n', '\r\nOrigin: https://app.example.net\r\nX-Request-Id: trickle-0001\r\n\r\n');
    // Three uploads fill the 3 MB total, each sending 1 KB every 200 ms (5 KB a second): never silent, so the silence rule
    // alone would keep them, and the total with them, until REQUEST_TIMEOUT_MS.
    const open: Array<{ socket: Socket; got: () => string }> = [];
    const drip = setInterval(() => {
      for (const h of open) if (!h.socket.destroyed) h.socket.write('x'.repeat(1024));
    }, 200);
    try {
      open.push(held(port, trickleHead(KEY)), held(port, trickleHead(KEY)), held(port, trickleHead(KEY2)));
      await quiet(300);
      const blocked = held(port, octetHead('/v1/traces', KEY2, 200 * 1024));
      assert.match(await head(blocked), /^HTTP\/1\.1 503 [\s\S]*uploads_busy/, 'the trickles fill the total');
      blocked.socket.destroy();
      await quiet(2500);
      for (const h of open) {
        const got = h.got();
        assert.match(got, /^HTTP\/1\.1 408 /, got.slice(0, 120));
        assert.match(got, /"code":"body_stalled"/);
        assert.match(got, /The request body arrived too slowly \(\d+ KB in 1 s, under the 16 KB a second this server needs\)/);
        assert.match(got, /connection: close/i);
        // the headers any other error carries: security, CSP, CORS for the allowed origin, the ids, the terms version
        assert.match(got, /x-content-type-options: nosniff/i);
        assert.match(got, /x-frame-options: DENY/i);
        assert.match(got, /content-security-policy: default-src 'none'/i);
        assert.match(got, /access-control-allow-origin: https:\/\/app\.example\.net/i);
        assert.match(got, /access-control-expose-headers: /i);
        assert.match(got, /x-request-id: [0-9a-f-]{36}/i);
        assert.match(got, /x-client-request-id: trickle-0001/i);
        assert.match(got, /x-terms-version: \S+/i);
        assert.ok(h.socket.destroyed || h.socket.readableEnded, 'the connection is closed');
      }
      assert.equal(app.lifecycle.bodiesHeld(), 0, 'every share is given back');
      // Audited as a refusal (bounded to one record per address and reason a minute, so the three from here make one).
      const refused = audit.map((l) => JSON.parse(l) as Record<string, unknown>).filter((r) => r.action === 'refused' && r.status === 'body_stalled');
      assert.ok(refused.length >= 1, audit.join(''));
      assert.equal(refused[0].http_status, 408);
      assert.equal(refused[0].route, 'POST /v1/traces');
      assert.equal(refused[0].ip, '127.0.0.1');
      assert.match(String(refused[0].key_id), /\S/);
      // the budget is free again: a real upload gets in
      const up = await fetch(`http://127.0.0.1:${port}/v1/traces`, { method: 'POST', headers: { authorization: `Bearer ${KEY2}`, 'content-type': 'application/octet-stream' }, body: Buffer.from(fakeSor({ pad: 200 * 1024 })) });
      assert.equal(up.status, 201, await up.text());
    } finally {
      clearInterval(drip);
      for (const h of open) h.socket.destroy();
      await app.close();
    }
  });

  it('slow but steady uploads above the floor are not dropped: about 64 KB a second over several windows, evenly or in bursts', async () => {
    const { app, port } = await listen(env);
    const file = Buffer.from(fakeSor({ pad: 256 * 1024 }));
    /** Send `file` in `step` pieces every `everyMs` on a raw connection; resolves with what came back once a response head is in. */
    const slowly = (key: string, step: number, everyMs: number) => {
      const h = held(port, octetHead('/v1/traces', key, file.length), '');
      let sent = 0;
      const pump = setInterval(() => {
        if (sent >= file.length || h.socket.destroyed) return clearInterval(pump);
        h.socket.write(file.subarray(sent, sent + step));
        sent += step;
      }, everyMs);
      return { h, stop: () => clearInterval(pump), sent: () => Math.min(sent, file.length) };
    };
    // 16 KB every 250 ms, and 32 KB then half a window of nothing (a phone on a bad link): both about 64 KB a second, four
    // times the floor, so the 256 KB file takes about 4 s, four 1 s windows. (A gap as long as the whole window is silence,
    // and is dropped: the window is 30 s by default.)
    const even = slowly(KEY, 16 * 1024, 250);
    const bursts = slowly(KEY2, 32 * 1024, 500);
    try {
      const t0 = Date.now();
      while ((!even.h.got().includes('\r\n\r\n') || !bursts.h.got().includes('\r\n\r\n')) && Date.now() - t0 < 15000) await quiet(50);
      assert.ok(Date.now() - t0 > 2500, `it took several windows (${Date.now() - t0} ms)`);
      for (const s of [even, bursts]) {
        assert.match(s.h.got(), /^HTTP\/1\.1 201 /, s.h.got().slice(0, 300));
        assert.equal(s.sent(), file.length);
      }
      assert.equal(app.lifecycle.bodiesHeld(), 0);
    } finally {
      even.stop();
      bursts.stop();
      even.h.socket.destroy();
      bursts.h.socket.destroy();
      await app.close();
    }
  });
});

describe('POST /mcp pays what its tool costs', () => {
  const rpc = (port: number, name: string, args: Record<string, unknown>) =>
    fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
  const status = (port: number) => fetch(`http://127.0.0.1:${port}/v1/status`, { headers: { authorization: `Bearer ${KEY}` } });

  it('a cable_summary call drains 4 tokens, the same as POST /v1/cable', async () => {
    // a burst of 10 and next to no refill: two uploads (2 each) leave 6, the cable call 2
    const { app, port } = await listen({ RATE_LIMIT_BURST: '10', RATE_LIMIT_PER_MIN: '1' });
    try {
      const ids: string[] = [];
      for (const c of ['fiber 1', 'fiber 2']) {
        const r = await fetch(`http://127.0.0.1:${port}/v1/traces`, { method: 'POST', headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/octet-stream' }, body: Buffer.from(fakeSor({ comment: c })) });
        const text = await r.text();
        assert.equal(r.status, 201, text);
        ids.push((JSON.parse(text) as { id: string }).id);
      }
      const c = await rpc(port, 'cable_summary', { trace_ids: ids });
      const out = await c.text();
      assert.equal(c.status, 200, out);
      assert.doesNotMatch(out, /"isError":true/, out.slice(0, 300));
      assert.equal((await status(port)).status, 200);
      assert.equal((await status(port)).status, 200);
      const third = await status(port);
      assert.equal(third.status, 429, 'the cable call took 4 tokens, so two cheap requests are all that is left');
      assert.equal(((await third.json()) as { error: { code: string } }).error.code, 'rate_limited');
    } finally {
      await app.close();
    }
  });

  it('a cheap tool still costs 1, and a tool the bucket cannot pay for is refused with 429 before it runs', async () => {
    const { app, port } = await listen({ RATE_LIMIT_BURST: '6', RATE_LIMIT_PER_MIN: '1' });
    try {
      // 6 tokens: one find_fault (1) leaves 5; a cable call (4) leaves 1; a second cable call is refused
      assert.equal((await rpc(port, 'find_fault', { trace_id: '0000000000000000' })).status, 200);
      assert.equal((await rpc(port, 'cable_summary', { trace_ids: ['0000000000000000', '0000000000000001'] })).status, 200);
      const refused = await rpc(port, 'cable_summary', { trace_ids: ['0000000000000000', '0000000000000001'] });
      assert.equal(refused.status, 429);
      assert.ok(refused.headers.get('retry-after'));
      assert.equal(refused.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(((await refused.json()) as { error: { code: string } }).error.code, 'rate_limited');
    } finally {
      await app.close();
    }
  });
});
