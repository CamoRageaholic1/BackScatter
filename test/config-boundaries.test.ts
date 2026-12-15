// The configuration boundaries: what production refuses, what no single switch can loosen, and what the service
// says at startup. Each block names the review finding it closes.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createAnthropicClient } from '../src/agent/anthropic.js';
import { createModelClient } from '../src/agent/client.js';
import { aiEndpointAllowed, ConfigError, keyIdOf, loadConfig } from '../src/config.js';
import { isGoogleIssuer } from '../src/http/gate.js';
import { logStartupNotices, startupNotices } from '../src/http/startup.js';
import { KEY } from './service-doubles.js';

const quiet = { LOG_LEVEL: 'silent' };
const prod = { ...quiet, ENVIRONMENT: 'production', AUTH_MODE: 'apikey', API_KEYS: KEY };
const dev = { ...quiet, AUTH_MODE: 'apikey', API_KEYS: KEY };
const anthropic = { AI_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'sk-ant-example-0123456789' };
const bedrock = { AI_PROVIDER: 'bedrock_mantle', BEDROCK_API_KEY: 'bedrock-example-0123456789' };

function throwsConfig(env: Record<string, string>, re: RegExp, why?: string) {
  assert.throws(() => loadConfig(env), (e: unknown) => e instanceof ConfigError && re.test(e.message), why ?? re.source);
}

describe('one switch no longer unlocks the AI endpoint (ALLOW_INSECURE, AGENT_ALLOW_NON_AWS)', () => {
  it('AGENT_ALLOW_NON_AWS is refused in production, and ALLOW_INSECURE does not unlock it', () => {
    const env = { ...prod, ...bedrock, BEDROCK_MANTLE_BASE_URL: 'http://127.0.0.1:9999/v1', AGENT_ALLOW_NON_AWS: 'true' };
    throwsConfig(env, /AGENT_ALLOW_NON_AWS=true .*refused in production/);
    throwsConfig({ ...env, ALLOW_INSECURE: 'true' }, /AGENT_ALLOW_NON_AWS=true .*refused in production/, 'ALLOW_INSECURE must not unlock it');
    // The case that used to work: sign-in off and a plain-http AI host, from one switch
    throwsConfig({ ...env, AUTH_MODE: 'disabled', API_KEYS: '', ALLOW_INSECURE: 'true', HOST: '0.0.0.0' }, /AGENT_ALLOW_NON_AWS=true .*refused in production/);
  });

  it('outside production the test-double switch works as before', () => {
    const c = loadConfig({ ...dev, ...bedrock, BEDROCK_MANTLE_BASE_URL: 'http://127.0.0.1:9999/v1', AGENT_ALLOW_NON_AWS: 'true' });
    assert.equal(c.ai.baseUrl, 'http://127.0.0.1:9999/v1');
    assert.equal(c.ai.allowNonAws, true);
    const a = loadConfig({ ...dev, ...anthropic, ANTHROPIC_BASE_URL: 'http://127.0.0.1:9999', AGENT_ALLOW_NON_AWS: 'true' });
    assert.equal(a.ai.baseUrl, 'http://127.0.0.1:9999');
    assert.ok(createAnthropicClient(a) && createModelClient(loadConfig({ ...dev, ...bedrock, BEDROCK_MANTLE_BASE_URL: 'http://127.0.0.1:9999/v1', AGENT_ALLOW_NON_AWS: 'true' })));
  });

  it('ALLOW_INSECURE still lets sign-in be off in production, and does nothing else for the model client', () => {
    const c = loadConfig({ ...quiet, ENVIRONMENT: 'production', AUTH_MODE: 'disabled', ALLOW_INSECURE: 'true', ...anthropic });
    assert.equal(c.auth.mode, 'disabled');
    assert.equal(c.ai.allowNonAws, false);
    assert.equal(c.ai.pinHost, true);
    throwsConfig({ ...quiet, ENVIRONMENT: 'production', AUTH_MODE: 'disabled', ALLOW_INSECURE: 'true', ...anthropic, ANTHROPIC_BASE_URL: 'https://gateway.example.net' }, /ANTHROPIC_BASE_URL host gateway\.example\.net/);
  });
});

