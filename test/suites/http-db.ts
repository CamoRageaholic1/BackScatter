/**
 * The HTTP service wired to the database (backbone step I7), through buildApp with DATABASE_URL set and the test database
 * handed in (test/pg-kit.ts: PGlite in process, or TEST_DATABASE_URL). It proves the wiring itself, not the driver (that
 * is test/pg-trace-repo.test.ts):
 *  - startup: DB_MIGRATE=check refuses a schema with a pending migration, auto applies it; the organization and the blob
 *    folder are made; /v1/status says where traces are kept;
 *  - the 404 rule over HTTP and MCP (ISC-53): every route and every MCP tool that takes a trace id answers another key's,
 *    another person's and another organization's id as it answers an absent one, while the owner reaches it;
 *  - a label set while an upload's analysis runs: /v1/ask answers 409 labels_would_be_lost and nothing changes (ISC-55);
 *  - principals recorded just in time (people by issuer and subject, keys by owner id), PEOPLE_MAX, and the same email at
 *    Entra and at Google as two people (ISC-57);
 *  - status disabled (or erased): 403 account_disabled at once, whatever the token or key;
 *  - retention (TRACE_RETENTION_DAYS) and the per-person limit (TRACE_QUOTA_PER_PERSON: refused, nothing dropped);
 *  - the retention sweep: expired rows and the files only they used are gone, a file another trace uses stays, and an
 *    instance without the lock sweeps nothing;
 *  - a database error answers 503 store_unavailable, never a fallback;
 *  - readiness (GET /healthz?ready=1) answers 503 while the database cannot be reached, asking it at most once per
 *    READY_DB_CACHE_MS, one SELECT at a time, for at most READY_DB_TIMEOUT_MS; liveness stays 200.
 * Simulated plant (src/multi/sim.ts) and fake SOR doubles only.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync } from 'node:fs';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { FastifyInstance } from 'fastify';
import { FolderBlobStore, sha256Of, type BlobStore } from '../../src/blob-store.js';
import { DbError, type Db, type QueryResult, type Queryable } from '../../src/db/db.js';
import { MigrationError } from '../../src/db/migrate.js';
import { startAnthropicMockServer } from '../../src/agent/anthropicMockServer.js';
import { buildApp, LIST_MAX_DB, READY_DB_CACHE_MS, READY_DB_TIMEOUT_MS } from '../../src/http/app.js';
import { MemoryTraceRepo } from '../../src/trace-repo.js';
import { TraceStore } from '../../src/store.js';
import { buildOpenApi } from '../../src/http/openapi.js';
import { simShot } from '../../src/multi/sim.js';
import * as SQL from '../../src/db/sql.js';
import { traceIdOf } from '../../src/store.js';
import { defaultDeps } from '../../src/tools/deps.js';
import { makeAnalyzer } from '../../src/tools/service.js';
import type { Deps } from '../../src/tools/types.js';
import { entraTok, fetchText, GATE_ENV, googleTok } from '../gate-tokens.js';
import { loadPage } from '../page-dom.js';
import type { TestDb } from '../pg-kit.js';
import { fakeAnalyzeTrace, fakeDeps, fakeSor, KEY, KEY2, multipart, testConfig } from '../service-doubles.js';

const ADMIN_KEY = 'admin-key-0123456789abcdef';
const API_KEYS = `${KEY},${KEY2},${ADMIN_KEY}:read+locate+ask+admin`;
const LINK = { elements: [{ t: 'fiber', len: 1000 }, { t: 'connector', loss: 0.3, refl: -50 }, { t: 'fiber', len: 3200 }, { t: 'end', refl: -30 }] };
const bearer = (k: string) => ({ authorization: `Bearer ${k}` });
const DAY = 86_400_000;

type App = FastifyInstance;

/** A Db whose statements can be made to fail (a DbError with this SQLSTATE) or answered differently, by statement text. */
function switchable(db: Db): Db & { fail: string | null; failOn: string | null; answer: Map<string, QueryResult<unknown>>; ran: Map<string, number> } {
  const w = {
    fail: null as string | null,
    failOn: null as string | null,
    answer: new Map<string, QueryResult<unknown>>(),
    /** How many times each statement ran (by its text). */
    ran: new Map<string, number>(),
  };
  const wrap = (q: Queryable): Queryable => ({
    async query<R>(sql: string, params?: readonly unknown[]): Promise<QueryResult<R>> {
      w.ran.set(sql, (w.ran.get(sql) ?? 0) + 1);
      if (w.fail && (!w.failOn || sql === w.failOn)) throw new DbError(w.fail);
      const a = w.answer.get(sql);
      if (a) return a as QueryResult<R>;
      return q.query<R>(sql, params);
    },
    exec: (sql: string) => q.exec(sql),
  });
  const top = wrap(db);
  return Object.assign(w, {
    query: top.query,
    exec: top.exec,
    transaction: <T>(fn: (tx: Queryable) => Promise<T>) => db.transaction((tx) => fn(wrap(tx))),
    close: () => db.close(),
  });
}

