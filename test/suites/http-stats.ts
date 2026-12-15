/**
 * Usage statistics over HTTP (backbone step I8), on the test database (test/pg-kit.ts), through buildApp with DATABASE_URL:
 *  - requests are counted per day by what they did, failed and refused ones too, and the outcomes per wavelength and pulse;
 *  - nothing from the files or the requests reaches a statistics row (ISC-58): no trace id, file name, hash, key, key id,
 *    address, distance or note, and no principal while STATS_PER_PERSON is off;
 *  - STATS_PER_PERSON=true names the principal, by=person splits the counts by the person or key's row;
 *  - the queue fails open: a database that refuses the statistics never fails a request, and the drops show in /v1/status;
 *  - the admin routes need the admin scope and check their window; the last events are written at shutdown;
 *  - STATS_RAW_DAYS and STATS_DAILY_DAYS are kept by the retention sweep.
 * Simulated plant (src/multi/sim.ts) and fake SOR doubles only.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { FastifyInstance } from 'fastify';
import { DbError, type Db, type QueryResult, type Queryable } from '../../src/db/db.js';
import * as SQL from '../../src/db/sql.js';
import { buildApp } from '../../src/http/app.js';
import { simShot } from '../../src/multi/sim.js';
import { defaultDeps } from '../../src/tools/deps.js';
import type { Deps } from '../../src/tools/types.js';
import type { TestDb } from '../pg-kit.js';
import { fakeDeps, fakeSor, KEY, KEY2, testConfig } from '../service-doubles.js';

const ADMIN_KEY = 'admin-key-0123456789abcdef';
const API_KEYS = `${KEY},${KEY2},${ADMIN_KEY}:read+locate+ask+admin`;
const LINK = { elements: [{ t: 'fiber', len: 1000 }, { t: 'connector', loss: 0.3, refl: -50 }, { t: 'fiber', len: 3200 }, { t: 'end', refl: -30 }] };
const bearer = (k: string) => ({ authorization: `Bearer ${k}` });
const today = () => new Date().toISOString().slice(0, 10);

/** A Db whose statistics flush fails with this SQLSTATE while `fail` is set; every other statement runs. */
function failingFlush(db: Db): Db & { fail: string | null } {
  const w = { fail: null as string | null };
  const wrap = (q: Queryable): Queryable => ({
    async query<R>(sql: string, params?: readonly unknown[]): Promise<QueryResult<R>> {
      if (w.fail && sql === SQL.USAGE_FLUSH) throw new DbError(w.fail);
      return q.query<R>(sql, params);
    },
    exec: (sql: string) => q.exec(sql),
  });
  const top = wrap(db);
  return Object.assign(w, { query: top.query, exec: top.exec, transaction: <T>(fn: (tx: Queryable) => Promise<T>) => db.transaction((tx) => fn(wrap(tx))), close: () => db.close() });
}

