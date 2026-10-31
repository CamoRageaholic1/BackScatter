// API_KEYS_FILE, BEDROCK_API_KEY_FILE and VETRO_WEBHOOK_SECRET_FILE: the same pattern as
// ANTHROPIC_API_KEY_FILE (test/agent-anthropic.test.ts). A mounted secret is read at startup when the plain
// variable is empty; the variable wins when both are set; an unreadable or empty file fails startup with a
// message that names the setting and never the secret or the path.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { ConfigError, hashKey, loadConfig, redactedConfig, verifyApiKey } from '../src/config.js';
import { buildApp } from '../src/http/app.js';
import type { PlantProvider } from '../src/contract.js';
import type { Deps } from '../src/tools/types.js';
import { fakeDeps } from './service-doubles.js';

const FILE_KEY = 'file-key-0123456789abcdef';
const ENV_KEY = 'env-key-0123456789abcdef0';
const FILE_BEDROCK = 'bedrock-file-secret-0123456789';
const ENV_BEDROCK = 'bedrock-env-secret-0123456789';
const FILE_WEBHOOK = 'whfile_0123456789abcdef0123456789abcdef';
const ENV_WEBHOOK = 'whenv_0123456789abcdef0123456789abcdef0';
const MOCK_URL = 'http://127.0.0.1:9';

let dir: string;
const files: Record<string, string> = {};
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'bsx-secrets-'));
  const w = (name: string, text: string) => {
    files[name] = join(dir, name);
    writeFileSync(files[name], text, { mode: 0o600 });
  };
  w('keys', `${FILE_KEY}\n`);
  w('bedrock', `${FILE_BEDROCK}\n`);
  w('webhook', `${FILE_WEBHOOK}\n`);
  w('empty', '\n');
  files.missing = join(dir, 'missing');
});
after(() => rmSync(dir, { recursive: true, force: true }));

const throwsConfig = (env: Record<string, string>, re: RegExp, secrets: string[] = []) =>
  assert.throws(
    () => loadConfig(env),
    (e: unknown) => {
      assert.ok(e instanceof ConfigError);
      assert.ok(e.issues.some((i) => re.test(i)), e.issues.join('; '));
      const all = e.issues.join('\n') + e.message;
      for (const s of [...secrets, dir]) assert.ok(!all.includes(s), 'no secret and no path in the error');
      return true;
    },
  );

const bedrock = { AI_PROVIDER: 'bedrock_mantle', BEDROCK_MANTLE_BASE_URL: MOCK_URL, AGENT_ALLOW_NON_AWS: 'true' };

