// The ALB sign-in gate under an unauthenticated flood, and the pins that stop it failing open.
// Keys come from an in-memory fetch that counts every outbound request; no network is used.
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';
import { buildApp } from '../src/http/app.js';
import { ALB_KEY_LIMITS, Gate } from '../src/http/gate.js';
import { fakeDeps, testConfig } from './service-doubles.js';

const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const ARN = 'arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/backscatter/0123456789abcdef';
const TENANT = '11111111-2222-4333-8444-555555555555';
const ISS = `https://login.microsoftonline.com/${TENANT}/v2.0`;
const KID = '12345678-1234-1234-1234-123456789012';
const BASE = 'https://public-keys.auth.elb.us-east-1.amazonaws.com';
const now = () => Math.floor(Date.now() / 1000);
const enc = (x: object | Buffer) => {
  const t = (Buffer.isBuffer(x) ? x : Buffer.from(JSON.stringify(x))).toString('base64url');
  return t + '='.repeat((4 - (t.length % 4)) % 4);
};

/** An ALB token. `signed: false` is the reviewer's case: the right shape, a random kid, a signature that is only bytes. */
function albToken(o: { kid?: string; signed?: boolean; iss?: string; client?: string | null; payload?: object } = {}): string {
  const header = { alg: 'ES256', typ: 'JWT', kid: o.kid ?? KID, signer: ARN, iss: o.iss ?? ISS, ...(o.client === null ? {} : { client: o.client ?? 'client-1' }), exp: now() + 120 };
  const payload = { sub: 'alb-sub-1', email: 'dave@example.net', email_verified: true, exp: now() + 120, ...o.payload };
  const h = enc(header);
  const p = enc(payload);
  const sig = o.signed === false ? randomBytes(64) : sign('sha256', Buffer.from(`${h}.${p}`), { key: ec.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${h}.${p}.${enc(sig)}`;
}

/** Key endpoint double: only KID exists; every other kid is a 404, like the vendor's. */
function keyServer() {
  const urls: string[] = [];
  let down = false;
  return {
    urls,
    setDown: (v: boolean) => (down = v),
    fetch: async (url: string) => {
      urls.push(url);
      if (down) throw new Error('connect ECONNREFUSED');
      if (url === `${BASE}/${KID}`) return ec.publicKey.export({ type: 'spki', format: 'pem' }) as string;
      throw new Error('HTTP 404');
    },
  };
}

const albEnv = { AUTH_MODE: 'proxy', AUTH_PROXY: 'alb', AUTH_ALB_ARN: ARN, AUTH_ALB_ISSUER: ISS, AUTH_ALB_CLIENT_ID: 'client-1' };
const gateOf = (extra: Record<string, string> = {}, ks = keyServer(), clock?: { t: number }) => {
  const c = testConfig({ ...albEnv, ...extra });
  return { gate: new Gate(c.auth.gate!, { fetchText: ks.fetch, ...(clock ? { now: () => clock.t } : {}) }), ks, config: c };
};

describe('ALB signing keys: what unsigned tokens can cause is bounded', () => {
  it('500 unsigned tokens with random key ids cause at most 8 fetches and a bounded cache', async () => {
    const { gate, ks } = gateOf();
    const results = new Map<number, number>();
    for (let i = 0; i < 500; i++) {
      const r = await gate.verify({ 'x-amzn-oidc-data': albToken({ kid: randomBytes(12).toString('hex'), signed: false }) });
      assert.equal(r.ok, false);
      if (!r.ok) results.set(r.status, (results.get(r.status) ?? 0) + 1);
    }
    assert.ok(ks.urls.length <= ALB_KEY_LIMITS.fetchesPerWindow, `${ks.urls.length} fetches`);
    assert.equal(ALB_KEY_LIMITS.fetchesPerWindow, 8);
    const s = gate.albKeyStats()!;
    assert.ok(s.keys + s.misses <= ALB_KEY_LIMITS.keys + ALB_KEY_LIMITS.misses, JSON.stringify(s));
    assert.ok(s.misses <= ALB_KEY_LIMITS.misses);
    // Every refusal is the caller's: 401, so the failed sign-in throttle counts it. None is a 503.
    assert.deepEqual([...results.keys()], [401], JSON.stringify([...results]));
  });

  it('through the service: the 500 tokens are 401s and then 429s from the failed sign-in throttle, never 503, and almost no fetches', async () => {
    const ks = keyServer();
    const app = await buildApp({ config: testConfig(albEnv), deps: fakeDeps(), logger: false, gateFetch: ks.fetch });
    try {
      const codes = new Map<number, number>();
      for (let i = 0; i < 500; i++) {
        const r = await app.inject({ method: 'GET', url: '/v1/status', headers: { 'x-amzn-oidc-data': albToken({ kid: randomBytes(12).toString('hex'), signed: false }) } });
        codes.set(r.statusCode, (codes.get(r.statusCode) ?? 0) + 1);
      }
      assert.equal(codes.get(503) ?? 0, 0, JSON.stringify([...codes]));
      assert.ok((codes.get(429) ?? 0) > 450, `the throttle bites: ${JSON.stringify([...codes])}`);
      assert.ok((codes.get(401) ?? 0) <= 15, JSON.stringify([...codes]));
      assert.ok(ks.urls.length <= ALB_KEY_LIMITS.fetchesPerWindow, `${ks.urls.length} fetches`);
    } finally {
      await app.close();
    }
  });

  it('a key already cached keeps working through the flood; the one real token still signs in', async () => {
    const { gate, ks } = gateOf();
    assert.equal((await gate.verify({ 'x-amzn-oidc-data': albToken() })).ok, true);
    for (let i = 0; i < 200; i++) await gate.verify({ 'x-amzn-oidc-data': albToken({ kid: randomBytes(12).toString('hex'), signed: false }) });
    assert.equal((await gate.verify({ 'x-amzn-oidc-data': albToken() })).ok, true);
    assert.ok(ks.urls.filter((u) => u.endsWith(KID)).length === 1, 'the real key was fetched once');
  });

  it('the fetch budget is per minute: it opens again after the window', async () => {
    const clock = { t: Date.now() };
    const { gate, ks } = gateOf({}, keyServer(), clock);
    for (let i = 0; i < 20; i++) await gate.verify({ 'x-amzn-oidc-data': albToken({ kid: `unknown-${i}`, signed: false }) });
    assert.equal(ks.urls.length, 8);
    clock.t += 61_000;
    const r = await gate.verify({ 'x-amzn-oidc-data': albToken() });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(ks.urls.length, 9);
  });

  it('an unknown key id is a 401 (the caller is wrong); an unreachable key server is a 503, and still bounded', async () => {
    const { gate } = gateOf();
    const unknown = await gate.verify({ 'x-amzn-oidc-data': albToken({ kid: 'not-a-real-key', signed: false }) });
    assert.deepEqual(unknown.ok ? null : { status: unknown.status, reason: unknown.reason }, { status: 401, reason: 'token is signed with an unknown key' });
    const { gate: g2, ks } = gateOf();
    ks.setDown(true);
    const down = await g2.verify({ 'x-amzn-oidc-data': albToken() });
    assert.ok(!down.ok && down.status === 503);
    for (let i = 0; i < 100; i++) await g2.verify({ 'x-amzn-oidc-data': albToken({ kid: `down-${i}`, signed: false }) });
    assert.ok(ks.urls.length <= ALB_KEY_LIMITS.fetchesPerWindow, `${ks.urls.length} fetches during an outage`);
  });
});

describe('the ALB token is checked against the pinned client and the Google allowlist', () => {
  it("the token's client value must be the configured client", async () => {
    const { gate } = gateOf();
    assert.equal((await gate.verify({ 'x-amzn-oidc-data': albToken({ client: 'client-1' }) })).ok, true);
    for (const client of ['client-2', null]) {
      const r = await gate.verify({ 'x-amzn-oidc-data': albToken({ client }) });
      assert.ok(!r.ok && r.status === 401 && r.reason === 'token is for another sign-in client', `${client}: ${JSON.stringify(r)}`);
    }
    // Two listener rules, two clients: either is accepted, a third is not
    const two = gateOf({ AUTH_ALB_CLIENT_ID: 'client-1, client-9' });
    assert.equal((await two.gate.verify({ 'x-amzn-oidc-data': albToken({ client: 'client-9' }) })).ok, true);
    assert.equal((await two.gate.verify({ 'x-amzn-oidc-data': albToken({ client: 'client-3' }) })).ok, false);
  });

  it('with no pins (development only), a token from any client of this ALB is accepted as before', async () => {
    const { gate } = gateOf({ AUTH_ALB_CLIENT_ID: '', AUTH_ALB_ISSUER: '' });
    assert.equal((await gate.verify({ 'x-amzn-oidc-data': albToken({ client: 'anything' }) })).ok, true);
  });

  it('a Google token with no allowed domain or address list is refused even when no issuer is pinned', async () => {
    const google = albToken({ iss: 'https://accounts.google.com', payload: { email: 'anyone@gmail.com', hd: 'example.net' } });
    const open = gateOf({ AUTH_ALB_CLIENT_ID: '', AUTH_ALB_ISSUER: '' });
    const r = await open.gate.verify({ 'x-amzn-oidc-data': google });
    assert.ok(!r.ok && r.status === 403, JSON.stringify(r));
    // With the list set it works again, and the domain is still the signed hd claim
    const listed = gateOf({ AUTH_ALB_CLIENT_ID: '', AUTH_ALB_ISSUER: '', AUTH_ALLOWED_DOMAINS: 'example.net' });
    assert.equal((await listed.gate.verify({ 'x-amzn-oidc-data': google })).ok, true);
    const other = albToken({ iss: 'https://accounts.google.com', payload: { email: 'x@example.net', hd: 'other.org' } });
    const o = await listed.gate.verify({ 'x-amzn-oidc-data': other });
    assert.ok(!o.ok && o.status === 403);
    const byEmail = gateOf({ AUTH_ALB_CLIENT_ID: '', AUTH_ALB_ISSUER: '', AUTH_ALLOWED_EMAILS: 'anyone@gmail.com' });
    assert.equal((await byEmail.gate.verify({ 'x-amzn-oidc-data': google })).ok, true);
  });

  it('the existing correct production configuration with both pins and Entra keeps signing people in', async () => {
    const config = loadConfig({ LOG_LEVEL: 'silent', ENVIRONMENT: 'production', ...albEnv });
    const ks = keyServer();
    const app = await buildApp({ config, deps: fakeDeps(), logger: false, gateFetch: ks.fetch });
    try {
      const r = await app.inject({ method: 'GET', url: '/v1/status', headers: { 'x-amzn-oidc-data': albToken() } });
      assert.equal(r.statusCode, 200, r.body);
      assert.equal(r.json().auth.user, 'dave@example.net');
    } finally {
      await app.close();
    }
  });
});
