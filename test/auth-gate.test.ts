// Sign-in through a gate (AUTH_MODE=proxy) and the no-key localhost mode (AUTH_MODE=local).
// Tokens are minted here with generated keys in each gate's documented format; the gate's key URLs are the
// real vendor URLs, answered by an in-memory fetch (and once by a real HTTP server via AUTH_KEYS_URL).
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { ConfigError, loadConfig } from '../src/config.js';
import { buildApp } from '../src/http/app.js';
import { FIRST_FETCH_RETRY_MS, Gate, looksLikeJwt } from '../src/http/gate.js';
import { crossSiteWrite, peerIsLocal } from '../src/http/security.js';
import { fakeDeps, fakeSor, KEY, testConfig } from './service-doubles.js';

const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const ec2 = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const rsa2 = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = (k: KeyObject, kid: string, alg: string) => ({ ...(k.export({ format: 'jwk' }) as object), kid, alg, use: 'sig' });

const TENANT = '11111111-2222-4333-8444-555555555555';
const APP_ID = '99999999-8888-4777-8666-555555555555';
const GCLIENT = '123456789012-abcdefghijklmnop.apps.googleusercontent.com';
const ARN = 'arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/backscatter/0123456789abcdef';
const ALB_KID = '12345678-1234-1234-1234-123456789012';
const CF_AUD = 'a'.repeat(64);
const IAP_AUD = '/projects/123456/global/backendServices/987654';

const now = () => Math.floor(Date.now() / 1000);
const enc = (x: object | Buffer, pad = false) => {
  const t = (Buffer.isBuffer(x) ? x : Buffer.from(JSON.stringify(x))).toString('base64url');
  return pad ? t + '='.repeat((4 - (t.length % 4)) % 4) : t;
};
function mint(alg: 'ES256' | 'RS256' | 'HS256' | 'none', key: KeyObject | null, header: object, payload: object, pad = false): string {
  const h = enc({ alg, ...header }, pad);
  const p = enc(payload, pad);
  const data = Buffer.from(`${h}.${p}`);
  const sig = alg === 'ES256' ? sign('sha256', data, { key: key!, dsaEncoding: 'ieee-p1363' }) : alg === 'RS256' ? sign('sha256', data, key!) : Buffer.alloc(0);
  return `${h}.${p}.${enc(sig, pad)}`;
}

/** The vendor key endpoints, in memory. Counts fetches per URL. */
function keyServer() {
  const docs = new Map<string, string>([
    [`https://public-keys.auth.elb.us-east-1.amazonaws.com/${ALB_KID}`, ec.publicKey.export({ type: 'spki', format: 'pem' }) as string],
    ['https://gwi-test.cloudflareaccess.com/cdn-cgi/access/certs', JSON.stringify({ keys: [jwk(rsa.publicKey, 'cf1', 'RS256')], public_cert: { kid: 'cf1', cert: 'x' } })],
    ['https://www.gstatic.com/iap/verify/public_key-jwk', JSON.stringify({ keys: [jwk(ec.publicKey, 'iap1', 'ES256')] })],
    [`https://login.microsoftonline.com/${TENANT}/discovery/v2.0/keys`, JSON.stringify({ keys: [jwk(rsa.publicKey, 'entra1', 'RS256')] })],
    [`https://login.microsoftonline.com/${TENANT}/discovery/keys`, JSON.stringify({ keys: [jwk(rsa2.publicKey, 'entraV1', 'RS256')] })],
    ['https://www.googleapis.com/oauth2/v3/certs', JSON.stringify({ keys: [jwk(rsa.publicKey, 'g1', 'RS256')] })],
  ]);
  const hits = new Map<string, number>();
  let down = false;
  return {
    hits,
    setDown: (v: boolean) => (down = v),
    fetch: async (url: string) => {
      hits.set(url, (hits.get(url) ?? 0) + 1);
      if (down) throw new Error('connect ECONNREFUSED');
      const d = docs.get(url);
      if (d === undefined) throw new Error('HTTP 404');
      return d;
    },
  };
}

const PRESETS = {
  alb: { AUTH_MODE: 'proxy', AUTH_PROXY: 'alb', AUTH_ALB_ARN: ARN, AUTH_ALB_ISSUER: `https://login.microsoftonline.com/${TENANT}/v2.0` },
  cloudflare: { AUTH_MODE: 'proxy', AUTH_PROXY: 'cloudflare', AUTH_CF_TEAM: 'gwi-test', AUTH_CF_AUD: CF_AUD },
  iap: { AUTH_MODE: 'proxy', AUTH_PROXY: 'iap', AUTH_IAP_AUDIENCE: IAP_AUD, AUTH_ALLOWED_DOMAINS: 'example.net' },
  oidc: { AUTH_MODE: 'proxy', AUTH_PROXY: 'oidc', AUTH_ENTRA_TENANT_ID: TENANT, AUTH_ENTRA_CLIENT_ID: APP_ID, AUTH_GOOGLE_CLIENT_ID: GCLIENT, AUTH_ALLOWED_DOMAINS: 'example.net' },
} as const;

