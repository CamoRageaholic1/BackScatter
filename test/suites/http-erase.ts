/**
 * Deletion with a database (backbone step I9), over HTTP on the test database (test/pg-kit.ts), behind the oidc gate that
 * also takes API keys:
 *  - ISC-56: a person deletes all their own traces (DELETE /v1/me/traces). Afterwards no trace row of theirs, no blob row
 *    and no stored file that only they used remains, an expired one not yet swept included; another person's copy of the
 *    same file stays, intact. The same person's traces in another organization stay.
 *  - the 404 rule still holds after it: another person's and another organization's trace ids answer 404 trace_not_found.
 *  - an administrator erases a person: the person record keeps no email, name, last day seen or terms agreement, the
 *    account is refused from then on and not recorded again, their traces, the files only they used and their raw usage
 *    events are gone, and the daily totals stay under their id alone. Run again, an erase finishes one that stopped half way.
 *  - turning an account off and on, and every refusal of the people routes (own account, erased, the no-key owner, a bad,
 *    unknown or other organization's id); every route audited.
 *  - an upload admitted just before the erase stores nothing.
 * Fake SOR doubles only.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { sha256Of } from '../../src/blob-store.js';
import type { Db, QueryResult, Queryable } from '../../src/db/db.js';
import * as SQL from '../../src/db/sql.js';
import { buildApp } from '../../src/http/app.js';
import { entraTok, fetchText, GATE_ENV } from '../gate-tokens.js';
import type { TestDb } from '../pg-kit.js';
import { fakeDeps, fakeSor, KEY, KEY2, testConfig } from '../service-doubles.js';

const ADMIN_KEY = 'admin-key-0123456789abcdef';
const API_KEYS = `${KEY},${KEY2},${ADMIN_KEY}:read+locate+ask+admin`;
const bearer = (k: string) => ({ authorization: `Bearer ${k}` });
const person = (oid: string) => ({ authorization: `Bearer ${entraTok({ oid, preferred_username: `${oid}@example.net`, name: `Name ${oid}` })}` });
const today = () => new Date().toISOString().slice(0, 10);
const NO_SUCH = '00000000-0000-4000-8000-000000000000';

/** A Db whose admission read says "active" for a row the erase has already marked: a request admitted just before it. */
function admittedBefore(db: Db): Db {
  const wrap = (q: Queryable): Queryable => ({
    async query<R>(sql: string, params?: readonly unknown[]): Promise<QueryResult<R>> {
      const r = await q.query<R>(sql, params);
      if (sql !== SQL.ADMIT_PERSON) return r;
      return { ...r, rows: r.rows.map((row) => ({ ...row, status: 'active' })) };
    },
    exec: (sql: string) => q.exec(sql),
  });
  const top = wrap(db);
  return { query: top.query, exec: top.exec, transaction: <T>(fn: (tx: Queryable) => Promise<T>) => db.transaction((tx) => fn(wrap(tx))), close: () => db.close() };
}

