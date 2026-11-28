// The configuration boundaries: what production refuses, what no single switch can loosen, and what the service
// says at startup. Each block names the review finding it closes.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { createAnthropicClient } from '../src/agent/anthropic.js';
import { createModelClient } from '../src/agent/client.js';
import { aiEndpointAllowed, ConfigError, loadConfig } from '../src/config.js';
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
    assert.deepEqual(startupNotices(loadConfig({ ...prod })), []);
    const n = startupNotices(loadConfig({ ...prod, ...bedrock }));
    assert.deepEqual(n, [{ level: 'info', msg: 'AI endpoint: bedrock_mantle at bedrock-mantle.us-east-1.api.aws' }]);
  });

  it('flag the test-double switch outside production', () => {
    const c = loadConfig({ ...dev, ...bedrock, BEDROCK_MANTLE_BASE_URL: 'http://127.0.0.1:9999/v1', AGENT_ALLOW_NON_AWS: 'true' });
    assert.ok(startupNotices(c).some((x) => x.level === 'warn' && /AGENT_ALLOW_NON_AWS=true: the model client may talk to any host/.test(x.msg)));
  });
});

describe('AUTH_MODE=local on a reachable address warns at startup', () => {
  it('warns when bound to a non-loopback address (every container), not on loopback', () => {
    const wide = loadConfig({ ...quiet, ENVIRONMENT: 'production', AUTH_MODE: 'local', HOST: '0.0.0.0' });
    const w = startupNotices(wide).filter((x) => x.level === 'warn');
    assert.equal(w.length, 1);
    assert.match(w[0].msg, /^PROTECTION OFF: AUTH_MODE=local is bound to HOST=0\.0\.0\.0: it accepts any peer on a private network address, not only this machine/);
    assert.match(w[0].msg, /127\.0\.0\.1/);
    assert.deepEqual(startupNotices(loadConfig({ ...quiet, AUTH_MODE: 'local' })), []);
  });
});
