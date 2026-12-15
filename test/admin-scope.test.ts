/**
 * The admin scope and the roles (the backbone plan, disagreement 3 and section C). `admin` is never in SCOPES, the list an
 * unscoped API key, the no-key modes and a signed-in member get by default, so no default credential holds it: only a key
 * with an explicit `:admin`, or a person named in AUTH_ADMINS or carrying the Entra app role AUTH_ADMIN_ROLE. Everything under
 * /v1/admin needs it. The admin routes read the database (the plan's step I8): without one an admin's request there is a
 * 409 database_required, and anyone else's a 403 (with a database: test/suites/http-stats.ts).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ALL_SCOPES, ConfigError, loadConfig, parseKeyEntry, SCOPES, verifyApiKey } from '../src/config.js';
import { buildApp, scopeFor } from '../src/http/app.js';
import { ADMIN_SCOPE, DEFAULT_ROLE_SETTINGS, roleOf, scopesForRole } from '../src/roles.js';
import { personIdentity } from '../src/principal.js';
import { Gate } from '../src/http/gate.js';
import { startupNotices } from '../src/http/startup.js';
import { albTok, cfTok, ENTRA_V1, ENTRA_V2, entraTok, fetchText, GATE_ENV, googleTok, iapTok } from './gate-tokens.js';
import { fakeDeps, testConfig } from './service-doubles.js';

const KEYS = { plain: 'plain-key-0123456789abcdef', scoped: 'scoped-key-0123456789abcdef', admin: 'admin-key-0123456789abcdef', adminOnly: 'adminonly-key-0123456789abcdef' };
const API_KEYS = `${KEYS.plain},${KEYS.scoped}:read+locate+ask,${KEYS.admin}:read+locate+ask+admin,${KEYS.adminOnly}:admin`;
const config = (env: Record<string, string>) => loadConfig({ LOG_LEVEL: 'silent', ...env });
const refused = (env: Record<string, string>, re: RegExp) => assert.throws(() => config(env), (e: unknown) => e instanceof ConfigError && re.test(e.message), re.source);
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

/** The scope every documented route needed before the admin scope (printed at 953368d from buildOpenApi and scopeFor). */
const ROUTE_SCOPES_AT_BASE = [
  'DELETE /mcp locate', 'DELETE /v1/traces/:id locate', 'DELETE /v1/traces/:id/events/:eventId locate', 'DELETE /v1/traces/:id/labels locate',
  'GET / read', 'GET /healthz read', 'GET /mcp locate', 'GET /openapi.json read', 'GET /v1/profiles read', 'GET /v1/status read', 'GET /v1/traces read',
  'GET /v1/traces/:id read', 'GET /v1/traces/:id/events.csv read', 'GET /v1/traces/:id/labeled.sor read', 'GET /v1/traces/:id/plot.png read',
  'GET /v1/traces/:id/quality read', 'GET /v1/traces/:id/report.pdf read', 'GET /v1/traces/:id/samples read', 'POST /mcp locate', 'POST /v1/ask ask',
  'POST /v1/cable read', 'POST /v1/cable/report.csv read', 'POST /v1/cable/report.pdf read', 'POST /v1/compare read', 'POST /v1/terms/accept read',
  'POST /v1/traces locate', 'POST /v1/traces/:id/events locate', 'POST /v1/traces/:id/grade read', 'POST /v1/traces/:id/labels locate',
  'POST /v1/traces/:id/measure read', 'POST /v1/traces/:id/review ask', 'PUT /v1/traces/:id/expected-length read',
];