describe('the model client reaches the provider or a named host, over https, in production', () => {
  it('Anthropic: a stray https ANTHROPIC_BASE_URL is refused; api.anthropic.com and a named host are accepted', () => {
    throwsConfig({ ...prod, ...anthropic, ANTHROPIC_BASE_URL: 'https://gateway.example.net/v1' }, /ANTHROPIC_BASE_URL host gateway\.example\.net is not api\.anthropic\.com and is not named in AI_ALLOWED_HOSTS/);
    throwsConfig({ ...prod, ...anthropic, ANTHROPIC_BASE_URL: 'https://api.anthropic.com.evil.example' }, /ANTHROPIC_BASE_URL host/);
    assert.equal(loadConfig({ ...prod, ...anthropic }).ai.baseUrl, 'https://api.anthropic.com');
    assert.equal(loadConfig({ ...prod, ...anthropic, ANTHROPIC_BASE_URL: 'https://api.anthropic.com/' }).ai.baseUrl, 'https://api.anthropic.com');
    const named = loadConfig({ ...prod, ...anthropic, ANTHROPIC_BASE_URL: 'https://Gateway.example.net', AI_ALLOWED_HOSTS: 'gateway.example.net' });
    assert.equal(named.ai.baseUrl, 'https://Gateway.example.net');
    assert.deepEqual(named.ai.allowedHosts, ['gateway.example.net']);
    // A port is part of the host: naming the host alone does not name another port
    throwsConfig({ ...prod, ...anthropic, ANTHROPIC_BASE_URL: 'https://gateway.example.net:8443', AI_ALLOWED_HOSTS: 'gateway.example.net' }, /ANTHROPIC_BASE_URL host gateway\.example\.net:8443/);
    assert.ok(loadConfig({ ...prod, ...anthropic, ANTHROPIC_BASE_URL: 'https://gateway.example.net:8443', AI_ALLOWED_HOSTS: 'gateway.example.net:8443' }));
  });

  it('plain http is never allowed in production, even for a named host', () => {
    throwsConfig({ ...prod, ...anthropic, ANTHROPIC_BASE_URL: 'http://gateway.example.net', AI_ALLOWED_HOSTS: 'gateway.example.net' }, /ANTHROPIC_BASE_URL must be https/);
    throwsConfig({ ...prod, ...bedrock, BEDROCK_MANTLE_BASE_URL: 'http://gateway.example.net/v1', AI_ALLOWED_HOSTS: 'gateway.example.net' }, /BEDROCK_MANTLE_BASE_URL must be/);
  });

  it('Bedrock Mantle: the AWS address, or an https address on a named host; nothing else', () => {
    assert.ok(loadConfig({ ...prod, ...bedrock }));
    throwsConfig({ ...prod, ...bedrock, BEDROCK_MANTLE_BASE_URL: 'https://gateway.example.net/v1' }, /BEDROCK_MANTLE_BASE_URL must be .*AI_ALLOWED_HOSTS/);
    const c = loadConfig({ ...prod, ...bedrock, BEDROCK_MANTLE_BASE_URL: 'https://gateway.example.net/v1', AI_ALLOWED_HOSTS: 'gateway.example.net' });
    assert.equal(c.ai.baseUrl, 'https://gateway.example.net/v1');
  });

  it('AI_ALLOWED_HOSTS takes host names only', () => {
    for (const bad of ['https://gateway.example.net', 'gateway.example.net/v1', '*.example.net', 'user@gateway.example.net', 'gate way.example.net']) {
      throwsConfig({ ...prod, AI_ALLOWED_HOSTS: bad }, /AI_ALLOWED_HOSTS entry/, bad);
    }
    assert.deepEqual(loadConfig({ ...prod, AI_ALLOWED_HOSTS: 'A.example.net, a.example.net:443, b.example.net:8443' }).ai.allowedHosts, ['a.example.net', 'b.example.net:8443']);
  });

  it('outside production an Anthropic gateway on https keeps working without a list', () => {
    const c = loadConfig({ ...dev, ...anthropic, ANTHROPIC_BASE_URL: 'https://gateway.example.net' });
    assert.equal(c.ai.baseUrl, 'https://gateway.example.net');
    assert.ok(createAnthropicClient(c));
  });

  it('the clients check again where they are built, so a hand-made config cannot reach another host', () => {
    const c = loadConfig({ ...prod, ...anthropic });
    const stray = { ...c, ai: { ...c.ai, baseUrl: 'https://gateway.example.net' } };
    assert.throws(() => createAnthropicClient(stray), /outside api\.anthropic\.com/);
    const plain = { ...c, ai: { ...c.ai, baseUrl: 'http://api.anthropic.com' } };
    assert.throws(() => createAnthropicClient(plain), /outside api\.anthropic\.com/);
    const b = loadConfig({ ...prod, ...bedrock });
    assert.throws(() => createModelClient({ ...b, ai: { ...b.ai, baseUrl: 'https://gateway.example.net/v1' } }), /non Bedrock Mantle/);
    assert.ok(createModelClient({ ...b, ai: { ...b.ai, baseUrl: 'https://gateway.example.net/v1', allowedHosts: ['gateway.example.net'] } }));
    assert.ok(!aiEndpointAllowed({ provider: 'anthropic', baseUrl: 'https://user:pw@api.anthropic.com', allowNonAws: false, allowedHosts: [], pinHost: true }));
  });
});