export function httpStatsSuite(tdb: TestDb): void {
  describe(`usage statistics over HTTP (backbone step I8, ${tdb.kind})`, () => {
    const cleanups: Array<() => Promise<void> | void> = [];
    after(async () => {
      for (const c of cleanups.reverse()) await c();
    });

    async function rig(env: Record<string, string> = {}, o: { deps?: Deps; db?: Db } = {}) {
      const db = o.db ?? (await tdb.scratch());
      const root = mkdtempSync(join(tmpdir(), 'bsx-stats-'));
      cleanups.push(() => rmSync(root, { recursive: true, force: true }));
      const config = testConfig({ API_KEYS, DATABASE_URL: 'postgres://bsx@localhost/bsx_test', BLOB_DIR: root, DB_MIGRATE: 'auto', RATE_LIMIT_BURST: '100000', RATE_LIMIT_PER_MIN: '100000', ...env });
      const app = await buildApp({ config, deps: o.deps ?? fakeDeps(), db, logger: false });
      cleanups.push(() => app.close());
      const keyId = (k: string) => config.auth.keyIds[[KEY, KEY2, ADMIN_KEY].indexOf(k)];
      return { app, db, config, keyId };
    }
    const upload = (app: FastifyInstance, bytes: Uint8Array, headers: Record<string, string>, name = 'a.sor', launch?: number) =>
      app.inject({ method: 'POST', url: `/v1/traces?name=${name}${launch !== undefined ? `&launch_m=${launch}` : ''}`, headers: { ...headers, 'content-type': 'application/octet-stream' }, payload: Buffer.from(bytes) });
    const usage = async (app: FastifyInstance, query = '') => {
      await app.lifecycle.flushUsage();
      return app.inject({ method: 'GET', url: `/v1/admin/stats/usage${query}`, headers: bearer(ADMIN_KEY) });
    };
    const rawRows = async (db: Db) => (await db.query<Record<string, unknown>>(`SELECT * FROM usage_events ORDER BY id`)).rows;
    const dailyRows = async (db: Db) => (await db.query<Record<string, unknown>>(`SELECT * FROM usage_daily`)).rows;

    describe('counted by what each request did, never by what it carried', () => {
      let deps: Deps;
      let s: Awaited<ReturnType<typeof rig>>;
      let id = '';
      const shot = (seed: number) => simShot(LINK, { lambda: 1550, seed }).bytes;
      before(async () => {
        deps = defaultDeps(testConfig());
        cleanups.push(() => deps.close?.());
        s = await rig({}, { deps });
        const up = await upload(s.app, shot(15), bearer(KEY), 'Northline-A-1.sor', 1000);
        assert.equal(up.statusCode, 201, up.body);
        id = up.json().id;
        assert.equal((await upload(s.app, new TextEncoder().encode('not an otdr file'), bearer(KEY), 'notes.sor')).statusCode >= 400, true, 'a failed upload');
        const ask = await s.app.inject({ method: 'POST', url: '/v1/ask', headers: bearer(KEY), payload: { trace_id: id, note: 'customer at Pole 10 reports an outage', expected_length_m: 4213.7 } });
        assert.equal(ask.statusCode, 200, ask.body);
        const grade = await s.app.inject({ method: 'POST', url: `/v1/traces/${id}/grade`, headers: bearer(KEY), payload: { expected_length_m: 4213.7 } });
        assert.equal(grade.statusCode, 200, grade.body);
        assert.equal((await s.app.inject({ method: 'GET', url: `/v1/traces/${id}/events.csv`, headers: bearer(KEY) })).statusCode, 200);
        assert.equal((await s.app.inject({ method: 'GET', url: `/v1/traces/${id}`, headers: bearer(KEY) })).statusCode, 200, 'a read is not counted');
        assert.equal((await s.app.inject({ method: 'POST', url: '/v1/traces', headers: bearer('not-a-key-0123456789abcdef'), payload: {} })).statusCode, 401, 'refused: no such key');
        // the same refusal from the same address again: counted under the audit log's bound (one per address and reason a
        // minute), so a flood that needs no key cannot fill the statistics (review finding, 2026-12-15); still one below
        for (let i = 0; i < 5; i++) assert.equal((await s.app.inject({ method: 'POST', url: '/v1/traces', headers: bearer(`not-a-key-${i}123456789abcdef`), payload: {} })).statusCode, 401);
        assert.equal((await s.app.inject({ method: 'GET', url: '/v1/admin/stats/usage', headers: bearer(KEY2) })).statusCode, 403, 'refused: no admin scope');
        assert.equal((await s.app.inject({ method: 'GET', url: `/v1/traces/${id}/events.csv`, headers: bearer(KEY2) })).statusCode, 404, "a failed export: another key's trace");
      });

      it('GET /v1/admin/stats/usage: one row for today with the completed uploads, asks, grades and exports, the failed and the refused requests', async () => {
        const r = await usage(s.app);
        assert.equal(r.statusCode, 200, r.body);
        const body = r.json();
        assert.deepEqual([body.group, body.by, body.to], ['day', 'org', today()]);
        assert.deepEqual(body.rows, [{ period: today(), uploads: 1, asks: 1, ai_calls: 0, reviews: 0, exports: 1, grades: 1, mcp_calls: 0, failed: 2, refused: 2 }]);
        const month = (await usage(s.app, '?group=month')).json();
        assert.equal(month.rows.length, 1);
        assert.equal(month.rows[0].period, `${today().slice(0, 7)}-01`, 'a month row starts on the first');
      });

      it('GET /v1/admin/stats/outcomes: the deterministic answer and the grade at 1550 nm and 100 ns', async () => {
        await s.app.lifecycle.flushUsage();
        const w = await s.app.inject({ method: 'GET', url: '/v1/admin/stats/outcomes', headers: bearer(ADMIN_KEY) });
        assert.equal(w.statusCode, 200, w.body);
        assert.equal(w.json().rows.length, 1);
        const row = w.json().rows[0];
        assert.equal(row.wavelength_nm, 1550);
        assert.equal(row.break + row.reaches + row.cannot_tell, 1, 'the ask');
        assert.equal(row.pass + row.fail + row.not_graded, 1, 'the grade');
        const p = (await s.app.inject({ method: 'GET', url: '/v1/admin/stats/outcomes?by=pulse', headers: bearer(ADMIN_KEY) })).json();
        assert.equal(p.by, 'pulse');
        assert.equal(p.rows[0].pulse_ns, 100);
      });

      it("ISC-58: no statistics row holds the trace id, its hash, the file name, the note, a distance, a key, a key id or an address, and none names a principal while STATS_PER_PERSON is off", async () => {
        await s.app.lifecycle.flushUsage();
        const raw = await rawRows(s.db);
        const daily = await dailyRows(s.db);
        assert.ok(raw.length >= 8, `${raw.length} events`);
        const sha = (await s.db.query<{ sha256: string }>(`SELECT sha256 FROM blobs LIMIT 1`)).rows[0].sha256;
        const text = JSON.stringify([raw, daily]);
        for (const secret of [id, sha, sha.slice(16, 32), 'Northline', 'notes.sor', 'Pole 10', 'outage', '4213.7', KEY, KEY2, ADMIN_KEY, s.keyId(KEY), s.keyId(KEY2), '127.0.0.1', 'not-a-key']) {
          assert.ok(!text.includes(secret), `no statistics row holds ${secret}`);
        }
        assert.ok(raw.every((r) => r.principal_id === null) && daily.every((r) => r.principal_id === null), 'no principal');
        assert.deepEqual([...new Set(raw.map((r) => r.action))].sort(), ['ask', 'export', 'grade', 'refused', 'upload']);
        assert.deepEqual(raw.filter((r) => r.action === 'refused').map((r) => r.status).sort(), ['forbidden', 'unauthorized']);
        assert.deepEqual(raw.filter((r) => r.action === 'export' && r.ok === false).map((r) => r.status), ['trace_not_found']);
      });

      it('by=person is refused while STATS_PER_PERSON is off; /v1/status shows the queue', async () => {
        const r = await usage(s.app, '?by=person');
        assert.equal(r.statusCode, 409);
        assert.equal(r.json().error.code, 'per_person_stats_off');
        const st = (await s.app.inject({ method: 'GET', url: '/v1/status', headers: bearer(KEY) })).json();
        assert.deepEqual(Object.keys(st.stats).sort(), ['dropped', 'per_person', 'queued', 'written']);
        assert.equal(st.stats.per_person, false);
        assert.equal(st.stats.dropped, 0);
        assert.ok(st.stats.written >= 8);
        assert.deepEqual([st.config.store.statsPerPerson, st.config.store.statsRawDays, st.config.store.statsDailyDays], [false, 90, 730]);
      });

      it('MCP: a tool call is counted as mcp_tool from the mcp surface; initialize and the tool list are not', async () => {
        await s.app.listen({ port: 0, host: '127.0.0.1' });
        const url = new URL(`http://127.0.0.1:${(s.app.server.address() as AddressInfo).port}/mcp`);
        const before = (await rawRows(s.db)).length;
        const c = new Client({ name: 'http-stats-test', version: '1' });
        await c.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: bearer(KEY) } }));
        try {
          await c.listTools();
          const r = await c.callTool({ name: 'find_fault', arguments: { trace_id: id, expected_length_m: 4213.7 } });
          assert.ok(!r.isError, JSON.stringify(r).slice(0, 200));
        } finally {
          await c.close();
        }
        await s.app.lifecycle.flushUsage();
        const added = (await rawRows(s.db)).slice(before);
        assert.deepEqual(added.map((r) => [r.action, r.surface, r.ok, r.source]), [['mcp_tool', 'mcp', true, 'deterministic']]);
        assert.equal((await usage(s.app)).json().rows[0].mcp_calls, 1);
      });
    });

    it('STATS_PER_PERSON=true: each event names its principal, and by=person splits the counts by the person or key rows', async () => {
      const s = await rig({ STATS_PER_PERSON: 'true' });
      assert.equal((await upload(s.app, fakeSor({ comment: 'one' }), bearer(KEY))).statusCode, 201);
      assert.equal((await upload(s.app, fakeSor({ comment: 'two' }), bearer(KEY))).statusCode, 201);
      assert.equal((await upload(s.app, fakeSor({ comment: 'three' }), bearer(KEY2))).statusCode, 201);
      assert.equal((await s.app.inject({ method: 'POST', url: '/v1/traces', headers: bearer('not-a-key-0123456789abcdef'), payload: {} })).statusCode, 401);
      const r = await usage(s.app, '?by=person');
      assert.equal(r.statusCode, 200, r.body);
      const rows = r.json().rows as Array<{ person: { kind: string; key_id: string; email: null } | null; uploads: number; refused: number }>;
      const byKey = new Map(rows.map((x) => [x.person?.key_id ?? null, x]));
      assert.equal(byKey.get(s.keyId(KEY))?.uploads, 2);
      assert.equal(byKey.get(s.keyId(KEY2))?.uploads, 1);
      assert.equal(byKey.get(s.keyId(KEY))?.person?.kind, 'key');
      assert.equal(byKey.get(null)?.refused, 1, 'a refusal before anyone is admitted names nobody');
      const ids = (await s.db.query<{ id: string }>(`SELECT DISTINCT principal_id AS id FROM usage_events WHERE principal_id IS NOT NULL`)).rows.length;
      assert.equal(ids, 2);
      assert.equal((await usage(s.app)).json().rows[0].uploads, 3, 'by=org still adds them up');
    });

    it('the queue fails open: with the statistics refused by the database, uploads still work and the drops are counted in /v1/status', async () => {
      const db = failingFlush(await tdb.scratch());
      const s = await rig({}, { db });
      db.fail = '53100';
      for (const c of ['a', 'b', 'c']) assert.equal((await upload(s.app, fakeSor({ comment: c }), bearer(KEY))).statusCode, 201);
      await s.app.lifecycle.flushUsage();
      const st = (await s.app.inject({ method: 'GET', url: '/v1/status', headers: bearer(KEY) })).json();
      assert.deepEqual([st.stats.written, st.stats.dropped], [0, 3]);
      db.fail = null;
      assert.equal((await upload(s.app, fakeSor({ comment: 'd' }), bearer(KEY))).statusCode, 201);
      const r = await usage(s.app);
      assert.equal(r.json().rows[0].uploads, 1, 'the next flush writes again');
    });

    it('the admin routes: a window that is not one, or longer than STATS_DAILY_DAYS, is 400; an unknown option is 400; the scope is admin', async () => {
      const s = await rig({ STATS_DAILY_DAYS: '30' });
      for (const q of ['?from=2026-13-01', '?to=yesterday', '?from=2026-12-10&to=2026-12-01', '?from=2026-01-01&to=2026-03-01', '?group=year', '?by=everyone', '?trace_id=a1b2c3d4e5f60718']) {
        const r = await s.app.inject({ method: 'GET', url: `/v1/admin/stats/usage${q}`, headers: bearer(ADMIN_KEY) });
        assert.equal(r.statusCode, 400, `${q}: ${r.body}`);
        assert.equal(r.json().error.code, 'invalid_request', q);
      }
      assert.equal((await s.app.inject({ method: 'GET', url: '/v1/admin/stats/outcomes?by=distance', headers: bearer(ADMIN_KEY) })).statusCode, 400);
      for (const url of ['/v1/admin/stats/usage', '/v1/admin/stats/outcomes']) {
        const r = await s.app.inject({ method: 'GET', url, headers: bearer(KEY) });
        assert.equal(r.statusCode, 403, url);
        assert.equal((await s.app.inject({ method: 'GET', url })).statusCode, 401, `${url} without a key`);
      }
      const ok = await s.app.inject({ method: 'GET', url: '/v1/admin/stats/usage?from=2026-12-01&to=2026-12-30&group=week', headers: bearer(ADMIN_KEY) });
      assert.equal(ok.statusCode, 200, ok.body);
      assert.deepEqual([ok.json().from, ok.json().to, ok.json().group], ['2026-12-01', '2026-12-30', 'week']);
    });

    it('shutdown writes the events still queued before the pool closes', async () => {
      const db = await tdb.scratch();
      const s = await rig({}, { db });
      assert.equal((await upload(s.app, fakeSor({ comment: 'last' }), bearer(KEY))).statusCode, 201);
      await s.app.close();
      assert.deepEqual((await rawRows(db)).map((r) => r.action), ['upload']);
    });

    it('the retention sweep deletes raw events older than STATS_RAW_DAYS and daily rows older than STATS_DAILY_DAYS, and keeps the rest', async () => {
      const s = await rig({ STATS_RAW_DAYS: '10', STATS_DAILY_DAYS: '20' });
      const org = (await s.db.query<{ id: string }>(SQL.ORG_BY_SLUG, ['default'])).rows[0].id;
      await s.db.query(`INSERT INTO usage_events (org_id, ts, action, ok) VALUES ($1, now() - interval '11 days', 'upload', true), ($1, now() - interval '9 days', 'ask', true)`, [org]);
      await s.db.query(`INSERT INTO usage_daily (org_id, day, action, ok, n, ok_n, ms_sum) VALUES ($1, current_date - 21, 'upload', true, 4, 4, 9), ($1, current_date - 19, 'ask', true, 2, 2, 3)`, [org]);
      const r = await s.app.lifecycle.sweepRetention();
      assert.equal(r?.swept, true);
      assert.deepEqual((await rawRows(s.db)).map((x) => x.action), ['ask']);
      assert.deepEqual((await dailyRows(s.db)).map((x) => x.action), ['ask']);
    });
  });
}
