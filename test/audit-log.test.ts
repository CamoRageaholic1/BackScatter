// The audit log: written whatever LOG_LEVEL says, never turns a completed action into an error, reopened on SIGHUP,
// covers REST compare and cable, files every record under the server's own request id, records refusals (bounded) and
// the client's address on refusals and writes, and keeps every field to its pattern.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';
import { buildApp } from '../src/http/app.js';
import { openAudit, RefusalBound, SUMMARY_ROWS } from '../src/http/audit.js';
import { installSignalHandlers } from '../src/http/shutdown.js';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { simShot } from '../src/multi/sim.js';
import { defaultDeps } from '../src/tools/deps.js';
import { fakeDeps, fakeSor } from './service-doubles.js';

const KEY = 'auditlog-key-0123456789abcdef';
const RO = 'auditlog-read-0123456789abcdef';
const auth = { authorization: `Bearer ${KEY}` };
const octet = { ...auth, 'content-type': 'application/octet-stream' };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const cfg = (extra: Record<string, string> = {}) =>
  loadConfig({ AUTH_MODE: 'apikey', API_KEYS: `${KEY},${RO}:read`, LOG_LEVEL: 'silent', RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000', ...extra });
const tmp = () => mkdtempSync(join(tmpdir(), 'bsx-auditlog-'));
const linesOf = (path: string) => readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>);
const sink = () => {
  const got: string[] = [];
  return { got, write: (s: string) => void got.push(s), json: () => got.map((l) => JSON.parse(l) as Record<string, any>) };
};
const up = (a: { inject: (o: object) => Promise<any> }, comment: string, headers: Record<string, string> = octet) =>
  a.inject({ method: 'POST', url: '/v1/traces?name=a.sor', headers, payload: Buffer.from(fakeSor({ comment })) });

describe('audit records are written whatever LOG_LEVEL says', () => {
  it('without AUDIT_LOG they go to standard output as JSON lines marked "log":"audit", not through the application logger', async () => {
    const audit = sink();
    const logs = sink();
    // The default logger at LOG_LEVEL=silent: it writes nothing, the audit record must still appear.
    const app = await buildApp({ config: cfg({ LOG_LEVEL: 'silent' }), deps: fakeDeps(), logStream: logs, auditStream: audit });
    try {
      assert.equal((await up(app, 'one')).statusCode, 201);
    } finally {
      await app.close();
    }
    assert.deepEqual(logs.got, [], 'the application logger is silent');
    const recs = audit.json();
    assert.equal(recs.length, 1);
    assert.equal(recs[0].log, 'audit');
    assert.equal(recs[0].action, 'upload');
    assert.ok(audit.got[0].startsWith('{"log":"audit",'), 'the marker comes first');
    assert.equal(recs[0].audit_degraded, undefined);
  });

  it('with AUDIT_LOG they go to the file (0600) at LOG_LEVEL=silent too', async () => {
    const dir = tmp();
    const path = join(dir, 'a', 'audit.log');
    const audit = sink();
    const app = await buildApp({ config: cfg({ AUDIT_LOG: path }), deps: fakeDeps(), auditStream: audit });
    try {
      await up(app, 'one');
      await app.close();
      assert.deepEqual(linesOf(path).map((l) => l.action), ['upload']);
      assert.equal(statSync(path).mode & 0o777, 0o600);
      assert.deepEqual(audit.got, [], 'nothing on standard output while the file works');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('a failed audit write never fails the action', () => {
  it('answers 201, reports on the error log, counts, keeps the record on standard output, and the next write tries again', async () => {
    const dir = tmp();
    const path = join(dir, 'audit.log');
    const logs = sink();
    const audit = sink();
    let failing = true;
    const auditIo = {
      write: (fd: number, d: string) => {
        if (failing) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
        return writeSync(fd, d);
      },
    };
    const app = await buildApp({ config: cfg({ AUDIT_LOG: path, LOG_LEVEL: 'error' }), deps: fakeDeps(), logStream: logs, auditStream: audit, auditIo });
    try {
      const r = await up(app, 'first');
      assert.equal(r.statusCode, 201, 'the upload happened and is answered as such');
      const s1 = app.lifecycle.auditStats();
      assert.equal(s1.failed, 1);
      assert.equal(s1.consecutive_failures, 1);
      assert.ok(s1.failing_since);
      const errLine = logs.json().find((l) => /audit write failed/.test(String(l.msg)));
      assert.ok(errLine, 'reported on the error log');
      assert.equal(errLine.level, 50);
      assert.equal(errLine.audit_error.code, 'ENOSPC');
      const degraded = audit.json();
      assert.equal(degraded.length, 1);
      assert.equal(degraded[0].audit_degraded, true);
      assert.equal(degraded[0].action, 'upload', 'the record is not lost');

      failing = false;
      assert.equal((await up(app, 'second')).statusCode, 201);
      const s2 = app.lifecycle.auditStats();
      assert.equal(s2.consecutive_failures, 0, 'the next write tried again and worked');
      assert.equal(s2.failing_since, null);
      assert.equal(s2.failed, 1, 'the earlier failure stays counted');
      await app.close();
      const lines = linesOf(path);
      assert.deepEqual(lines.map((l) => l.action), ['upload', 'audit_recovered']);
      assert.equal(lines[1].count, 1, 'the file says one record went to standard output meanwhile');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the line after a half-written one starts on a new line, so only the torn line is lost', () => {
    const dir = tmp();
    try {
      const path = join(dir, 'audit.log');
      let n = 0;
      const s = openAudit(path, {
        stdout: null,
        io: {
          write: (fd, d) => {
            if (n++ === 0) {
              writeSync(fd, d.slice(0, 10));
              return 10;
            }
            return writeSync(fd, d);
          },
        },
      });
      s.write({ action: 'delete', trace_id: '0123456789abcdef' });
      s.write({ action: 'delete', trace_id: 'fedcba9876543210' });
      s.close();
      const raw = readFileSync(path, 'utf8').split('\n').filter(Boolean);
      assert.equal(raw.length, 3);
      assert.throws(() => JSON.parse(raw[0]));
      assert.equal(JSON.parse(raw[1]).trace_id, 'fedcba9876543210');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('by default the service keeps serving while the file fails: every record is on standard output, marked audit_degraded', async () => {
    const dir = tmp();
    const path = join(dir, 'audit.log');
    let t = 1_000_000;
    const audit = sink();
    const s = openAudit(path, {
      stdout: audit,
      now: () => t,
      io: { write: () => { throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' }); } },
    });
    const app = await buildApp({ config: cfg({ AUDIT_LOG: path }), deps: fakeDeps(), auditSink: s });
    try {
      assert.equal((await up(app, 'a')).statusCode, 201);
      t += 600_000; // ten minutes of failures
      assert.equal((await up(app, 'b')).statusCode, 201, 'not refused: AUDIT_REQUIRED is off');
      assert.equal(s.refusing(), false);
      assert.deepEqual(audit.json().map((r) => [r.action, r.audit_degraded]), [['upload', true], ['upload', true]], 'no silent gap');
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('with AUDIT_REQUIRED, after a sustained failure the audited requests are refused (503 audit_unavailable) until the file can be written; reads and /healthz are not', async () => {
    const dir = tmp();
    const path = join(dir, 'audit.log');
    let t = 1_000_000;
    let failing = true;
    const audit = sink();
    const s = openAudit(path, {
      stdout: audit,
      now: () => t,
      required: true,
      io: { write: (fd, d) => (failing ? (() => { throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' }); })() : writeSync(fd, d)) },
    });
    const app = await buildApp({ config: cfg({ AUDIT_LOG: path }), deps: fakeDeps(), auditSink: s });
    try {
      assert.equal((await up(app, 'a')).statusCode, 201, 'the first failure does not stop anything');
      t += 10_000;
      assert.equal((await up(app, 'b')).statusCode, 201, 'nor does one under 30 s');
      t += 25_000;
      const refused = await up(app, 'c');
      assert.equal(refused.statusCode, 503);
      assert.equal(refused.json().error.code, 'audit_unavailable');
      assert.equal(refused.headers['retry-after'], '5');
      assert.equal((await app.inject({ method: 'GET', url: '/v1/status', headers: auth })).statusCode, 200, 'a read is not refused');
      assert.equal((await app.inject({ method: 'GET', url: '/healthz' })).statusCode, 200);
      assert.equal((await app.inject({ method: 'DELETE', url: '/v1/traces/0123456789abcdef', headers: auth })).statusCode, 503, 'a delete must be audited too');

      failing = false;
      t += 1_000; // under the probe interval: still refused, the file is not hammered
      assert.equal((await up(app, 'd')).statusCode, 503);
      t += 2_000;
      assert.equal((await up(app, 'e')).statusCode, 201, 'the probe wrote, the streak is over');
      const lines = linesOf(path);
      assert.equal(lines[0].action, 'audit_recovered');
      assert.ok(lines[0].count >= 2, 'it says how many records went to standard output');
      assert.equal(lines.at(-1)!.action, 'upload');
      assert.ok(audit.json().every((r) => r.audit_degraded === true), 'only degraded records reached standard output');
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('SIGHUP reopens the audit file', () => {
  it('after a rename-based rotation the next record goes to the new file, not the renamed one', async () => {
    const dir = tmp();
    const path = join(dir, 'audit.log');
    const app = await buildApp({ config: cfg({ AUDIT_LOG: path }), deps: fakeDeps(), auditStream: null });
    const h = installSignalHandlers(app, {}, { deadlineMs: 1000, auditFile: true, tty: false });
    try {
      await up(app, 'before');
      renameSync(path, path + '.1'); // logrotate's rename
      await up(app, 'still the old file');
      assert.equal(existsSync(path), false, 'without a signal the service keeps writing to the renamed file');
      assert.equal(linesOf(path + '.1').length, 2);

      process.kill(process.pid, 'SIGHUP');
      const t0 = Date.now();
      while (!existsSync(path) && Date.now() - t0 < 3000) await sleep(10);
      assert.ok(existsSync(path), 'SIGHUP created the file again');
      assert.equal(statSync(path).mode & 0o777, 0o600);
      await up(app, 'after');
      assert.equal(linesOf(path + '.1').length, 2, 'the rotated file gets nothing more');
      assert.deepEqual(linesOf(path).map((l) => l.action), ['upload']);
      assert.equal(app.lifecycle.auditStats().reopened, 1);
    } finally {
      h.dispose();
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('REST compare and cable are audited like their MCP versions', () => {
  it('a compare and a cable batch write tool, ok, trace and source; a failed one says ok false', async () => {
    const dir = tmp();
    const path = join(dir, 'audit.log');
    const config = cfg({ AUDIT_LOG: path });
    const app = await buildApp({ config, deps: defaultDeps(config), auditStream: null });
    const link = { elements: [{ t: 'fiber', len: 1000 }, { t: 'connector', loss: 0.3, refl: -50 }, { t: 'fiber', len: 2500 }, { t: 'splice', loss: 0.08 }, { t: 'fiber', len: 4000 }, { t: 'end', refl: -14.7 }] };
    const put = async (lambda: number) => (await app.inject({ method: 'POST', url: '/v1/traces', headers: octet, payload: Buffer.from(simShot(link, { lambda, seed: 7 }).bytes) })).json().id as string;
    try {
      const a = await put(1550);
      const b = await put(1310);
      assert.equal((await app.inject({ method: 'POST', url: '/v1/compare', headers: auth, payload: { kind: 'wavelengths', a, b } })).statusCode, 200);
      assert.equal((await app.inject({ method: 'POST', url: '/v1/cable', headers: auth, payload: { trace_ids: [a, b] } })).statusCode, 200);
      assert.equal((await app.inject({ method: 'POST', url: '/v1/compare', headers: auth, payload: { kind: 'wavelengths', a, b: '0123456789abcdef' } })).statusCode, 404);
      await app.close();
      const lines = linesOf(path);
      const cmp = lines.filter((l) => l.action === 'compare');
      assert.deepEqual(cmp.map((l) => [l.tool, l.ok, l.trace_id, l.source]), [['compare_traces', true, a, 'deterministic'], ['compare_traces', false, a, 'deterministic']]);
      const cab = lines.find((l) => l.action === 'cable');
      assert.deepEqual({ tool: cab!.tool, ok: cab!.ok, count: cab!.count, source: cab!.source }, { tool: 'cable_summary', ok: true, count: 2, source: 'deterministic' });
      assert.match(cab!.key_id, /^k[0-9a-f]{10}$/);
      assert.ok(cab!.request_id);
      assert.equal(cab!.ip, undefined, 'a read is not a write record: no address');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the request id in an audit record is the server\'s own', () => {
  it('ignores X-Request-Id for request_id, keeps a valid one apart as client_request_id, and drops an invalid one', async () => {
    const audit = sink();
    const app = await buildApp({ config: cfg(), deps: fakeDeps(), auditStream: audit });
    try {
      const forged = 'someone-elses-id-0001';
      const r = await up(app, 'one', { ...octet, 'x-request-id': forged });
      assert.equal(r.statusCode, 201);
      assert.notEqual(r.headers['x-request-id'], forged);
      const bad = await up(app, 'two', { ...octet, 'x-request-id': 'has spaces and \u0001 control' });
      assert.equal(bad.statusCode, 201);
      await up(app, 'three');
      const [a, b, c] = audit.json();
      assert.equal(a.request_id, r.headers['x-request-id'], 'the record carries the id the response shows');
      assert.notEqual(a.request_id, forged);
      assert.equal(a.client_request_id, forged);
      assert.equal(b.client_request_id, undefined);
      assert.equal(c.client_request_id, undefined);
      assert.match(a.request_id, /^[0-9a-f-]{36}$/);
      // The client's id still comes back, apart from ours: in a header and in error bodies.
      assert.equal(r.headers['x-client-request-id'], forged);
      assert.equal(bad.headers['x-client-request-id'], undefined);
      const err = await app.inject({ method: 'GET', url: '/v1/status', headers: { 'x-request-id': forged } });
      assert.equal(err.statusCode, 401);
      assert.equal(err.json().error.client_request_id, forged);
      assert.equal(err.json().error.request_id, err.headers['x-request-id']);
      assert.equal((await app.inject({ method: 'GET', url: '/v1/status' })).json().error.client_request_id, undefined);
    } finally {
      await app.close();
    }
  });
});

describe('refusals are audited, with the address, and the log cannot be flooded through them', () => {
  it('a 401, a 403 and a 429 each leave a record with the route, the status, the reason and the address; a flood of one kind is one record', async () => {
    const audit = sink();
    const app = await buildApp({ config: cfg({ RATE_LIMIT_BURST: '6', RATE_LIMIT_PER_MIN: '1' }), deps: fakeDeps(), auditStream: audit });
    try {
      for (let i = 0; i < 12; i++) await app.inject({ method: 'GET', url: '/v1/status', headers: { authorization: 'Bearer wrong-key-' + i } });
      const ro = await app.inject({ method: 'POST', url: '/v1/traces', headers: { authorization: `Bearer ${RO}`, 'content-type': 'application/octet-stream' }, payload: Buffer.from(fakeSor()) });
      assert.equal(ro.statusCode, 403);
      let limited = 0;
      for (let i = 0; i < 20; i++) if ((await app.inject({ method: 'GET', url: '/v1/status', headers: auth })).statusCode === 429) limited++;
      assert.ok(limited > 0);
      const recs = audit.json().filter((r) => r.action === 'refused');
      const by = (code: string) => recs.filter((r) => r.status === code);
      assert.equal(by('unauthorized').length, 1, '12 wrong keys from one address, one record');
      assert.deepEqual({ http_status: by('unauthorized')[0].http_status, ip: by('unauthorized')[0].ip, route: by('unauthorized')[0].route }, { http_status: 401, ip: '127.0.0.1', route: 'GET /v1/status' });
      // the 12 wrong keys passed the failed-sign-in throttle (10), so some were answered 429 rate_limited: one record for those
      assert.equal(by('forbidden').length, 1);
      assert.equal(by('forbidden')[0].http_status, 403);
      assert.match(by('forbidden')[0].key_id, /^k[0-9a-f]{10}$/);
      assert.equal(by('forbidden')[0].route, 'POST /v1/traces');
      assert.ok(by('rate_limited').length >= 1 && by('rate_limited').length <= 2);
      const all = JSON.stringify(recs);
      assert.ok(!all.includes('wrong-key') && !all.includes(KEY) && !all.includes(RO), 'no key in a record');
      assert.ok(recs.every((r) => r.log === 'audit' && r.ts && r.request_id));
    } finally {
      await app.close();
    }
  });

  it('RefusalBound: one record per address and reason a minute, 20 a minute in all, and a summary of what was left out', () => {
    let t = 0;
    const b = new RefusalBound({ now: () => t });
    assert.equal(b.admit('1.1.1.1|unauthorized'), true);
    for (let i = 0; i < 50; i++) assert.equal(b.admit('1.1.1.1|unauthorized'), false);
    let written = 1;
    for (let i = 0; i < 1000; i++) if (b.admit(`10.0.${i >> 8}.${i & 255}|unauthorized`)) written++;
    assert.equal(written, 20);
    assert.equal(b.takeSummary(), null, 'the window has not ended');
    t += 61_000;
    const sum = b.takeSummary()!;
    assert.equal(sum.total, 50 + 981);
    assert.equal(sum.top.length, SUMMARY_ROWS);
    assert.ok(sum.top.every((r) => r.ip !== '1.1.1.1'), 'it had a record of its own, so the 981 addresses with none come first; its 50 are still in the total');
    assert.equal(b.takeSummary(), null, 'taking it clears it');
  });

  it('a flood from a few addresses and reasons cannot hide a fifth address: it is in the summary, not on another address\'s record', () => {
    // The reviewer's case: 4 addresses x 5 reasons fill the cap at the start of each window; 1,500 refusals follow from a fifth.
    let t = 0;
    const b = new RefusalBound({ now: () => t });
    const reasons = ['unauthorized', 'forbidden', 'cross_site', 'rate_limited', 'host_not_allowed'];
    for (let w = 0; w < 3; w++) {
      t = w * 60_000;
      for (let a = 1; a <= 4; a++) for (const r of reasons) b.admit(`10.0.0.${a}|${r}`);
      for (let i = 0; i < 500; i++) {
        t = w * 60_000 + 1000 + i;
        assert.equal(b.admit('198.51.100.7|unauthorized'), false, 'the cap is full: no record of its own');
      }
      t = (w + 1) * 60_000 + 500;
      const sum = b.takeSummary();
      assert.ok(sum, 'one summary per window');
      assert.deepEqual(sum.top[0], { ip: '198.51.100.7', status: 'unauthorized', count: 500 }, 'the address appears, with its count');
    }
  });

  it('over HTTP: refusals past the cap leave one summary record naming the addresses, written when the log closes', async () => {
    const audit = sink();
    const app = await buildApp({ config: cfg(), deps: fakeDeps(), auditStream: audit });
    try {
      for (let i = 1; i <= 25; i++) await app.inject({ method: 'GET', url: '/v1/status', headers: { authorization: 'Bearer nope' }, remoteAddress: `198.51.100.${i}` });
    } finally {
      await app.close();
    }
    const recs = audit.json();
    assert.equal(recs.filter((r) => r.status === 'unauthorized').length, 20);
    const sum = recs.find((r) => r.status === 'summary');
    assert.ok(sum);
    assert.equal(sum.action, 'refused');
    assert.equal(sum.suppressed, 5);
    assert.deepEqual(sum.left_out.map((r: any) => r.ip).sort(), ['198.51.100.21', '198.51.100.22', '198.51.100.23', '198.51.100.24', '198.51.100.25']);
    assert.equal(sum.ip, undefined, 'the summary is not filed under one address');
  });

  it('a few busy addresses cannot push a quieter one out of the summary: addresses with no record of their own are named first (3b)', () => {
    // The re-check's case: 4 helper addresses x 5 reasons fill the cap, each helper pair is repeated 600 times, the target 500.
    let t = 0;
    const b = new RefusalBound({ now: () => t });
    const reasons = ['unauthorized', 'forbidden', 'cross_site', 'rate_limited', 'host_not_allowed'];
    let targetRecords = 0;
    for (let w = 0; w < 3; w++) {
      t = w * 60_000;
      b.takeSummary();
      for (let rep = 0; rep < 600; rep++) for (let a = 1; a <= 4; a++) for (const r of reasons) b.admit(`10.0.0.${a}|${r}`);
      for (let i = 0; i < 500; i++) {
        t = w * 60_000 + 1000 + i;
        if (b.admit('198.51.100.7|unauthorized')) targetRecords++;
      }
    }
    t = 3 * 60_000;
    assert.equal(targetRecords, 0, 'it never gets a record of its own');
    const sum = b.takeSummary(true)!;
    assert.deepEqual(sum.top[0], { ip: '198.51.100.7', status: 'unauthorized', count: 500 }, 'it is the first row: the others have records of their own');
    assert.equal(sum.total, 20 * 599 + 500, 'the total stays honest');
  });

  it('12 busier addresses do not push a quieter one out either (case B)', () => {
    let t = 0;
    const b = new RefusalBound({ now: () => t });
    const reasons = ['unauthorized', 'forbidden', 'cross_site', 'rate_limited', 'host_not_allowed'];
    for (let a = 1; a <= 4; a++) for (const r of reasons) b.admit(`10.0.0.${a}|${r}`);
    for (let a = 1; a <= 12; a++) for (let i = 0; i < 2000; i++) { t += 1; b.admit(`203.0.113.${a}|unauthorized`); }
    for (let i = 0; i < 100; i++) { t += 1; b.admit('198.51.100.7|unauthorized'); }
    const sum = b.takeSummary(true)!;
    assert.ok(sum.top.some((r) => r.ip === '198.51.100.7' && r.count === 100), 'named, with its count');
    assert.equal(sum.total, 12 * 2000 + 100);
    assert.ok(sum.top.length <= SUMMARY_ROWS && SUMMARY_ROWS === 50);
  });

  it('the rows are bounded: past SUMMARY_ROWS hidden pairs only the busiest are named, and the total still counts them all', () => {
    let t = 0;
    const b = new RefusalBound({ now: () => t });
    for (let i = 0; i < 20; i++) b.admit(`10.1.0.${i}|unauthorized`); // fill the cap
    for (let i = 0; i < 80; i++) for (let k = 0; k <= i; k++) b.admit(`10.2.0.${i}|unauthorized`);
    t += 61_000;
    const sum = b.takeSummary()!;
    assert.equal(sum.top.length, SUMMARY_ROWS);
    assert.equal(sum.top[0].count, 80);
    assert.equal(sum.total, (80 * 81) / 2);
  });

  it('RefusalBound keeps its memory bounded', () => {
    let t = 0;
    const b = new RefusalBound({ now: () => (t += 1), windowMs: 10_000_000, globalMax: 1e9, maxKeys: 100 });
    for (let i = 0; i < 5000; i++) b.admit('k' + i);
    assert.ok((b as unknown as { seen: Map<string, unknown> }).seen.size <= 100);
  });
});

describe('the client address', () => {
  it('is on the records of writes (upload, delete) and not on the others', async () => {
    const dir = tmp();
    const path = join(dir, 'audit.log');
    const app = await buildApp({ config: cfg({ AUDIT_LOG: path }), deps: fakeDeps(), auditStream: null });
    try {
      const id = (await up(app, 'one')).json().id as string;
      await app.inject({ method: 'POST', url: '/v1/ask', headers: auth, payload: { trace_id: id, deterministic_only: true } });
      await app.inject({ method: 'GET', url: `/v1/traces/${id}/events.csv`, headers: auth });
      await app.inject({ method: 'DELETE', url: `/v1/traces/${id}`, headers: auth });
      await app.close();
      const lines = linesOf(path);
      assert.deepEqual(lines.map((l) => [l.action, l.ip ?? null]), [['upload', '127.0.0.1'], ['ask', null], ['export', null], ['delete', '127.0.0.1']]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('every audit field keeps to its pattern', () => {
  it('drops values that are not the plain shape: no file text, model text or injected line can ride along', () => {
    const out = sink();
    const s = openAudit(null, { stdout: out });
    s.write({
      action: 'ask',
      key_id: 'k a b',
      user: 'dave@example.net\nINJECTED',
      request_id: 'short',
      client_request_id: 'bad id with spaces',
      ip: 'not an address; DROP',
      trace_id: 'Cable 12 north, from the file',
      trace_sha: 'abc',
      tool: 'Find the fault now',
      event_id: 'sor 1',
      role: 'free text',
      format: 'pdf; rm -rf',
      route: 'GET /v1/\nstatus',
      http_status: 99999,
      suppressed: -4,
      status: 'free text',
      source: 'the model said' as never,
      display_m: 'far' as never,
    });
    s.write({ action: 'drop table' as never, key_id: 'k0123456789', ip: '2001:db8::1', trace_id: '0123456789abcdef', route: 'POST /v1/traces/:id/labels', http_status: 429, role: 'cleared-all' });
    const [a, b] = out.json();
    assert.deepEqual(Object.keys(a).sort(), ['action', 'log', 'ts'], 'only the (valid) action survives');
    assert.equal(b.action, undefined);
    assert.deepEqual({ ip: b.ip, route: b.route, http_status: b.http_status, role: b.role, trace_id: b.trace_id }, { ip: '2001:db8::1', route: 'POST /v1/traces/:id/labels', http_status: 429, role: 'cleared-all', trace_id: '0123456789abcdef' });
  });
});

describe('standard output as the audit stream', () => {
  it('a closed pipe does not crash the server: the write fails inside the try, the record is counted as failed', async () => {
    // The reviewer's case: stdout is a pipe whose reader has gone. A stream write would raise EPIPE later as an unhandled event.
    const url = pathToFileURL(join(process.cwd(), 'src/http/audit.ts')).href;
    const code = `import { openAudit } from ${JSON.stringify(url)};
      const s = openAudit(null);
      setTimeout(() => {
        for (let i = 0; i < 3; i++) s.write({ action: 'refused', ip: '127.0.0.1', http_status: 403, status: 'forbidden' });
        setTimeout(() => { console.error('stats ' + JSON.stringify(s.stats())); process.exit(0); }, 300);
      }, 400);`;
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.destroy(); // the reader is gone
    let err = '';
    child.stderr.on('data', (d) => (err += d));
    const exit = await new Promise<number | null>((r) => child.on('exit', r));
    assert.equal(exit, 0, err);
    const stats = JSON.parse(/stats (.*)/.exec(err)![1]);
    assert.equal(stats.written, 0, 'not counted as written');
    assert.equal(stats.failed, 3, 'counted as failed');
  });
});

describe('standard output that will not take a record', () => {
  it('a record it drops is counted and reported on standard error, once, not once per record', () => {
    const err: string[] = [];
    const s = openAudit(null, { stdout: { write: () => { throw Object.assign(new Error('EPIPE: broken pipe, write'), { code: 'EPIPE' }); } }, stderr: { write: (l) => void err.push(l) } });
    for (let i = 0; i < 5; i++) s.write({ action: 'delete', trace_id: '0123456789abcdef' });
    assert.equal(s.stats().stdout_failed, 5);
    assert.equal(s.stats().written, 0);
    assert.equal(err.length, 1, 'one report');
    const r = JSON.parse(err[0]);
    assert.equal(r.level, 50);
    assert.equal(r.audit_error.code, 'EPIPE');
    assert.match(r.msg, /could not be written to standard output and was dropped/);
  });

  it('the copy of a record the file could not take is reported the same way when standard output fails too', () => {
    const dir = tmp();
    try {
      const err: string[] = [];
      const s = openAudit(join(dir, 'a.log'), {
        io: { write: () => { throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); } },
        stdout: { write: () => { throw Object.assign(new Error('EPIPE'), { code: 'EPIPE' }); } },
        stderr: { write: (l) => void err.push(l) },
      });
      s.write({ action: 'delete', trace_id: '0123456789abcdef' });
      assert.equal(s.stats().failed, 1);
      assert.equal(s.stats().stdout_failed, 1);
      assert.equal(err.length, 1);
      s.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a pipe nobody reads stalls the event loop for one short wait, then the records are dropped at once until the back-off ends (2b)', async () => {
    // The re-check's case: stdout is a pipe that is never read. Before: about 1.5 s of waiting for every record. Now: one wait of at most 100 ms per 5 s.
    const url = pathToFileURL(join(process.cwd(), 'src/http/audit.ts')).href;
    const code = `import { openAudit } from ${JSON.stringify(url)};
      void process.stdout.writable; // makes the pipe non-blocking, as when the server's own stdout has been touched
      const s = openAudit(null);
      let worst = 0; const t0 = Date.now(); let n = 0;
      for (; n < 3000 && Date.now() - t0 < 4000; n++) {
        const t = Date.now();
        s.write({ action: 'upload', key_id: 'anon', request_id: 'r' + String(n).padStart(10, '0'), trace_id: 'a'.repeat(16), trace_sha: 'b'.repeat(64), events_kept: Array.from({ length: 40 }, (_, k) => 'e' + k) });
        worst = Math.max(worst, Date.now() - t);
      }
      console.error('RESULT ' + JSON.stringify({ n, worst, total: Date.now() - t0, stats: s.stats() }));
      process.exit(0);`;
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.pause(); // never read
    let err = '';
    child.stderr.on('data', (d) => (err += d));
    const exit = await new Promise<number | null>((r) => child.on('exit', r));
    assert.equal(exit, 0, err);
    const res = JSON.parse(/RESULT (.*)/.exec(err)![1]);
    assert.ok(res.n >= 1000, `the loop ran its records (${res.n})`);
    assert.ok(res.stats.stdout_failed > 0, 'the pipe filled and records were dropped');
    assert.ok(res.worst < 400, `no record waited more than one short spin (${res.worst} ms)`);
    assert.ok(res.total < 2500, `the whole run cost bounded time (${res.total} ms)`);
    const reports = err.split('\n').filter((l) => l.includes('could not be written to standard output'));
    assert.equal(reports.length, 1, 'reported once on standard error');
  });
});

describe('AUDIT_REQUIRED needs a file', () => {
  it('is refused at startup without AUDIT_LOG, with a message that says to set it', () => {
    assert.throws(() => cfg({ AUDIT_REQUIRED: 'true' }), (e: unknown) => e instanceof Error && /AUDIT_REQUIRED=true needs AUDIT_LOG: set AUDIT_LOG to a file path/.test(e.message));
    assert.equal(cfg({ AUDIT_REQUIRED: 'true', AUDIT_LOG: '/tmp/bsx-audit-config-test.log' }).auditRequired, true);
    assert.equal(cfg().auditRequired, false);
  });
});

describe('MCP records (whole-branch audit, tools finding 5)', () => {
  it('trace_plot is recorded as an export with its view, and compare_traces names its first trace, as the HTTP routes do', async () => {
    const { fakeDeps, fakeSor, KEY, testConfig } = await import('./service-doubles.js');
    const lines: string[] = [];
    const app = await buildApp({ config: testConfig(), deps: fakeDeps(), logger: false, auditStream: { write: (l: string) => void lines.push(l) } });
    const auth = { authorization: `Bearer ${KEY}` };
    const mcp = (id: number, name: string, args: Record<string, unknown>) =>
      app.inject({ method: 'POST', url: '/mcp', headers: { ...auth, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, payload: { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } } });
    try {
      const ids: string[] = [];
      for (const c of ['p1', 'p2']) {
        const r = await app.inject({ method: 'POST', url: `/v1/traces?name=${c}.sor`, headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from(fakeSor({ comment: c })) });
        assert.equal(r.statusCode, 201, r.body);
        ids.push(r.json().id);
      }
      assert.equal((await mcp(1, 'trace_plot', { trace_id: ids[0], view: 'ends' })).statusCode, 200);
      assert.equal((await mcp(2, 'compare_traces', { kind: 'baseline', a: ids[0], b: ids[1] })).statusCode, 200);
      const recs = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
      const plot = recs.filter((r) => r.action === 'export' && r.tool === 'trace_plot');
      assert.equal(plot.length, 1, JSON.stringify(recs.map((r) => r.action)));
      assert.equal(plot[0].trace_id, ids[0]);
      assert.equal(plot[0].format, 'plot-ends');
      const cmp = recs.filter((r) => r.action === 'mcp_tool' && r.tool === 'compare_traces');
      assert.equal(cmp.length, 1);
      assert.equal(cmp[0].trace_id, ids[0], 'the first trace, as POST /v1/compare records it');
    } finally {
      await app.close();
    }
  });
});

describe("an administrator's account changes and the deletion of all of a caller's traces (backbone step I9)", () => {
  it('keep the account id and its new status only in their fixed shapes: no email, name or other value rides along', () => {
    const out = sink();
    const s = openAudit(null, { stdout: out });
    const id = '0b7c2d4e-1f2a-4b3c-8d9e-0123456789ab';
    s.write({ action: 'erase', person_id: id, account: 'erased', ok: true, count: 2 });
    s.write({ action: 'person_status', person_id: id, account: 'disabled', ok: true });
    s.write({ action: 'people_list', count: 3 });
    s.write({ action: 'delete', count: 5 });
    // Values a client or a row could choose: an email as the id, an upper-case id, a status outside the list, extra keys.
    s.write({ action: 'person_status', person_id: 'boss@example.net', account: 'deleted' as never, ...({ email: 'boss@example.net', name: 'Boss' } as object) });
    s.write({ action: 'erase', person_id: id.toUpperCase() });
    s.close();
    const recs = out.json().map(({ ts: _ts, log: _log, ...r }) => r);
    assert.deepEqual(recs, [
      { action: 'erase', person_id: id, account: 'erased', ok: true, count: 2 },
      { action: 'person_status', person_id: id, account: 'disabled', ok: true },
      { action: 'people_list', count: 3 },
      { action: 'delete', count: 5 },
      { action: 'person_status' },
      { action: 'erase' },
    ]);
  });
});