export function httpEraseSuite(tdb: TestDb): void {
  describe(`deleting traces and erasing people over HTTP (backbone step I9, ${tdb.kind})`, () => {
    const cleanups: Array<() => Promise<void> | void> = [];
    after(async () => {
      for (const c of cleanups.reverse()) await c();
    });

    async function rig(env: Record<string, string> = {}, o: { db?: Db; dbFor?: (db: Db) => Db } = {}) {
      const db = o.db ?? (await tdb.scratch());
      const root = mkdtempSync(join(tmpdir(), 'bsx-erase-'));
      cleanups.push(() => rmSync(root, { recursive: true, force: true }));
      const audit: Array<Record<string, unknown>> = [];
      const config = testConfig({ ...GATE_ENV.oidc, API_KEYS, DATABASE_URL: 'postgres://bsx@localhost/bsx_test', BLOB_DIR: root, DB_MIGRATE: 'auto', RATE_LIMIT_BURST: '100000', RATE_LIMIT_PER_MIN: '100000', ...env });
      const app = await buildApp({
        config,
        deps: fakeDeps(),
        db: o.dbFor ? o.dbFor(db) : db,
        logger: false,
        gateFetch: fetchText,
        auditStream: { write: (s: string) => audit.push(...s.trim().split('\n').map((l) => JSON.parse(l))) },
      });
      cleanups.push(() => app.close());
      const keyId = (k: string) => config.auth.keyIds[[KEY, KEY2, ADMIN_KEY].indexOf(k)];
      return { app, db, root, audit, keyId };
    }
    const upload = async (app: FastifyInstance, bytes: Uint8Array, headers: Record<string, string>, name: string): Promise<string> => {
      const r = await app.inject({ method: 'POST', url: `/v1/traces?name=${name}`, headers: { ...headers, 'content-type': 'application/octet-stream' }, payload: Buffer.from(bytes) });
      assert.equal(r.statusCode, 201, r.body);
      return r.json().id;
    };
    /** Every stored file under the blob folder, by its digest. */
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
      return out.map((f) => f.split('/').pop()!).sort();
    };
    const idOf = async (db: Db, subject: string) => (await db.query<{ id: string }>(`SELECT id FROM principals WHERE subject = $1`, [subject])).rows[0].id;
    const count = async (db: Db, sql: string, params: unknown[] = []) => Number((await db.query<{ n: number | string }>(sql, params)).rows[0].n);
    const refs = async (db: Db, sha: string) => (await db.query<{ refs: number }>(`SELECT refs FROM blobs WHERE sha256 = $1`, [sha])).rows.map((r) => Number(r.refs));

    describe('ISC-56: a person deletes all their own traces', () => {
      let s: Awaited<ReturnType<typeof rig>>;
      let second: Awaited<ReturnType<typeof rig>>;
      const own1 = fakeSor({ comment: 'p only 1' });
      const shared = fakeSor({ comment: 'p and q' });
      const own3 = fakeSor({ comment: 'p only 3, expired' });
      const theirs = fakeSor({ comment: 'q only' });
      const elsewhere = fakeSor({ comment: 'p in the second organization' });
      let mine: string[] = [];
      let qOwn = '';
      let otherOrgId = '';
      before(async () => {
        s = await rig();
        second = await rig({ ORG_SLUG: 'second-org' }, { db: s.db });
        mine = [await upload(s.app, own1, person('oid-p'), 'p1.sor'), await upload(s.app, shared, person('oid-p'), 'p2.sor'), await upload(s.app, own3, person('oid-p'), 'p3.sor')];
        assert.equal(await upload(s.app, shared, person('oid-q'), 'q-shared.sor'), mine[1], 'the same file: the same trace id, another owner');
        qOwn = await upload(s.app, theirs, person('oid-q'), 'q1.sor');
        otherOrgId = await upload(second.app, elsewhere, person('oid-p'), 'other-org.sor');
        // The third is past its retention and not yet swept: still a row and a file.
        const p = (await s.db.query<{ id: string }>(`SELECT id FROM principals WHERE subject = 'oid-p' AND org_id = (SELECT id FROM orgs WHERE slug = 'default')`)).rows[0].id;
        const moved = await s.db.query(`UPDATE traces SET created_at = now() - interval '3 days', last_access_at = now() - interval '3 days', last_upload_at = now() - interval '3 days', expires_at = now() - interval '1 day' WHERE owner_id = $1 AND id = $2`, [p, mine[2]]);
        assert.equal(moved.rowCount, 1);
        assert.equal(blobFiles(s.root).length, 4, 'four distinct files in the first organization');
      });

      it('nothing of theirs is left: no trace row, no blob row and no file only they used; the shared file stays, intact', async () => {
        s.audit.length = 0;
        const d = await s.app.inject({ method: 'DELETE', url: '/v1/me/traces', headers: person('oid-p') });
        assert.equal(d.statusCode, 200, d.body);
        assert.deepEqual(d.json(), { deleted: 3 }, 'the two live traces and the expired one');
        const p = (await s.db.query<{ id: string }>(`SELECT id FROM principals WHERE subject = 'oid-p' AND org_id = (SELECT id FROM orgs WHERE slug = 'default')`)).rows[0].id;
        assert.equal(await count(s.db, `SELECT count(*) AS n FROM traces WHERE owner_id = $1`, [p]), 0, 'no trace row');
        assert.deepEqual(await refs(s.db, sha256Of(own1)), [], 'no blob row for a file only they used');
        assert.deepEqual(await refs(s.db, sha256Of(own3)), [], 'the expired one too');
        assert.deepEqual(await refs(s.db, sha256Of(shared)), [1], 'the shared file: one trace (the other person) uses it now');
        assert.deepEqual(blobFiles(s.root), [sha256Of(shared), sha256Of(theirs)].sort(), 'no file only they used');
        const file = readdirSync(s.root, { recursive: true, withFileTypes: true }).find((f) => f.name === sha256Of(shared))!;
        assert.equal(sha256Of(new Uint8Array(readFileSync(join(file.parentPath, file.name)))), sha256Of(shared), 'the shared file is intact');
        const list = await s.app.inject({ method: 'GET', url: '/v1/traces', headers: person('oid-p') });
        assert.deepEqual(list.json().traces, []);
        const rec = s.audit.filter((a) => a.action === 'delete');
        assert.equal(rec.length, 1);
        assert.equal(rec[0].count, 3);
        assert.equal(rec[0].user, 'oid-p@example.net');
      });

      it("the other person still reads their copy of the shared file and their own trace; the same person's traces in another organization stay", async () => {
        for (const id of [mine[1], qOwn]) assert.equal((await s.app.inject({ method: 'GET', url: `/v1/traces/${id}`, headers: person('oid-q') })).statusCode, 200, id);
        assert.equal((await s.app.inject({ method: 'GET', url: `/v1/traces/${mine[1]}/events.csv`, headers: person('oid-q') })).statusCode, 200, 'an export of it');
        assert.equal((await second.app.inject({ method: 'GET', url: `/v1/traces/${otherOrgId}`, headers: person('oid-p') })).statusCode, 200, 'another organization: untouched');
        assert.equal(await count(s.db, `SELECT count(*) AS n FROM traces WHERE id = $1`, [otherOrgId]), 1);
      });

      it("the 404 rule holds after it: their old ids, another person's and another organization's answer 404 trace_not_found", async () => {
        const cases: Array<[string, Record<string, string>, FastifyInstance]> = [
          [mine[0], person('oid-p'), s.app],
          [mine[2], person('oid-p'), s.app],
          [qOwn, person('oid-p'), s.app],
          [otherOrgId, person('oid-p'), s.app],
          [mine[0], person('oid-q'), s.app],
          [qOwn, bearer(KEY), s.app],
          [qOwn, person('oid-p'), second.app],
        ];
        for (const [id, headers, app] of cases) {
          for (const [method, url] of [['GET', `/v1/traces/${id}`], ['DELETE', `/v1/traces/${id}`], ['GET', `/v1/traces/${id}/labeled.sor`]] as const) {
            const r = await app.inject({ method, url, headers });
            assert.deepEqual([r.statusCode, r.json().error?.code], [404, 'trace_not_found'], `${method} ${url}`);
          }
        }
      });
    });

    describe('an administrator erases a person', () => {
      let s: Awaited<ReturnType<typeof rig>>;
      const rOnly = fakeSor({ comment: 'r only' });
      const shared = fakeSor({ comment: 'r and q' });
      let rId = '';
      let erased: Record<string, unknown>;
      before(async () => {
        s = await rig({ STATS_PER_PERSON: 'true' });
        await upload(s.app, rOnly, person('oid-r'), 'r1.sor');
        await upload(s.app, shared, person('oid-r'), 'r2.sor');
        await upload(s.app, shared, person('oid-q'), 'q2.sor');
        rId = await idOf(s.db, 'oid-r');
        await s.db.query(`UPDATE principals SET terms_version = '2026-11-27', terms_accepted_at = now() WHERE id = $1`, [rId]);
        await s.app.lifecycle.flushUsage();
        assert.ok((await count(s.db, `SELECT count(*) AS n FROM usage_events WHERE principal_id = $1`, [rId])) >= 2, 'their raw events name them (STATS_PER_PERSON=true)');
      });

      it('GET /v1/admin/people lists them with what sign-in said, the key by its id, no trace and no file', async () => {
        const r = await s.app.inject({ method: 'GET', url: '/v1/admin/people', headers: bearer(ADMIN_KEY) });
        assert.equal(r.statusCode, 200, r.body);
        const body = r.json();
        const row = body.people.find((p: { id: string }) => p.id === rId);
        assert.equal(row.kind, 'person');
        assert.equal(row.subject, 'oid-r');
        assert.match(row.issuer, /^https:\/\/login\.microsoftonline\.com\//);
        assert.equal(row.email, 'oid-r@example.net');
        assert.equal(row.name, 'Name oid-r');
        assert.equal(row.status, 'active');
        assert.equal(row.last_seen_day, today());
        assert.equal(row.key_id, null);
        assert.deepEqual(Object.keys(row).sort(), ['created_at', 'email', 'id', 'issuer', 'key_id', 'kind', 'last_seen_day', 'name', 'role', 'role_source', 'status', 'subject']);
        const key = body.people.find((p: { kind: string }) => p.kind === 'key');
        assert.deepEqual([key.key_id, key.issuer, key.subject], [s.keyId(ADMIN_KEY), null, null]);
        assert.deepEqual(body.totals, { active: 3, disabled: 0, erased: 0 });
        assert.equal(body.count, 3);
        assert.ok(!/\.sor|[0-9a-f]{64}/.test(r.body), 'no file name and no digest');
        const rec = s.audit.filter((a) => a.action === 'people_list');
        assert.equal(rec.at(-1)!.count, 3);
      });

      it('erase: the record keeps no email, name, day or terms; their traces, files only they used and raw events are gone; the totals stay', async () => {
        s.audit.length = 0;
        const r = await s.app.inject({ method: 'POST', url: `/v1/admin/people/${rId}/erase`, headers: bearer(ADMIN_KEY) });
        assert.equal(r.statusCode, 200, r.body);
        erased = r.json();
        assert.equal((erased.person as { status: string }).status, 'erased');
        assert.deepEqual((({ email, name, issuer, subject, last_seen_day }) => ({ email, name, issuer, subject, last_seen_day }))(erased.person as Record<string, unknown>), { email: null, name: null, issuer: null, subject: null, last_seen_day: null });
        const deleted = erased.deleted as { traces: number; files: number; usage_events: number };
        assert.deepEqual([deleted.traces, deleted.files], [2, 1], 'two traces; one file only they used');
        assert.ok(deleted.usage_events >= 2);
        const { rows } = await s.db.query(`SELECT status, email, display_name, last_seen_day, terms_version, terms_accepted_at, subject FROM principals WHERE id = $1`, [rId]);
        assert.deepEqual(rows, [{ status: 'erased', email: null, display_name: null, last_seen_day: null, terms_version: null, terms_accepted_at: null, subject: 'oid-r' }], 'the person record: refused by its sign-in, nothing else kept');
        assert.equal(await count(s.db, `SELECT count(*) AS n FROM traces WHERE owner_id = $1`, [rId]), 0);
        assert.deepEqual(await refs(s.db, sha256Of(rOnly)), []);
        assert.deepEqual(await refs(s.db, sha256Of(shared)), [1], "the other person's copy");
        assert.deepEqual(blobFiles(s.root), [sha256Of(shared)]);
        assert.equal(await count(s.db, `SELECT count(*) AS n FROM usage_events WHERE principal_id = $1`, [rId]), 0, 'no raw event names them');
        assert.ok((await count(s.db, `SELECT count(*) AS n FROM usage_daily WHERE principal_id = $1`, [rId])) > 0, 'the daily totals stay, under the id alone');
        const rec = s.audit.filter((a) => a.action === 'erase');
        assert.equal(rec.length, 1);
        assert.deepEqual([rec[0].person_id, rec[0].account, rec[0].count, rec[0].ok, rec[0].key_id], [rId, 'erased', 2, true, s.keyId(ADMIN_KEY)]);
        assert.ok(typeof rec[0].ip === 'string');
        assert.ok(!JSON.stringify(rec[0]).includes('oid-r'), 'the audit names the account by its id only');
      });

      it('the erased person is refused with a fresh token and not recorded again; the list shows them erased; a second erase changes nothing', async () => {
        const r = await s.app.inject({ method: 'GET', url: '/v1/status', headers: person('oid-r') });
        assert.deepEqual([r.statusCode, r.json().error.code], [403, 'account_disabled']);
        const up = await s.app.inject({ method: 'POST', url: '/v1/traces?name=again.sor', headers: { ...person('oid-r'), 'content-type': 'application/octet-stream' }, payload: Buffer.from(fakeSor({ comment: 'again' })) });
        assert.equal(up.statusCode, 403);
        assert.equal(await count(s.db, `SELECT count(*) AS n FROM principals WHERE subject = 'oid-r'`), 1, 'not recorded again as someone new');
        assert.deepEqual((await s.db.query(`SELECT email, display_name FROM principals WHERE id = $1`, [rId])).rows, [{ email: null, display_name: null }]);
        const list = (await s.app.inject({ method: 'GET', url: '/v1/admin/people?status=erased', headers: bearer(ADMIN_KEY) })).json();
        assert.deepEqual(list.people.map((p: { id: string; email: unknown; subject: unknown }) => [p.id, p.email, p.subject]), [[rId, null, null]]);
        assert.deepEqual(list.totals, { active: 2, disabled: 0, erased: 1 });
        const again = await s.app.inject({ method: 'POST', url: `/v1/admin/people/${rId}/erase`, headers: bearer(ADMIN_KEY) });
        assert.equal(again.statusCode, 200);
        assert.deepEqual(again.json().deleted, { traces: 0, files: 0, usage_events: 0 });
      });

      it('an erase that stopped half way (the status set, the traces still there) finishes when run again', async () => {
        const kept = fakeSor({ comment: 'left behind' });
        const tid = await upload(s.app, kept, person('oid-half'), 'half.sor');
        const half = await idOf(s.db, 'oid-half');
        await s.db.query(`UPDATE principals SET status = 'erased' WHERE id = $1`, [half]);
        const r = await s.app.inject({ method: 'POST', url: `/v1/admin/people/${half}/erase`, headers: bearer(ADMIN_KEY) });
        assert.equal(r.statusCode, 200, r.body);
        assert.equal(r.json().deleted.traces, 1);
        assert.equal(await count(s.db, `SELECT count(*) AS n FROM traces WHERE id = $1`, [tid]), 0);
        assert.deepEqual(await refs(s.db, sha256Of(kept)), []);
        assert.ok(!blobFiles(s.root).includes(sha256Of(kept)));
      });
    });

    describe('turning an account off and on, and what the people routes refuse', () => {
      let s: Awaited<ReturnType<typeof rig>>;
      let other: Awaited<ReturnType<typeof rig>>;
      let q = '';
      let adminId = '';
      let localId = '';
      let otherOrgPerson = '';
      before(async () => {
        s = await rig();
        other = await rig({ ORG_SLUG: 'second-org' }, { db: s.db });
        await s.app.inject({ method: 'GET', url: '/v1/status', headers: person('oid-q') });
        await s.app.inject({ method: 'GET', url: '/v1/status', headers: bearer(ADMIN_KEY) });
        await other.app.inject({ method: 'GET', url: '/v1/status', headers: person('oid-elsewhere') });
        q = await idOf(s.db, 'oid-q');
        otherOrgPerson = await idOf(s.db, 'oid-elsewhere');
        adminId = (await s.db.query<{ id: string }>(`SELECT id FROM principals WHERE owner_key = $1`, [s.keyId(ADMIN_KEY)])).rows[0].id;
        // The no-key modes' shared owner, as a deployment that once ran AUTH_MODE=local leaves it.
        localId = (await s.db.query<{ id: string }>(`INSERT INTO principals (org_id, kind, owner_key) SELECT id, 'local', 'anon' FROM orgs WHERE slug = 'default' RETURNING id`)).rows[0].id;
      });
      const patch = (id: string, status: string, headers = bearer(ADMIN_KEY)) => s.app.inject({ method: 'PATCH', url: `/v1/admin/people/${id}`, headers, payload: { status } });
      const erase = (id: string, headers = bearer(ADMIN_KEY)) => s.app.inject({ method: 'POST', url: `/v1/admin/people/${id}/erase`, headers });
      const code = (r: { statusCode: number; json(): { error?: { code: string } } }) => [r.statusCode, r.json().error?.code];

      it('disabled: refused at the next request; active again: let in; each change audited', async () => {
        s.audit.length = 0;
        const off = await patch(q, 'disabled');
        assert.equal(off.statusCode, 200, off.body);
        assert.equal(off.json().person.status, 'disabled');
        assert.deepEqual(code(await s.app.inject({ method: 'GET', url: '/v1/status', headers: person('oid-q') })), [403, 'account_disabled']);
        assert.equal((await patch(q, 'active')).statusCode, 200);
        assert.equal((await s.app.inject({ method: 'GET', url: '/v1/status', headers: person('oid-q') })).statusCode, 200);
        const again = await patch(q, 'active');
        assert.equal(again.statusCode, 200, 'the same status again is not an error');
        const recs = s.audit.filter((a) => a.action === 'person_status');
        assert.deepEqual(recs.map((a) => [a.person_id, a.account, a.ok, a.status ?? null]), [[q, 'disabled', true, null], [q, 'active', true, null], [q, 'active', true, 'unchanged']]);
      });

      it('refused: your own account, an erased one, the no-key owner, a bad, unknown or other organization id, another status word', async () => {
        s.audit.length = 0;
        assert.deepEqual(code(await patch(adminId, 'disabled')), [409, 'cannot_change_self']);
        assert.deepEqual(code(await erase(adminId)), [409, 'cannot_change_self']);
        assert.deepEqual(code(await patch(localId, 'disabled')), [409, 'no_key_owner']);
        assert.deepEqual(code(await erase(localId)), [409, 'no_key_owner']);
        for (const bad of ['not-a-uuid', NO_SUCH.toUpperCase().replace('0000-4000', 'AAAA-4000'), `${NO_SUCH}x`]) {
          assert.deepEqual(code(await patch(bad, 'disabled')), [400, 'invalid_person_id'], bad);
          assert.deepEqual(code(await erase(bad)), [400, 'invalid_person_id'], bad);
        }
        for (const id of [NO_SUCH, otherOrgPerson]) {
          assert.deepEqual(code(await patch(id, 'disabled')), [404, 'person_not_found'], id);
          assert.deepEqual(code(await erase(id)), [404, 'person_not_found'], id);
        }
        assert.deepEqual(code(await patch(q, 'erased')), [400, 'invalid_request'], 'erase is its own route');
        assert.deepEqual(code(await patch(q, 'disabled', bearer(KEY))), [403, 'forbidden'], 'an API key without admin');
        assert.deepEqual(code(await s.app.inject({ method: 'GET', url: '/v1/admin/people', headers: person('oid-q') })), [403, 'forbidden'], 'a member');
        assert.equal((await s.db.query<{ status: string }>(`SELECT status FROM principals WHERE id = $1`, [otherOrgPerson])).rows[0].status, 'active', "another organization's account is untouched");
        assert.equal((await erase(q)).statusCode, 200);
        assert.deepEqual(code(await patch(q, 'active')), [409, 'person_erased'], 'an erased account stays erased');
        const refusedChanges = s.audit.filter((a) => (a.action === 'person_status' || a.action === 'erase') && a.ok === false);
        assert.ok(refusedChanges.some((a) => a.status === 'cannot_change_self' && a.person_id === adminId));
        assert.ok(refusedChanges.some((a) => a.status === 'person_not_found' && a.person_id === NO_SUCH));
      });
    });

    it('an upload admitted just before the erase stores nothing: no row, no blob, no file', async () => {
      const s = await rig({}, { dbFor: admittedBefore });
      await upload(s.app, fakeSor({ comment: 'first' }), person('oid-late'), 'first.sor');
      const late = await idOf(s.db, 'oid-late');
      const r = await s.app.inject({ method: 'POST', url: `/v1/admin/people/${late}/erase`, headers: bearer(ADMIN_KEY) });
      assert.equal(r.statusCode, 200, r.body);
      const bytes = fakeSor({ comment: 'in flight' });
      const up = await s.app.inject({ method: 'POST', url: '/v1/traces?name=late.sor', headers: { ...person('oid-late'), 'content-type': 'application/octet-stream' }, payload: Buffer.from(bytes) });
      assert.deepEqual([up.statusCode, up.json().error.code], [403, 'account_disabled'], 'admitted (the read said active), refused under the lock');
      assert.equal(await count(s.db, `SELECT count(*) AS n FROM traces WHERE owner_id = $1`, [late]), 0);
      assert.deepEqual(await refs(s.db, sha256Of(bytes)), []);
      assert.deepEqual(blobFiles(s.root), [], 'the file written before the lock is removed again');
    });
  });
}
