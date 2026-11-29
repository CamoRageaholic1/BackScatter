// Small operational guards: HEAD on an export is audited like its GET (refused while the audit file cannot be written),
// AUTH_MODE=proxy without TRUST_PROXY says so at startup, and /v1/status over HTTP does not mention MCP_FILE_ROOT (a
// stdio-only setting).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AuditSink } from '../src/http/audit.js';
import { AUDITED_ROUTE, buildApp } from '../src/http/app.js';
import { startupNotices } from '../src/http/startup.js';
import { GATE_ENV } from './gate-tokens.js';
import { fakeDeps, fakeSor, KEY, testConfig } from './service-doubles.js';

const refusingSink = (): AuditSink => ({ write: () => undefined, reopen: () => true, refusing: () => true, stats: () => ({ written: 0, failed: 0, fell_back: 0, dropped: 0, consecutive: 0, degraded: true }) as unknown as ReturnType<AuditSink['stats']>, close: () => undefined });

describe('operational guards', () => {
  it('HEAD on every export is an audited route, and is refused while the audit file cannot be written', async () => {
    for (const f of ['report.pdf', 'events.csv', 'labeled.sor', 'plot.png']) {
      assert.ok(AUDITED_ROUTE.test(`GET /v1/traces/:id/${f}`));
      assert.ok(AUDITED_ROUTE.test(`HEAD /v1/traces/:id/${f}`), `HEAD ${f}`);
    }
    assert.ok(!AUDITED_ROUTE.test('HEAD /v1/traces/:id'), 'a plain read is not audited');
    const app = await buildApp({ config: testConfig(), deps: fakeDeps(), logger: false, auditSink: refusingSink() });
    try {
      const r = await app.inject({ method: 'HEAD', url: '/v1/traces/0123456789abcdef/report.pdf', headers: { authorization: `Bearer ${KEY}` } });
      assert.equal(r.statusCode, 503);
      assert.equal((await app.inject({ method: 'GET', url: '/v1/status', headers: { authorization: `Bearer ${KEY}` } })).statusCode, 200, 'a read is not refused');
    } finally {
      await app.close();
    }
  });

  it('AUTH_MODE=proxy without TRUST_PROXY warns at startup; with it, it does not', () => {
    const warns = (env: Record<string, string>) => startupNotices(testConfig({ ...GATE_ENV.cloudflare, ...env })).filter((n) => /AUTH_MODE=proxy without TRUST_PROXY/.test(n.msg));
    assert.equal(warns({}).length, 1);
    assert.equal(warns({})[0].level, 'warn');
    assert.equal(warns({ TRUST_PROXY: '1' }).length, 0);
    assert.equal(startupNotices(testConfig()).filter((n) => /TRUST_PROXY/.test(n.msg)).length, 0, 'apikey mode says nothing');
  });

  it('/v1/status over HTTP no longer offers mcp.file_root (file_path is a stdio-only tool argument)', async () => {
    const app = await buildApp({ config: testConfig({ MCP_FILE_ROOT: '/tmp' }), deps: fakeDeps(), logger: false });
    try {
      await app.inject({ method: 'POST', url: '/v1/traces', headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/octet-stream' }, payload: Buffer.from(fakeSor()) });
      const s = await app.inject({ method: 'GET', url: '/v1/status', headers: { authorization: `Bearer ${KEY}` } });
      assert.equal(s.statusCode, 200);
      assert.deepEqual(s.json().mcp, { http: '/mcp' });
      assert.ok(!/file_root/i.test(s.body));
    } finally {
      await app.close();
    }
  });
});