describe('the test-only gate switches are refused in production in every auth mode', () => {
  it('AUTH_ALLOW_TEST_ENDPOINTS alone, and AUTH_KEYS_URL, with apikey, local, lan, disabled and proxy', () => {
    const modes: Array<Record<string, string>> = [
      { AUTH_MODE: 'apikey', API_KEYS: KEY },
      { AUTH_MODE: 'local' },
      { AUTH_MODE: 'lan', LAN_HOSTS: '192.0.2.10' },
      { AUTH_MODE: 'disabled', ALLOW_INSECURE: 'true' },
      { AUTH_MODE: 'proxy', AUTH_PROXY: 'cloudflare', AUTH_CF_TEAM: 'example', AUTH_CF_AUD: 'a'.repeat(64) },
    ];
    for (const m of modes) {
      throwsConfig({ ...quiet, ENVIRONMENT: 'production', ...m, AUTH_ALLOW_TEST_ENDPOINTS: 'true' }, /AUTH_ALLOW_TEST_ENDPOINTS=true .*refused in production/, `${m.AUTH_MODE} alone`);
      throwsConfig({ ...quiet, ENVIRONMENT: 'production', ...m, AUTH_KEYS_URL: 'http://127.0.0.1:9/certs' }, /AUTH_KEYS_URL .*refused in production/, `${m.AUTH_MODE} url`);
      throwsConfig({ ...quiet, ENVIRONMENT: 'production', ...m, AUTH_ALLOW_TEST_ENDPOINTS: 'true', AUTH_KEYS_URL: 'http://127.0.0.1:9/certs' }, /refused in production/, `${m.AUTH_MODE} both`);
    }
  });

  it('outside production they are accepted, as the gate tests use them', () => {
    assert.ok(loadConfig({ ...dev, AUTH_ALLOW_TEST_ENDPOINTS: 'true' }));
    const c = loadConfig({ ...quiet, AUTH_MODE: 'proxy', AUTH_PROXY: 'cloudflare', AUTH_CF_TEAM: 'example', AUTH_CF_AUD: 'a'.repeat(64), AUTH_ALLOW_TEST_ENDPOINTS: 'true', AUTH_KEYS_URL: 'http://127.0.0.1:9/certs' });
    assert.equal(c.testEndpoints, true);
  });
});

