/**
 * The claim table per gate preset (the backbone plan, section C): what the gate takes from each signed token for a person
 * (issuer and subject, the key; the organization claim; Entra app roles; the guest flag), and that the owner id it has
 * always given an account (GateUser.id, the PERSIST_DIR folder) is unchanged. Tokens are minted with generated keys in
 * each gate's documented format; the key URLs are the real vendor URLs, answered in memory.
 *
 * The ids below were printed by the gate at d7b46f7 (before these fields existed) for the same claims.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';
import { Gate, type GateUser } from '../src/http/gate.js';
import { personPrincipal } from '../src/principal.js';
import { albTok, APP_ID, cfTok, ENTRA_V2, entraTok, fetched, fetchText, GATE_ENV as ENV, googleTok, iapTok, jwk, KEY_DOCS as DOCS, mint, now, OTHER_TENANT, rsa, TENANT } from './gate-tokens.js';

/** Unsigned identity headers any client could send: never read, whatever they say. */
const FORGED = { 'x-forwarded-email': 'boss@example.net', 'x-forwarded-user': 'boss', 'x-amzn-oidc-identity': 'boss-sub', 'x-ms-client-principal-id': 'boss-oid', 'x-goog-authenticated-user-email': 'accounts.google.com:boss@example.net' };

interface Row {
  name: string;
  env: keyof typeof ENV;
  header: string;
  token: () => string;
  /** the owner id the gate gave this account at d7b46f7 */
  id: string;
  want: Omit<GateUser, 'id'>;
}

