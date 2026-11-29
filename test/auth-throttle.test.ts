// The failed sign-in throttle: after the failures an address may make, further wrong keys from it get 429, and a right
// key from the same address still works (a shared address is not locked out by someone else's guesses). peek reads a
// bucket without taking from it.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildApp } from '../src/http/app.js';
import { RateLimiter } from '../src/http/security.js';
import { fakeDeps, KEY, testConfig } from './service-doubles.js';

describe('the failed sign-in throttle', () => {
  it('answers 429 to wrong keys after 30 of them from one address, and 200 to the right key from the same address', async () => {
    const app = await buildApp({ config: testConfig({ RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000' }), deps: fakeDeps(), logger: false });
    const status = (key: string, remoteAddress: string) => app.inject({ method: 'GET', url: '/v1/status', headers: { authorization: `Bearer ${key}` }, remoteAddress });
    try {
      const seen = new Set<number>();
      for (let i = 0; i < 30; i++) seen.add((await status(`wrong-key-${i}-0123456789`, '198.51.100.7')).statusCode);
      assert.deepEqual([...seen].sort(), [401, 429]);
      const wrong = await status('wrong-key-again-0123456789', '198.51.100.7');
      assert.equal(wrong.statusCode, 429);
      assert.equal(wrong.json().error.code, 'rate_limited');
      assert.ok(Number(wrong.headers['retry-after']) >= 1);
      // one wrong key a second (the reviewer's probe, faster): the right key keeps working between them
      for (let i = 0; i < 20; i++) {
        await status(`wrong-${i}-0123456789abcdef`, '198.51.100.7');
        assert.equal((await status(KEY, '198.51.100.7')).statusCode, 200, `the right key, round ${i}`);
      }
      assert.equal((await status(KEY, '198.51.100.8')).statusCode, 200, 'another address too');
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
