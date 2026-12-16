/**
 * The database settings (src/config.ts, DATABASE_URL and DB_*), with no database: unset changes nothing; set, the
 * connection string is a secret that no printed, logged or serialized form of the configuration carries; the settings the
 * driver needs reach the `pg` pool (src/db/db.ts, pgPoolConfig) as given.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { after, describe, it } from 'node:test';
import { ConfigError, loadConfig, redactedConfig } from '../src/config.js';
import { idleErrorLogger, pgPoolConfig } from '../src/db/db.js';
import { startupNotices } from '../src/http/startup.js';
import { testConfig as baseConfig } from './service-doubles.js';

const PASSWORD = 'pw-9f3c1e77aa0b';
const URL_ = `postgres://bsx:${PASSWORD}@db.internal.example:5432/backscatter`;
const dir = mkdtempSync(join(tmpdir(), 'bsx-dbcfg-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const BLOB_DIR = join(dir, 'blobs');
/** The test configuration; with a database, the blob folder the HTTP service then needs (unless the case sets its own). */
const testConfig = (env: Record<string, string> = {}) => baseConfig(('DATABASE_URL' in env || 'DATABASE_URL_FILE' in env) && !('BLOB_DIR' in env) ? { BLOB_DIR, ...env } : env);
const file = (name: string, text: string) => {
  const p = join(dir, name);
  writeFileSync(p, text, { mode: 0o600 });
  return p;
};
const issuesOf = (env: Record<string, string>): string[] => {
  try {
    testConfig(env);
  } catch (e) {
    if (e instanceof ConfigError) return e.issues;
    throw e;
  }
  return [];
};

describe('DATABASE_URL unset', () => {
  it('no database, and the printed configuration is exactly what it was', () => {
    const c = testConfig();
    assert.equal(c.database, null);
    assert.ok(!('database' in redactedConfig(c)), 'no new key in /v1/status when there is no database');
    assert.ok(!startupNotices(c).some((n) => /database|DB_SSL/i.test(n.msg)));
  });

  it('the DB_* settings alone read nothing and change nothing', () => {
    assert.equal(testConfig({ DB_POOL_MAX: '9', DB_SSL: 'off', DB_STATEMENT_TIMEOUT_MS: '1000' }).database, null);
  });
});