describe('the admin scope is never a default', () => {
  it('SCOPES, the default list, does not hold admin; ALL_SCOPES does', () => {
    assert.equal(ADMIN_SCOPE, 'admin');
    assert.ok(!(SCOPES as readonly string[]).includes(ADMIN_SCOPE));
    assert.ok((ALL_SCOPES as readonly string[]).includes(ADMIN_SCOPE));
    assert.deepEqual([...SCOPES], ['read', 'locate', 'ask'], 'the default list is unchanged');
  });

  it('API keys: unscoped and scoped keys lack admin; only an explicit :admin gives it', () => {
    assert.deepEqual(parseKeyEntry('k'.repeat(20)).scopes, ['read', 'locate', 'ask']);
    assert.deepEqual(parseKeyEntry('k'.repeat(20) + ':read+locate').scopes, ['read', 'locate']);
    assert.deepEqual(parseKeyEntry('k'.repeat(20) + ':admin'), { key: 'k'.repeat(20), scopes: ['admin'] });
    assert.deepEqual(parseKeyEntry('k'.repeat(20) + ':read+admin').scopes, ['read', 'admin']);
    // a suffix that is not all scopes is still part of the key, as before
    assert.deepEqual(parseKeyEntry('k'.repeat(20) + ':read+boss'), { key: 'k'.repeat(20) + ':read+boss', scopes: ['read', 'locate', 'ask'] });
    const c = config({ AUTH_MODE: 'apikey', API_KEYS });
    const scopesOf = (k: string) => {
      const a = verifyApiKey(c, k);
      assert.ok(a.ok);
      return a.scopes;
    };
    assert.ok(!scopesOf(KEYS.plain).includes(ADMIN_SCOPE));
    assert.ok(!scopesOf(KEYS.scoped).includes(ADMIN_SCOPE));
    assert.ok(scopesOf(KEYS.admin).includes(ADMIN_SCOPE));
    assert.deepEqual(scopesOf(KEYS.adminOnly), ['admin']);
  });

  it('the no-key modes (local, lan, disabled) lack admin', () => {
    for (const env of [{ AUTH_MODE: 'local' }, { AUTH_MODE: 'lan', LAN_HOSTS: 'otdr.lan' }, { AUTH_MODE: 'disabled' }]) {
      const a = verifyApiKey(loadConfig({ LOG_LEVEL: 'silent', ...env }, { local: true }), undefined);
      assert.ok(a.ok, env.AUTH_MODE);
      assert.ok(!a.scopes.includes(ADMIN_SCOPE), env.AUTH_MODE);
    }
  });

  it('signed-in people: every gate preset gives members no admin, and neither AUTH_USER_SCOPES nor AUTH_DEFAULT_ROLE can make everyone one', () => {
    for (const [name, env] of Object.entries(GATE_ENV)) {
      const g = config(env).auth.gate!;
      assert.ok(!g.scopes.includes(ADMIN_SCOPE), name);
      assert.deepEqual(g.roles, DEFAULT_ROLE_SETTINGS, name);
    }
    refused({ ...GATE_ENV.cloudflare, AUTH_USER_SCOPES: 'read+admin' }, /AUTH_USER_SCOPES.*AUTH_ADMINS/);
    refused({ ...GATE_ENV.cloudflare, AUTH_USER_SCOPES: 'admin' }, /AUTH_USER_SCOPES/);
    refused({ ...GATE_ENV.cloudflare, AUTH_DEFAULT_ROLE: 'admin' }, /AUTH_DEFAULT_ROLE=admin is refused/);
    refused({ ...GATE_ENV.cloudflare, AUTH_DEFAULT_ROLE: 'owner' }, /AUTH_DEFAULT_ROLE must be member or viewer/);
  });

  it('a token claim alone never makes an admin: an Entra app role counts only when AUTH_ADMIN_ROLE names it', async () => {
    const tok = entraTok({ oid: 'oid-role', preferred_username: 'dave@example.net', roles: ['BackScatteR.Admin'] });
    const userWith = async (env: Record<string, string>) => {
      const r = await new Gate(config(env).auth.gate!, { fetchText }).verify(bearer(tok));
      assert.ok(r.ok);
      return r.user;
    };
    const plain = await userWith(GATE_ENV.oidc);
    assert.equal(roleOf(personIdentity(plain), config(GATE_ENV.oidc).auth.gate!.roles), 'member');
    const named = config({ ...GATE_ENV.oidc, AUTH_ADMIN_ROLE: 'BackScatteR.Admin' }).auth.gate!.roles;
    assert.equal(roleOf(personIdentity(await userWith(GATE_ENV.oidc)), named), 'admin');
    assert.equal(roleOf(personIdentity({ ...plain, roles: ['Reader'] }), named), 'member');
    // the same role claim from other gates is not read at all (GateUser.roles is empty there)
    for (const [env, header, t] of [
      [GATE_ENV.alb, 'x-amzn-oidc-data', albTok({}, { sub: 's', email: 'dave@example.net', roles: ['BackScatteR.Admin'] })],
      [GATE_ENV.cloudflare, 'cf-access-jwt-assertion', cfTok({ sub: 's', email: 'dave@example.net', roles: ['BackScatteR.Admin'] })],
      [GATE_ENV.iap, 'x-goog-iap-jwt-assertion', iapTok({ sub: 's', email: 'dave@example.net', hd: 'example.net', roles: ['BackScatteR.Admin'] })],
    ] as const) {
      const r = await new Gate(config(env).auth.gate!, { fetchText }).verify({ [header]: t });
      assert.ok(r.ok);
      assert.deepEqual(r.user.roles, []);
    }
  });

  it('AUTH_ADMINS names a person by issuer and subject, or a Google account by email with a verified domain; never an Entra email', async () => {
    const s = config({ ...GATE_ENV.oidc, AUTH_ADMINS: `${ENTRA_V1}|oid-admin,google:Boss@Example.net` }).auth.gate!.roles;
    assert.deepEqual(s.admins, [{ kind: 'person', issuer: ENTRA_V2, subject: 'oid-admin' }, { kind: 'google', email: 'boss@example.net' }], 'issuers are written as the gate writes them');
    const gate = new Gate(config(GATE_ENV.oidc).auth.gate!, { fetchText });
    const who = async (t: string) => {
      const r = await gate.verify(bearer(t));
      assert.ok(r.ok, r.ok ? '' : r.reason);
      return roleOf(personIdentity(r.user), s);
    };
    assert.equal(await who(entraTok({ oid: 'oid-admin', preferred_username: 'someone@example.net' })), 'admin');
    assert.equal(await who(entraTok({ oid: 'oid-other', preferred_username: 'boss@example.net' })), 'member', 'an Entra account with the admin email is not the admin');
    assert.equal(await who(googleTok({ sub: '42', email: 'boss@example.net', hd: 'example.net' })), 'admin');
    assert.equal(await who(googleTok({ sub: '43', email: 'other@example.net', hd: 'example.net' })), 'member');
    refused({ ...GATE_ENV.oidc, AUTH_ADMINS: 'boss@example.net' }, /AUTH_ADMINS entry "boss@example.net" must be/);
    refused({ ...GATE_ENV.oidc, AUTH_ADMINS: 'entra:boss@example.net' }, /An Entra email is never used/);
    refused({ ...GATE_ENV.oidc, AUTH_ADMINS: 'accounts.google.com|42' }, /AUTH_ADMINS entry/);
    refused({ ...GATE_ENV.oidc, AUTH_ADMINS: 'google:not-an-email' }, /AUTH_ADMINS entry/);
    refused({ ...GATE_ENV.cloudflare, AUTH_ADMIN_ROLE: 'BackScatteR.Admin' }, /AUTH_ADMIN_ROLE needs AUTH_PROXY=oidc with Entra ID/);
    refused({ ...GATE_ENV.oidc, AUTH_ADMIN_ROLE: 'has space' }, /AUTH_ADMIN_ROLE must be/);
  });

  it('google:<email> needs Google to vouch for the domain: a consumer account with the admin address stays a member', async () => {
    // An ALB signing in with Google, the admin's address allowed, and a consumer account (no hd) using that address.
    const env = { ...GATE_ENV.albGoogle, AUTH_ALLOWED_DOMAINS: '', AUTH_ALLOWED_EMAILS: 'boss@example.net', AUTH_ADMINS: 'google:boss@example.net' };
    const c = config(env);
    const who = async (payload: object) => {
      const r = await new Gate(c.auth.gate!, { fetchText }).verify({ 'x-amzn-oidc-data': albTok({ iss: 'https://accounts.google.com' }, payload) });
      assert.ok(r.ok, r.ok ? '' : r.reason);
      return roleOf(personIdentity(r.user), c.auth.gate!.roles);
    };
    assert.equal(await who({ sub: 'consumer-1', email: 'boss@example.net', email_verified: true }), 'member', 'no hd: Google does not vouch for a Workspace domain');
    assert.equal(await who({ sub: 'workspace-1', email: 'boss@example.net', email_verified: true, hd: 'example.net' }), 'admin', 'the same address in a verified Workspace domain');
  });

  it('IAP: google:<email> counts only for a Google account (subject accounts.google.com:...), not an Identity Platform user', async () => {
    const c = config({ ...GATE_ENV.iap, AUTH_ADMINS: 'google:boss@example.net' });
    const who = async (sub: string) => {
      const r = await new Gate(c.auth.gate!, { fetchText }).verify({ 'x-goog-iap-jwt-assertion': iapTok({ sub, email: 'boss@example.net', hd: 'example.net' }) });
      assert.ok(r.ok, r.ok ? '' : r.reason);
      return roleOf(personIdentity(r.user), c.auth.gate!.roles);
    };
    assert.equal(await who('accounts.google.com:1077'), 'admin');
    assert.equal(await who('securetoken.google.com/my-project:uid-1077'), 'member');
  });

  it('an Entra app role is compared exactly: another case is another role', async () => {
    const roles = config({ ...GATE_ENV.oidc, AUTH_ADMIN_ROLE: 'BackScatteR.Admin' }).auth.gate!.roles;
    const gate = new Gate(config(GATE_ENV.oidc).auth.gate!, { fetchText });
    const who = async (r: string[]) => {
      const v = await gate.verify(bearer(entraTok({ oid: 'oid-case', preferred_username: 'tech@example.net', roles: r })));
      assert.ok(v.ok);
      return roleOf(personIdentity(v.user), roles);
    };
    assert.equal(await who(['BackScatteR.Admin']), 'admin');
    for (const r of ['backscatter.admin', 'BACKSCATTER.ADMIN', 'BackScatteR.Admin ', 'BackScatteR.Admins']) assert.equal(await who([r]), 'member', JSON.stringify(r));
  });

  it('outside AUTH_MODE=proxy a role setting changes nothing: it starts, with a warning that names it as ignored', () => {
    for (const [env, name] of [
      [{ AUTH_MODE: 'apikey', API_KEYS, AUTH_ADMINS: `${ENTRA_V2}|oid-1` }, 'AUTH_ADMINS'],
      [{ AUTH_MODE: 'local', AUTH_ADMIN_ROLE: 'BackScatteR.Admin' }, 'AUTH_ADMIN_ROLE'],
      [{ AUTH_MODE: 'lan', LAN_HOSTS: 'otdr.lan', AUTH_DEFAULT_ROLE: 'member' }, 'AUTH_DEFAULT_ROLE'],
    ] as const) {
      const c = config(env);
      assert.deepEqual(c.auth.ignoredRoleSettings, [name]);
      assert.equal(c.auth.gate, null);
      const warn = startupNotices(c).filter((n) => n.level === 'warn' && n.msg.startsWith(`${name} is ignored with AUTH_MODE=${env.AUTH_MODE}`));
      assert.equal(warn.length, 1, name);
    }
    assert.deepEqual(config(GATE_ENV.oidc).auth.ignoredRoleSettings, [], 'behind a gate they are read');
  });

  it('inside AUTH_MODE=proxy an admin entry that can never match is refused at startup, by name', () => {
    // an entry for another Entra tenant, or an issuer this gate never signs anyone in with
    refused({ ...GATE_ENV.oidc, AUTH_ADMINS: 'https://login.microsoftonline.com/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee/v2.0|oid-1' }, /another Entra tenant \(aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee\)/);
    refused({ ...GATE_ENV.alb, AUTH_ADMINS: 'https://login.microsoftonline.com/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee/v2.0|sub-1' }, /another Entra tenant/);
    refused({ ...GATE_ENV.cloudflare, AUTH_ADMINS: `${ENTRA_V2}|oid-1` }, /an issuer this gate never signs anyone in with.*gwi-test\.cloudflareaccess\.com/);
    refused({ ...GATE_ENV.iap, AUTH_ADMINS: 'https://accounts.google.com|42' }, /never signs anyone in with/);
    // a google: entry where no Google sign-in happens
    refused({ ...GATE_ENV.cloudflare, AUTH_ADMINS: 'google:boss@example.net' }, /"google:boss@example.net" can never take effect/);
    refused({ ...GATE_ENV.alb, AUTH_ADMINS: 'google:boss@example.net' }, /signs nobody in with Google/);
    refused({ AUTH_MODE: 'proxy', AUTH_PROXY: 'oidc', AUTH_ENTRA_TENANT_ID: GATE_ENV.oidc.AUTH_ENTRA_TENANT_ID, AUTH_ENTRA_CLIENT_ID: GATE_ENV.oidc.AUTH_ENTRA_CLIENT_ID, AUTH_ADMINS: 'google:boss@example.net' }, /signs nobody in with Google/);
    // accepted: what the gate can sign in with, and anything behind an ALB that pins no issuer (outside production)
    assert.equal(config({ ...GATE_ENV.cloudflare, AUTH_ADMINS: 'https://gwi-test.cloudflareaccess.com|cf-sub' }).auth.gate!.roles.admins.length, 1);
    assert.equal(config({ ...GATE_ENV.iap, AUTH_ADMINS: 'google:boss@example.net,https://cloud.google.com/iap|accounts.google.com:1' }).auth.gate!.roles.admins.length, 2);
    assert.equal(config({ ...GATE_ENV.albAny, AUTH_ADMINS: 'google:boss@example.net,https://idp.example.org|okta-7' }).auth.gate!.roles.admins.length, 2);
    assert.equal(config({ ...GATE_ENV.albGoogle, AUTH_ADMINS: 'google:boss@example.net' }).auth.gate!.roles.admins.length, 1);
    // a Cloudflare team name in any case names the same team, written as the gate writes it
    assert.deepEqual(config({ ...GATE_ENV.cloudflare, AUTH_ADMINS: 'https://GWI-Test.CloudflareAccess.com|cf-sub' }).auth.gate!.roles.admins, [{ kind: 'person', issuer: 'https://gwi-test.cloudflareaccess.com', subject: 'cf-sub' }]);
  });

  it('roles give scopes from the member scopes: viewer read only, admin member plus admin, never twice', () => {
    const member = ['read', 'locate', 'ask'] as const;
    assert.deepEqual(scopesForRole('viewer', member), ['read']);
    assert.deepEqual(scopesForRole('member', member), ['read', 'locate', 'ask']);
    assert.deepEqual(scopesForRole('admin', member), ['read', 'locate', 'ask', 'admin']);
    assert.deepEqual(scopesForRole('viewer', ['locate']), [], 'a viewer never gets more than a member');
    assert.deepEqual(scopesForRole('member', ['read', 'admin']), ['read'], 'admin never rides along in the member scopes');
    assert.deepEqual(scopesForRole('admin', ['read', 'admin']), ['read', 'admin']);
  });
});