async function gated(preset: keyof typeof PRESETS, extra: Record<string, string> = {}, ks = keyServer()) {
  const config = testConfig({ ...PRESETS[preset], ...extra });
  const app = await buildApp({ config, deps: fakeDeps(), logger: false, gateFetch: ks.fetch });
  return { app, ks };
}

const alb = (payload: object = {}, header: object = {}, key = ec.privateKey) =>
  mint('ES256', key, { typ: 'JWT', kid: ALB_KID, signer: ARN, iss: `https://login.microsoftonline.com/${TENANT}/v2.0`, client: 'c', exp: now() + 120, ...header }, { sub: 'alb-sub-1', email: 'Dave@Example.net', name: 'Dave', exp: now() + 120, ...payload }, true);
const cf = (payload: object = {}, kid = 'cf1', key = rsa.privateKey) =>
  mint('RS256', key, { kid }, { iss: 'https://gwi-test.cloudflareaccess.com', aud: [CF_AUD], sub: 'cf-sub', email: 'tech@example.net', iat: now(), exp: now() + 600, ...payload });
const iap = (payload: object = {}) =>
  mint('ES256', ec.privateKey, { kid: 'iap1' }, { iss: 'https://cloud.google.com/iap', aud: IAP_AUD, sub: 'accounts.google.com:1', email: 'tech@example.net', hd: 'example.net', iat: now(), exp: now() + 300, ...payload });
const entra = (payload: object = {}, kid = 'entra1', key = rsa.privateKey) =>
  mint('RS256', key, { kid, typ: 'JWT' }, { iss: `https://login.microsoftonline.com/${TENANT}/v2.0`, aud: APP_ID, tid: TENANT, oid: 'oid-1', sub: 'pairwise', preferred_username: 'dave@example.net', name: 'Dave', iat: now(), nbf: now(), exp: now() + 3600, ...payload });
const google = (payload: object = {}) =>
  mint('RS256', rsa.privateKey, { kid: 'g1' }, { iss: 'https://accounts.google.com', aud: GCLIENT, sub: '10769150350006150715113082367', email: 'dave@example.net', email_verified: true, hd: 'example.net', iat: now(), exp: now() + 3600, ...payload });

const status = (app: Awaited<ReturnType<typeof gated>>['app'], headers: Record<string, string>) => app.inject({ method: 'GET', url: '/v1/status', headers });

function throwsConfig(env: Record<string, string>, re: RegExp) {
  assert.throws(() => loadConfig({ LOG_LEVEL: 'silent', ...env }), (e: unknown) => e instanceof ConfigError && re.test(e.message), re.source);
}