const ROWS: Row[] = [
  {
    name: 'alb, Entra: the signed header iss (pinned) holds the tenant; sub is pairwise; roles in the token are not read',
    env: 'alb', header: 'x-amzn-oidc-data',
    token: () => albTok({}, { sub: 'alb-sub-1', email: 'Dave@Example.net', name: 'Dave', roles: ['BackScatteR.Admin'] }),
    id: 'u42fb27ebac2f792',
    want: { email: 'dave@example.net', name: 'Dave', issuer: ENTRA_V2, subject: 'alb-sub-1', org: { kind: 'entra_tenant', id: TENANT }, roles: [], guest: false },
  },
  {
    name: 'alb, Google: accounts.google.com, sub, hd with a verified email',
    env: 'albGoogle', header: 'x-amzn-oidc-data',
    token: () => albTok({ iss: 'https://accounts.google.com' }, { sub: '1076915035000615071511', email: 'dave@example.net', email_verified: true, hd: 'example.net', name: 'Dave' }),
    id: 'u060beca9a1fe437',
    want: { email: 'dave@example.net', name: 'Dave', issuer: 'https://accounts.google.com', subject: '1076915035000615071511', org: { kind: 'google_domain', id: 'example.net' }, roles: [], guest: false },
  },
  {
    name: 'alb, Google spelled without a scheme (no issuer pinned): one issuer for Google',
    env: 'albAny', header: 'x-amzn-oidc-data',
    token: () => albTok({ iss: 'accounts.google.com' }, { sub: '1076915035000615071511', email: 'dave@example.net', email_verified: 'true', hd: 'EXAMPLE.net' }),
    id: 'ua0759a7f2623610',
    want: { email: 'dave@example.net', name: null, issuer: 'https://accounts.google.com', subject: '1076915035000615071511', org: { kind: 'google_domain', id: 'example.net' }, roles: [], guest: false },
  },
  {
    name: 'alb, another identity provider (no issuer pinned): the issuer as signed, the email domain only (weak)',
    env: 'albAny', header: 'x-amzn-oidc-data',
    token: () => albTok({ iss: 'https://idp.example.org' }, { sub: 'okta-7', email: 'tech@example.net' }),
    id: 'uc8f11118196d5f2',
    want: { email: 'tech@example.net', name: null, issuer: 'https://idp.example.org', subject: 'okta-7', org: { kind: 'email_domain', id: 'example.net' }, roles: [], guest: false },
  },
  {
    name: 'cloudflare: the team issuer, sub, the email domain only (weak), common_name as the name',
    env: 'cloudflare', header: 'cf-access-jwt-assertion',
    token: () => cfTok({ sub: 'cf-sub', email: 'Tech@Example.net', common_name: 'Tech' }),
    id: 'uf7bd712c9fc6946',
    want: { email: 'tech@example.net', name: 'Tech', issuer: 'https://gwi-test.cloudflareaccess.com', subject: 'cf-sub', org: { kind: 'email_domain', id: 'example.net' }, roles: [], guest: false },
  },
  {
    name: 'cloudflare service token: common_name is the subject, no email, no organization claim',
    env: 'cloudflare', header: 'cf-access-jwt-assertion',
    token: () => cfTok({ common_name: 'svc-token-1' }),
    id: 'u802c2fd903d602b',
    want: { email: null, name: 'svc-token-1', issuer: 'https://gwi-test.cloudflareaccess.com', subject: 'svc-token-1', org: { kind: 'none' }, roles: [], guest: false },
  },
  {
    name: 'iap: cloud.google.com/iap, sub, hd',
    env: 'iap', header: 'x-goog-iap-jwt-assertion',
    token: () => iapTok({ sub: 'accounts.google.com:1', email: 'tech@example.net', hd: 'example.net' }),
    id: 'u881d4525ba32802',
    want: { email: 'tech@example.net', name: null, issuer: 'https://cloud.google.com/iap', subject: 'accounts.google.com:1', org: { kind: 'google_domain', id: 'example.net' }, roles: [], guest: false },
  },
  {
    name: 'iap without hd (an address on the list): no organization claim',
    env: 'iapEmails', header: 'x-goog-iap-jwt-assertion',
    token: () => iapTok({ sub: 'accounts.google.com:2', email: 'tech@gmail.com' }),
    id: 'u88f47524621e256',
    want: { email: 'tech@gmail.com', name: null, issuer: 'https://cloud.google.com/iap', subject: 'accounts.google.com:2', org: { kind: 'none' }, roles: [], guest: false },
  },
  {
    name: 'oidc, Entra: oid is the subject (not the pairwise sub), tid the tenant, app roles read and cleaned, groups ignored',
    env: 'oidc', header: 'authorization',
    token: () => entraTok({ oid: 'oid-1', sub: 'pairwise', preferred_username: 'Dave@Example.net', name: 'Dave', roles: ['BackScatteR.Admin', 'Reader', 'Reader', 'has space', 7, 'x'.repeat(200)], groups: ['g1', 'g2'] }),
    id: 'ua2cdd3394b12626',
    want: { email: 'dave@example.net', name: 'Dave', issuer: ENTRA_V2, subject: 'oid-1', org: { kind: 'entra_tenant', id: TENANT }, roles: ['BackScatteR.Admin', 'Reader'], guest: false },
  },
  {
    name: 'oidc, Entra v1 token: the same person as the v2 one (one issuer per tenant, same oid)',
    env: 'oidc', header: 'authorization',
    token: () => entraTok({ oid: 'oid-1', upn: 'dave@example.net' }, true),
    id: 'ua2cdd3394b12626',
    want: { email: 'dave@example.net', name: null, issuer: ENTRA_V2, subject: 'oid-1', org: { kind: 'entra_tenant', id: TENANT }, roles: [], guest: false },
  },
  {
    name: 'oidc, Entra guest: idp names another tenant',
    env: 'oidc', header: 'authorization',
    token: () => entraTok({ oid: 'oid-guest', email: 'visitor@partner.example', idp: `https://sts.windows.net/${OTHER_TENANT}/` }),
    id: 'u72521eb5d626ebb',
    want: { email: 'visitor@partner.example', name: null, issuer: ENTRA_V2, subject: 'oid-guest', org: { kind: 'entra_tenant', id: TENANT }, roles: [], guest: true },
  },
  {
    name: 'oidc, Entra member whose idp is the issuer itself: not a guest',
    env: 'oidc', header: 'authorization',
    token: () => entraTok({ oid: 'oid-2', preferred_username: 'tech@example.net', idp: ENTRA_V2 }),
    id: 'u21713717bf2f854',
    want: { email: 'tech@example.net', name: null, issuer: ENTRA_V2, subject: 'oid-2', org: { kind: 'entra_tenant', id: TENANT }, roles: [], guest: false },
  },
  {
    name: 'oidc, Google: accounts.google.com, sub, hd (required)',
    env: 'oidc', header: 'authorization',
    token: () => googleTok({ sub: '1076915035000615071511', email: 'Dave@Example.net', hd: 'example.net', name: 'Dave', roles: ['BackScatteR.Admin'] }),
    id: 'u436517571db2e87',
    want: { email: 'dave@example.net', name: 'Dave', issuer: 'https://accounts.google.com', subject: '1076915035000615071511', org: { kind: 'google_domain', id: 'example.net' }, roles: [], guest: false },
  },
];

