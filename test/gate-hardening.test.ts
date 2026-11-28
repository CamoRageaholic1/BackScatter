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
function albToken(o: { kid?: string; signed?: boolean; iss?: string; signer?: string; client?: string | null; payload?: object } = {}): string {
  const header = { alg: 'ES256', typ: 'JWT', kid: o.kid ?? KID, signer: o.signer ?? ARN, iss: o.iss ?? ISS, ...(o.client === null ? {} : { client: o.client ?? 'client-1' }), exp: now() + 120 };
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

const junk = () => randomBytes(12).toString('hex');
const asText = (r: { ok: boolean; status?: number; reason?: string }) => (r.ok ? 'ok' : `${r.status} ${r.reason}`);

describe('ALB signing keys: what unsigned tokens can cause is bounded', () => {
  it('500 unsigned tokens with random key ids from one address cause at most its share of fetches, and no 401 beyond the keys the server really answered 404 for', async () => {
    const { gate, ks } = gateOf();
    const results = new Map<number, number>();
    for (let i = 0; i < 500; i++) {
      const r = await gate.verify({ 'x-amzn-oidc-data': albToken({ kid: junk(), signed: false }) }, '198.51.100.7');
      assert.equal(r.ok, false);
      if (!r.ok) results.set(r.status, (results.get(r.status) ?? 0) + 1);
    }
    assert.equal(ks.urls.length, ALB_KEY_LIMITS.fetchesPerAddress, `${ks.urls.length} fetches`);
    const s = gate.albKeyStats()!;
    assert.ok(s.keys + s.misses <= ALB_KEY_LIMITS.keys + ALB_KEY_LIMITS.misses, JSON.stringify(s));
    // The two fetches the key server answered 404 are the caller's failures (401); the rest are "try again" (503).
    assert.equal(results.get(401), 2, JSON.stringify([...results]));
    assert.equal(results.get(503), 498, JSON.stringify([...results]));
  });

  it('the same 500 tokens from 500 addresses cause at most 8 fetches in all', async () => {
    const { gate, ks } = gateOf();
    for (let i = 0; i < 500; i++) await gate.verify({ 'x-amzn-oidc-data': albToken({ kid: junk(), signed: false }) }, `192.0.2.${i % 250}-${i}`);
    assert.equal(ks.urls.length, ALB_KEY_LIMITS.fetchesPerWindow, `${ks.urls.length} fetches`);
    assert.equal(ALB_KEY_LIMITS.fetchesPerWindow, 8);
    const s = gate.albKeyStats()!;
    assert.ok(s.keys + s.misses <= ALB_KEY_LIMITS.keys + ALB_KEY_LIMITS.misses && s.addresses <= ALB_KEY_LIMITS.addresses, JSON.stringify(s));
  });

  it('through the service: 500 tokens with random key ids make at most 2 fetches, answer 503 with Retry-After (never counted by the sign-in throttle), and a signed-in user on another address is untouched', async () => {
    const ks = keyServer();
    const app = await buildApp({ config: testConfig(albEnv), deps: fakeDeps(), logger: false, gateFetch: ks.fetch });
    try {
      assert.equal((await app.inject({ method: 'GET', url: '/v1/status', remoteAddress: '10.0.0.9', headers: { 'x-amzn-oidc-data': albToken() } })).statusCode, 200);
      const codes = new Map<number, number>();
      let retryAfter = '';
      for (let i = 0; i < 500; i++) {
        const r = await app.inject({ method: 'GET', url: '/v1/status', remoteAddress: '203.0.113.7', headers: { 'x-amzn-oidc-data': albToken({ kid: junk(), signed: false }) } });
        codes.set(r.statusCode, (codes.get(r.statusCode) ?? 0) + 1);
        if (r.statusCode === 503) retryAfter = String(r.headers['retry-after']);
      }
      assert.equal(codes.get(429) ?? 0, 0, JSON.stringify([...codes]));
      assert.equal(codes.get(503), 498, JSON.stringify([...codes]));
      assert.equal(retryAfter, '5');
      assert.ok(ks.urls.length <= 1 + ALB_KEY_LIMITS.fetchesPerAddress, `${ks.urls.length} fetches`);
      const real = await app.inject({ method: 'GET', url: '/v1/status', remoteAddress: '10.0.0.9', headers: { 'x-amzn-oidc-data': albToken() } });
      assert.equal(real.statusCode, 200, real.body);
    } finally {
      await app.close();
    }
  });

  it('tokens that are not for this ALB, issuer or client are refused as failed sign-ins with no fetch at all, and the throttle counts them', async () => {
    const ks = keyServer();
    const app = await buildApp({ config: testConfig(albEnv), deps: fakeDeps(), logger: false, gateFetch: ks.fetch });
    try {
      const wrong = [
        albToken({ kid: junk(), signed: false, client: 'other-client' }),
        albToken({ kid: junk(), signed: false, client: null }),
        albToken({ kid: junk(), signed: false, iss: 'https://login.microsoftonline.com/00000000-0000-4000-8000-000000000000/v2.0' }),
        albToken({ kid: junk(), signed: false, signer: ARN.replace('0123456789abcdef', 'fedcba9876543210') }),
      ];
      const codes = new Map<number, number>();
      for (let i = 0; i < 100; i++) {
        const r = await app.inject({ method: 'GET', url: '/v1/status', remoteAddress: '203.0.113.7', headers: { 'x-amzn-oidc-data': wrong[i % wrong.length] } });
        codes.set(r.statusCode, (codes.get(r.statusCode) ?? 0) + 1);
      }
      assert.equal(ks.urls.length, 0, 'no key lookup was spent on them');
      assert.equal(codes.get(503) ?? 0, 0);
      assert.ok((codes.get(429) ?? 0) > 80, JSON.stringify([...codes]));
    } finally {
      await app.close();
    }
  });

  it('a key already cached keeps working through the flood; the one real token still signs in', async () => {
    const { gate, ks } = gateOf();
    assert.equal((await gate.verify({ 'x-amzn-oidc-data': albToken() }, '10.0.0.9')).ok, true);
    for (let i = 0; i < 200; i++) await gate.verify({ 'x-amzn-oidc-data': albToken({ kid: junk(), signed: false }) }, `192.0.2.${i}`);
    assert.equal((await gate.verify({ 'x-amzn-oidc-data': albToken() }, '10.0.0.9')).ok, true);
    assert.ok(ks.urls.filter((u) => u.endsWith(KID)).length === 1, 'the real key was fetched once');
  });

  it('the fetch budget is per minute: it opens again after the window', async () => {
    const clock = { t: Date.now() };
    const { gate, ks } = gateOf({}, keyServer(), clock);
    for (let i = 0; i < 20; i++) await gate.verify({ 'x-amzn-oidc-data': albToken({ kid: `unknown-${i}`, signed: false }) }, `192.0.2.${i}`);
    assert.equal(ks.urls.length, 8);
    const spent = await gate.verify({ 'x-amzn-oidc-data': albToken() }, '10.0.0.9');
    assert.ok(!spent.ok && spent.status === 503, JSON.stringify(spent));
    clock.t += 61_000;
    const r = await gate.verify({ 'x-amzn-oidc-data': albToken() }, '10.0.0.9');
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(ks.urls.length, 9);
  });

  it('an unknown key id (the key server says 404) is a 401', async () => {
    const { gate } = gateOf();
    const unknown = await gate.verify({ 'x-amzn-oidc-data': albToken({ kid: 'not-a-real-key', signed: false }) });
    assert.equal(asText(unknown), '401 token is signed with an unknown key');
  });

  it('a key server that cannot be reached, answers 403, or answers a page that is not a key is a 503, never a 401', async () => {
    for (const how of ['down', '403', 'html'] as const) {
      const urls: string[] = [];
      const fetchText = async (u: string) => {
        urls.push(u);
        if (how === 'down') throw new Error('connect ECONNREFUSED');
        if (how === '403') throw new Error('HTTP 403');
        return '<html>blocked by the egress proxy</html>';
      };
      const gate = new Gate(testConfig(albEnv).auth.gate!, { fetchText });
      const r = await gate.verify({ 'x-amzn-oidc-data': albToken() }, '10.0.0.9');
      assert.ok(!r.ok && r.status === 503, `${how}: ${asText(r)}`);
      // and a real user's retries during that outage never reach the failed sign-in throttle
      const app = await buildApp({ config: testConfig(albEnv), deps: fakeDeps(), logger: false, gateFetch: fetchText });
      try {
        const codes: number[] = [];
        for (let i = 0; i < 14; i++) codes.push((await app.inject({ method: 'GET', url: '/v1/status', remoteAddress: '10.0.0.9', headers: { 'x-amzn-oidc-data': albToken() } })).statusCode);
        assert.ok(codes.every((c) => c === 503), `${how}: ${codes.join(',')}`);
      } finally {
        await app.close();
      }
      assert.ok(urls.length <= 1 + 1 + ALB_KEY_LIMITS.fetchesPerAddress, `${how}: ${urls.length} fetches`);
    }
  });
});

describe('junk key ids cannot lock real users out (the reviewer\'s lockout probe)', () => {
  const NEW = '22222222-2222-2222-2222-222222222222';
  const OLD = KID;
  const keyed = (clock: { t: number }) => {
    const urls: string[] = [];
    const pem = ec.publicKey.export({ type: 'spki', format: 'pem' }) as string;
    const fetchText = async (u: string) => {
      urls.push(u);
      if (u === `${BASE}/${OLD}` || u === `${BASE}/${NEW}`) return pem;
      throw new Error('HTTP 404');
    };
    const gate = new Gate(testConfig(albEnv).auth.gate!, { fetchText, now: () => clock.t });
    return { gate, urls };
  };
  // Tokens are minted at the simulated time, so a day or an hour later they are still unexpired.
  const tok = (clock: { t: number }, kid: string, signed = true) => {
    const at = Math.floor(clock.t / 1000);
    const header = { alg: 'ES256', typ: 'JWT', kid, signer: ARN, iss: ISS, client: 'client-1', exp: at + 120 };
    const payload = { sub: 'alb-sub-1', email: 'dave@example.net', exp: at + 120 };
    const h = enc(header);
    const p = enc(payload);
    return `${h}.${p}.${enc(signed ? sign('sha256', Buffer.from(`${h}.${p}`), { key: ec.privateKey, dsaEncoding: 'ieee-p1363' }) : randomBytes(64))}`;
  };

  it('8 junk key ids a minute from one address for an hour: a real user with a new key id signs in on the first try, and the known key never stops working', async () => {
    const clock = { t: Date.now() };
    const { gate } = keyed(clock);
    const v = async (kid: string, signed: boolean, from: string) => asText(await gate.verify({ 'x-amzn-oidc-data': tok(clock, kid, signed) }, from));
    assert.equal(await v(OLD, true, '10.0.0.9'), 'ok');
    let firstNewOk = -1;
    let oldFailures = 0;
    for (let s = 0; s < 3600; s++) {
      clock.t += 1000;
      if (s % 60 === 0) for (let j = 0; j < 8; j++) await v(`junk-${s}-${j}`, false, '203.0.113.7');
      if (s % 10 === 0 && firstNewOk < 0 && (await v(NEW, true, '10.0.0.10')) === 'ok') firstNewOk = s;
      if (s % 300 === 0 && (await v(OLD, true, '10.0.0.9')) !== 'ok') oldFailures++;
    }
    assert.equal(firstNewOk, 0, 'the new key id was fetched the first time it was asked for');
    assert.equal(oldFailures, 0);
  });

  it('a key older than a day is still served when the budget is spent by junk from many addresses; it is refreshed when there is budget', async () => {
    const clock = { t: Date.now() };
    const { gate, urls } = keyed(clock);
    const v = async (kid: string, signed: boolean, from: string) => asText(await gate.verify({ 'x-amzn-oidc-data': tok(clock, kid, signed) }, from));
    assert.equal(await v(OLD, true, '10.0.0.9'), 'ok');
    clock.t += 86_400_000 + 1000;
    for (let i = 0; i < 16; i++) await v(`junk-${i}`, false, `192.0.2.${i}`);
    assert.equal(urls.length, 1 + ALB_KEY_LIMITS.fetchesPerWindow);
    assert.equal(await v(OLD, true, '10.0.0.9'), 'ok', 'served from the day-old cache, no fetch');
    assert.equal(urls.length, 1 + ALB_KEY_LIMITS.fetchesPerWindow);
    clock.t += 61_000;
    assert.equal(await v(OLD, true, '10.0.0.9'), 'ok');
    assert.equal(urls.length, 2 + ALB_KEY_LIMITS.fetchesPerWindow, 'refreshed once the budget was back');
  });

  it('even with the whole global budget spent by junk from many addresses, a new key id is a 503 to retry (not a counted 401) and goes through when the minute turns', async () => {
    const clock = { t: Date.now() };
    const { gate } = keyed(clock);
    const v = async (kid: string, signed: boolean, from: string) => gate.verify({ 'x-amzn-oidc-data': tok(clock, kid, signed) }, from);
    for (let i = 0; i < 8; i++) await v(`junk-${i}`, false, `192.0.2.${i}`);
    const r = await v(NEW, true, '10.0.0.10');
    assert.ok(!r.ok && r.status === 503, asText(r));
    clock.t += 61_000;
    assert.equal(asText(await v(NEW, true, '10.0.0.10')), 'ok');
  });

  it('through POST /.well-known/security.txt (not a public route for POST, so the header is read): the same, and a real user on another address is not locked out', async () => {
    const ks = keyServer();
    const app = await buildApp({ config: testConfig(albEnv), deps: fakeDeps(), logger: false, gateFetch: ks.fetch });
    try {
      for (let i = 0; i < 8; i++) await app.inject({ method: 'POST', url: '/.well-known/security.txt', remoteAddress: '203.0.113.7', headers: { 'x-amzn-oidc-data': albToken({ kid: junk(), signed: false }) } });
      const real = await app.inject({ method: 'GET', url: '/v1/status', remoteAddress: '10.0.0.10', headers: { 'x-amzn-oidc-data': albToken() } });
      assert.equal(real.statusCode, 200, real.body);
    } finally {
      await app.close();
    }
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

  it('Google is recognized however the issuer is spelled: no list is a 403, an unverified email is a 401', async () => {
    const open = gateOf({ AUTH_ALB_CLIENT_ID: '', AUTH_ALB_ISSUER: '' });
    const listed = gateOf({ AUTH_ALB_CLIENT_ID: '', AUTH_ALB_ISSUER: '', AUTH_ALLOWED_DOMAINS: 'example.net' });
    for (const iss of ['https://accounts.google.com/', 'https://ACCOUNTS.google.com', 'https://accounts.google.com:443', 'accounts.google.com']) {
      const t = albToken({ iss, payload: { email: 'anyone@gmail.com', hd: 'example.net' } });
      const r = await open.gate.verify({ 'x-amzn-oidc-data': t });
      assert.ok(!r.ok && r.status === 403, `${iss}: ${JSON.stringify(r)}`);
      const unverified = await listed.gate.verify({ 'x-amzn-oidc-data': albToken({ iss, payload: { email: 'a@example.net', hd: 'example.net', email_verified: false } }) });
      assert.ok(!unverified.ok && unverified.status === 401, `${iss}: ${JSON.stringify(unverified)}`);
    }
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