describe('sign-in gate (AUTH_MODE=proxy)', () => {
  it('config: each gate needs its settings; unsafe choices are refused', () => {
    throwsConfig({ AUTH_MODE: 'proxy' }, /needs AUTH_PROXY/);
    throwsConfig({ AUTH_MODE: 'proxy', AUTH_PROXY: 'alb' }, /AUTH_ALB_ARN/);
    throwsConfig({ AUTH_MODE: 'proxy', AUTH_PROXY: 'alb', AUTH_ALB_ARN: 'arn:aws:elasticloadbalancing:us-east-1:1:loadbalancer/app/x/y' }, /AUTH_ALB_ARN/);
    throwsConfig({ AUTH_MODE: 'proxy', AUTH_PROXY: 'cloudflare', AUTH_CF_TEAM: 'gwi-test' }, /AUTH_CF_AUD/);
    throwsConfig({ AUTH_MODE: 'proxy', AUTH_PROXY: 'iap', AUTH_IAP_AUDIENCE: 'my-app' }, /AUTH_IAP_AUDIENCE/);
    throwsConfig({ AUTH_MODE: 'proxy', AUTH_PROXY: 'oidc' }, /AUTH_ENTRA_TENANT_ID/);
    throwsConfig({ AUTH_MODE: 'proxy', AUTH_PROXY: 'oidc', AUTH_ENTRA_TENANT_ID: 'common', AUTH_ENTRA_CLIENT_ID: APP_ID }, /"common".*refused/);
    throwsConfig({ AUTH_MODE: 'proxy', AUTH_PROXY: 'oidc', AUTH_GOOGLE_CLIENT_ID: GCLIENT }, /needs AUTH_ALLOWED_DOMAINS/);
    throwsConfig({ ...PRESETS.cloudflare, AUTH_PROXY_HEADER: 'x-forwarded-email' }, /not a signed token header/);
    throwsConfig({ ...PRESETS.cloudflare, AUTH_KEYS_URL: 'http://127.0.0.1:9/certs' }, /needs AUTH_ALLOW_TEST_ENDPOINTS/);
    throwsConfig({ ...PRESETS.cloudflare, ENVIRONMENT: 'production', AUTH_ALLOW_TEST_ENDPOINTS: 'true', AUTH_KEYS_URL: 'http://127.0.0.1:9/certs' }, /refused in production/);
    throwsConfig({ ...PRESETS.cloudflare, AUTH_USER_SCOPES: 'read+admin' }, /AUTH_USER_SCOPES/);
    throwsConfig({ ...PRESETS.cloudflare, API_KEYS: 'short' }, /shorter than 16/);
    // Fine without API keys, and in production
    const c = loadConfig({ ...PRESETS.oidc, ENVIRONMENT: 'production', LOG_LEVEL: 'silent' });
    assert.equal(c.auth.mode, 'proxy');
    assert.deepEqual(c.auth.gate?.headers, ['authorization']);
    assert.equal(c.auth.keyHashes.length, 0);
  });

  it('ALB: accepts the padded ES256 token signed for this ARN; refuses another ALB, another IdP, tampering, HMAC and expiry', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bsx-gate-'));
    const { app, ks } = await gated('alb', { AUDIT_LOG: join(dir, 'audit.log') });
    try {
      const ok = await status(app, { 'x-amzn-oidc-data': alb() });
      assert.equal(ok.statusCode, 200, ok.body);
      assert.equal(ok.json().auth.via, 'gate');
      assert.equal(ok.json().auth.user, 'dave@example.net');
      assert.equal(ok.json().auth.gate, 'alb');
      assert.equal(ks.hits.get(`https://public-keys.auth.elb.us-east-1.amazonaws.com/${ALB_KID}`), 1);
      const again = await status(app, { 'x-amzn-oidc-data': alb() });
      assert.equal(again.statusCode, 200);
      assert.equal(ks.hits.get(`https://public-keys.auth.elb.us-east-1.amazonaws.com/${ALB_KID}`), 1, 'key cached');

      const bad: Array<[string, string]> = [
        ['another load balancer', alb({}, { signer: ARN.replace('0123456789abcdef', 'fedcba9876543210') })],
        ['another identity provider', alb({}, { iss: 'https://accounts.google.com' })],
        ['expired', alb({ exp: now() - 600 }, { exp: now() - 600 })],
        ['signed with another key', alb({}, {}, ec2.privateKey)],
        ['HMAC', mint('HS256', null, { kid: ALB_KID, signer: ARN }, { sub: 'x', exp: now() + 60 }, true)],
        ['alg none', mint('none', null, { kid: ALB_KID, signer: ARN }, { sub: 'x', exp: now() + 60 }, true)],
      ];
      const t = alb();
      const [h, p, s] = t.split('.');
      const forged = Buffer.from(p.replace(/=+$/, ''), 'base64url').toString().replace('alb-sub-1', 'alb-sub-2');
      bad.push(['tampered payload', `${h}.${enc(JSON.parse(forged), true)}.${s}`]);
      for (const [why, tok] of bad) {
        const r = await status(app, { 'x-amzn-oidc-data': tok });
        assert.equal(r.statusCode, 401, why);
        assert.equal(r.json().error.code, 'signin_required', why);
      }

      // The audit record names the account (and never the token)
      const up = await app.inject({ method: 'POST', url: '/v1/traces', headers: { 'x-amzn-oidc-data': t, 'content-type': 'application/octet-stream', 'sec-fetch-site': 'same-origin' }, payload: Buffer.from(fakeSor()) });
      assert.equal(up.statusCode, 201, up.body);
      await app.close();
      const lines = readFileSync(join(dir, 'audit.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      // The seven refused sign-ins are one bounded record plus a summary (same address, same reason); the upload follows, with the address.
      const refused = lines.filter((l) => l.action === 'refused' && l.status !== 'summary');
      assert.equal(refused.length, 1, 'one refusal record per address and reason');
      const summary = lines.find((l) => l.status === 'summary');
      assert.equal(summary.suppressed, 6, 'the other six are counted in one summary, written when the log closes');
      assert.deepEqual(summary.left_out, [{ ip: '127.0.0.1', status: 'signin_required', count: 6 }]);
      assert.equal(refused[0].http_status, 401);
      assert.equal(refused[0].status, 'signin_required');
      assert.equal(refused[0].ip, '127.0.0.1');
      assert.equal(refused[0].route, 'GET /v1/status');
      const upload = lines.find((l) => l.action === 'upload');
      assert.equal(upload.user, 'dave@example.net');
      assert.equal(upload.ip, '127.0.0.1');
      assert.equal(upload.suppressed, undefined);
      assert.ok(!readFileSync(join(dir, 'audit.log'), 'utf8').includes(t.slice(0, 40)));
    } finally {
      await app.close();
    }
  });

  it('ALB with Entra and Google on two hostnames: both issuers pinned; Google needs email_verified and an allowed hd', async () => {
    throwsConfig({ ...PRESETS.alb, AUTH_ALB_ISSUER: 'https://accounts.google.com' }, /includes Google: set AUTH_ALLOWED_DOMAINS/);
    throwsConfig({ ...PRESETS.alb, AUTH_ALB_ISSUER: 'https://login.microsoftonline.com/common/v2.0' }, /"common".*refused/);
    const { app } = await gated('alb', { AUTH_ALB_ISSUER: `https://login.microsoftonline.com/${TENANT}/v2.0,https://accounts.google.com`, AUTH_ALLOWED_DOMAINS: 'example.net' });
    try {
      const g = (payload: object) => alb({ email: 'tech@example.net', email_verified: true, hd: 'example.net', ...payload }, { iss: 'https://accounts.google.com' });
      assert.equal((await status(app, { 'x-amzn-oidc-data': alb() })).statusCode, 200, 'Entra');
      assert.equal((await status(app, { 'x-amzn-oidc-data': g({}) })).statusCode, 200, 'Google Workspace');
      assert.equal((await status(app, { 'x-amzn-oidc-data': g({ email_verified: false }) })).statusCode, 401);
      assert.equal((await status(app, { 'x-amzn-oidc-data': g({ hd: undefined }) })).statusCode, 403, 'consumer Google account with a company-looking email');
      assert.equal((await status(app, { 'x-amzn-oidc-data': alb({}, { iss: 'https://login.microsoftonline.com/00000000-0000-4000-8000-000000000000/v2.0' }) })).statusCode, 401, 'another tenant');
    } finally {
      await app.close();
    }
  });

  it('Cloudflare Access: team and AUD tag enforced; an unknown kid refetches the certs at most every 30 s', async () => {
    const { app, ks } = await gated('cloudflare');
    try {
      assert.equal((await status(app, { 'cf-access-jwt-assertion': cf() })).statusCode, 200);
      assert.equal((await status(app, { 'cf-access-jwt-assertion': cf({ aud: ['b'.repeat(64)] }) })).statusCode, 401);
      assert.equal((await status(app, { 'cf-access-jwt-assertion': cf({ iss: 'https://other.cloudflareaccess.com' }) })).statusCode, 401);
      const url = 'https://gwi-test.cloudflareaccess.com/cdn-cgi/access/certs';
      const before = ks.hits.get(url);
      for (let i = 0; i < 5; i++) {
        const r = await status(app, { 'cf-access-jwt-assertion': cf({}, 'rotated', rsa2.privateKey) });
        assert.equal(r.statusCode, 401);
        assert.match(r.json().error.message, /unknown key/);
      }
      assert.ok((ks.hits.get(url) ?? 0) - (before ?? 0) <= 1, 'no refetch storm on unknown kids');
    } finally {
      await app.close();
    }
  });

  it('Google IAP: iss, aud, iat and the 10 minute lifetime; hd must be an allowed domain', async () => {
    const { app } = await gated('iap');
    try {
      const ok = await status(app, { 'x-goog-iap-jwt-assertion': iap() });
      assert.equal(ok.statusCode, 200, ok.body);
      assert.equal(ok.json().auth.user, 'tech@example.net');
      assert.equal((await status(app, { 'x-goog-iap-jwt-assertion': iap({ aud: '/projects/1/apps/other' }) })).statusCode, 401);
      assert.equal((await status(app, { 'x-goog-iap-jwt-assertion': iap({ iat: undefined }) })).statusCode, 401);
      assert.equal((await status(app, { 'x-goog-iap-jwt-assertion': iap({ exp: now() + 3600 }) })).statusCode, 401);
      const other = await status(app, { 'x-goog-iap-jwt-assertion': iap({ hd: 'gmail-lookalike.com', email: 'x@example.net' }) });
      assert.equal(other.statusCode, 403);
      assert.equal(other.json().error.code, 'account_not_allowed');
    } finally {
      await app.close();
    }
  });

  it('Entra ID token (oauth2-proxy / App Service): tenant, app and oid; v1 issuer uses the v1 keys', async () => {
    const { app, ks } = await gated('oidc');
    try {
      const ok = await status(app, { authorization: `Bearer ${entra()}` });
      assert.equal(ok.statusCode, 200, ok.body);
      assert.equal(ok.json().auth.user, 'dave@example.net');
      const v1 = entra({ iss: `https://sts.windows.net/${TENANT}/` }, 'entraV1', rsa2.privateKey);
      assert.equal((await status(app, { authorization: `Bearer ${v1}` })).statusCode, 200);
      assert.equal(ks.hits.get(`https://login.microsoftonline.com/${TENANT}/discovery/keys`), 1);
      for (const [why, tok] of [
        ['another tenant', entra({ tid: '00000000-0000-4000-8000-000000000000' })],
        ['another tenant issuer', entra({ iss: 'https://login.microsoftonline.com/00000000-0000-4000-8000-000000000000/v2.0' })],
        ['another app', entra({ aud: '00000000-0000-4000-8000-000000000001' })],
        ['no oid', entra({ oid: undefined })],
        ['not yet valid', entra({ nbf: now() + 600 })],
      ] as const) {
        assert.equal((await status(app, { authorization: `Bearer ${tok}` })).statusCode, 401, why);
      }
      // App Service passes the same token in its own header
      const { app: easy } = await gated('oidc', { AUTH_PROXY_HEADER: 'x-ms-token-aad-id-token,x-ms-token-google-id-token' });
      try {
        assert.equal((await status(easy, { 'x-ms-token-aad-id-token': entra() })).statusCode, 200);
        assert.equal((await status(easy, { 'x-ms-token-google-id-token': google() })).statusCode, 200);
      } finally {
        await easy.close();
      }
    } finally {
      await app.close();
    }
  });

  it('Google ID token: verified email and a Workspace domain in AUTH_ALLOWED_DOMAINS', async () => {
    const { app } = await gated('oidc');
    try {
      assert.equal((await status(app, { authorization: `Bearer ${google()}` })).statusCode, 200);
      assert.equal((await status(app, { authorization: `Bearer ${google({ iss: 'accounts.google.com' })}` })).statusCode, 200);
      assert.equal((await status(app, { authorization: `Bearer ${google({ email_verified: false })}` })).statusCode, 401);
      assert.equal((await status(app, { authorization: `Bearer ${google({ hd: undefined })}` })).statusCode, 401, 'consumer account');
      assert.equal((await status(app, { authorization: `Bearer ${google({ hd: 'other.org' })}` })).statusCode, 403);
      assert.equal((await status(app, { authorization: `Bearer ${google({ aud: '1-x.apps.googleusercontent.com' })}` })).statusCode, 401);
    } finally {
      await app.close();
    }
  });

  it('unsigned identity headers are ignored; API keys still work for scripts and MCP', async () => {
    const { app } = await gated('cloudflare');
    try {
      for (const h of ['x-forwarded-email', 'x-goog-authenticated-user-email', 'x-amzn-oidc-identity', 'x-ms-client-principal-name']) {
        const r = await status(app, { [h]: 'boss@example.net' });
        assert.equal(r.statusCode, 401, h);
        assert.equal(r.json().error.code, 'signin_required');
      }
      const k = await status(app, { 'x-api-key': KEY });
      assert.equal(k.statusCode, 200);
      assert.equal(k.json().auth.via, 'key');
      const wrong = await status(app, { authorization: 'Bearer not-a-real-key-000000' });
      assert.equal(wrong.statusCode, 401);
      assert.equal(wrong.json().error.code, 'unauthorized');
    } finally {
      await app.close();
    }
  });

  it("refuses other sites' pages on a gate session (the session cookie is SameSite=None); key requests are not affected", async () => {
    const { app } = await gated('cloudflare');
    try {
      const post = (headers: Record<string, string>) => app.inject({ method: 'POST', url: '/v1/traces', headers: { 'content-type': 'application/octet-stream', ...headers }, payload: Buffer.from(fakeSor()) });
      const tok = { 'cf-access-jwt-assertion': cf() };
      assert.equal((await post({ ...tok, 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' })).json().error.code, 'cross_site');
      assert.equal((await post({ ...tok, 'sec-fetch-site': 'same-site', origin: 'https://other.example.net' })).statusCode, 403);
      assert.equal((await post({ ...tok, origin: 'https://evil.example', host: 'backscatter.example.net' })).statusCode, 403);
      assert.equal((await post({ ...tok, 'sec-fetch-site': 'same-origin' })).statusCode, 201);
      assert.equal((await post({ ...tok, origin: 'https://backscatter.example.net', host: 'backscatter.example.net' })).statusCode, 201);
      assert.equal((await post({ 'x-api-key': KEY, 'sec-fetch-site': 'cross-site' })).statusCode, 201);
    } finally {
      await app.close();
    }
  });

  it('each signed-in account sees only its own traces', async () => {
    const { app } = await gated('oidc');
    try {
      const a = { authorization: `Bearer ${entra()}` };
      const b = { authorization: `Bearer ${entra({ oid: 'oid-2', preferred_username: 'tech@example.net' })}` };
      const up = await app.inject({ method: 'POST', url: '/v1/traces', headers: { ...a, 'content-type': 'application/octet-stream' }, payload: Buffer.from(fakeSor()) });
      assert.equal(up.statusCode, 201, up.body);
      const id = up.json().id;
      assert.equal((await app.inject({ method: 'GET', url: `/v1/traces/${id}`, headers: a })).statusCode, 200);
      assert.equal((await app.inject({ method: 'GET', url: `/v1/traces/${id}`, headers: b })).statusCode, 404);
    } finally {
      await app.close();
    }
  });

  it('key server down: 503 before any key is known; cached keys keep working', async () => {
    const ks = keyServer();
    ks.setDown(true);
    const { app } = await gated('iap', {}, ks);
    try {
      const r = await status(app, { 'x-goog-iap-jwt-assertion': iap() });
      assert.equal(r.statusCode, 503);
      assert.equal(r.json().error.code, 'auth_unavailable');
      assert.equal(r.json().error.message, 'Sign-in cannot be checked right now. Try again shortly.', 'a fixed message, no fetch error detail');
      ks.setDown(false);
      await new Promise((res) => setTimeout(res, 10));
    } finally {
      await app.close();
    }
    const ks2 = keyServer();
    const { app: app2 } = await gated('iap', {}, ks2);
    try {
      assert.equal((await status(app2, { 'x-goog-iap-jwt-assertion': iap() })).statusCode, 200);
      ks2.setDown(true);
      assert.equal((await status(app2, { 'x-goog-iap-jwt-assertion': iap() })).statusCode, 200);
    } finally {
      await app2.close();
    }
  });

  it('key server down at startup: tried at most every 5 s, not once per request; works once it is back (review finding, 2026-12-15)', async () => {
    const ks = keyServer();
    ks.setDown(true);
    let t = 1_000_000;
    const gate = new Gate(testConfig(PRESETS.iap).auth.gate!, { fetchText: ks.fetch, now: () => t });
    const url = 'https://www.gstatic.com/iap/verify/public_key-jwk';
    for (let i = 0; i < 20; i++) {
      const r = await gate.verify({ 'x-goog-iap-jwt-assertion': iap() });
      assert.equal(r.ok, false);
      assert.equal(!r.ok && r.status, 503);
    }
    assert.equal(ks.hits.get(url), 1, 'one fetch for twenty requests without a key');
    ks.setDown(false);
    t += FIRST_FETCH_RETRY_MS - 1;
    assert.equal(!(await gate.verify({ 'x-goog-iap-jwt-assertion': iap() })).ok, true, 'still waiting');
    assert.equal(ks.hits.get(url), 1);
    t += 1;
    const ok = await gate.verify({ 'x-goog-iap-jwt-assertion': iap({ iat: Math.floor(t / 1000), exp: Math.floor(t / 1000) + 600 }) });
    assert.equal(ks.hits.get(url), 2, 'tried again after the wait');
    assert.equal(ok.ok, true, JSON.stringify(ok));
  });

  it('over real HTTP: keys from AUTH_KEYS_URL (test double) with the default fetch', async () => {
    const certs = JSON.stringify({ keys: [jwk(rsa.publicKey, 'cf1', 'RS256')] });
    const srv = createServer((req, res) => {
      if (req.url === '/certs') res.writeHead(200, { 'content-type': 'application/json' }).end(certs);
      else res.writeHead(404).end();
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as { port: number }).port;
    const config = testConfig({ ...PRESETS.cloudflare, AUTH_ALLOW_TEST_ENDPOINTS: 'true', AUTH_KEYS_URL: `http://127.0.0.1:${port}/certs` });
    const app = await buildApp({ config, deps: fakeDeps(), logger: false });
    try {
      const r = await status(app, { 'cf-access-jwt-assertion': cf() });
      assert.equal(r.statusCode, 200, r.body);
      assert.equal(r.json().auth.user, 'tech@example.net');
    } finally {
      await app.close();
      srv.close();
    }
  });

  it('looksLikeJwt tells tokens from API keys', () => {
    assert.ok(looksLikeJwt(cf()));
    assert.ok(looksLikeJwt(alb()));
    assert.ok(!looksLikeJwt(KEY));
    assert.ok(!looksLikeJwt('0123456789abcdef0123456789abcdef0123456789abcdef'));
  });
});

describe('no key on this computer (AUTH_MODE=local)', () => {
  it('config: allowed in production (Docker), not behind a reverse proxy or with remote CORS origins', () => {
    const c = loadConfig({ AUTH_MODE: 'local', ENVIRONMENT: 'production', HOST: '0.0.0.0', LOG_LEVEL: 'silent' });
    assert.equal(c.auth.mode, 'local');
    throwsConfig({ AUTH_MODE: 'local', TRUST_PROXY: 'true' }, /cannot be used with TRUST_PROXY/);
    throwsConfig({ AUTH_MODE: 'local', CORS_ORIGINS: 'https://ops.example.net' }, /only localhost CORS_ORIGINS/);
  });

  it('answers this machine with no key; refuses other Host names, outside addresses and cross-site writes', async () => {
    const config = loadConfig({ AUTH_MODE: 'local', ENVIRONMENT: 'production', HOST: '0.0.0.0', LOG_LEVEL: 'silent' });
    const app = await buildApp({ config, deps: fakeDeps(), logger: false });
    try {
      const ok = await app.inject({ method: 'GET', url: '/v1/status', headers: { host: '127.0.0.1:8080' } });
      assert.equal(ok.statusCode, 200);
      assert.equal(ok.json().auth.mode, 'local');
      assert.equal(ok.json().auth.via, 'none');
      // Docker Desktop forwards a published port from a private address
      assert.equal((await app.inject({ method: 'GET', url: '/v1/status', headers: { host: 'localhost:8080' }, remoteAddress: '192.168.65.1' })).statusCode, 200);
      assert.equal((await app.inject({ method: 'GET', url: '/healthz', headers: { host: '127.0.0.1:8080' }, remoteAddress: '::ffff:172.17.0.1' })).statusCode, 200);
      // DNS rebinding: another name pointing at 127.0.0.1
      assert.equal((await app.inject({ method: 'GET', url: '/v1/status', headers: { host: 'evil.example:8080' } })).statusCode, 421);
      // A public peer means the port is exposed: refuse even with Host: localhost
      const pub = await app.inject({ method: 'GET', url: '/v1/status', headers: { host: 'localhost' }, remoteAddress: '203.0.113.9' });
      assert.equal(pub.statusCode, 403);
      assert.equal(pub.json().error.code, 'not_local');
      // Another site's page in this browser
      const post = (headers: Record<string, string>) => app.inject({ method: 'POST', url: '/v1/traces', headers: { host: '127.0.0.1:8080', 'content-type': 'application/octet-stream', ...headers }, payload: Buffer.from(fakeSor()) });
      assert.equal((await post({ 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' })).statusCode, 403);
      assert.equal((await post({ origin: 'https://evil.example' })).statusCode, 403);
      assert.equal((await post({ 'sec-fetch-site': 'same-origin', origin: 'http://127.0.0.1:8080' })).statusCode, 201);
      assert.equal((await post({})).statusCode, 201, 'curl and scripts');
    } finally {
      await app.close();
    }
  });

  it('peerIsLocal and crossSiteWrite', () => {
    for (const a of ['127.0.0.1', '::1', '::ffff:127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.65.1', 'fd00::1', 'fe80::1']) assert.ok(peerIsLocal(a), a);
    for (const a of ['8.8.8.8', '172.32.0.1', '100.64.0.1', '::ffff:203.0.113.9', '2001:db8::1', '', undefined]) assert.ok(!peerIsLocal(a as string), String(a));
    const c = loadConfig({ AUTH_MODE: 'local', LOG_LEVEL: 'silent' });
    assert.ok(!crossSiteWrite(c, 'GET', { 'sec-fetch-site': 'cross-site' }));
    assert.ok(crossSiteWrite(c, 'DELETE', { 'sec-fetch-site': 'cross-site' }));
    assert.ok(crossSiteWrite(c, 'POST', { origin: 'null' }));
    assert.ok(!crossSiteWrite(c, 'POST', { 'sec-fetch-site': 'none' }));
    assert.ok(!crossSiteWrite(c, 'POST', { origin: 'http://localhost:8080', host: 'localhost:8080' }));
  });
});

describe('no key on the home network (AUTH_MODE=lan)', () => {
  const env = { AUTH_MODE: 'lan', LAN_HOSTS: '10.0.0.43,Backscatter.lan', ENVIRONMENT: 'production', HOST: '0.0.0.0', LOG_LEVEL: 'silent' };

  it('config: needs LAN_HOSTS (plain names or IPv4), allowed in production, not behind a proxy, CORS only on those names', () => {
    const c = loadConfig(env);
    assert.equal(c.auth.mode, 'lan');
    assert.deepEqual(c.auth.lanHosts, ['10.0.0.43', 'backscatter.lan']);
    throwsConfig({ AUTH_MODE: 'lan' }, /needs LAN_HOSTS/);
    for (const bad of ['http://backscatter.lan', 'backscatter.lan:8080', '*.lan', 'bad_host.lan', '-x.lan', 'a/b', 'x..lan']) {
      throwsConfig({ AUTH_MODE: 'lan', LAN_HOSTS: bad }, /LAN_HOSTS entry/);
    }
    throwsConfig({ ...env, TRUST_PROXY: 'true' }, /cannot be used with TRUST_PROXY/);
    throwsConfig({ ...env, CORS_ORIGINS: 'https://ops.example.net' }, /only CORS_ORIGINS on localhost or LAN_HOSTS/);
    assert.equal(loadConfig({ ...env, CORS_ORIGINS: 'https://backscatter.lan' }).auth.mode, 'lan');
    assert.deepEqual(loadConfig({ AUTH_MODE: 'local', LAN_HOSTS: '10.0.0.43', LOG_LEVEL: 'silent' }).auth.lanHosts, [], 'only lan mode uses the list');
  });

  it('answers home-network devices at its names with no key; refuses other names, outside addresses and cross-site writes', async () => {
    const app = await buildApp({ config: loadConfig(env), deps: fakeDeps(), logger: false });
    try {
      const get = (host: string, remoteAddress = '10.0.0.96') => app.inject({ method: 'GET', url: '/v1/status', headers: { host }, remoteAddress });
      const ok = await get('10.0.0.43');
      assert.equal(ok.statusCode, 200);
      assert.equal(ok.json().auth.mode, 'lan');
      assert.equal(ok.json().auth.via, 'none');
      assert.equal((await get('backscatter.lan:80')).statusCode, 200);
      assert.equal((await get('BACKSCATTER.LAN')).statusCode, 200);
      assert.equal((await get('10.0.0.43', 'fd00::5')).statusCode, 200, 'IPv6 unique-local');
      assert.equal((await get('127.0.0.1:8080', '127.0.0.1')).statusCode, 200, 'the container health check');
      // DNS rebinding: another name pointing at this server
      const evil = await get('evil.example');
      assert.equal(evil.statusCode, 421);
      assert.match(evil.json().error.message, /http:\/\/10\.0\.0\.43 or http:\/\/backscatter\.lan/);
      // A public peer means the port is reachable from outside the home network
      const pub = await get('10.0.0.43', '203.0.113.9');
      assert.equal(pub.statusCode, 403);
      assert.equal(pub.json().error.code, 'not_lan');
      // Another site's page in a browser on the network
      const post = (headers: Record<string, string>) => app.inject({ method: 'POST', url: '/v1/traces', remoteAddress: '10.0.0.96', headers: { host: '10.0.0.43', 'content-type': 'application/octet-stream', ...headers }, payload: Buffer.from(fakeSor()) });
      assert.equal((await post({ 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' })).statusCode, 403);
      assert.equal((await post({ origin: 'https://evil.example' })).statusCode, 403);
      assert.equal((await post({ 'sec-fetch-site': 'same-origin', origin: 'http://10.0.0.43' })).statusCode, 201);
      assert.equal((await post({})).statusCode, 201, 'curl and scripts on the network');
    } finally {
      await app.close();
    }
  });
});

describe('a PUT or DELETE from another site is refused like a POST (the browser sends the credential by itself)', () => {
  // The expected-length write (PUT) and the delete change state: neither may count as a safe method in the cross-site check.
  type Built = { app: Awaited<ReturnType<typeof buildApp>>; base: Record<string, string>; remoteAddress?: string };
  const cases: Array<{ mode: string; build: () => Promise<Built> }> = [
    { mode: 'local', build: async () => ({ app: await buildApp({ config: loadConfig({ AUTH_MODE: 'local', ENVIRONMENT: 'production', HOST: '0.0.0.0', LOG_LEVEL: 'silent' }), deps: fakeDeps(), logger: false }), base: { host: '127.0.0.1:8080' } }) },
    { mode: 'lan', build: async () => ({ app: await buildApp({ config: loadConfig({ AUTH_MODE: 'lan', LAN_HOSTS: '10.0.0.43', ENVIRONMENT: 'production', HOST: '0.0.0.0', LOG_LEVEL: 'silent' }), deps: fakeDeps(), logger: false }), base: { host: '10.0.0.43' }, remoteAddress: '10.0.0.96' }) },
    { mode: 'proxy', build: async () => ({ app: (await gated('cloudflare')).app, base: { 'cf-access-jwt-assertion': cf() } }) },
  ];
  for (const c of cases) {
    it(`AUTH_MODE=${c.mode}: 403 cross_site for another site's PUT and DELETE; the same request from this site's page passes`, async () => {
      const { app, base, remoteAddress } = await c.build();
      const send = (method: 'PUT' | 'DELETE' | 'POST', url: string, headers: Record<string, string>, payload?: Buffer | Record<string, unknown>) =>
        app.inject({ method, url, remoteAddress, headers: { ...base, ...headers }, ...(payload !== undefined ? { payload } : {}) });
      try {
        const up = await send('POST', '/v1/traces', { 'content-type': 'application/octet-stream', 'sec-fetch-site': 'same-origin' }, Buffer.from(fakeSor()));
        assert.equal(up.statusCode, 201, up.body);
        const id = up.json().id as string;
        const put = (headers: Record<string, string>) => send('PUT', `/v1/traces/${id}/expected-length`, { 'content-type': 'application/json', ...headers }, { expected_length_m: 4000 });
        const evils: Array<Record<string, string>> = [{ 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' }, { 'sec-fetch-site': 'same-site', origin: 'https://other.example.net' }, { origin: 'https://evil.example' }, { origin: 'null' }];
        for (const evil of evils) {
          const r = await put(evil);
          assert.equal(r.statusCode, 403, `PUT ${JSON.stringify(evil)} ${r.body}`);
          assert.equal(r.json().error.code, 'cross_site');
          const d = await send('DELETE', `/v1/traces/${id}`, evil);
          assert.equal(d.statusCode, 403, `DELETE ${JSON.stringify(evil)}`);
          assert.equal(d.json().error.code, 'cross_site');
        }
        const ok = await put({ 'sec-fetch-site': 'same-origin' });
        assert.equal(ok.statusCode, 200, ok.body);
        assert.equal(ok.json().expected_length_m, 4000, "this site's page may write it");
        assert.equal((await send('DELETE', `/v1/traces/${id}`, { 'sec-fetch-site': 'same-origin' })).statusCode, 204, 'and delete it');
      } finally {
        await app.close();
      }
    });
  }

  it('crossSiteWrite counts PUT as a state change', () => {
    const c = loadConfig({ AUTH_MODE: 'local', LOG_LEVEL: 'silent' });
    assert.ok(crossSiteWrite(c, 'PUT', { 'sec-fetch-site': 'cross-site' }));
    assert.ok(crossSiteWrite(c, 'put', { origin: 'https://evil.example', host: 'localhost:8080' }));
    assert.ok(!crossSiteWrite(c, 'PUT', { 'sec-fetch-site': 'same-origin' }));
  });
});