describe('DATABASE_URL set', () => {
  it('is never in the printed, serialized or inspected configuration; status says only that one is configured', () => {
    const c = testConfig({ DATABASE_URL: URL_ });
    assert.equal(c.database!.connectionString(), URL_);
    assert.equal(redactedConfig(c).database, 'configured');
    for (const text of [JSON.stringify(c), JSON.stringify(redactedConfig(c)), inspect(c, { depth: 20, showHidden: true }), String(c.database), JSON.stringify(startupNotices(c))]) {
      assert.ok(!text.includes(PASSWORD) && !text.includes('db.internal.example'), text.slice(0, 200));
    }
  });

  it('DATABASE_URL_FILE is read when the variable is not set; the variable wins when both are', () => {
    const p = file('db-url', URL_ + '\n');
    assert.equal(testConfig({ DATABASE_URL_FILE: p }).database!.connectionString(), URL_);
    assert.equal(testConfig({ DATABASE_URL: 'postgres://other@h/db', DATABASE_URL_FILE: join(dir, 'missing') }).database!.connectionString(), 'postgres://other@h/db');
  });

  it('every refusal names the setting and never repeats the value, the path or the file text', () => {
    const missing = join(dir, 'no-such-file');
    const cases: Array<[Record<string, string>, RegExp]> = [
      [{ DATABASE_URL: `mysql://bsx:${PASSWORD}@h/db` }, /DATABASE_URL must be a postgres:\/\/ or postgresql:\/\/ URL/],
      [{ DATABASE_URL: `not a url ${PASSWORD}` }, /DATABASE_URL is not a URL/],
      [{ DATABASE_URL: `${URL_}?sslmode=disable` }, /must not carry query parameters or a fragment/],
      [{ DATABASE_URL_FILE: missing }, /DATABASE_URL_FILE cannot be read/],
      [{ DATABASE_URL_FILE: file('empty', '\n') }, /DATABASE_URL_FILE is empty/],
      [{ DATABASE_URL: URL_, PERSIST_DIR: join(dir, 'persist') }, /DATABASE_URL and PERSIST_DIR cannot be used together/],
      [{ DATABASE_URL: URL_, DB_SSL_CA_FILE: file('ca.txt', `not a cert ${PASSWORD}`) }, /DB_SSL_CA_FILE must hold PEM certificates/],
      [{ DATABASE_URL: URL_, DB_SSL: 'prefer' }, /DB_SSL/],
    ];
    for (const [env, want] of cases) {
      const issues = issuesOf(env);
      assert.ok(issues.some((i) => want.test(i)), `${JSON.stringify(Object.keys(env))}: ${issues.join(' | ')}`);
      const all = issues.join('\n');
      assert.ok(!all.includes(PASSWORD) && !all.includes(dir), all);
    }
  });

  it('refuses every query parameter and a fragment: each could undo a DB_* setting in the driver', () => {
    for (const q of ['?statement_timeout=0', '?options=-c%20statement_timeout%3D0', '?idle_in_transaction_session_timeout=0', '?query_timeout=0', '?host=/tmp', '?sslmode=disable', '?application_name=x', '?', '#frag']) {
      const issues = issuesOf({ DATABASE_URL: URL_ + q });
      assert.ok(issues.some((i) => /DATABASE_URL must not carry query parameters or a fragment/.test(i)), `${q}: ${issues.join(' | ')}`);
      assert.ok(!issues.join('\n').includes(PASSWORD));
    }
    assert.ok(testConfig({ DATABASE_URL: URL_ }).database, 'none: accepted');
  });

  it('TLS follows the host, not ENVIRONMENT: verify-full off this machine, off on loopback or a socket', () => {
    const prod = { ENVIRONMENT: 'production', HOST: '127.0.0.1' };
    for (const env of [{}, prod]) {
      assert.equal(testConfig({ ...env, DATABASE_URL: URL_ }).database!.ssl, 'verify-full', JSON.stringify(env));
      for (const local of ['postgres://bsx@localhost/db', 'postgres://bsx@127.0.0.1:5432/db', 'postgres://bsx@[::1]/db', 'postgres://bsx@%2Fvar%2Frun%2Fpostgresql/db']) {
        const d = testConfig({ ...env, DATABASE_URL: local }).database!;
        assert.deepEqual([d.ssl, d.local], ['off', true], local);
      }
    }
    assert.equal(testConfig({ DATABASE_URL: 'postgres://bsx@127.evil.example/db' }).database!.ssl, 'verify-full', 'a name that only looks like loopback is not');
    assert.ok(!startupNotices(testConfig({ ...prod, DATABASE_URL: URL_ })).some((n) => /DB_SSL/.test(n.msg)));
    assert.ok(!startupNotices(testConfig({ ...prod, DATABASE_URL: 'postgres://bsx@localhost/db', DB_SSL: 'off' })).some((n) => /DB_SSL/.test(n.msg)), 'loopback in plain text is not a warning');
  });

  it('production refuses DB_SSL=off or require to a database off this machine unless DB_ALLOW_INSECURE_TLS=true; anywhere it is PROTECTION OFF', () => {
    const prod = { ENVIRONMENT: 'production', HOST: '127.0.0.1' };
    for (const ssl of ['off', 'require']) {
      const issues = issuesOf({ ...prod, DATABASE_URL: URL_, DB_SSL: ssl });
      assert.ok(issues.some((i) => new RegExp(`DB_SSL=${ssl} is refused in production for a database off this machine`).test(i)), issues.join(' | '));
      assert.ok(!issues.join('\n').includes('db.internal.example'));
      const meant = testConfig({ ...prod, DATABASE_URL: URL_, DB_SSL: ssl, DB_ALLOW_INSECURE_TLS: 'true' });
      assert.ok(startupNotices(meant).some((n) => n.level === 'warn' && new RegExp(`^PROTECTION OFF: DB_SSL=${ssl}: the connection to a database off this machine`).test(n.msg)));
      const dev = testConfig({ DATABASE_URL: URL_, DB_SSL: ssl });
      assert.ok(startupNotices(dev).some((n) => n.level === 'warn' && /^PROTECTION OFF: DB_SSL=/.test(n.msg)), 'outside production too: no plain text to a remote host without a word');
    }
    // The override prints only when it lets weaker TLS through.
    for (const env of [{ DATABASE_URL: URL_ }, { DATABASE_URL: URL_, DB_SSL: 'verify-full' }, { DATABASE_URL: 'postgres://bsx@localhost/db', DB_SSL: 'off' }] as Array<Record<string, string>>) {
      const n = startupNotices(testConfig({ ...prod, ...env, DB_ALLOW_INSECURE_TLS: 'true' }));
      assert.ok(!n.some((x) => /DB_SSL|DB_ALLOW_INSECURE_TLS/.test(x.msg)), JSON.stringify(env));
    }
  });

  it('an idle connection that fails is logged with its SQLSTATE and nothing else', () => {
    const said: string[] = [];
    const log = idleErrorLogger((m) => said.push(m));
    const err = Object.assign(new Error(`connection to db.internal.example failed for bsx:${PASSWORD}`), { code: '57P01', detail: 'terminating connection due to administrator command' });
    log(err);
    log(new Error(`read ECONNRESET ${PASSWORD}`));
    assert.deepEqual(said, ['database: an idle connection failed (SQLSTATE 57P01)', 'database: an idle connection failed (SQLSTATE conn)']);
  });

  it('says at startup where the traces are kept, for how long and how many, and never the connection', () => {
    const n = startupNotices(testConfig({ DATABASE_URL: URL_ }));
    const line = n.find((x) => x.level === 'info' && /^Traces are kept in the database/.test(x.msg));
    assert.ok(line, JSON.stringify(n));
    assert.match(line.msg, /organization default.*for 365 days after their last upload, at most 2000 per person or key.*at most 10000 people; migrations: checked, applied by "bsx db migrate"/);
    assert.ok(!JSON.stringify(n).includes('db.internal.example') && !JSON.stringify(n).includes(PASSWORD));
    assert.ok(!n.some((x) => /does not use one yet/.test(x.msg)), 'the old warning is gone');
  });

  it('the pool gets the settings as given, with the server-side timeouts', () => {
    const ca = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n';
    const c = loadConfig({ AUTH_MODE: 'apikey', API_KEYS: 'k'.repeat(32), BLOB_DIR, DATABASE_URL: URL_, DB_POOL_MAX: '7', DB_CONNECT_TIMEOUT_MS: '2500', DB_STATEMENT_TIMEOUT_MS: '3000', DB_SSL: 'verify-full', DB_SSL_CA_FILE: file('ca.pem', ca) });
    const p = pgPoolConfig(c.database!);
    assert.equal(p.connectionString, URL_);
    assert.deepEqual([p.max, p.connectionTimeoutMillis, p.statement_timeout, p.query_timeout, p.idle_in_transaction_session_timeout], [7, 2500, 3000, 4000, 10000]);
    assert.deepEqual(p.ssl, { rejectUnauthorized: true, ca });
    // The migrations' own pool (bsx db migrate, DB_MIGRATE=auto): an hour a statement on the server, no client timer.
    const m = pgPoolConfig(c.database!, 'migrate');
    assert.deepEqual([m.max, m.statement_timeout, 'query_timeout' in m, m.idle_in_transaction_session_timeout, m.application_name], [1, 3_600_000, false, 10000, 'backscatter-api-migrate']);
    assert.deepEqual(m.ssl, p.ssl);
    assert.deepEqual(pgPoolConfig(testConfig({ DATABASE_URL: URL_ }).database!).ssl, { rejectUnauthorized: true });
    assert.equal(pgPoolConfig(testConfig({ DATABASE_URL: 'postgres://bsx@localhost/db' }).database!).ssl, false);
    assert.deepEqual(pgPoolConfig(testConfig({ DATABASE_URL: URL_, DB_SSL: 'require' }).database!).ssl, { rejectUnauthorized: false });
  });
});