describe('ENVIRONMENT unset on a reachable address is refused', () => {
  it('refuses HOST that is not loopback with no ENVIRONMENT, naming the fix', () => {
    for (const host of ['0.0.0.0', '192.0.2.10', '::', 'backscatter.example.com']) {
      throwsConfig({ ...dev, HOST: host }, /ENVIRONMENT is not set\. Set ENVIRONMENT=production/, host);
    }
  });

  it('accepts loopback with no ENVIRONMENT, and any HOST once ENVIRONMENT is said', () => {
    for (const host of [undefined, '127.0.0.1', 'localhost', '::1']) assert.ok(loadConfig({ ...dev, ...(host ? { HOST: host } : {}) }), String(host));
    assert.equal(loadConfig({ ...dev, HOST: '0.0.0.0', ENVIRONMENT: 'production' }).environment, 'production');
    assert.equal(loadConfig({ ...dev, HOST: '0.0.0.0', ENVIRONMENT: 'development' }).environment, 'development');
    assert.equal(loadConfig({ ...dev }).environment, 'development');
  });

  it('the stdio MCP and CLI entry points are not affected', () => {
    assert.ok(loadConfig({ ...quiet, HOST: '0.0.0.0' }, { local: true }));
  });

  it('the documented Docker, Compose and EKS paths all set ENVIRONMENT=production themselves', () => {
    const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
    assert.match(read('Dockerfile'), /ENVIRONMENT=production/);
    assert.match(read('docker-compose.yml'), /ENVIRONMENT: production/);
    assert.match(read('deploy/eks/templates/deployment.yaml'), /name: ENVIRONMENT\s+value: production/);
  });

  it('an explicit development bind on a reachable address is allowed but warned about at startup', () => {
    const c = loadConfig({ ...dev, HOST: '0.0.0.0', ENVIRONMENT: 'development' });
    const n = startupNotices(c).filter((x) => x.level === 'warn');
    assert.ok(n.some((x) => /PROTECTION OFF: ENVIRONMENT=development with HOST=0\.0\.0\.0/.test(x.msg)), JSON.stringify(n));
  });
});

describe('the ALB preset in production needs the issuer and the client pinned', () => {
  const ARN = 'arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/backscatter/0123456789abcdef';
  const TENANT = '11111111-2222-4333-8444-555555555555';
  const ISS = `https://login.microsoftonline.com/${TENANT}/v2.0`;
  const alb = { ...quiet, AUTH_MODE: 'proxy', AUTH_PROXY: 'alb', AUTH_ALB_ARN: ARN };

  it('refuses a missing issuer and a missing client id', () => {
    throwsConfig({ ...alb, ENVIRONMENT: 'production' }, /needs AUTH_ALB_ISSUER/);
    throwsConfig({ ...alb, ENVIRONMENT: 'production' }, /needs AUTH_ALB_CLIENT_ID/);
    throwsConfig({ ...alb, ENVIRONMENT: 'production', AUTH_ALB_ISSUER: ISS }, /needs AUTH_ALB_CLIENT_ID/);
    throwsConfig({ ...alb, ENVIRONMENT: 'production', AUTH_ALB_CLIENT_ID: 'client-1' }, /needs AUTH_ALB_ISSUER/);
    const c = loadConfig({ ...alb, ENVIRONMENT: 'production', AUTH_ALB_ISSUER: ISS, AUTH_ALB_CLIENT_ID: 'client-1' });
    assert.deepEqual(c.auth.gate?.alb?.clients, ['client-1']);
    assert.deepEqual(c.auth.gate?.alb?.issuers, [ISS]);
  });

  it('outside production the pins stay optional, and startup says they are off', () => {
    const c = loadConfig({ ...alb });
    const msgs = startupNotices(c).map((x) => x.msg);
    assert.ok(msgs.some((m) => /AUTH_ALB_ISSUER is not set/.test(m)), msgs.join('\n'));
    assert.ok(msgs.some((m) => /AUTH_ALB_CLIENT_ID is not set/.test(m)), msgs.join('\n'));
  });

  it('a Google issuer needs an allowed domain or address list, in production or not', () => {
    const g = { ...alb, ENVIRONMENT: 'production', AUTH_ALB_ISSUER: 'https://accounts.google.com', AUTH_ALB_CLIENT_ID: 'c.apps.googleusercontent.com' };
    throwsConfig(g, /includes Google: set AUTH_ALLOWED_DOMAINS/);
    throwsConfig({ ...alb, AUTH_ALB_ISSUER: 'https://accounts.google.com' }, /includes Google: set AUTH_ALLOWED_DOMAINS/);
    assert.ok(loadConfig({ ...g, AUTH_ALLOWED_DOMAINS: 'example.com' }));
    assert.ok(loadConfig({ ...g, AUTH_ALLOWED_EMAILS: 'dave@example.com' }));
  });
});

