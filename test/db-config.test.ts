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
import { pgPoolConfig } from '../src/db/db.js';
import { startupNotices } from '../src/http/startup.js';
import { testConfig } from './service-doubles.js';

const PASSWORD = 'pw-9f3c1e77aa0b';
const URL_ = `postgres://bsx:${PASSWORD}@db.internal.example:5432/backscatter`;
const dir = mkdtempSync(join(tmpdir(), 'bsx-dbcfg-'));
after(() => rmSync(dir, { recursive: true, force: true }));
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
      [{ DATABASE_URL: `${URL_}?sslmode=disable` }, /must not carry ssl settings/],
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

  it('TLS: verify-full by default in production, off in development; anything weaker in production is named at startup', () => {
    const prod = { ENVIRONMENT: 'production', HOST: '127.0.0.1' };
    assert.equal(testConfig({ DATABASE_URL: URL_ }).database!.ssl, 'off');
    assert.equal(testConfig({ ...prod, DATABASE_URL: URL_ }).database!.ssl, 'verify-full');
    const loose = testConfig({ ...prod, DATABASE_URL: URL_, DB_SSL: 'require' });
    assert.ok(startupNotices(loose).some((n) => n.level === 'warn' && /^PROTECTION OFF: DB_SSL=require/.test(n.msg)));
    assert.ok(!startupNotices(testConfig({ ...prod, DATABASE_URL: URL_ })).some((n) => /DB_SSL/.test(n.msg)));
  });

  it('says at startup that this build does not use the database yet', () => {
    const n = startupNotices(testConfig({ DATABASE_URL: URL_ }));
    assert.ok(n.some((x) => x.level === 'warn' && /A database is configured, but this build does not use one yet/.test(x.msg)));
  });

  it('the pool gets the settings as given, with the server-side timeouts', () => {
    const ca = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n';
    const c = loadConfig({ AUTH_MODE: 'apikey', API_KEYS: 'k'.repeat(32), DATABASE_URL: URL_, DB_POOL_MAX: '7', DB_CONNECT_TIMEOUT_MS: '2500', DB_STATEMENT_TIMEOUT_MS: '3000', DB_SSL: 'verify-full', DB_SSL_CA_FILE: file('ca.pem', ca) });
    const p = pgPoolConfig(c.database!);
    assert.equal(p.connectionString, URL_);
    assert.deepEqual([p.max, p.connectionTimeoutMillis, p.statement_timeout, p.query_timeout, p.idle_in_transaction_session_timeout], [7, 2500, 3000, 4000, 10000]);
    assert.deepEqual(p.ssl, { rejectUnauthorized: true, ca });
    assert.equal(pgPoolConfig(testConfig({ DATABASE_URL: URL_ }).database!).ssl, false);
    assert.deepEqual(pgPoolConfig(testConfig({ DATABASE_URL: URL_, DB_SSL: 'require' }).database!).ssl, { rejectUnauthorized: false });
  });
});
