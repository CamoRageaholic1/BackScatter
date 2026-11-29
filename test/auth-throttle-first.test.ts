// The failed sign-in throttle refuses an address that has used up its failures before its credential is checked: the
// right key after many wrong ones from the same address is 429 too, so guessing gets no answer while it lasts. Another
// address is not affected.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildApp } from '../src/http/app.js';
import { RateLimiter } from '../src/http/security.js';
import { fakeDeps, KEY, testConfig } from './service-doubles.js';

describe('the failed sign-in throttle', () => {
  it('answers 429 to the right key after 30 wrong ones from the same address, and lets another address in', async () => {
    const app = await buildApp({ config: testConfig({ RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000' }), deps: fakeDeps(), logger: false });
    const status = (key: string, remoteAddress: string) => app.inject({ method: 'GET', url: '/v1/status', headers: { authorization: `Bearer ${key}` }, remoteAddress });
    try {
      const seen = new Set<number>();
      for (let i = 0; i < 30; i++) seen.add((await status(`wrong-key-${i}-0123456789`, '198.51.100.7')).statusCode);
      assert.deepEqual([...seen].sort(), [401, 429]);
      const right = await status(KEY, '198.51.100.7');
      assert.equal(right.statusCode, 429, 'the right key is not checked while the address is throttled');
      assert.equal(right.json().error.code, 'rate_limited');
      assert.ok(Number(right.headers['retry-after']) >= 1);
      assert.equal((await status(KEY, '198.51.100.8')).statusCode, 200, 'another address is let in');
      // the public paths are not behind the throttle
      assert.equal((await app.inject({ method: 'GET', url: '/healthz', remoteAddress: '198.51.100.7' })).statusCode, 200);
    } finally {
      await app.close();
    }
  });

  it('peek says whether tokens are there without taking them', () => {
    let t = 0;
    const rl = new RateLimiter(60, 2, () => t);
    assert.equal(rl.peek('a').ok, true, 'an address never seen');
    rl.take('a');
    rl.take('a');
    assert.deepEqual(rl.peek('a'), { ok: false, retryAfterS: 1 });
    assert.equal(rl.peek('a').ok, false, 'peeking took nothing back and gave nothing');
    t = 1000;
    assert.equal(rl.peek('a').ok, true, 'a token came back after a second');
    assert.equal(rl.take('a').ok, true);
  });
});