describe('API_KEYS_FILE', () => {
  it('reads the keys from a file (trailing newline trimmed); one per line or comma separated', () => {
    const c = loadConfig({ AUTH_MODE: 'apikey', API_KEYS_FILE: files.keys });
    assert.deepEqual(c.auth.keyHashes, [hashKey(FILE_KEY)]);
    writeFileSync(join(dir, 'two'), `${FILE_KEY}:read\n${ENV_KEY}\r\n`);
    const two = loadConfig({ AUTH_MODE: 'apikey', API_KEYS_FILE: join(dir, 'two') });
    assert.deepEqual(two.auth.keyHashes, [hashKey(FILE_KEY), hashKey(ENV_KEY)]);
    assert.deepEqual(two.auth.keyScopes[0], ['read']);
    assert.equal(loadConfig({ ...proxyGate(), API_KEYS_FILE: files.keys }).auth.keyHashes.length, 1);
  });

  it('both set: the variable wins and the file is not read', () => {
    const c = loadConfig({ AUTH_MODE: 'apikey', API_KEYS: ENV_KEY, API_KEYS_FILE: files.missing });
    assert.deepEqual(c.auth.keyHashes, [hashKey(ENV_KEY)]);
  });

  it('an empty or unreadable file fails startup without echoing anything', () => {
    throwsConfig({ AUTH_MODE: 'apikey', API_KEYS_FILE: files.empty }, /API_KEYS_FILE is empty/);
    throwsConfig({ AUTH_MODE: 'apikey', API_KEYS_FILE: files.missing }, /API_KEYS_FILE cannot be read/);
    throwsConfig({ AUTH_MODE: 'apikey' }, /needs at least one key in API_KEYS/);
  });

  it('keys from a file are checked like keys from the variable, without echoing them', () => {
    writeFileSync(join(dir, 'short'), 'short-key\n');
    throwsConfig({ AUTH_MODE: 'apikey', API_KEYS_FILE: join(dir, 'short') }, /shorter than 16 characters/, ['short-key']);
  });

  it('a file of only separators or blank lines holds no keys and fails startup, naming the setting', () => {
    for (const [name, text] of [['sep', ','], ['sepnl', '\n,\n'], ['crlfsep', ' , \r\n,\r\n'], ['blanksep', '\n\n  ,\n\n']] as const) {
      writeFileSync(join(dir, name), text);
      throwsConfig({ AUTH_MODE: 'apikey', API_KEYS_FILE: join(dir, name) }, /^API_KEYS_FILE holds no keys/);
      throwsConfig({ ...proxyGate(), API_KEYS_FILE: join(dir, name) }, /^API_KEYS_FILE holds no keys/);
    }
    // Only blank lines: nothing is left after trimming, so it is reported as empty.
    writeFileSync(join(dir, 'blank'), '\n\n  \r\n');
    throwsConfig({ AUTH_MODE: 'apikey', API_KEYS_FILE: join(dir, 'blank') }, /^API_KEYS_FILE is empty/);
  });

  it('the plain variable with only separators holds no keys and fails startup (and does not fall back to the file)', () => {
    throwsConfig({ AUTH_MODE: 'apikey', API_KEYS: ',' }, /^API_KEYS holds no keys/);
    throwsConfig({ AUTH_MODE: 'apikey', API_KEYS: ' , ,, ' }, /^API_KEYS holds no keys/);
    throwsConfig({ ...proxyGate(), API_KEYS: ',' }, /^API_KEYS holds no keys/);
    throwsConfig({ AUTH_MODE: 'apikey', API_KEYS: ',', API_KEYS_FILE: files.keys }, /^API_KEYS holds no keys/);
  });

  it('blank lines and CRLF line endings are skipped', () => {
    writeFileSync(join(dir, 'crlf'), `\r\n${FILE_KEY}\r\n\r\n   \r\n${ENV_KEY}:read\r\n`);
    const c = loadConfig({ AUTH_MODE: 'apikey', API_KEYS_FILE: join(dir, 'crlf') });
    assert.deepEqual(c.auth.keyHashes, [hashKey(FILE_KEY), hashKey(ENV_KEY)]);
    assert.deepEqual(c.auth.keyScopes[1], ['read']);
    writeFileSync(join(dir, 'mixed'), `${FILE_KEY},\n\n,${ENV_KEY}\r`);
    assert.deepEqual(loadConfig({ AUTH_MODE: 'apikey', API_KEYS_FILE: join(dir, 'mixed') }).auth.keyHashes, [hashKey(FILE_KEY), hashKey(ENV_KEY)]);
  });

  it('a line whose first non-space character is # is a comment, never a key', () => {
    writeFileSync(join(dir, 'comments'), `#prod-key-do-not-remove\n# rotated 2026-10-01, owner ops\n   #indented-comment-0123456789\r\n${FILE_KEY}\n`);
    const c = loadConfig({ AUTH_MODE: 'apikey', API_KEYS_FILE: join(dir, 'comments') });
    assert.deepEqual(c.auth.keyHashes, [hashKey(FILE_KEY)]);
    assert.equal(verifyApiKey(c, '#prod-key-do-not-remove').ok, false);
    writeFileSync(join(dir, 'onlycomments'), '#prod-key-do-not-remove\n# another comment\n');
    throwsConfig({ AUTH_MODE: 'apikey', API_KEYS_FILE: join(dir, 'onlycomments') }, /^API_KEYS_FILE holds no keys/, ['prod-key-do-not-remove']);
    // The plain variable follows the same rule.
    throwsConfig({ AUTH_MODE: 'apikey', API_KEYS: '#prod-key-do-not-remove' }, /^API_KEYS holds no keys/, ['prod-key-do-not-remove']);
    assert.deepEqual(loadConfig({ AUTH_MODE: 'apikey', API_KEYS: `# ops keys\n${ENV_KEY}` }).auth.keyHashes, [hashKey(ENV_KEY)]);
  });

  it('a # after a comma is not a comment: the entry is refused, not silently kept as a key', () => {
    writeFileSync(join(dir, 'hashentry'), `${FILE_KEY},#prod-key-do-not-remove\n`);
    throwsConfig({ AUTH_MODE: 'apikey', API_KEYS_FILE: join(dir, 'hashentry') }, /API_KEYS entry 2 starts with #/, ['prod-key-do-not-remove']);
    throwsConfig({ AUTH_MODE: 'apikey', API_KEYS: `${ENV_KEY}, #prod-key-do-not-remove` }, /API_KEYS entry 2 starts with #/, ['prod-key-do-not-remove']);
  });

  it('with zero keys the gate fails closed: a request is rejected even if validation were bypassed', async () => {
    const valid = loadConfig({ AUTH_MODE: 'apikey', API_KEYS: ENV_KEY, LOG_LEVEL: 'silent' });
    const config = { ...valid, auth: { ...valid.auth, keyHashes: [], keyIds: [], keyScopes: [] } };
    for (const k of [ENV_KEY, '', ',', '#prod-key-do-not-remove', undefined]) assert.equal(verifyApiKey(config, k).ok, false);
    const app = await buildApp({ config, deps: fakeDeps(), logger: false });
    try {
      for (const headers of [{}, { authorization: `Bearer ${ENV_KEY}` }, { 'x-api-key': ',' }, { authorization: 'Bearer ' }]) {
        const r = await app.inject({ method: 'GET', url: '/v1/status', headers });
        assert.equal(r.statusCode, 401, r.body);
      }
    } finally {
      await app.close();
    }
  });

  it('a file-sourced key authenticates, and appears nowhere in /v1/status or the printed config', async () => {
    const config = loadConfig({ AUTH_MODE: 'apikey', API_KEYS_FILE: files.keys, LOG_LEVEL: 'silent' });
    const app = await buildApp({ config, deps: fakeDeps(), logger: false });
    try {
      assert.equal((await app.inject({ method: 'GET', url: '/v1/status', headers: { authorization: 'Bearer wrong-key-0123456789abcdef' } })).statusCode, 401);
      const st = await app.inject({ method: 'GET', url: '/v1/status', headers: { authorization: `Bearer ${FILE_KEY}` } });
      assert.equal(st.statusCode, 200, st.body);
      assert.ok(!st.body.includes(FILE_KEY), 'not in /v1/status');
      assert.equal(st.json().config.auth.keys, 1, 'only a count');
      assert.ok(!JSON.stringify(redactedConfig(config)).includes(FILE_KEY));
    } finally {
      await app.close();
    }
  });
});

function proxyGate(): Record<string, string> {
  return { AUTH_MODE: 'proxy', AUTH_PROXY: 'oidc', AUTH_ENTRA_TENANT_ID: '11111111-1111-1111-1111-111111111111', AUTH_ENTRA_CLIENT_ID: '22222222-2222-2222-2222-222222222222', AUTH_ALLOWED_DOMAINS: 'example.net' };
}

describe('BEDROCK_API_KEY_FILE', () => {
  const base = { AUTH_MODE: 'apikey', API_KEYS: ENV_KEY, ...bedrock };

  it('reads the key from a file (trailing newline trimmed)', () => {
    assert.equal(loadConfig({ ...base, BEDROCK_API_KEY_FILE: files.bedrock }).ai.apiKey, FILE_BEDROCK);
  });

  it('both set: the variable wins and the file is not read', () => {
    assert.equal(loadConfig({ ...base, BEDROCK_API_KEY: ENV_BEDROCK, BEDROCK_API_KEY_FILE: files.missing }).ai.apiKey, ENV_BEDROCK);
  });

  it('an empty or unreadable file fails startup; a missing key names both settings', () => {
    throwsConfig({ ...base, BEDROCK_API_KEY_FILE: files.empty }, /BEDROCK_API_KEY_FILE is empty/);
    throwsConfig({ ...base, BEDROCK_API_KEY_FILE: files.missing }, /BEDROCK_API_KEY_FILE cannot be read/);
    throwsConfig(base, /AI_PROVIDER=bedrock_mantle needs BEDROCK_API_KEY/);
  });

  it('a file that is not used is not read (AI off)', () => {
    assert.doesNotThrow(() => loadConfig({ AUTH_MODE: 'apikey', API_KEYS: ENV_KEY, BEDROCK_API_KEY_FILE: files.missing }));
  });

  it('is shown only as keySet, in /v1/status and the printed config', async () => {
    const config = loadConfig({ ...base, BEDROCK_API_KEY_FILE: files.bedrock, LOG_LEVEL: 'silent' });
    assert.equal(redactedConfig(config).ai && (redactedConfig(config).ai as { keySet: boolean }).keySet, true);
    assert.ok(!JSON.stringify(redactedConfig(config)).includes(FILE_BEDROCK));
    const app = await buildApp({ config, deps: fakeDeps(), logger: false });
    try {
      const st = await app.inject({ method: 'GET', url: '/v1/status', headers: { authorization: `Bearer ${ENV_KEY}` } });
      assert.equal(st.statusCode, 200, st.body);
      assert.equal(st.json().config.ai.keySet, true);
      assert.ok(!st.body.includes(FILE_BEDROCK), 'a file-sourced key never appears in /v1/status');
    } finally {
      await app.close();
    }
  });
});

describe('VETRO_WEBHOOK_SECRET_FILE', () => {
  const base = { AUTH_MODE: 'apikey', API_KEYS: ENV_KEY, LOG_LEVEL: 'silent' };
  const events = [{ meta: { eventType: 'feature.updated' }, data: { vetro_id: '0000fake-0000-4000-8000-000000000001' } }];

  function spyDeps(): { deps: Deps; calls: () => number } {
    const d = fakeDeps();
    let n = 0;
    const spy: PlantProvider = {
      name: 'vetro', ready: true, status: 'spy',
      listRoutes: async () => [], getRoute: async () => { throw new Error('no'); }, findRoutes: async () => [],
      invalidate: () => { n++; },
    };
    return { deps: { ...d, providers: () => [...d.providers().filter((p) => p.name !== 'vetro'), spy] }, calls: () => n };
  }

  it('reads the secret from a file (trailing newline trimmed); the receiver accepts it and no other', async () => {
    const config = loadConfig({ ...base, VETRO_WEBHOOK_SECRET_FILE: files.webhook });
    assert.equal(config.vetroWebhook.secretHash?.equals(hashKey(FILE_WEBHOOK)), true);
    const spy = spyDeps();
    const app = await buildApp({ config, deps: spy.deps, logger: false });
    try {
      const ok = await app.inject({ method: 'POST', url: `/v1/vetro/webhook/${FILE_WEBHOOK}`, payload: events });
      assert.equal(ok.statusCode, 200, ok.body);
      assert.equal(spy.calls(), 1);
      const bad = await app.inject({ method: 'POST', url: `/v1/vetro/webhook/${ENV_WEBHOOK}`, payload: events });
      assert.equal(bad.statusCode, 404);
      assert.ok(!bad.body.includes(ENV_WEBHOOK));
    } finally {
      await app.close();
    }
  });

  it('both set: the variable wins and the file is not read', () => {
    const c = loadConfig({ ...base, VETRO_WEBHOOK_SECRET: ENV_WEBHOOK, VETRO_WEBHOOK_SECRET_FILE: files.missing });
    assert.equal(c.vetroWebhook.secretHash?.equals(hashKey(ENV_WEBHOOK)), true);
  });

  it('an empty or unreadable file fails startup without echoing anything', () => {
    throwsConfig({ ...base, VETRO_WEBHOOK_SECRET_FILE: files.empty }, /VETRO_WEBHOOK_SECRET_FILE is empty/);
    throwsConfig({ ...base, VETRO_WEBHOOK_SECRET_FILE: files.missing }, /VETRO_WEBHOOK_SECRET_FILE cannot be read/);
  });

  it('a file secret is validated like the variable (length, URL-safe) without echoing it', () => {
    writeFileSync(join(dir, 'shortwh'), 'tooshort\n');
    writeFileSync(join(dir, 'badwh'), `${'a'.repeat(31)}/\n`);
    throwsConfig({ ...base, VETRO_WEBHOOK_SECRET_FILE: join(dir, 'shortwh') }, /at least 32 characters/, ['tooshort']);
    throwsConfig({ ...base, VETRO_WEBHOOK_SECRET_FILE: join(dir, 'badwh') }, /URL safe/, ['a'.repeat(31)]);
  });

  it('a file-sourced secret never appears in /v1/status, the openapi document or the printed config', async () => {
    const config = loadConfig({ ...base, VETRO_WEBHOOK_SECRET_FILE: files.webhook });
    const app = await buildApp({ config, deps: fakeDeps(), logger: false });
    try {
      const st = await app.inject({ method: 'GET', url: '/v1/status', headers: { authorization: `Bearer ${ENV_KEY}` } });
      assert.equal(st.json().config.vetroWebhook, 'on');
      assert.ok(!st.body.includes(FILE_WEBHOOK), 'not in /v1/status');
      const spec = await app.inject({ method: 'GET', url: '/openapi.json', headers: { authorization: `Bearer ${ENV_KEY}` } });
      assert.ok(!spec.body.includes(FILE_WEBHOOK));
      assert.ok(!JSON.stringify(redactedConfig(config)).includes(FILE_WEBHOOK));
    } finally {
      await app.close();
    }
  });
});