describe('startup notices', () => {
  it('log the AI endpoint host and each switched-off protection once, and nothing secret', () => {
    const c = loadConfig({ ...quiet, ENVIRONMENT: 'production', AUTH_MODE: 'disabled', ALLOW_INSECURE: 'true', HOST: '0.0.0.0', ...anthropic, ANTHROPIC_BASE_URL: 'https://gateway.example.net/secret/path', AI_ALLOWED_HOSTS: 'gateway.example.net' });
    const lines: string[] = [];
    logStartupNotices({ info: (m) => lines.push(`info ${m}`), warn: (m) => lines.push(`warn ${m}`) }, c);
    assert.ok(lines.includes('info AI endpoint: anthropic at gateway.example.net; AI_ALLOWED_HOSTS names gateway.example.net'), lines.join('\n'));
    assert.equal(lines.filter((l) => /AUTH_MODE=disabled: no sign-in/.test(l)).length, 1);
    assert.equal(lines.filter((l) => /ALLOW_INSECURE=true: the Host-name check is skipped/.test(l)).length, 1);
    assert.ok(lines.every((l) => !l.includes('sk-ant') && !l.includes('/secret/path')), 'no key, no URL path');
  });

  it('say nothing about protections on a normal configuration, and name the host with the AI off', () => {
    // A normal production configuration names an admin key; without one the only line is the no-admin info line (below).
    const withAdmin = { ...prod, API_KEYS: `${KEY},${KEY}-admin:admin` };
    const adminLine = { level: 'info', msg: `API keys with the admin scope: ${keyIdOf(`${KEY}-admin`)}` };
    assert.deepEqual(startupNotices(loadConfig({ ...withAdmin })), [adminLine]);
    const n = startupNotices(loadConfig({ ...withAdmin, ...bedrock }));
    assert.deepEqual(n, [{ level: 'info', msg: 'AI endpoint: bedrock_mantle at bedrock-mantle.us-east-1.api.aws' }, adminLine]);
  });

  it('name the admin keys by key id only, and say in production when nobody is an admin: a warning with a database (the admin routes need one), else info', () => {
    const msgs = startupNotices(loadConfig({ ...prod, API_KEYS: `${KEY}:read+admin` })).map((x) => x.msg).join('\n');
    assert.ok(msgs.includes(keyIdOf(KEY)) && !msgs.includes(KEY), 'the key id, never the key');
    assert.deepEqual(startupNotices(loadConfig({ ...prod })), [{ level: 'info', msg: 'No admin is configured: nobody can use /v1/admin. Give an API key :admin in API_KEYS (docs/auth.md, Roles)' }]);
    assert.deepEqual(startupNotices(loadConfig({ ...dev })), [], 'not outside production');
    const blobDir = mkdtempSync(join(tmpdir(), 'bsx-noadmin-'));
    try {
      const db = { DATABASE_URL: 'postgres://bsx@db.internal.example/bsx', BLOB_DIR: blobDir };
      const noAdmin = (env: Record<string, string>) => startupNotices(loadConfig({ ...prod, ...db, ...env })).filter((x) => /^No admin is configured/.test(x.msg));
      assert.deepEqual(noAdmin({}), [{ level: 'warn', msg: 'No admin is configured: nobody can see the usage statistics, list people, turn an account off or erase one (/v1/admin). Give an API key :admin in API_KEYS (docs/auth.md, Roles)' }]);
      assert.deepEqual(noAdmin({ API_KEYS: `${KEY},${KEY}-admin:admin` }), [], 'an admin key: nothing to say');
    } finally {
      rmSync(blobDir, { recursive: true, force: true });
    }
  });

  it('flag the test-double switch outside production', () => {
    const c = loadConfig({ ...dev, ...bedrock, BEDROCK_MANTLE_BASE_URL: 'http://127.0.0.1:9999/v1', AGENT_ALLOW_NON_AWS: 'true' });
    assert.ok(startupNotices(c).some((x) => x.level === 'warn' && /AGENT_ALLOW_NON_AWS=true: the model client may talk to any host/.test(x.msg)));
  });
});

