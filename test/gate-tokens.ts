/**
 * Sign-in tokens for the gate tests, minted with keys generated here in each gate's documented format, and the vendor
 * key endpoints answered in memory (the gate fetches only the fixed vendor URLs). Not a test file.
 */
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';

export const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
export const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
export const rsa2 = generateKeyPairSync('rsa', { modulusLength: 2048 });
export const jwk = (k: KeyObject, kid: string, alg: string) => ({ ...(k.export({ format: 'jwk' }) as object), kid, alg, use: 'sig' });

export const TENANT = '11111111-2222-4333-8444-555555555555';
export const OTHER_TENANT = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
export const APP_ID = '99999999-8888-4777-8666-555555555555';
export const GCLIENT = '123456789012-abcdefghijklmnop.apps.googleusercontent.com';
export const ARN = 'arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/backscatter/0123456789abcdef';
export const ALB_KID = '12345678-1234-1234-1234-123456789012';
export const CF_AUD = 'a'.repeat(64);
export const IAP_AUD = '/projects/123456/global/backendServices/987654';
export const ENTRA_V2 = `https://login.microsoftonline.com/${TENANT}/v2.0`;
export const ENTRA_V1 = `https://sts.windows.net/${TENANT}/`;

export const now = () => Math.floor(Date.now() / 1000);
const enc = (x: object | Buffer, pad = false) => {
  const t = (Buffer.isBuffer(x) ? x : Buffer.from(JSON.stringify(x))).toString('base64url');
  return pad ? t + '='.repeat((4 - (t.length % 4)) % 4) : t;
};
export function mint(alg: 'ES256' | 'RS256', key: KeyObject, header: object, payload: object, pad = false): string {
  const h = enc({ alg, ...header }, pad);
  const p = enc(payload, pad);
  const data = Buffer.from(`${h}.${p}`);
  const sig = alg === 'ES256' ? sign('sha256', data, { key, dsaEncoding: 'ieee-p1363' }) : sign('sha256', data, key);
  return `${h}.${p}.${enc(sig, pad)}`;
}

export const KEY_DOCS = new Map<string, string>([
  [`https://public-keys.auth.elb.us-east-1.amazonaws.com/${ALB_KID}`, ec.publicKey.export({ type: 'spki', format: 'pem' }) as string],
  ['https://gwi-test.cloudflareaccess.com/cdn-cgi/access/certs', JSON.stringify({ keys: [jwk(rsa.publicKey, 'cf1', 'RS256')] })],
  ['https://www.gstatic.com/iap/verify/public_key-jwk', JSON.stringify({ keys: [jwk(ec.publicKey, 'iap1', 'ES256')] })],
  [`https://login.microsoftonline.com/${TENANT}/discovery/v2.0/keys`, JSON.stringify({ keys: [jwk(rsa.publicKey, 'entra1', 'RS256')] })],
  [`https://login.microsoftonline.com/${TENANT}/discovery/keys`, JSON.stringify({ keys: [jwk(rsa2.publicKey, 'entraV1', 'RS256')] })],
  ['https://www.googleapis.com/oauth2/v3/certs', JSON.stringify({ keys: [jwk(rsa.publicKey, 'g1', 'RS256')] })],
]);
/** Every URL the gate asked for, in order. */
export const fetched: string[] = [];
export const fetchText = async (url: string) => {
  fetched.push(url);
  const d = KEY_DOCS.get(url);
  if (d === undefined) throw new Error('HTTP 404');
  return d;
};

export const GATE_ENV = {
  alb: { AUTH_MODE: 'proxy', AUTH_PROXY: 'alb', AUTH_ALB_ARN: ARN, AUTH_ALB_ISSUER: ENTRA_V2 },
  albGoogle: { AUTH_MODE: 'proxy', AUTH_PROXY: 'alb', AUTH_ALB_ARN: ARN, AUTH_ALB_ISSUER: 'https://accounts.google.com', AUTH_ALLOWED_DOMAINS: 'example.net' },
  albAny: { AUTH_MODE: 'proxy', AUTH_PROXY: 'alb', AUTH_ALB_ARN: ARN, AUTH_ALLOWED_DOMAINS: 'example.net' },
  cloudflare: { AUTH_MODE: 'proxy', AUTH_PROXY: 'cloudflare', AUTH_CF_TEAM: 'gwi-test', AUTH_CF_AUD: CF_AUD },
  iap: { AUTH_MODE: 'proxy', AUTH_PROXY: 'iap', AUTH_IAP_AUDIENCE: IAP_AUD, AUTH_ALLOWED_DOMAINS: 'example.net' },
  iapEmails: { AUTH_MODE: 'proxy', AUTH_PROXY: 'iap', AUTH_IAP_AUDIENCE: IAP_AUD, AUTH_ALLOWED_EMAILS: 'tech@gmail.com' },
  oidc: { AUTH_MODE: 'proxy', AUTH_PROXY: 'oidc', AUTH_ENTRA_TENANT_ID: TENANT, AUTH_ENTRA_CLIENT_ID: APP_ID, AUTH_GOOGLE_CLIENT_ID: GCLIENT, AUTH_ALLOWED_DOMAINS: 'example.net', AUTH_ALLOWED_EMAILS: 'visitor@partner.example' },
} as const;

export const albTok = (header: object, payload: object) =>
  mint('ES256', ec.privateKey, { typ: 'JWT', kid: ALB_KID, signer: ARN, iss: ENTRA_V2, client: 'c', exp: now() + 120, ...header }, { exp: now() + 120, ...payload }, true);
export const cfTok = (payload: object) => mint('RS256', rsa.privateKey, { kid: 'cf1' }, { iss: 'https://gwi-test.cloudflareaccess.com', aud: [CF_AUD], iat: now(), exp: now() + 600, ...payload });
export const iapTok = (payload: object) => mint('ES256', ec.privateKey, { kid: 'iap1' }, { iss: 'https://cloud.google.com/iap', aud: IAP_AUD, iat: now(), exp: now() + 300, ...payload });
export const entraTok = (payload: object, v1 = false) =>
  mint('RS256', v1 ? rsa2.privateKey : rsa.privateKey, { kid: v1 ? 'entraV1' : 'entra1', typ: 'JWT' }, { iss: v1 ? ENTRA_V1 : ENTRA_V2, aud: APP_ID, tid: TENANT, iat: now(), nbf: now(), exp: now() + 3600, ...payload });
export const googleTok = (payload: object) => mint('RS256', rsa.privateKey, { kid: 'g1' }, { iss: 'https://accounts.google.com', aud: GCLIENT, email_verified: true, iat: now(), exp: now() + 3600, ...payload });