describe('the trace store settings with a database (backbone step I7)', () => {
  it('defaults: organization default, migrations checked, 365 days, 2000 a person, 10000 people; the HTTP service keeps traces in the database', () => {
    const c = testConfig({ DATABASE_URL: URL_ });
    const d = c.database!;
    assert.deepEqual([d.orgSlug, d.migrate, d.blobDir, d.retentionDays, d.quotaPerPerson, d.peopleMax], ['default', 'check', BLOB_DIR, 365, 2000, 10000]);
    assert.equal(c.traceStore, 'database');
    assert.equal(c.traceTtlMs, 365 * 86_400_000, 'a trace is kept the retention');
    assert.equal(c.traceMaxPerKey, 2000, 'the list and the limits show the quota');
    assert.deepEqual(redactedConfig(c).store, { org: 'default', migrate: 'check', retentionDays: 365, quotaPerPerson: 2000, bytesPerPerson: 2 * 1024 ** 3, peopleMax: 10000, statsPerPerson: false, statsRawDays: 90, statsDailyDays: 730 });
    const set = testConfig({ DATABASE_URL: URL_, ORG_SLUG: 'gwi-east', DB_MIGRATE: 'auto', TRACE_RETENTION_DAYS: '30', TRACE_QUOTA_PER_PERSON: '5', PEOPLE_MAX: '3' }).database!;
    assert.deepEqual([set.orgSlug, set.migrate, set.retentionDays, set.quotaPerPerson, set.peopleMax], ['gwi-east', 'auto', 30, 5, 3]);
  });

  it('the usage statistics (backbone step I8): for the organization only, raw events 90 days and daily counts 730 days by default; said at startup', () => {
    const d = testConfig({ DATABASE_URL: URL_ }).database!;
    assert.deepEqual([d.statsPerPerson, d.statsRawDays, d.statsDailyDays], [false, 90, 730]);
    const set = testConfig({ DATABASE_URL: URL_, STATS_PER_PERSON: 'true', STATS_RAW_DAYS: '7', STATS_DAILY_DAYS: '365' }).database!;
    assert.deepEqual([set.statsPerPerson, set.statsRawDays, set.statsDailyDays], [true, 7, 365]);
    for (const [k, v] of [['STATS_RAW_DAYS', '0'], ['STATS_RAW_DAYS', '3651'], ['STATS_DAILY_DAYS', '0'], ['STATS_DAILY_DAYS', '1.5'], ['STATS_PER_PERSON', 'maybe']]) {
      assert.ok(issuesOf({ DATABASE_URL: URL_, [k]: v }).length > 0, `${k}=${v}`);
    }
    const line = (env: Record<string, string>) => startupNotices(testConfig({ DATABASE_URL: URL_, ...env })).find((x) => x.level === 'info' && /^Usage statistics are counted/.test(x.msg))?.msg;
    assert.equal(line({}), 'Usage statistics are counted for the organization only (STATS_PER_PERSON=false); raw events are kept 90 days (STATS_RAW_DAYS), daily counts 730 days (STATS_DAILY_DAYS)');
    assert.match(line({ STATS_PER_PERSON: 'true', STATS_RAW_DAYS: '1' }) ?? '', /^Usage statistics are counted per person or key \(STATS_PER_PERSON=true: tell the people who use the service\); raw events are kept 1 day /);
    assert.deepEqual(baseConfig({ STATS_PER_PERSON: 'true', STATS_RAW_DAYS: '7' }).ignoredStoreSettings, ['STATS_PER_PERSON', 'STATS_RAW_DAYS'], 'without a database they change nothing and are named');
  });

  it('TRACE_BYTES_PER_PERSON: 2 GiB by default, 0 for no byte limit, never below MAX_UPLOAD_MB, at most 1 TiB, an integer', () => {
    assert.equal(testConfig({ DATABASE_URL: URL_ }).database!.bytesPerPerson, 2 * 1024 ** 3);
    assert.equal(testConfig({ DATABASE_URL: URL_, TRACE_BYTES_PER_PERSON: '0' }).database!.bytesPerPerson, 0);
    assert.equal(testConfig({ DATABASE_URL: URL_, MAX_UPLOAD_MB: '1', TRACE_BYTES_PER_PERSON: String(1024 * 1024) }).database!.bytesPerPerson, 1024 * 1024);
    assert.ok(issuesOf({ DATABASE_URL: URL_, MAX_UPLOAD_MB: '20', TRACE_BYTES_PER_PERSON: String(20 * 1024 * 1024 - 1) }).some((i) => /TRACE_BYTES_PER_PERSON must be 0 \(no byte limit\) or at least MAX_UPLOAD_MB/.test(i)));
    assert.ok(issuesOf({ DATABASE_URL: URL_, TRACE_BYTES_PER_PERSON: String(1024 ** 4 + 1) }).some((i) => /TRACE_BYTES_PER_PERSON/.test(i)));
    assert.ok(issuesOf({ DATABASE_URL: URL_, TRACE_BYTES_PER_PERSON: '2GB' }).some((i) => /TRACE_BYTES_PER_PERSON/.test(i)));
    assert.ok(issuesOf({ DATABASE_URL: URL_, TRACE_BYTES_PER_PERSON: '-1' }).some((i) => /TRACE_BYTES_PER_PERSON/.test(i)));
  });

  it('BLOB_DIR is required for the service, not for the local entry points (bsx db migrate needs only the connection)', () => {
    assert.ok(issuesOf({ DATABASE_URL: URL_, BLOB_DIR: '' }).some((i) => /DATABASE_URL needs BLOB_DIR/.test(i)));
    const local = loadConfig({ DATABASE_URL: URL_, LOG_LEVEL: 'silent' }, { local: true });
    assert.ok(local.database);
    assert.equal(local.database.blobDir, null);
    assert.equal(local.traceStore, 'memory', 'the CLI and MCP over stdio keep their traces in memory');
    assert.equal(local.traceTtlMs, 60 * 60_000, 'with their own TTL');
  });

  it('refuses the memory store limits that would read as the database\'s, and an organization name the schema refuses', () => {
    assert.ok(issuesOf({ DATABASE_URL: URL_, TRACE_TTL_MIN: '60' }).some((i) => /TRACE_TTL_MIN does not apply with DATABASE_URL: traces are kept TRACE_RETENTION_DAYS/.test(i)));
    assert.ok(issuesOf({ DATABASE_URL: URL_, TRACE_MAX_PER_KEY: '10' }).some((i) => /TRACE_MAX_PER_KEY does not apply with DATABASE_URL.*nothing is dropped/.test(i)));
    for (const bad of ['Upper', '-lead', 'a'.repeat(41), 'sp ace']) {
      assert.ok(issuesOf({ DATABASE_URL: URL_, ORG_SLUG: bad }).some((i) => /ORG_SLUG must be/.test(i)), bad);
      // Like any other setting, a value it can never take is refused with or without a database.
      assert.ok(issuesOf({ ORG_SLUG: bad }).some((i) => /ORG_SLUG must be/.test(i)), `${bad}, no database`);
    }
    assert.ok(issuesOf({ TRACE_RETENTION_DAYS: '0' }).length > 0 && issuesOf({ DB_MIGRATE: 'yes' }).length > 0, 'the same without a database');
    assert.ok(issuesOf({ DATABASE_URL: URL_, TRACE_RETENTION_DAYS: '0' }).length > 0);
    assert.ok(issuesOf({ DATABASE_URL: URL_, DB_MIGRATE: 'always' }).length > 0);
  });

  it('without a database the new settings change nothing and are named in a warning; with one, TRACE_MAX is', () => {
    const c = baseConfig({ BLOB_DIR, TRACE_RETENTION_DAYS: '30', PEOPLE_MAX: '5' });
    assert.equal(c.database, null);
    assert.equal(c.traceStore, 'memory');
    assert.equal(c.traceTtlMs, 60 * 60_000);
    assert.deepEqual(c.ignoredStoreSettings, ['BLOB_DIR', 'TRACE_RETENTION_DAYS', 'PEOPLE_MAX']);
    const n = startupNotices(c);
    assert.ok(n.some((x) => x.level === 'warn' && /^TRACE_RETENTION_DAYS is ignored without DATABASE_URL/.test(x.msg)));
    assert.deepEqual(baseConfig().ignoredStoreSettings, [], 'nothing set, nothing said');
    const withDb = testConfig({ DATABASE_URL: URL_, TRACE_MAX: '50' });
    assert.deepEqual(withDb.ignoredStoreSettings, ['TRACE_MAX']);
    assert.ok(startupNotices(withDb).some((x) => x.level === 'warn' && /^TRACE_MAX is ignored with a database/.test(x.msg)));
  });
});
