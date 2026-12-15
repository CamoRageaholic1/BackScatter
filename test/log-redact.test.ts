// LOG_LEVEL=trace writes no credential: the multipart plugin logs its busboy options with every request header at trace
// level, so every logged headers object is redacted whole (src/http/app.ts, the logger's redact paths).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildApp } from '../src/http/app.js';
import { fakeDeps, fakeSor, KEY, testConfig } from './service-doubles.js';

const COOKIE = 'gate_session=cookie-value-5f1d2c9a7e';
const OIDC = 'eyJhbGciOiJFUzI1NiJ9.oidc-claims-7a1c.signature-3b9e';
const CF = 'eyJhbGciOiJSUzI1NiJ9.cf-claims-c41a.signature-77de';
const IAP = 'eyJhbGciOiJFUzI1NiJ9.iap-claims-d00d.signature-1f2e';
const AAD = 'eyJ0eXAiOiJKV1QifQ.aad-claims-bead.signature-9c0c';

function multipart(fields: Record<string, string>, file: { name: string; data: Uint8Array }) {
  const boundary = 'redact0123456789';
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: application/octet-stream\r\n\r\n`), Buffer.from(file.data), Buffer.from(`\r\n--${boundary}--\r\n`));
  return { body: Buffer.concat(parts), type: `multipart/form-data; boundary=${boundary}` };
}

describe('logs at LOG_LEVEL=trace', () => {
  it('carry no API key, cookie or sign-in token, on uploads, asks and other requests', async () => {
    const lines: string[] = [];
    const app = await buildApp({ config: testConfig({ LOG_LEVEL: 'trace' }), deps: fakeDeps(), logStream: { write: (s: string) => void lines.push(s) }, auditStream: null });
    const secrets = { authorization: `Bearer ${KEY}`, cookie: COOKIE, 'x-amzn-oidc-data': OIDC, 'cf-access-jwt-assertion': CF, 'x-goog-iap-jwt-assertion': IAP, 'x-ms-token-aad-id-token': AAD };
    try {
      const up = multipart({ launch_m: '0' }, { name: 'a.sor', data: fakeSor({ comment: 'logged?' }) });
      const r = await app.inject({ method: 'POST', url: '/v1/traces', headers: { ...secrets, 'content-type': up.type }, payload: up.body });
      assert.equal(r.statusCode, 201, r.body);
      const ask = multipart({ note: 'hello', units: 'm' }, { name: 'b.sor', data: fakeSor({ comment: 'ask' }) });
      await app.inject({ method: 'POST', url: '/v1/ask', headers: { ...secrets, 'content-type': ask.type }, payload: ask.body });
      await app.inject({ method: 'GET', url: '/v1/status', headers: { 'x-api-key': KEY, cookie: COOKIE } });
      await app.inject({ method: 'GET', url: '/v1/status', headers: { authorization: 'Bearer wrong-key-0000000000' } });
    } finally {
      await app.close();
    }
    const log = lines.join('');
    assert.ok(log.includes('Providing options to busboy'), 'the plugin did log its options at trace level (the probe ran)');
    for (const v of [KEY, COOKIE, 'cookie-value-5f1d2c9a7e', OIDC, CF, IAP, AAD, 'wrong-key-0000000000']) assert.ok(!log.includes(v), `the log carries ${v.slice(0, 12)}...`);
    assert.ok(log.includes('[redacted]'));
  });
});