export function httpDbSuite(tdb: TestDb): void {
  const cleanups: Array<() => Promise<void> | void> = [];
  after(async () => {
    for (const c of cleanups.reverse()) await c();
  });

  /** An app on the test database with DATABASE_URL set (the URL is never dialed: the database is handed in). */
  async function rig(env: Record<string, string> = {}, o: { deps?: Deps; db?: Db; root?: string; auditStream?: { write(s: string): void }; blobs?: BlobStore; logStream?: { write(s: string): void } } = {}) {
    const db = o.db ?? (await tdb.scratch());
    const root = o.root ?? mkdtempSync(join(tmpdir(), 'bsx-httpdb-'));
    if (!o.root) cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const config = testConfig({ API_KEYS, DATABASE_URL: 'postgres://bsx@localhost/bsx_test', BLOB_DIR: root, DB_MIGRATE: 'auto', RATE_LIMIT_BURST: '100000', RATE_LIMIT_PER_MIN: '100000', ...env });
    const deps = o.deps ?? fakeDeps();
    const app = await buildApp({ config, deps, db, gateFetch: fetchText, ...(o.logStream ? { logStream: o.logStream, auditStream: o.auditStream ?? null } : { logger: false }), ...(o.auditStream ? { auditStream: o.auditStream } : {}), ...(o.blobs ? { blobs: o.blobs } : {}) });
    cleanups.push(() => app.close());
    const keyId = (k: string) => config.auth.keyIds[[KEY, KEY2, ADMIN_KEY].indexOf(k)];
    return { app, db, root, config, deps, keyId };
  }

  const upload = (app: App, bytes: Uint8Array, headers: Record<string, string>, name = 'a.sor', launch?: number) =>
    app.inject({ method: 'POST', url: `/v1/traces?name=${name}${launch !== undefined ? `&launch_m=${launch}` : ''}`, headers: { ...headers, 'content-type': 'application/octet-stream' }, payload: Buffer.from(bytes) });

  /** Every file under the blob folder, as <org>/<xx>/<sha256>. */
  const blobFiles = (root: string): string[] => {
    const out: string[] = [];
    const walk = (d: string) => {
      for (const f of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, f.name);
        if (f.isDirectory()) walk(p);
        else out.push(relative(root, p));
      }
    };
    if (existsSync(root)) walk(root);
    return out.sort();
  };

  describe(`the HTTP service wired to the database (${tdb.kind})`, () => {
    it('DB_MIGRATE=check refuses to start on a schema with a pending migration and names the command; auto applies it', async () => {
      const db = await tdb.scratch();
      await assert.rejects(rig({ DB_MIGRATE: 'check' }, { db }), (e: unknown) => e instanceof MigrationError && /missing \d+ migrations: 1 \(0001_init\.sql\), 2 \(0002_traces_org_sha\.sql\), 3 \(0003_traces_last_upload\.sql\), 4 \(0004_terms_version_plus\.sql\), 5 \(0005_usage_vocab\.sql\)\. Run "bsx db migrate" first/.test(e.message));
      const { rows } = await db.query<{ present: boolean }>(SQL.MIGRATIONS_TABLE_EXISTS);
      assert.equal(rows[0].present, false, 'check wrote nothing');
      const { app, root } = await rig({}, { db });
      const s = (await app.inject({ method: 'GET', url: '/v1/status', headers: bearer(KEY) })).json();
      assert.equal(s.store.persist, 'database');
      assert.equal(s.store.ttl_min, 365 * 1440);
      assert.equal(s.limits.trace_max_per_key, 2000);
      assert.equal(s.limits.trace_bytes_per_person, 2 * 1024 ** 3, 'the byte quota, with a database only');
      const memory = await buildApp({ config: testConfig({ API_KEYS }), deps: fakeDeps(), logger: false });
      cleanups.push(() => memory.close());
      const m = (await memory.inject({ method: 'GET', url: '/v1/status', headers: bearer(KEY) })).json();
      assert.equal(m.store.persist, 'memory');
      assert.ok(!('trace_bytes_per_person' in m.limits), 'no byte quota field without a database');
      assert.equal(s.config.database, 'configured');
      assert.deepEqual(s.config.store, { org: 'default', migrate: 'auto', retentionDays: 365, quotaPerPerson: 2000, bytesPerPerson: 2 * 1024 ** 3, peopleMax: 10000, statsPerPerson: false, statsRawDays: 90, statsDailyDays: 730 });
      assert.ok(existsSync(root));
      // A second instance on the migrated schema starts with the default check.
      const again = await rig({ DB_MIGRATE: 'check' }, { db });
      assert.equal((await again.app.inject({ method: 'GET', url: '/v1/status', headers: bearer(KEY) })).statusCode, 200);
    });

    it('an upload is a row, a file under BLOB_DIR and a principal; it is kept TRACE_RETENTION_DAYS; the list and the 404 text say so', async () => {
      const { app, db, root, keyId } = await rig({ TRACE_RETENTION_DAYS: '30' });
      const bytes = fakeSor({ comment: 'one' });
      const t0 = Date.now();
      const r = await upload(app, bytes, bearer(KEY));
      assert.equal(r.statusCode, 201, r.body);
      const kept = Date.parse(r.json().expires_at) - t0;
      assert.ok(Math.abs(kept - 30 * DAY) < 5 * 60_000, `kept ${kept} ms`);
      const files = blobFiles(root);
      assert.equal(files.length, 1);
      assert.match(files[0], /^[0-9a-f-]{36}\/[0-9a-f]{2}\/[0-9a-f]{64}$/);
      const { rows: who } = await db.query<{ kind: string; role: string; role_source: string; status: string; seen: boolean }>(`SELECT kind, role, role_source, status, last_seen_day IS NOT NULL AS seen FROM principals WHERE owner_key = $1`, [keyId(KEY)]);
      assert.deepEqual(who, [{ kind: 'key', role: 'member', role_source: 'config', status: 'active', seen: true }]);
      const list = (await app.inject({ method: 'GET', url: '/v1/traces', headers: bearer(KEY) })).json();
      assert.deepEqual(list.traces.map((x: { id: string }) => x.id), [r.json().id]);
      const missing = await app.inject({ method: 'GET', url: '/v1/traces/0123456789abcdef', headers: bearer(KEY) });
      assert.equal(missing.statusCode, 404);
      assert.match(missing.json().error.message, /Traces are kept 30 days after their last upload/);
    });

    it('GET /v1/traces lists every trace a person may keep with a database: the quota is never above LIST_MAX_DB', async () => {
      assert.equal(LIST_MAX_DB, 10000);
      assert.throws(() => testConfig({ DATABASE_URL: 'postgres://bsx@localhost/bsx_test', BLOB_DIR: '/nonexistent-not-opened', TRACE_QUOTA_PER_PERSON: String(LIST_MAX_DB + 1) }), /TRACE_QUOTA_PER_PERSON/);
      const limits: number[] = [];
      const repo = new MemoryTraceRepo(new TraceStore({ ttlMs: 3600_000, maxEntries: 10, maxBytes: 1 << 24, analyze: makeAnalyzer(fakeDeps()), sweepIntervalMs: 0 }));
      const listRows = repo.listRows.bind(repo);
      repo.listRows = (p, limit) => {
        limits.push(limit);
        return listRows(p, limit);
      };
      for (const quota of [String(LIST_MAX_DB), '2000', '5']) {
        const config = testConfig({ DATABASE_URL: 'postgres://bsx@localhost/bsx_test', BLOB_DIR: '/nonexistent-not-opened', TRACE_QUOTA_PER_PERSON: quota });
        const app = await buildApp({ config, deps: fakeDeps(), repo, logger: false });
        try {
          assert.equal((await app.inject({ method: 'GET', url: '/v1/traces', headers: bearer(KEY) })).statusCode, 200);
        } finally {
          await app.close();
        }
      }
      assert.deepEqual(limits, [LIST_MAX_DB, 2000, 5], 'the default quota of 2000 is listed whole');
    });

    it('keys are recorded once, on their first request; a key is an admin only with an explicit :admin', async () => {
      const { app, db, keyId } = await rig();
      for (let i = 0; i < 3; i++) {
        assert.equal((await app.inject({ method: 'GET', url: '/v1/status', headers: bearer(KEY) })).statusCode, 200);
        assert.equal((await app.inject({ method: 'GET', url: '/v1/status', headers: bearer(ADMIN_KEY) })).statusCode, 200);
      }
      const { rows } = await db.query<{ owner_key: string; kind: string; role: string }>(`SELECT owner_key, kind, role FROM principals ORDER BY owner_key`);
      assert.deepEqual(rows, [{ owner_key: keyId(ADMIN_KEY), kind: 'key', role: 'admin' }, { owner_key: keyId(KEY), kind: 'key', role: 'member' }].sort((a, b) => a.owner_key.localeCompare(b.owner_key)));
    });

    describe('the 404 rule over HTTP and MCP: another key, another person at Entra or Google, another organization (ISC-53)', () => {
      // One deployment behind the oidc gate that also takes API keys, so all three kinds of caller reach the same routes.
      const ENV = { ...GATE_ENV.oidc, API_KEYS };
      const anthropicKey = 'sk-ant-mock-0123456789abcdef';
      let deps: Deps;
      let a: Awaited<ReturnType<typeof rig>>;
      let b: Awaited<ReturnType<typeof rig>>;
      let t1 = '';
      let t2 = '';
      /** The other callers, each with a trace of its own (for the routes that take two ids). Tokens are minted per request. */
      const others: Array<{ kind: string; headers: () => Record<string, string>; mine: string }> = [
        { kind: 'another API key', headers: () => bearer(KEY2), mine: '' },
        { kind: 'another person at Entra', headers: () => ({ authorization: `Bearer ${entraTok({ oid: 'oid-other', preferred_username: 'other@example.net', name: 'Other' })}` }), mine: '' },
        { kind: 'another person at Google', headers: () => ({ authorization: `Bearer ${googleTok({ sub: '20000000000000000002', email: 'other@example.net', hd: 'example.net', name: 'Other G' })}` }), mine: '' },
      ];
      const shot = (seed: number) => simShot(LINK, { lambda: 1550, seed }).bytes;
      before(async () => {
        deps = defaultDeps(testConfig());
        cleanups.push(() => deps.close?.());
        a = await rig(ENV, { deps });
        // Another organization on the same database and the same keys: ORG_SLUG names it.
        b = await rig({ ...ENV, ORG_SLUG: 'second-org' }, { deps, db: a.db });
        t1 = (await upload(a.app, shot(15), bearer(KEY), 'f15.sor', 1000)).json().id;
        t2 = (await upload(a.app, shot(16), bearer(KEY), 'f16.sor', 1000)).json().id;
        for (const [i, o] of others.entries()) {
          const r = await upload(a.app, shot(17 + i), o.headers(), `f${17 + i}.sor`, 1000);
          assert.equal(r.statusCode, 201, `${o.kind}: ${r.body}`);
          o.mine = r.json().id;
        }
        assert.match(t1, /^[0-9a-f]{16}$/);
        const ev = await a.app.inject({ method: 'POST', url: `/v1/traces/${t1}/events`, headers: bearer(KEY), payload: { x_m: 2500 } });
        assert.equal(ev.statusCode, 201, ev.body);
      });

      /** Every route that takes a trace id. `mine` is an id the caller owns (for the routes that take two). */
      type Route = { method: 'GET' | 'POST' | 'PUT' | 'DELETE'; url: string; pattern: string; payload?: unknown };
      const routes = (id: string, mine: string): Route[] => [
        { method: 'GET', url: `/v1/traces/${id}`, pattern: 'GET /v1/traces/{id}' },
        { method: 'GET', url: `/v1/traces/${id}/samples`, pattern: 'GET /v1/traces/{id}/samples' },
        { method: 'GET', url: `/v1/traces/${id}/plot.png`, pattern: 'GET /v1/traces/{id}/plot.png' },
        { method: 'GET', url: `/v1/traces/${id}/quality`, pattern: 'GET /v1/traces/{id}/quality' },
        { method: 'GET', url: `/v1/traces/${id}/report.pdf`, pattern: 'GET /v1/traces/{id}/report.pdf' },
        { method: 'GET', url: `/v1/traces/${id}/events.csv`, pattern: 'GET /v1/traces/{id}/events.csv' },
        { method: 'GET', url: `/v1/traces/${id}/labeled.sor`, pattern: 'GET /v1/traces/{id}/labeled.sor' },
        { method: 'POST', url: `/v1/traces/${id}/labels`, pattern: 'POST /v1/traces/{id}/labels', payload: { event_id: 'sor-1', role: 'splice' } },
        { method: 'POST', url: `/v1/traces/${id}/events`, pattern: 'POST /v1/traces/{id}/events', payload: { x_m: 3000 } },
        { method: 'POST', url: `/v1/traces/${id}/grade`, pattern: 'POST /v1/traces/{id}/grade', payload: {} },
        { method: 'POST', url: `/v1/traces/${id}/measure`, pattern: 'POST /v1/traces/{id}/measure', payload: { tool: 'level', x_m: 2000 } },
        { method: 'PUT', url: `/v1/traces/${id}/expected-length`, pattern: 'PUT /v1/traces/{id}/expected-length', payload: { expected_length_m: 3200 } },
        { method: 'DELETE', url: `/v1/traces/${id}/labels`, pattern: 'DELETE /v1/traces/{id}/labels' },
        { method: 'DELETE', url: `/v1/traces/${id}/events/man-1`, pattern: 'DELETE /v1/traces/{id}/events/{eventId}' },
        { method: 'POST', url: '/v1/ask', pattern: 'POST /v1/ask', payload: { trace_id: id, note: 'where is it' } },
        { method: 'POST', url: '/v1/compare', pattern: 'POST /v1/compare', payload: { kind: 'bidirectional', a: mine, b: id } },
        { method: 'POST', url: '/v1/compare', pattern: 'POST /v1/compare', payload: { kind: 'baseline', a: id, b: mine } },
        { method: 'POST', url: '/v1/cable', pattern: 'POST /v1/cable', payload: { trace_ids: [mine, id] } },
        { method: 'POST', url: '/v1/cable/report.csv', pattern: 'POST /v1/cable/report.csv', payload: { trace_ids: [mine, id] } },
        { method: 'POST', url: '/v1/cable/report.pdf', pattern: 'POST /v1/cable/report.pdf', payload: { trace_ids: [id, mine] } },
        // Last: the owner's control deletes the trace.
        { method: 'DELETE', url: `/v1/traces/${id}`, pattern: 'DELETE /v1/traces/{id}' },
      ];
      const send = (app: App, r: Route, headers: Record<string, string>) => app.inject({ method: r.method, url: r.url, headers, ...(r.payload !== undefined ? { payload: r.payload as object } : {}) });

      it('the list covers every documented route that takes a trace id (a new one must be added here)', () => {
        const documented = new Set<string>();
        for (const [path, ops] of Object.entries(buildOpenApi(a.config).paths as Record<string, Record<string, unknown>>)) {
          for (const m of Object.keys(ops)) if (path.includes('{id}')) documented.add(`${m.toUpperCase()} ${path}`);
        }
        const covered = new Set(routes(t1, t2).map((r) => r.pattern));
        // The AI second opinion takes an id too: it has its own test below, with a mock provider switched on.
        documented.delete('POST /v1/traces/{id}/review');
        for (const d of documented) assert.ok(covered.has(d), `not covered: ${d}`);
        for (const p of ['POST /v1/ask', 'POST /v1/compare', 'POST /v1/cable', 'POST /v1/cable/report.csv', 'POST /v1/cable/report.pdf']) assert.ok(covered.has(p), p);
      });

      for (const o of others) {
        it(`${o.kind}: the owner's id answers 404 trace_not_found on every route, as an absent id does, and changes nothing`, async () => {
          for (const r of routes(t1, o.mine)) {
            const res = await send(a.app, r, o.headers());
            assert.equal(res.statusCode, 404, `${o.kind} ${r.pattern} ${JSON.stringify(r.payload ?? null)}: ${res.body.slice(0, 200)}`);
            assert.equal(res.json().error.code, 'trace_not_found', r.pattern);
            const absent = await send(a.app, { ...r, url: r.url.replace(t1, 'ffffffffffffffff'), ...(r.payload !== undefined ? { payload: JSON.parse(JSON.stringify(r.payload).replace(t1, 'ffffffffffffffff')) as object } : {}) }, o.headers());
            assert.equal(absent.statusCode, 404, r.pattern);
            assert.equal(res.json().error.message.replace(t1, 'X'), absent.json().error.message.replace('ffffffffffffffff', 'X'), `${r.pattern}: the same words as for an absent id`);
          }
          const { rows } = await a.db.query<{ labels: unknown; expected_length_m: number | null; n: number }>(`SELECT labels, expected_length_m, jsonb_array_length(added) AS n FROM traces WHERE id = $1`, [t1]);
          assert.deepEqual(rows, [{ labels: {}, expected_length_m: null, n: 1 }], "nothing changed on the owner's row");
        });
      }

      it("another organization's deployment (ORG_SLUG) answers the same key's own ids with 404 on every route", async () => {
        const mineThere = (await upload(b.app, shot(30), bearer(KEY), 'f30.sor', 1000)).json().id;
        for (const r of routes(t1, mineThere)) {
          const res = await send(b.app, r, bearer(KEY));
          assert.equal(res.statusCode, 404, `${r.pattern}: ${res.body.slice(0, 200)}`);
          assert.equal(res.json().error.code, 'trace_not_found', r.pattern);
        }
        const { rows } = await a.db.query<{ slug: string; n: number }>(`SELECT o.slug, count(t.id)::integer AS n FROM orgs o LEFT JOIN traces t ON t.org_id = o.id GROUP BY o.slug ORDER BY o.slug`);
        assert.deepEqual(rows, [{ slug: 'default', n: 5 }, { slug: 'second-org', n: 1 }]);
        const keyRows = await a.db.query<{ n: number }>(`SELECT count(*)::integer AS n FROM principals WHERE owner_key = $1`, [a.keyId(KEY)]);
        assert.equal(keyRows.rows[0].n, 2, 'the same key is one principal per organization');
      });

      it("another organization's deployment: the same person (Entra) does not reach their own trace of the first organization on any route", async () => {
        const entra = others.find((o) => o.kind === 'another person at Entra')!;
        const theirsThere = (await upload(b.app, shot(31), entra.headers(), 'f31.sor', 1000)).json().id;
        assert.match(theirsThere, /^[0-9a-f]{16}$/);
        for (const r of routes(entra.mine, theirsThere).filter((x) => x.method !== 'DELETE' || !x.url.endsWith(entra.mine))) {
          const res = await send(b.app, r, entra.headers());
          assert.equal(res.statusCode, 404, `${r.pattern}: ${res.body.slice(0, 200)}`);
          assert.equal(res.json().error.code, 'trace_not_found', r.pattern);
        }
        const del = await b.app.inject({ method: 'DELETE', url: `/v1/traces/${entra.mine}`, headers: entra.headers() });
        assert.equal(del.statusCode, 404);
        assert.deepEqual((await b.app.inject({ method: 'GET', url: '/v1/traces', headers: entra.headers() })).json().traces.map((x: { id: string }) => x.id), [theirsThere], 'the list there is only that organization\'s');
        assert.equal((await a.app.inject({ method: 'GET', url: `/v1/traces/${entra.mine}`, headers: entra.headers() })).statusCode, 200, 'still theirs in the first organization');
        const persons = await a.db.query<{ n: number }>(`SELECT count(*)::integer AS n FROM principals WHERE subject = 'oid-other'`);
        assert.equal(persons.rows[0].n, 2, 'the same person is one principal per organization');
      });

      it("the list: another person (Entra or Google) and another key see only their own trace, never the owner's", async () => {
        for (const o of others) {
          const ids = (await a.app.inject({ method: 'GET', url: '/v1/traces', headers: o.headers() })).json().traces.map((x: { id: string }) => x.id);
          assert.deepEqual(ids, [o.mine], o.kind);
        }
      });

      it('MCP: for every kind of caller, every tool that takes a trace id answers the owner\'s id as "No trace"; the owner reaches it', async () => {
        await a.app.listen({ port: 0, host: '127.0.0.1' });
        const url = new URL(`http://127.0.0.1:${(a.app.server.address() as AddressInfo).port}/mcp`);
        const client = async (headers: Record<string, string>) => {
          const c = new Client({ name: 'http-db-test', version: '1' });
          await c.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }));
          return c;
        };
        const argsFor = (id: string, mine: string): Record<string, Record<string, unknown>> => ({
          analyze_trace: { trace_id: id },
          find_fault: { trace_id: id },
          describe_event: { trace_id: id, event_id: 'end' },
          grade_trace: { trace_id: id },
          trace_quality: { trace_id: id },
          measure_trace: { trace_id: id, tool: 'level', x_m: 2000 },
          compare_traces: { kind: 'bidirectional', a: mine, b: id },
          cable_summary: { trace_ids: [mine, id] },
          trace_plot: { trace_id: id },
        });
        const text = (r: unknown) => JSON.stringify((r as { content?: unknown }).content ?? '');
        for (const o of others) {
          const c = await client(o.headers());
          try {
            const { tools } = await c.listTools();
            const withIds = tools.filter((t) => ['trace_id', 'trace_ids', 'a', 'b'].some((p) => p in ((t.inputSchema as { properties?: object }).properties ?? {}))).map((t) => t.name).sort();
            assert.deepEqual(withIds, Object.keys(argsFor(t2, o.mine)).sort(), `${o.kind}: every tool that takes an id is tried`);
            for (const [name, args] of Object.entries(argsFor(t2, o.mine))) {
              const r = await c.callTool({ name, arguments: args });
              assert.equal(r.isError, true, `${o.kind} ${name}: ${text(r).slice(0, 200)}`);
              assert.match(text(r), /No trace/, `${o.kind} ${name}`);
            }
          } finally {
            await c.close();
          }
        }
        const owner = await client(bearer(KEY));
        try {
          for (const [name, args] of Object.entries(argsFor(t2, t1))) {
            const r = await owner.callTool({ name, arguments: args });
            assert.doesNotMatch(text(r), /No trace/, `${name}: the owner reaches it`);
          }
        } finally {
          await owner.close();
        }
      });

      it('the AI second opinion, switched on with a mock provider: every other caller gets 404 trace_not_found; the owner gets the review', async () => {
        const anthropic = await startAnthropicMockServer({ apiKey: anthropicKey });
        cleanups.push(() => anthropic.close());
        const review = await rig({ ...ENV, AI_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: anthropicKey, ANTHROPIC_BASE_URL: anthropic.url, ANTHROPIC_REVIEW_MODEL: 'review-good', AGENT_ALLOW_NON_AWS: 'true', AGENT_RETRIES: '0', REVIEW_ENABLED: 'true' }, { deps });
        const id = (await upload(review.app, shot(40), bearer(KEY), 'f40.sor', 1000)).json().id;
        for (const o of others) {
          const r = await review.app.inject({ method: 'POST', url: `/v1/traces/${id}/review`, headers: o.headers(), payload: {} });
          assert.equal(r.statusCode, 404, `${o.kind}: ${r.body.slice(0, 200)}`);
          assert.equal(r.json().error.code, 'trace_not_found');
        }
        const mine = await review.app.inject({ method: 'POST', url: `/v1/traces/${id}/review`, headers: bearer(KEY), payload: {} });
        assert.equal(mine.statusCode, 200, mine.body.slice(0, 300));
      });

      it('the owner reaches the same id on every route (the control: none of the 404s above came from a bad request)', async () => {
        for (const r of routes(t1, t2)) {
          const res = await send(a.app, r, bearer(KEY));
          assert.notEqual(res.statusCode, 404, `${r.pattern}: ${res.body.slice(0, 200)}`);
          assert.ok(res.statusCode < 500, `${r.pattern}: ${res.statusCode} ${res.body.slice(0, 200)}`);
        }
        assert.equal((await a.app.inject({ method: 'GET', url: `/v1/traces/${t1}`, headers: bearer(KEY) })).statusCode, 404, 'the control deleted it last');
      });
    });

    describe('people: recorded just in time, PEOPLE_MAX, never joined by email (ISC-57)', () => {
      const OIDC = { ...GATE_ENV.oidc, API_KEYS };
      const entra = (oid: string, email = 'dave@example.net') => ({ authorization: `Bearer ${entraTok({ oid, preferred_username: email, name: 'Dave' })}` });
      const google = (sub: string, email = 'dave@example.net') => ({ authorization: `Bearer ${googleTok({ sub, email, hd: 'example.net', name: 'Dave G' })}` });

      it('the same email at Entra and at Google is two people with their own traces; a new token for the same person is the same row', async () => {
        const { app, db } = await rig(OIDC);
        const up = await upload(app, fakeSor({ comment: 'entra' }), entra('oid-1'));
        assert.equal(up.statusCode, 201, up.body);
        const id = up.json().id;
        // A fresh token (new iat) for the same person: the same principal.
        assert.equal((await app.inject({ method: 'GET', url: `/v1/traces/${id}`, headers: entra('oid-1') })).statusCode, 200);
        const atGoogle = await app.inject({ method: 'GET', url: `/v1/traces/${id}`, headers: google('1076915035000615071511') });
        assert.equal(atGoogle.statusCode, 404, 'the Google account with the same email does not reach it');
        assert.deepEqual((await app.inject({ method: 'GET', url: '/v1/traces', headers: google('1076915035000615071511') })).json().traces, []);
        const { rows } = await db.query<{ issuer: string; subject: string; email: string; display_name: string; kind: string; role: string; role_source: string }>(`SELECT issuer, subject, email, display_name, kind, role, role_source FROM principals WHERE kind = 'person' ORDER BY issuer`);
        assert.equal(rows.length, 2, JSON.stringify(rows));
        assert.deepEqual(rows.map((r) => [r.issuer, r.subject, r.email]), [['https://accounts.google.com', '1076915035000615071511', 'dave@example.net'], ['https://login.microsoftonline.com/11111111-2222-4333-8444-555555555555/v2.0', 'oid-1', 'dave@example.net']]);
        assert.deepEqual([rows[1].display_name, rows[1].role, rows[1].role_source], ['Dave', 'member', 'default']);
      });

      it('PEOPLE_MAX: a new person past it is refused with 403 people_limit_reached; people already recorded and API keys are not', async () => {
        const { app, db } = await rig({ ...OIDC, PEOPLE_MAX: '2' });
        assert.equal((await app.inject({ method: 'GET', url: '/v1/status', headers: entra('oid-1') })).statusCode, 200);
        assert.equal((await app.inject({ method: 'GET', url: '/v1/status', headers: google('g-1', 'one@example.net') })).statusCode, 200);
        const third = await app.inject({ method: 'GET', url: '/v1/status', headers: entra('oid-3', 'three@example.net') });
        assert.equal(third.statusCode, 403);
        assert.equal(third.json().error.code, 'people_limit_reached');
        assert.equal((await app.inject({ method: 'GET', url: '/v1/status', headers: entra('oid-1') })).statusCode, 200, 'a recorded person still gets in');
        assert.equal((await app.inject({ method: 'GET', url: '/v1/status', headers: bearer(KEY) })).statusCode, 200, 'a key is not a person');
        const { rows } = await db.query<{ kind: string; n: number }>(`SELECT kind, count(*)::integer AS n FROM principals GROUP BY kind ORDER BY kind`);
        assert.deepEqual(rows, [{ kind: 'key', n: 1 }, { kind: 'person', n: 2 }]);
        // Concurrent first sign-ins on a full organization: none gets past the count.
        const many = await Promise.all(['oid-4', 'oid-5', 'oid-6'].map((o) => app.inject({ method: 'GET', url: '/v1/status', headers: entra(o, `${o}@example.net`) })));
        assert.deepEqual(many.map((r) => r.statusCode), [403, 403, 403]);
      });

      it('the role is recorded as worked out on each request: an AUTH_ADMINS person is an admin from config, an Entra app role from the token', async () => {
        const { app, db } = await rig({ ...OIDC, AUTH_ADMINS: 'https://login.microsoftonline.com/11111111-2222-4333-8444-555555555555/v2.0|oid-boss', AUTH_ADMIN_ROLE: 'BackScatteR.Admin' });
        await app.inject({ method: 'GET', url: '/v1/status', headers: entra('oid-boss') });
        await app.inject({ method: 'GET', url: '/v1/status', headers: { authorization: `Bearer ${entraTok({ oid: 'oid-role', preferred_username: 'r@example.net', roles: ['BackScatteR.Admin'] })}` } });
        await app.inject({ method: 'GET', url: '/v1/status', headers: entra('oid-plain', 'p@example.net') });
        const { rows } = await db.query<{ subject: string; role: string; role_source: string }>(`SELECT subject, role, role_source FROM principals WHERE kind = 'person' ORDER BY subject`);
        assert.deepEqual(rows, [{ subject: 'oid-boss', role: 'admin', role_source: 'config' }, { subject: 'oid-plain', role: 'member', role_source: 'default' }, { subject: 'oid-role', role: 'admin', role_source: 'token' }]);
        // The app role taken away in the next token: the row follows the token, nothing is kept from before.
        await app.inject({ method: 'GET', url: '/v1/status', headers: entra('oid-role', 'r@example.net') });
        const later = await db.query<{ role: string; role_source: string }>(`SELECT role, role_source FROM principals WHERE subject = 'oid-role'`);
        assert.deepEqual(later.rows, [{ role: 'member', role_source: 'default' }]);
      });
    });

    describe('status disabled: 403 at once, whatever the token', () => {
      it('a disabled or erased person is refused on every route with a valid new token; turned back on, the next request passes', async () => {
        const { app, db } = await rig({ ...GATE_ENV.oidc, API_KEYS });
        const who = () => ({ authorization: `Bearer ${entraTok({ oid: 'oid-off', preferred_username: 'off@example.net' })}` });
        const up = await upload(app, fakeSor({ comment: 'off' }), who());
        assert.equal(up.statusCode, 201);
        const id = up.json().id;
        for (const status of ['disabled', 'erased']) {
          await db.query(`UPDATE principals SET status = $1 WHERE subject = 'oid-off'`, [status]);
          for (const [method, url] of [['GET', '/v1/status'], ['GET', '/v1/traces'], ['GET', `/v1/traces/${id}`], ['DELETE', `/v1/traces/${id}`], ['POST', '/v1/terms/accept'], ['POST', '/mcp']] as const) {
            const r = await app.inject({ method, url, headers: who(), payload: method === 'POST' ? {} : undefined });
            assert.equal(r.statusCode, 403, `${status} ${method} ${url}: ${r.body.slice(0, 200)}`);
            assert.equal(r.json().error.code, 'account_disabled', `${method} ${url}`);
          }
          const up2 = await upload(app, fakeSor({ comment: 'again' }), who());
          assert.equal(up2.statusCode, 403);
        }
        await db.query(`UPDATE principals SET status = 'active' WHERE subject = 'oid-off'`);
        assert.equal((await app.inject({ method: 'GET', url: `/v1/traces/${id}`, headers: who() })).statusCode, 200, 'nothing was deleted while it was off');
      });

      it('a disabled API key is refused at once; the other keys are not', async () => {
        const { app, db, keyId } = await rig();
        assert.equal((await app.inject({ method: 'GET', url: '/v1/status', headers: bearer(KEY) })).statusCode, 200);
        await db.query(`UPDATE principals SET status = 'disabled' WHERE owner_key = $1`, [keyId(KEY)]);
        const r = await app.inject({ method: 'GET', url: '/v1/status', headers: bearer(KEY) });
        assert.equal(r.statusCode, 403);
        assert.equal(r.json().error.code, 'account_disabled');
        assert.equal((await app.inject({ method: 'GET', url: '/v1/status', headers: bearer(KEY2) })).statusCode, 200);
      });

      it('an erased person keeps no email or name when seen again: the refusal writes nothing', async () => {
        const { app, db } = await rig({ ...GATE_ENV.oidc, API_KEYS });
        const who = { authorization: `Bearer ${entraTok({ oid: 'oid-gone', preferred_username: 'gone@example.net', name: 'Gone' })}` };
        await app.inject({ method: 'GET', url: '/v1/status', headers: who });
        await db.query(`UPDATE principals SET status = 'erased', email = NULL, display_name = NULL, last_seen_day = NULL WHERE subject = 'oid-gone'`);
        assert.equal((await app.inject({ method: 'GET', url: '/v1/status', headers: who })).statusCode, 403);
        const { rows } = await db.query(`SELECT email, display_name, last_seen_day FROM principals WHERE subject = 'oid-gone'`);
        assert.deepEqual(rows, [{ email: null, display_name: null, last_seen_day: null }]);
      });
    });

    it('the per-person limit: an upload past TRACE_QUOTA_PER_PERSON is refused with 409 quota_exceeded and nothing is dropped', async () => {
      const { app, root } = await rig({ TRACE_QUOTA_PER_PERSON: '2' });
      const ids: string[] = [];
      for (const c of ['q1', 'q2']) {
        const r = await upload(app, fakeSor({ comment: c }), bearer(KEY), `${c}.sor`);
        assert.equal(r.statusCode, 201, r.body);
        ids.push(r.json().id);
      }
      const over = await upload(app, fakeSor({ comment: 'q3' }), bearer(KEY), 'q3.sor');
      assert.equal(over.statusCode, 409);
      assert.equal(over.json().error.code, 'quota_exceeded');
      const list = (await app.inject({ method: 'GET', url: '/v1/traces', headers: bearer(KEY) })).json().traces.map((x: { id: string }) => x.id);
      assert.deepEqual(list.sort(), [...ids].sort(), 'both kept');
      assert.equal(blobFiles(root).length, 2, 'the refused upload left no file');
      const again = await upload(app, fakeSor({ comment: 'q1' }), bearer(KEY), 'q1.sor');
      assert.equal(again.statusCode, 201, 'the same file again is not a new trace');
      assert.equal(again.json().reused, true);
      assert.equal((await upload(app, fakeSor({ comment: 'q3' }), bearer(KEY2), 'q3.sor')).statusCode, 201, 'the limit is per person or key');
    });

    it('the retention sweep: expired rows and the files only they used are gone; a file another trace uses stays', async () => {
      const { app, db, root, keyId } = await rig();
      const shared = fakeSor({ comment: 'shared' });
      const only = fakeSor({ comment: 'only' });
      const a1 = (await upload(app, shared, bearer(KEY))).json().id;
      const a2 = (await upload(app, only, bearer(KEY), 'b.sor')).json().id;
      const b1 = (await upload(app, shared, bearer(KEY2))).json().id;
      assert.equal(a1, b1);
      assert.equal(blobFiles(root).length, 2);
      assert.deepEqual(await app.lifecycle.sweepRetention(), { swept: true, traces: 0, blobs: 0, retimed: 0, orphans: 0 }, 'nothing expired yet');
      // Expired the way the rule makes a trace expire: its last upload is 366 days ago (the retention is 365), so the
      // sweep's retention reset leaves its expiry where it is. Setting expires_at alone would be undone by that reset.
      await db.query(`UPDATE traces SET created_at = created_at - interval '31622400 seconds', last_access_at = last_access_at - interval '31622400 seconds', last_upload_at = last_upload_at - interval '31622400 seconds', expires_at = expires_at - interval '31622400 seconds' WHERE owner_id = (SELECT id FROM principals WHERE owner_key = $1)`, [keyId(KEY)]);
      assert.deepEqual(await app.lifecycle.sweepRetention(), { swept: true, traces: 2, blobs: 1, retimed: 0, orphans: 0 });
      const { rows } = await db.query<{ id: string; owner_key: string }>(`SELECT t.id, p.owner_key FROM traces t JOIN principals p ON p.id = t.owner_id`);
      assert.deepEqual(rows, [{ id: b1, owner_key: keyId(KEY2) }]);
      const files = blobFiles(root);
      assert.equal(files.length, 1);
      assert.ok(files[0].endsWith(sha256Of(shared)), 'the shared file is the one left');
      const { rows: blobs } = await db.query<{ refs: number }>(`SELECT refs FROM blobs`);
      assert.deepEqual(blobs, [{ refs: 1 }]);
      for (const id of [a1, a2]) assert.equal((await app.inject({ method: 'GET', url: `/v1/traces/${id}`, headers: bearer(KEY) })).statusCode, 404);
      assert.equal((await app.inject({ method: 'GET', url: `/v1/traces/${b1}`, headers: bearer(KEY2) })).statusCode, 200, 'the other owner still has it, and its bytes');
    });

    it("two organizations on one database, each with its own BLOB_DIR: each sweep deletes only its own organization's rows, and the files go with them", async () => {
      const shared = await tdb.scratch();
      const a = await rig({ ORG_SLUG: 'org-a' }, { db: shared });
      const b = await rig({ ORG_SLUG: 'org-b' }, { db: shared });
      assert.equal((await upload(a.app, fakeSor({ comment: 'org-a' }), bearer(KEY))).statusCode, 201);
      assert.equal((await upload(b.app, fakeSor({ comment: 'org-b' }), bearer(KEY))).statusCode, 201);
      await shared.query(`UPDATE traces SET created_at = created_at - interval '31622400 seconds', last_access_at = last_access_at - interval '31622400 seconds', last_upload_at = last_upload_at - interval '31622400 seconds', expires_at = expires_at - interval '31622400 seconds'`);
      assert.deepEqual(await a.app.lifecycle.sweepRetention(), { swept: true, traces: 1, blobs: 1, retimed: 0, orphans: 0 }, "A's sweep: A's trace and A's file only");
      const left = await shared.query<{ slug: string }>(`SELECT o.slug FROM traces t JOIN orgs o ON o.id = t.org_id`);
      assert.deepEqual(left.rows, [{ slug: 'org-b' }], "B's row is B's to sweep");
      assert.deepEqual([blobFiles(a.root).length, blobFiles(b.root).length], [0, 1]);
      assert.deepEqual(await b.app.lifecycle.sweepRetention(), { swept: true, traces: 1, blobs: 1, retimed: 0, orphans: 0 });
      assert.equal(blobFiles(b.root).length, 0, "B's file is gone after B's sweep");
      assert.equal((await shared.query<{ n: number }>(`SELECT count(*)::integer AS n FROM blobs`)).rows[0].n, 0);
      // One organization's sweep lock does not hold another's back: the lock is keyed by the organization.
      assert.match(SQL.RETENTION_LOCK, /'backscatter-api:retention:' \|\| \$1::text/, 'the lock key names the organization');
    });

    it('a reference count that drifted low does not stop the sweep: the file a live trace uses is kept, the count set right, the rest swept', async () => {
      const { app, db, root, keyId } = await rig();
      const shared = fakeSor({ comment: 'drift' });
      assert.equal((await upload(app, shared, bearer(KEY))).statusCode, 201);
      const live = (await upload(app, shared, bearer(KEY2))).json().id;
      assert.equal((await upload(app, fakeSor({ comment: 'other' }), bearer(KEY), 'o.sor')).statusCode, 201);
      await db.query(`UPDATE blobs SET refs = 1 WHERE sha256 = $1`, [sha256Of(shared)]);
      await db.query(`UPDATE traces SET created_at = created_at - interval '31622400 seconds', last_access_at = last_access_at - interval '31622400 seconds', last_upload_at = last_upload_at - interval '31622400 seconds', expires_at = expires_at - interval '31622400 seconds' WHERE owner_id = (SELECT id FROM principals WHERE owner_key = $1)`, [keyId(KEY)]);
      assert.deepEqual(await app.lifecycle.sweepRetention(), { swept: true, traces: 2, blobs: 1, retimed: 0, orphans: 0 }, 'the other expired trace and its file are swept too');
      const { rows } = await db.query<{ refs: number }>(`SELECT refs FROM blobs WHERE sha256 = $1`, [sha256Of(shared)]);
      assert.deepEqual(rows, [{ refs: 1 }], 'the count is the one trace that uses it');
      assert.equal(blobFiles(root).length, 1);
      assert.equal((await app.inject({ method: 'GET', url: `/v1/traces/${live}`, headers: bearer(KEY2) })).statusCode, 200, 'the live trace keeps its file');
      assert.deepEqual(await app.lifecycle.sweepRetention(), { swept: true, traces: 0, blobs: 0, retimed: 0, orphans: 0 }, 'and the next sweep runs clean');
    });

    it('a sweep counts only the files it removed: none when the file was already gone', async () => {
      const { app, db, root } = await rig();
      const bytes = fakeSor({ comment: 'back' });
      assert.equal((await upload(app, bytes, bearer(KEY))).statusCode, 201);
      await db.query(`UPDATE traces SET created_at = created_at - interval '31622400 seconds', last_access_at = last_access_at - interval '31622400 seconds', last_upload_at = last_upload_at - interval '31622400 seconds', expires_at = expires_at - interval '31622400 seconds'`);
      // The file is already gone from the folder (removed by hand): the row and the count go, no file is counted.
      for (const f of blobFiles(root)) rmSync(join(root, f));
      assert.deepEqual(await app.lifecycle.sweepRetention(), { swept: true, traces: 1, blobs: 0, retimed: 0, orphans: 0 });
    });

    it('a display name or email with characters outside the basic plane is written once, not on every request', async () => {
      const inner = await tdb.scratch();
      const db = switchable(inner);
      const { app } = await rig({ ...GATE_ENV.oidc, API_KEYS }, { db });
      // 199 letters and an emoji: 200 characters, the column's limit, and 201 UTF-16 units. And a lone surrogate.
      const name = 'a'.repeat(199) + '\u{1F600}';
      const who = () => ({ authorization: `Bearer ${entraTok({ oid: 'oid-emoji', preferred_username: 'd\u{1F600}@example.net', name })}` });
      const lone = () => ({ authorization: `Bearer ${entraTok({ oid: 'oid-lone', preferred_username: 'lone@example.net', name: 'Dave \uD800 B' })}` });
      // 313 characters as the token states it, 330 once NFKC writes out U+FDFA: over the column's 320, so not kept, never cut.
      const longEmail = 'a'.repeat(300) + '\uFDFA@example.net';
      const wide = () => ({ authorization: `Bearer ${entraTok({ oid: 'oid-wide', preferred_username: longEmail })}` });
      for (let i = 0; i < 4; i++) {
        assert.equal((await app.inject({ method: 'GET', url: '/v1/status', headers: who() })).statusCode, 200);
        assert.equal((await app.inject({ method: 'GET', url: '/v1/status', headers: lone() })).statusCode, 200);
        assert.equal((await app.inject({ method: 'GET', url: '/v1/status', headers: wide() })).statusCode, 200);
      }
      assert.equal(db.ran.get(SQL.PRINCIPAL_SEEN) ?? 0, 0, 'recorded at creation, never written again the same day');
      const w = await inner.query<{ email: string | null }>(`SELECT email FROM principals WHERE subject = 'oid-wide'`);
      assert.deepEqual(w.rows, [{ email: null }], 'an email too long once cleaned is not kept, never shortened');
      const { rows } = await inner.query<{ subject: string; display_name: string; email: string }>(`SELECT subject, display_name, email FROM principals WHERE kind = 'person' ORDER BY subject`);
      assert.deepEqual(rows.map((r) => r.subject), ['oid-emoji', 'oid-lone', 'oid-wide']);
      assert.equal(rows[0].display_name, name, 'the whole name, emoji included');
      assert.equal(rows[0].email, 'd\u{1F600}@example.net');
      assert.equal(rows[1].display_name, 'Dave \uFFFD B');
    });

    it('an instance that does not get the retention lock sweeps nothing (only one instance sweeps at a time)', async () => {
      const inner = await tdb.scratch();
      const db = switchable(inner);
      const { app, root } = await rig({}, { db });
      await upload(app, fakeSor({ comment: 'lock' }), bearer(KEY));
      await inner.query(`UPDATE traces SET created_at = created_at - interval '31622400 seconds', last_access_at = last_access_at - interval '31622400 seconds', last_upload_at = last_upload_at - interval '31622400 seconds', expires_at = expires_at - interval '31622400 seconds'`);
      db.answer.set(SQL.RETENTION_LOCK, { rows: [{ got: false }], rowCount: 1 });
      assert.deepEqual(await app.lifecycle.sweepRetention(), { swept: false, traces: 0, blobs: 0, retimed: 0, orphans: 0 });
      assert.equal((await inner.query<{ n: number }>(`SELECT count(*)::integer AS n FROM traces`)).rows[0].n, 1, 'still there');
      assert.equal(blobFiles(root).length, 1);
      db.answer.delete(SQL.RETENTION_LOCK);
      assert.deepEqual(await app.lifecycle.sweepRetention(), { swept: true, traces: 1, blobs: 1, retimed: 0, orphans: 0 });
    });

    it('a database error answers 503 store_unavailable with Retry-After, never a fallback; the sweep logs it and lives on', async () => {
      const inner = await tdb.scratch();
      const db = switchable(inner);
      const { app } = await rig({}, { db });
      const ok = await upload(app, fakeSor({ comment: 'outage' }), bearer(KEY));
      assert.equal(ok.statusCode, 201);
      db.fail = '57P01';
      for (const [method, url] of [['GET', '/v1/status'], ['GET', `/v1/traces/${ok.json().id}`], ['GET', '/v1/traces']] as const) {
        const r = await app.inject({ method, url, headers: bearer(KEY) });
        assert.equal(r.statusCode, 503, `${url}: ${r.body}`);
        assert.equal(r.json().error.code, 'store_unavailable');
        assert.equal(r.headers['retry-after'], '5');
        assert.doesNotMatch(r.body, /57P01|SQLSTATE|postgres/);
      }
      assert.equal(await app.lifecycle.sweepRetention(), null, 'a failed sweep is logged, not thrown');
      // Admission alone failing (the trace store fine) is the same 503.
      db.failOn = SQL.ADMIT_OWNER_KEY;
      assert.equal((await app.inject({ method: 'GET', url: '/v1/status', headers: bearer(KEY) })).statusCode, 503);
      db.fail = null;
      db.failOn = null;
      assert.equal((await app.inject({ method: 'GET', url: `/v1/traces/${ok.json().id}`, headers: bearer(KEY) })).statusCode, 200, 'back when the database is');
    });

    it('readiness: 503 while the database cannot be reached or does not answer, asked at most once a cache period and one SELECT at a time; liveness stays 200', async () => {
      const inner = await tdb.scratch();
      const sw = switchable(inner);
      // The readiness SELECT, counted, and held unanswered while `hang` is set (a database that takes the connection and
      // never answers); every other statement goes through as usual.
      const ping = { calls: 0, hang: false, release: null as (() => void) | null };
      const db: Db = {
        ...sw,
        query: async <R,>(sql: string, params?: readonly unknown[]): Promise<QueryResult<R>> => {
          if (sql === SQL.PING) {
            ping.calls++;
            if (ping.hang) await new Promise<void>((r) => (ping.release = r));
          }
          return sw.query<R>(sql, params);
        },
      };
      let logs = '';
      const { app } = await rig({ LOG_LEVEL: 'info' }, { db, logStream: { write: (s) => void (logs += s) } });
      await app.listen({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
      const ready = async () => {
        const r = await fetch(`${base}/healthz?ready=1`);
        return { status: r.status, body: await r.text() };
      };
      const live = async () => (await fetch(`${base}/healthz`)).status;
      const nextPeriod = () => new Promise((r) => setTimeout(r, READY_DB_CACHE_MS + 100));

      assert.deepEqual(await ready(), { status: 200, body: '{"ready":true}' });
      assert.equal(ping.calls, 1);
      // within the cache period: answered from the last reading, no new SELECT, however many probes
      await Promise.all([ready(), ready(), ready(), ready()]);
      assert.equal(ping.calls, 1, 'the cached reading answered');

      // the database goes away (a connection failure): not ready once the cached reading is older than the period
      sw.fail = '08006';
      await nextPeriod();
      const down = await Promise.all([ready(), ready(), ready()]);
      for (const d of down) assert.deepEqual(d, { status: 503, body: '{"ready":false}' }, 'a fixed body: no SQLSTATE, no host, no error text');
      assert.equal(ping.calls, 2, 'three probes ran one SELECT between them');
      assert.equal(await live(), 200, 'liveness does not ask the database');
      assert.match(logs, /readiness: not ready: database error \(SQLSTATE 08006\)/);
      assert.equal((logs.match(/readiness: not ready: database error/g) ?? []).length, 1, 'logged once per change, not once per probe');

      // back: ready again after the next period
      sw.fail = null;
      await nextPeriod();
      assert.deepEqual(await ready(), { status: 200, body: '{"ready":true}' });
      assert.match(logs, /readiness: ready/);

      // a database that never answers: not ready after READY_DB_TIMEOUT_MS, and the hung SELECT is never doubled
      ping.hang = true;
      await nextPeriod();
      const t0 = Date.now();
      assert.deepEqual(await ready(), { status: 503, body: '{"ready":false}' });
      const waited = Date.now() - t0;
      assert.ok(waited >= READY_DB_TIMEOUT_MS - 50 && waited < READY_DB_TIMEOUT_MS + 1000, `waited ${waited} ms`);
      assert.match(logs, new RegExp(`readiness: not ready: the database did not answer within ${READY_DB_TIMEOUT_MS} ms`));
      const calls = ping.calls;
      await nextPeriod();
      assert.equal((await ready()).status, 503, 'still hung: still not ready');
      assert.equal(ping.calls, calls, 'the SELECT still waiting is waited on again, not sent twice');
      assert.equal(await live(), 200);
      ping.hang = false;
      ping.release?.();
      await new Promise((r) => setTimeout(r, 100));
      assert.deepEqual(await ready(), { status: 200, body: '{"ready":true}' }, 'the late answer counts');
    });

    it(
      "on a real server: the upload's connection terminated inside its transaction answers 503 store_unavailable, and the service lives on",
      { skip: tdb.kind !== 'server' && 'needs TEST_DATABASE_URL: pg_terminate_backend needs a second connection' },
      async () => {
        const inner = await tdb.scratch();
        let armed = true;
        // Inside the upload's transaction, right after it locks its principal: its own connection is ended from another one.
        const db: Db = {
          query: (s, p) => inner.query(s, p),
          exec: (s) => inner.exec(s),
          close: () => inner.close(),
          transaction: (fn) =>
            inner.transaction((tx) =>
              fn({
                exec: (s) => tx.exec(s),
                async query(s, p) {
                  const r = await tx.query(s, p);
                  if (armed && s === SQL.PRINCIPAL_LOCK) {
                    armed = false;
                    const pid = (await tx.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
                    await inner.query('SELECT pg_terminate_backend($1)', [pid]);
                    await new Promise((r2) => setTimeout(r2, 200));
                  }
                  return r as never;
                },
              }),
            ),
        };
        const seen: unknown[] = [];
        const listener = (err: unknown) => seen.push(err);
        process.on('uncaughtException', listener);
        try {
          const { app } = await rig({}, { db });
          const cut = await upload(app, fakeSor({ comment: 'terminated' }), bearer(KEY));
          assert.equal(cut.statusCode, 503, cut.body);
          assert.equal(cut.json().error.code, 'store_unavailable');
          await new Promise((r) => setTimeout(r, 100));
          assert.deepEqual(seen, [], 'no uncaught exception');
          const again = await upload(app, fakeSor({ comment: 'terminated' }), bearer(KEY));
          assert.equal(again.statusCode, 201, 'the next upload gets a new connection');
        } finally {
          process.off('uncaughtException', listener);
        }
      },
    );

    it('a full disk under BLOB_DIR (ENOSPC, EDQUOT) answers 507 storage_full, not 500, and stores nothing; with room again the upload goes through', async () => {
      const root = mkdtempSync(join(tmpdir(), 'bsx-httpdb-full-'));
      cleanups.push(() => rmSync(root, { recursive: true, force: true }));
      const real = await FolderBlobStore.open({ root });
      let full: string | null = 'ENOSPC';
      const blobs: BlobStore = {
        put: async (org, b) => {
          if (full) throw Object.assign(new Error('the disk ate it'), { code: full });
          return real.put(org, b);
        },
        get: (org, sha) => real.get(org, sha),
        has: (org, sha, size) => real.has(org, sha, size),
        delete: (org, sha) => real.delete(org, sha),
        list: (org, after, limit) => real.list(org, after, limit),
      };
      const { app } = await rig({}, { root, blobs });
      for (const code of ['ENOSPC', 'EDQUOT']) {
        full = code;
        const r = await upload(app, fakeSor({ comment: 'no room' }), bearer(KEY));
        assert.equal(r.statusCode, 507, `${code}: ${r.body}`);
        assert.equal(r.json().error.code, 'storage_full');
        assert.doesNotMatch(r.body, /ENOSPC|EDQUOT|disk ate it/);
      }
      assert.equal((await app.inject({ method: 'GET', url: '/v1/traces', headers: bearer(KEY) })).json().traces.length, 0, 'no row');
      assert.deepEqual(blobFiles(root), [], 'no file');
      full = null;
      assert.equal((await upload(app, fakeSor({ comment: 'no room' }), bearer(KEY))).statusCode, 201);
    });

    it("a delete whose file cannot be removed right away still answers 204 and is audited; the sweep removes the file later", async () => {
      const inner = await tdb.scratch();
      const db = switchable(inner);
      const audit: string[] = [];
      const { app, root } = await rig({}, { db, auditStream: { write: (s) => void audit.push(s) } });
      const up = await upload(app, fakeSor({ comment: 'gone-later' }), bearer(KEY));
      assert.equal(up.statusCode, 201, up.body);
      const id = up.json().id;
      db.fail = '57P01';
      db.failOn = SQL.BLOB_LOCK;
      const del = await app.inject({ method: 'DELETE', url: `/v1/traces/${id}`, headers: bearer(KEY) });
      assert.equal(del.statusCode, 204, del.body);
      assert.ok(audit.some((l) => { const r = JSON.parse(l); return r.action === 'delete' && r.trace_id === id; }), 'the delete is audited');
      assert.equal((await app.inject({ method: 'GET', url: `/v1/traces/${id}`, headers: bearer(KEY) })).statusCode, 404, 'the trace is gone');
      assert.equal(blobFiles(root).length, 1, 'its file could not be removed yet');
      db.fail = null;
      db.failOn = null;
      // Older than the grace period: the sweep's orphan pass removes it.
      const old = new Date(Date.now() - 2 * 3600_000);
      for (const f of blobFiles(root)) utimesSync(join(root, f), old, old);
      assert.deepEqual(await app.lifecycle.sweepRetention(), { swept: true, traces: 0, blobs: 0, retimed: 0, orphans: 1 });
      assert.deepEqual(blobFiles(root), []);
    });

    it('the page words the limit as a refusal and the retention in days (never "pushes out your oldest")', async () => {
      const { app } = await rig({ TRACE_QUOTA_PER_PERSON: '2', TRACE_RETENTION_DAYS: '30' });
      const first = await upload(app, fakeSor({ comment: 'page' }), bearer(KEY), 'held.sor');
      assert.equal(first.statusCode, 201);
      // The page opens the one used last (this one), so held.sor can be opened after it is gone.
      assert.equal((await upload(app, fakeSor({ comment: 'page-2' }), bearer(KEY), 'open.sor')).statusCode, 201);
      const ids = [...new Set([...readFileSync(join(process.cwd(), 'src/web/static/index.html'), 'utf8').matchAll(/\bid="([\w-]+)"/g)].map((m) => m[1]))];
      const page = loadPage(app, KEY);
      await page.settle();
      const allText = () => ids.map((i) => page.byId(i).textContent).join('\n');
      assert.match(page.byId('status-panel').textContent, /At the limit: a new upload is refused until you delete one of your traces\./);
      assert.match(page.byId('drop-sub').textContent, /2 of 2 traces held\. Traces are kept on the server for 30 days\./);
      // Choosing one more file than fits: a refusal, and no "Upload it anyway".
      page.upload('more.sor', fakeSor({ comment: 'more' }));
      await page.settle();
      assert.match(page.byId('file-msg').textContent, /Your key holds 2 of 2 traces and you chose 1 \.sor file\. Nothing fits: the server refuses new uploads until you delete some of your traces\./);
      assert.doesNotMatch(page.byId('file-msg').textContent, /anyway/);
      // A trace the server no longer holds.
      assert.equal((await app.inject({ method: 'DELETE', url: `/v1/traces/${first.json().id}`, headers: bearer(KEY) })).statusCode, 204);
      page.openRow('held.sor');
      await page.settle();
      assert.match(page.byId('file-msg').textContent, /held\.sor is no longer on the server\. Traces are kept 30 days after their last upload, unless they are deleted sooner\./);
      assert.doesNotMatch(allText(), /pushes out|oldest|minutes|drop your/);
    });

    it('at the limit, the page deletes a trace from its row (asked in the row first), and then an upload fits', async () => {
      const { app } = await rig({ TRACE_QUOTA_PER_PERSON: '2' });
      for (const c of ['full-1', 'full-2']) assert.equal((await upload(app, fakeSor({ comment: c }), bearer(KEY), `${c}.sor`)).statusCode, 201);
      const names = async () => (await app.inject({ method: 'GET', url: '/v1/traces', headers: bearer(KEY) })).json().traces.map((t: { file_name: string }) => t.file_name).sort();
      const page = loadPage(app, KEY);
      await page.settle();
      assert.match(page.byId('status-panel').textContent, /At the limit: a new upload is refused until you delete one of your traces\./);
      // (the stand-in DOM's selectors split on spaces: match the label by hand)
      const press = (label: string) => {
        const b = page.byId('session-list').all().find((e) => e.getAttribute('aria-label') === label);
        assert.ok(b, 'no button ' + label);
        b.click();
      };
      press('Delete full-1.sor from the server');
      await page.settle();
      assert.deepEqual(await names(), ['full-1.sor', 'full-2.sor'], 'the first press only asks');
      press('Delete full-1.sor now');
      await page.settle();
      assert.deepEqual(await names(), ['full-2.sor'], 'deleted on the server');
      assert.doesNotMatch(page.byId('session-list').textContent, /full-1\.sor/);
      assert.match(page.byId('drop-sub').textContent, /1 of 2 traces held\./, 'the count is read again');
      page.upload('new.sor', fakeSor({ comment: 'new' }));
      await page.settle();
      assert.deepEqual(await names(), ['full-2.sor', 'new.sor'], 'the upload fits now');
      assert.equal(page.byId('trace-file').textContent, 'new.sor');
    });

    it("a label set while an upload's analysis runs: /v1/ask answers 409 labels_would_be_lost and nothing changes (ISC-55)", async () => {
      // With launch_m=300 the engine's eng-1 event is gone, so a label on it cannot be kept (test/label-loss-http.test.ts).
      const base = fakeDeps();
      const drops: Deps['analyzeTrace'] = (sor, o) => {
        let t = fakeAnalyzeTrace(sor, { ...o, launchM: undefined });
        if (o?.launchM !== undefined) t = { ...t, launch: { detected: o.launchM > 0, xM: o.launchM > 0 ? o.launchM : null, note: 'given' } };
        if (o?.launchM === 300) t = { ...t, events: t.events.filter((e) => e.id !== 'eng-1'), engineEvents: [] };
        return t;
      };
      const plain = makeAnalyzer({ ...base, analyzeTrace: drops });
      let entered!: () => void;
      const inAnalysis = new Promise<void>((r) => (entered = r));
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const deps: Deps = {
        ...base,
        analyzeTrace: drops,
        analyzeAsync: async (bytes, info) => {
          if (info.launchM === 300) {
            entered();
            await gate;
          }
          return plain(bytes, { fileName: info.fileName, sha256: info.sha256, id: traceIdOf(info.sha256), launchM: info.launchM });
        },
      };
      const { app, db } = await rig({}, { deps });
      const bytes = fakeSor({ comment: 'race' });
      const up = await upload(app, bytes, bearer(KEY));
      assert.equal(up.statusCode, 201, up.body);
      const id = up.json().id;
      const m = multipart({ launch_m: '300' }, { name: 'a.sor', data: bytes });
      const asking = app.inject({ method: 'POST', url: '/v1/ask', headers: { ...bearer(KEY), ...m.headers }, payload: m.body });
      await inAnalysis;
      const label = await app.inject({ method: 'POST', url: `/v1/traces/${id}/labels`, headers: bearer(KEY), payload: { event_id: 'eng-1', role: 'bend' } });
      assert.equal(label.statusCode, 200, label.body);
      const before = (await db.query(`SELECT labels, launch_m, version FROM traces WHERE id = $1`, [id])).rows;
      release();
      const r = await asking;
      assert.equal(r.statusCode, 409, r.body);
      assert.equal(r.json().error.code, 'labels_would_be_lost');
      assert.match(r.json().error.message, /eng-1/);
      assert.deepEqual((await db.query(`SELECT labels, launch_m, version FROM traces WHERE id = $1`, [id])).rows, before, 'the row is as the label left it');
      assert.deepEqual(before.map((x) => (x as { labels: unknown }).labels), [{ 'eng-1': 'bend' }]);
    });

    it('a client that closes while its principal is being admitted gives its upload share back (BODY_IN_FLIGHT)', async () => {
      // every statement 10 ms slower, so the admit that runs before the body budget is checked takes a while
      const inner = await tdb.scratch();
      const slow = (q: Queryable): Queryable => ({
        async query<R>(sql: string, params?: readonly unknown[]): Promise<QueryResult<R>> {
          await new Promise((r) => setTimeout(r, 10));
          return q.query<R>(sql, params);
        },
        exec: (sql: string) => q.exec(sql),
      });
      const top = slow(inner);
      const db: Db = { query: top.query, exec: top.exec, transaction: (fn) => inner.transaction((tx) => fn(slow(tx))), close: () => inner.close() };
      const { app } = await rig({ MAX_UPLOAD_MB: '1' }, { db });
      await app.listen({ port: 0, host: '127.0.0.1' });
      const port = (app.server.address() as AddressInfo).port;
      for (let i = 0; i < 3; i++) {
        const s = connect(port, '127.0.0.1');
        s.on('error', () => undefined);
        s.write(`POST /v1/traces HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${KEY}\r\nContent-Type: application/octet-stream\r\nContent-Length: ${1024 * 1024}\r\n\r\nabc`);
        await new Promise((r) => setTimeout(r, 5));
        s.destroy();
      }
      await new Promise((r) => setTimeout(r, 1500));
      assert.equal(app.lifecycle.bodiesHeld(), 0, 'nothing is held for the clients that left');
      const up = await fetch(`http://127.0.0.1:${port}/v1/traces`, { method: 'POST', headers: { ...bearer(KEY), 'content-type': 'application/octet-stream' }, body: Buffer.from(fakeSor({ comment: 'after' })) });
      assert.equal(up.status, 201, await up.text());
    });
  });
}
