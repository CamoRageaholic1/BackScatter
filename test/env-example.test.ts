/**
 * .env.example is what the quickstart copies to .env. Docker Compose reads `NAME=   # words` as the value `# words`, so a comment
 * there reached the service, which then did not start. Comments of an empty setting go on the line above.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ConfigError, loadConfig } from '../src/config.js';

const lines = readFileSync(new URL('../.env.example', import.meta.url), 'utf8').split('\n');

/** The settings as Compose hands them to the container: a # starts a comment only after a value and a blank. */
function asCompose(text: string[]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const l of text) {
    const m = /^([A-Za-z_]\w*)=[ \t]*(.*)$/.exec(l);
    if (m) env[m[1]!] = m[2]!.startsWith('#') ? m[2]! : m[2]!.replace(/\s+#.*$/, '').trim();
  }
  return env;
}
const COMPOSE = { ENVIRONMENT: 'production', HOST: '0.0.0.0', PORT: '8080', AUTH_MODE: 'local' };

test('.env.example: no comment after an empty setting, also not in one that is commented out', () => {
  const bad = lines.map((l, i) => `${i + 1}: ${l}`).filter((l) => /^\d+: (# ?)?[A-Za-z_]\w*=[ \t]*#/.test(l));
  assert.deepEqual(bad, [], 'put the comment on the line above: Docker Compose takes it as the value');
});

test('.env.example, copied as it is: the service starts with Compose, with the same settings as without it', () => {
  const env = asCompose(lines);
  assert.ok(Object.keys(env).length > 30, 'the settings were read');
  assert.deepEqual(loadConfig({ ...env, ...COMPOSE }), loadConfig({ ...COMPOSE }));
});

test('a comment as the value of a number: the message names the setting and the cause, not the text', () => {
  const old = ['CONNECTION_TIMEOUT_MS=           # a connection with no traffic', 'SHUTDOWN_DEADLINE_MS=            # after SIGTERM', 'PORT=words'];
  assert.throws(() => loadConfig({ ...COMPOSE, ...asCompose(old) }), (e: unknown) => {
    assert.ok(e instanceof ConfigError);
    for (const n of ['CONNECTION_TIMEOUT_MS', 'SHUTDOWN_DEADLINE_MS']) assert.match(e.message, new RegExp(`${n}: expected an integer, and it holds a comment.*line of its own`));
    assert.match(e.message, /PORT: expected an integer$/m);
    assert.doesNotMatch(e.message, /no traffic|SIGTERM|words/);
    return true;
  });
});
