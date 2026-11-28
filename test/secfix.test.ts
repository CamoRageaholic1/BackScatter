// Low-severity security review fixes: deterministic asks are audited, the trace list survives a restart,
// RATE_LIMIT_BURST has a floor, and the compare advice mentions the launch cable.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { ConfigError, loadConfig, MIN_RATE_BURST, RATE_COST } from '../src/config.js';
import { openAudit } from '../src/http/audit.js';
import { buildApp } from '../src/http/app.js';
import { simShot } from '../src/multi/sim.js';
import { TraceStore } from '../src/store.js';
import { defaultDeps } from '../src/tools/deps.js';
import { makeAnalyzer } from '../src/tools/service.js';

const KEY = 'secfix-key-0123456789abcdef';
const KEY2 = 'secfix-other-0123456789abcdef';
const bearer = (k: string) => ({ authorization: `Bearer ${k}` });
const link = { elements: [
  { t: 'fiber', len: 1000 }, { t: 'connector', loss: 0.3, refl: -50 },
  { t: 'fiber', len: 4000 }, { t: 'end', refl: -14.7 },
] };

function app(extra: Record<string, string> = {}) {
  const config = loadConfig({ AUTH_MODE: 'apikey', API_KEYS: `${KEY},${KEY2}`, LOG_LEVEL: 'silent', RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000', ...extra });
  return buildApp({ config, deps: defaultDeps(config), logger: false });
}
type App = Awaited<ReturnType<typeof app>>;
const up = (a: App, key: string, bytes: Uint8Array) =>
  a.inject({ method: 'POST', url: '/v1/traces?name=s.sor', headers: { ...bearer(key), 'content-type': 'application/octet-stream' }, payload: Buffer.from(bytes) });

describe('audit of deterministic_only asks', () => {
  it('writes an ask event marked deterministic_only, with no text', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bsx-audit-'));
    const path = join(dir, 'audit.log');
    const a = await app({ AUDIT_LOG: path });
    try {
      const id = (await up(a, KEY, simShot(link, { lambda: 1550, seed: 5 }).bytes)).json().id;
      const r = await a.inject({ method: 'POST', url: '/v1/ask', headers: bearer(KEY), payload: { trace_id: id, deterministic_only: true, note: 'secret words' } });
      assert.equal(r.statusCode, 200, r.body);
    } finally {
      await a.close();
    }
    try {
      const lines = readFileSync(path, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      const ask = lines.find((l) => l.action === 'ask');
      assert.ok(ask, 'an ask event');
      assert.equal(ask.deterministic_only, true);
      assert.equal(ask.source, 'deterministic');
      assert.ok(!JSON.stringify(ask).includes('secret words'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('RATE_LIMIT_BURST floor', () => {
  it('is the largest route cost, and a smaller burst fails startup naming the setting', () => {
    assert.equal(MIN_RATE_BURST, Math.max(...Object.values(RATE_COST)));
    const env = { AUTH_MODE: 'apikey', API_KEYS: KEY };
    assert.equal(loadConfig({ ...env, RATE_LIMIT_BURST: String(MIN_RATE_BURST) }).rateLimit.burst, MIN_RATE_BURST);
    assert.throws(
      () => loadConfig({ ...env, RATE_LIMIT_BURST: String(MIN_RATE_BURST - 1) }),
      (e: unknown) => e instanceof ConfigError && e.message.includes('RATE_LIMIT_BURST') && e.message.includes(`at least ${MIN_RATE_BURST}`),
    );
  });
});

describe('GET /v1/traces after a restart with PERSIST_DIR', () => {
  it('lists the caller\'s persisted traces once, and not another key\'s', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bsx-persist-'));
    try {
      const first = await app({ PERSIST_DIR: dir });
      let id: string;
      try {
        id = (await up(first, KEY, simShot(link, { lambda: 1550, seed: 7 }).bytes)).json().id;
      } finally {
        await first.close();
      }
      const second = await app({ PERSIST_DIR: dir });
      try {
        const mine = (await second.inject({ method: 'GET', url: '/v1/traces', headers: bearer(KEY) })).json();
        assert.equal(mine.count, 1);
        assert.equal(mine.traces[0].id, id);
        assert.equal(mine.traces[0].wavelength_nm, 1550);
        const again = (await second.inject({ method: 'GET', url: '/v1/traces', headers: bearer(KEY) })).json();
        assert.equal(again.count, 1, 'no duplicate once loaded into memory');
        const theirs = (await second.inject({ method: 'GET', url: '/v1/traces', headers: bearer(KEY2) })).json();
        assert.equal(theirs.count, 0);
      } finally {
        await second.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('listing persisted traces never analyzes them', () => {
  it('builds rows from metadata only; a legacy metadata file lists with nulls', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bsx-rows-'));
    try {
      const config = loadConfig({ AUTH_MODE: 'apikey', API_KEYS: KEY });
      const inner = makeAnalyzer(defaultDeps(config));
      let calls = 0;
      const mk = () => new TraceStore({ ttlMs: 3600_000, maxEntries: 10, maxBytes: 1 << 30, analyze: (b, i) => { calls++; return inner(b, i); }, persistDir: dir, sweepIntervalMs: 0 });
      const first = mk();
      const a = first.put('k1', simShot(link, { lambda: 1550, seed: 9 }).bytes, 'a.sor');
      first.close();
      // A legacy file: metadata without the header fields.
      const legacy = 'abcdef0123456789';
      mkdirSync(join(dir, 'k1'), { recursive: true });
      writeFileSync(join(dir, 'k1', `${legacy}.json`), JSON.stringify({ id: legacy, fileName: 'old.sor', createdAt: 1, expiresAt: Date.now() + 3600_000 }));
      writeFileSync(join(dir, 'k1', `${legacy}.sor`), 'x');
      const second = mk();
      calls = 0;
      const rows = second.listRows('k1', 200);
      assert.equal(calls, 0, 'no analysis');
      assert.equal(second.stats().entries, 0, 'nothing loaded into memory');
      assert.equal(rows.length, 2);
      const old = rows.find((r) => r.id === legacy)!;
      assert.equal(old.file_name, 'old.sor');
      assert.equal(old.wavelength_nm, null);
      assert.equal(old.length_m, null);
      const mine = rows.find((r) => r.id === a.id)!;
      assert.equal(mine.wavelength_nm, 1550);
      assert.equal(mine.graded, null);
      assert.deepEqual(second.listRows('k1', 1).map((r) => r.id), [a.id], 'bounded to the newest');
      assert.deepEqual(second.listRows('k2', 200), []);
      assert.ok(readdirSync(dir).includes('k1'));
      second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('audit keeps the review fields', () => {
  it('keeps count, kinds and status; drops a field with other text', () => {
    const got: Array<Record<string, any>> = [];
    const sink = openAudit(null, { stdout: { write: (line) => void got.push(JSON.parse(line)) } });
    sink.write({ action: 'review', trace_id: 'abc', count: 3, kinds: ['reflective_event', 'bend'], status: 'ok' });
    sink.write({ action: 'review', count: Number.NaN, kinds: ['bend', 'Free text, from a file'], status: 'has spaces' });
    assert.equal(got[0].count, 3);
    assert.deepEqual(got[0].kinds, ['reflective_event', 'bend']);
    assert.equal(got[0].status, 'ok');
    assert.equal(got[1].count, undefined);
    assert.equal(got[1].kinds, undefined);
    assert.equal(got[1].status, undefined);
  });
});