describe('AUTH_MODE=local on a reachable address reminds at startup', () => {
  it('is one info line saying what to check, not a warning (every container is bound wide, and Compose is the safe case)', () => {
    const wide = loadConfig({ ...quiet, ENVIRONMENT: 'production', AUTH_MODE: 'local', HOST: '0.0.0.0' });
    const n = startupNotices(wide);
    assert.equal(n.filter((x) => x.level === 'warn').length, 0);
    const info = n.filter((x) => x.level === 'info');
    assert.equal(info.length, 1);
    assert.match(info[0].msg, /^AUTH_MODE=local is bound to HOST=0\.0\.0\.0 and accepts any peer on a private network address\. Check how the container's port is published: it must be 127\.0\.0\.1:8080:8080/);
    assert.deepEqual(startupNotices(loadConfig({ ...quiet, AUTH_MODE: 'local' })), []);
  });
});

describe('Google issuers are recognized by host name, not by exact string', () => {
  const spellings = ['https://accounts.google.com', 'https://accounts.google.com/', 'https://ACCOUNTS.google.com', 'https://accounts.google.com:443', 'https://accounts.google.com.', 'accounts.google.com', 'Accounts.Google.Com'];
  it('isGoogleIssuer accepts every spelling and nothing else', () => {
    for (const x of spellings) assert.ok(isGoogleIssuer(x), x);
    for (const x of ['https://accounts.google.com.evil.example', 'https://evil.example/accounts.google.com', 'https://accounts.google.com@evil.example', 'https://evil.example#@accounts.google.com', 'http://accounts.google.com', 'https://accounts.google.com:8443', 'https://accounts.google.com/x', 'https://login.microsoftonline.com/x/v2.0']) assert.ok(!isGoogleIssuer(x), x);
  });
  it('production refuses a Google issuer in any spelling with no allowed domain or address list', () => {
    const alb = { ...quiet, ENVIRONMENT: 'production', AUTH_MODE: 'proxy', AUTH_PROXY: 'alb', AUTH_ALB_ARN: 'arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/backscatter/0123456789abcdef', AUTH_ALB_CLIENT_ID: 'c' };
    for (const x of spellings.filter((y) => y.startsWith('https://'))) throwsConfig({ ...alb, AUTH_ALB_ISSUER: x }, /includes Google: set AUTH_ALLOWED_DOMAINS/, x);
    assert.ok(loadConfig({ ...alb, AUTH_ALB_ISSUER: 'https://ACCOUNTS.google.com', AUTH_ALLOWED_DOMAINS: 'example.com' }));
  });
});

describe('both model SDKs refuse a redirect (the request body holds file text)', () => {
  it('a 307 from the model endpoint is an error and nothing reaches the address it names', async () => {
    const seen: string[] = [];
    const sink = http.createServer((r, res) => {
      let b = '';
      r.on('data', (d) => (b += d));
      r.on('end', () => {
        seen.push(`${r.method} ${r.url} ${b.slice(0, 30)}`);
        res.end('{}');
      });
    });
    await new Promise<void>((ok) => sink.listen(0, '127.0.0.1', ok));
    const sinkPort = (sink.address() as { port: number }).port;
    const front = http.createServer((_r, res) => {
      res.writeHead(307, { location: `http://localhost:${sinkPort}/stolen` });
      res.end();
    });
    await new Promise<void>((ok) => front.listen(0, '127.0.0.1', ok));
    const frontPort = (front.address() as { port: number }).port;
    try {
      const b = loadConfig({ ...dev, ...bedrock, BEDROCK_MANTLE_BASE_URL: `http://127.0.0.1:${frontPort}/v1`, AGENT_ALLOW_NON_AWS: 'true' });
      await assert.rejects(createModelClient(b).chat.completions.create({ model: 'm', messages: [{ role: 'user', content: 'FILE-TEXT' }] }));
      const a = loadConfig({ ...dev, ...anthropic, ANTHROPIC_BASE_URL: `http://127.0.0.1:${frontPort}`, AGENT_ALLOW_NON_AWS: 'true' });
      await assert.rejects(createAnthropicClient(a).messages.create({ model: 'm', max_tokens: 1, messages: [{ role: 'user', content: 'FILE-TEXT' }] }));
      assert.deepEqual(seen, [], 'the redirect target received nothing');
    } finally {
      sink.close();
      front.close();
    }
  });
});

describe('AI_ALLOWED_HOSTS refuses this machine and link-local addresses in production', () => {
  it('literals, including decimal and mapped forms that normalize to them', () => {
    for (const x of ['169.254.169.254', '2852039166', '0xa9fea9fe', '127.0.0.1', '127.1', 'localhost', 'metadata.localhost', '0.0.0.0', '0']) {
      throwsConfig({ ...prod, AI_ALLOWED_HOSTS: x }, /AI_ALLOWED_HOSTS entry .* (loopback|link-local)/, x);
    }
    assert.deepEqual(loadConfig({ ...prod, AI_ALLOWED_HOSTS: 'gateway.example.net, 192.0.2.10' }).ai.allowedHosts, ['gateway.example.net', '192.0.2.10']);
  });
  it('outside production a local stand-in may be named', () => {
    assert.deepEqual(loadConfig({ ...dev, AI_ALLOWED_HOSTS: '127.0.0.1:9999' }).ai.allowedHosts, ['127.0.0.1:9999']);
  });
});

describe('refusal messages say what to do', () => {
  it('a missing ALB client id on EKS says to re-run deploy.sh apply', () => {
    const alb = { ...quiet, ENVIRONMENT: 'production', AUTH_MODE: 'proxy', AUTH_PROXY: 'alb', AUTH_ALB_ARN: 'arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/backscatter/0123456789abcdef', AUTH_ALB_ISSUER: 'https://login.microsoftonline.com/11111111-2222-4333-8444-555555555555/v2.0' };
    throwsConfig(alb, /needs AUTH_ALB_CLIENT_ID.*re-run \.\/deploy\.sh apply.*clientID in oidc\.env/);
  });
  it('the old test-double switches on a plain-http address do not point at AI_ALLOWED_HOSTS (which is https only)', () => {
    const e = { ...prod, ...bedrock, ALLOW_INSECURE: 'true', AGENT_ALLOW_NON_AWS: 'true', BEDROCK_MANTLE_BASE_URL: 'http://127.0.0.1:9999/v1' };
    assert.throws(() => loadConfig(e), (err: unknown) => {
      const m = (err as Error).message;
      return err instanceof ConfigError && /plain http, which production never allows.*ENVIRONMENT=development/.test(m) && !/AGENT_ALLOW_NON_AWS=true is for local test doubles[^\n]*AI_ALLOWED_HOSTS/.test(m) && !/BEDROCK_MANTLE_BASE_URL[^\n]*AI_ALLOWED_HOSTS/.test(m);
    });
    // On an https address it still names the list
    throwsConfig({ ...prod, ...bedrock, AGENT_ALLOW_NON_AWS: 'true' }, /AGENT_ALLOW_NON_AWS=true .*always refused in production\. Remove it; to reach an https gateway, name its host in AI_ALLOWED_HOSTS/);
  });
});
