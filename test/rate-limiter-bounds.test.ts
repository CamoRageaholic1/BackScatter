// The rate limiters keep at most RATE_LIMITER_MAX_KEYS buckets (the one used longest ago goes first), and a client
// address is limited by its IPv6 /64, so new addresses cannot grow the map without bound or each get a fresh bucket.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildApp } from '../src/http/app.js';
import { addressKey, RATE_LIMITER_MAX_KEYS, RateLimiter } from '../src/http/security.js';
import { fakeDeps, testConfig } from './service-doubles.js';

describe('rate limiter bounds', () => {
  it('keeps at most its cap of buckets, dropping the one used longest ago', () => {
    const rl = new RateLimiter(60, 2, () => 0, 3);
    rl.take('a', 2);
    rl.take('b', 2);
    rl.take('c', 2);
    rl.take('a', 0); // a used again: b is now the oldest
    rl.take('d');
    assert.equal(rl.size(), 3);
    assert.equal(rl.take('a').ok, false, 'a kept its empty bucket');
    assert.equal(rl.take('b').ok, true, 'b was dropped, so it starts full');
    assert.ok(RATE_LIMITER_MAX_KEYS >= 10000 && RATE_LIMITER_MAX_KEYS <= 1_000_000);
    const big = new RateLimiter(60, 2);
    for (let i = 0; i < RATE_LIMITER_MAX_KEYS + 500; i++) big.take('k' + i);
    assert.equal(big.size(), RATE_LIMITER_MAX_KEYS);
  });

  it('keys IPv6 by /64 and IPv4 (also IPv4-mapped) by the address', () => {
    assert.equal(addressKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd'), '2001:db8:1:2::/64');
    assert.equal(addressKey('2001:0db8:0001:0002::1'), '2001:db8:1:2::/64');
    assert.equal(addressKey('2001:db8::1'), '2001:db8:0:0::/64');
    assert.equal(addressKey('2001:DB8::9%eth0'), '2001:db8:0:0::/64');
    assert.equal(addressKey('::1'), '0:0:0:0::/64');
    assert.equal(addressKey('::ffff:198.51.100.7'), '198.51.100.7');
    assert.equal(addressKey('198.51.100.7'), '198.51.100.7');
    assert.equal(addressKey('unknown'), 'unknown');
    assert.equal(addressKey('2001:db8:::1'), '2001:db8:::1', 'not an address: kept as it is');
  });

  it('failed sign-ins from many addresses of one IPv6 /64 share one throttle', async () => {
    const app = await buildApp({ config: testConfig({ RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000' }), deps: fakeDeps(), logger: false });
    try {
      const codes = new Set<number>();
      for (let i = 0; i < 30; i++) {
        const r = await app.inject({ method: 'GET', url: '/v1/status', headers: { authorization: 'Bearer wrong-0123456789abcdef' }, remoteAddress: `2001:db8:5:6::${(i + 1).toString(16)}` });
        codes.add(r.statusCode);
      }
      assert.ok(codes.has(429), 'the /64 ran out of failures although each address was new');
      const other = await app.inject({ method: 'GET', url: '/v1/status', headers: { authorization: 'Bearer wrong-0123456789abcdef' }, remoteAddress: '2001:db8:5:7::1' });
      assert.equal(other.statusCode, 401, 'another /64 has its own');
    } finally {
      await app.close();
    }
  });
});