describe('scopeFor: everything under /v1/admin needs admin; every other route keeps its scope', () => {
  it('the routes that existed before the admin scope need what they needed', () => {
    for (const row of ROUTE_SCOPES_AT_BASE) {
      const [method, path, scope] = row.split(' ');
      assert.equal(scopeFor(method, path), scope, row);
    }
  });
  it('/v1/admin and below, any method, before the read default', () => {
    for (const m of ['GET', 'POST', 'PATCH', 'DELETE', 'PUT']) {
      for (const p of ['/v1/admin', '/v1/admin/stats/usage', '/v1/admin/people/:id', '/v1/admin/people/:id/erase']) assert.equal(scopeFor(m, p), 'admin', `${m} ${p}`);
    }
    for (const p of ['/v1/administrator', '/v1/adminx', '/admin', '/v1/traces/admin']) assert.notEqual(scopeFor('GET', p), 'admin', p);
  });
});

describe('over HTTP: only an explicit admin gets past /v1/admin (here without a database: 409 database_required)', () => {
  const at = async (app: Awaited<ReturnType<typeof buildApp>>, headers: Record<string, string>) => {
    const admin = await app.inject({ method: 'GET', url: '/v1/admin/stats/usage', headers });
    const status = await app.inject({ method: 'GET', url: '/v1/status', headers });
    return { admin: admin.statusCode, code: admin.json().error?.code, scopes: status.json().auth?.scopes as string[] };
  };

  it('API keys and the no-key mode', async () => {
    const app = await buildApp({ config: testConfig({ API_KEYS }), deps: fakeDeps(), logger: false });
    try {
      for (const k of [KEYS.plain, KEYS.scoped]) {
        const r = await at(app, bearer(k));
        assert.deepEqual([r.admin, r.code], [403, 'forbidden']);
        assert.ok(!r.scopes.includes('admin'));
      }
      const r = await at(app, bearer(KEYS.admin));
      assert.deepEqual([r.admin, r.code], [409, 'database_required'], 'past the scope check; the statistics need a database');
      const outcomes = await app.inject({ method: 'GET', url: '/v1/admin/stats/outcomes', headers: bearer(KEYS.adminOnly) });
      assert.deepEqual([outcomes.statusCode, outcomes.json().error.code], [409, 'database_required'], 'an admin-only key too');
      // The people routes (backbone step I9) need the database too: without one there is no list of people.
      for (const [method, url, payload] of [['GET', '/v1/admin/people', undefined], ['PATCH', '/v1/admin/people/00000000-0000-4000-8000-000000000000', { status: 'disabled' }], ['POST', '/v1/admin/people/00000000-0000-4000-8000-000000000000/erase', undefined]] as const) {
        const p = await app.inject({ method, url, headers: bearer(KEYS.admin), ...(payload ? { payload } : {}) });
        assert.deepEqual([p.statusCode, p.json().error.code], [409, 'database_required'], `${method} ${url}`);
        const plain = await app.inject({ method, url, headers: bearer(KEYS.scoped), ...(payload ? { payload } : {}) });
        assert.deepEqual([plain.statusCode, plain.json().error.code], [403, 'forbidden'], `${method} ${url} without admin`);
      }
      const nothing = await app.inject({ method: 'GET', url: '/v1/admin/nothing-here', headers: bearer(KEYS.admin) });
      assert.deepEqual([nothing.statusCode, nothing.json().error.code], [404, 'not_found'], 'an admin path that is no route');
      assert.ok(r.scopes.includes('admin'));
      const none = await app.inject({ method: 'GET', url: '/v1/admin/stats/usage' });
      assert.equal(none.statusCode, 401, 'no credential, no admin path');
    } finally {
      await app.close();
    }
    const local = await buildApp({ config: loadConfig({ AUTH_MODE: 'local', LOG_LEVEL: 'silent' }, { local: true }), deps: fakeDeps(), logger: false });
    try {
      const r = await local.inject({ method: 'GET', url: '/v1/admin/stats/usage', headers: { host: '127.0.0.1' }, remoteAddress: '127.0.0.1' });
      assert.deepEqual([r.statusCode, r.json().error.code], [403, 'forbidden']);
    } finally {
      await local.close();
    }
  });

  it('signed-in people: a member is refused, a viewer reads only, a named admin gets past', async () => {
    const env = { ...GATE_ENV.oidc, AUTH_ADMINS: `${ENTRA_V2}|oid-admin` };
    const app = await buildApp({ config: testConfig(env), deps: fakeDeps(), logger: false, gateFetch: fetchText });
    try {
      const member = await at(app, bearer(entraTok({ oid: 'oid-member', preferred_username: 'tech@example.net', roles: ['BackScatteR.Admin'] })));
      assert.deepEqual([member.admin, member.code], [403, 'forbidden']);
      assert.deepEqual(member.scopes, ['read', 'locate', 'ask']);
      const admin = await at(app, bearer(entraTok({ oid: 'oid-admin', preferred_username: 'tech2@example.net' })));
      assert.deepEqual([admin.admin, admin.code], [409, 'database_required']);
      assert.deepEqual(admin.scopes, ['read', 'locate', 'ask', 'admin']);
      const forged = await at(app, { ...bearer(entraTok({ oid: 'oid-member', preferred_username: 'tech@example.net' })), 'x-forwarded-user': 'oid-admin', 'x-ms-client-principal-id': 'oid-admin' });
      assert.equal(forged.admin, 403, 'unsigned headers cannot name the admin');
    } finally {
      await app.close();
    }
    const viewers = await buildApp({ config: testConfig({ ...GATE_ENV.oidc, AUTH_DEFAULT_ROLE: 'viewer' }), deps: fakeDeps(), logger: false, gateFetch: fetchText });
    try {
      const h = bearer(entraTok({ oid: 'oid-viewer', preferred_username: 'tech@example.net' }));
      assert.deepEqual((await at(viewers, h)).scopes, ['read']);
      const up = await viewers.inject({ method: 'POST', url: '/v1/traces', headers: { ...h, 'content-type': 'application/octet-stream' }, payload: Buffer.from('x') });
      assert.deepEqual([up.statusCode, up.json().error.code], [403, 'forbidden'], 'a viewer cannot upload');
    } finally {
      await viewers.close();
    }
  });
});