async function userOf(r: Row): Promise<GateUser> {
  const gate = new Gate(loadConfig({ LOG_LEVEL: 'silent', ...ENV[r.env] }).auth.gate!, { fetchText });
  const value = r.header === 'authorization' ? `Bearer ${r.token()}` : r.token();
  const res = await gate.verify({ ...FORGED, [r.header]: value });
  assert.ok(res.ok, `${r.name}: ${res.ok ? '' : res.reason}`);
  return res.user;
}

describe('the claim table per gate preset', () => {
  for (const r of ROWS) {
    it(r.name, async () => {
      const u = await userOf(r);
      const { id, ...rest } = u;
      assert.deepEqual(rest, r.want);
      assert.equal(id, r.id, 'the owner id is the one the gate has always given this account');
      const p = personPrincipal(u);
      assert.deepEqual([p.kind, p.ownerKey, p.orgId, p.person?.issuer, p.person?.subject], ['person', r.id, 'default', r.want.issuer, r.want.subject]);
    });
  }

  it('never an email as the key: the same email at Entra and at Google is two people', async () => {
    const atEntra = await userOf(ROWS.find((r) => r.name.startsWith('oidc, Entra: oid'))!);
    const atGoogle = await userOf(ROWS.find((r) => r.name.startsWith('oidc, Google'))!);
    assert.equal(atEntra.email, atGoogle.email);
    assert.notDeepEqual([atEntra.issuer, atEntra.subject], [atGoogle.issuer, atGoogle.subject]);
    assert.notEqual(atEntra.id, atGoogle.id);
  });

  it('the forged identity headers sent with every token above were never read, and keys came only from the fixed vendor URLs', () => {
    for (const r of ROWS) assert.notEqual(r.want.email, FORGED['x-forwarded-email']);
    assert.ok(fetched.length > 0);
    for (const url of new Set(fetched)) assert.ok(DOCS.has(url), `fetched only a vendor key URL: ${url}`);
  });

  it('a token that names its own key URL (jku, x5u, jwk) does not choose where the key comes from', async () => {
    const gate = new Gate(loadConfig({ LOG_LEVEL: 'silent', ...ENV.oidc }).auth.gate!, { fetchText });
    const before = fetched.length;
    const tok = mint('RS256', rsa.privateKey, { kid: 'entra1', jku: 'https://attacker.example/keys', x5u: 'https://attacker.example/cert', jwk: jwk(rsa.publicKey, 'entra1', 'RS256') }, { iss: ENTRA_V2, aud: APP_ID, tid: TENANT, oid: 'oid-3', preferred_username: 'tech@example.net', iat: now(), exp: now() + 600 });
    const res = await gate.verify({ authorization: `Bearer ${tok}` });
    assert.ok(res.ok, `verified with the tenant key from the fixed URL: ${res.ok ? '' : res.reason}`);
    assert.ok(fetched.slice(before).every((u) => DOCS.has(u)), 'nothing fetched from the token');
  });
});
