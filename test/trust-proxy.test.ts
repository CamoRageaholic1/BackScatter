// TRUST_PROXY: true, false, a hop count, or a list of proxy ranges; and what each does to the client address
// (the failed sign-in throttle is keyed by it).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildApp } from '../src/http/app.js';
import { fakeDeps, testConfig } from './service-doubles.js';

const BAD_KEY = { authorization: 'Bearer not-a-real-key-0123456789' };

async function appWith(env: Record<string, string>, logStream?: { write(s: string): void }) {
  return buildApp({ config: testConfig({ RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000', ...env }), deps: fakeDeps(), ...(logStream ? { logStream } : { logger: false }) });
}
type App = Awaited<ReturnType<typeof appWith>>;

/**
 * Send `n` requests with a wrong key from one peer, each claiming a different client in the left-most
 * X-Forwarded-For entry and the same one (203.0.113.9) in the entry the proxy added. Returns the status codes.
 */
async function forged(app: App, peer: string, n = 14): Promise<number[]> {
  const codes: number[] = [];
  for (let i = 0; i < n; i++) {
    const r = await app.inject({ method: 'GET', url: '/v1/status', remoteAddress: peer, headers: { ...BAD_KEY, 'x-forwarded-for': `6.6.${i}.${i + 1}, 203.0.113.9` } });
    codes.push(r.statusCode);
  }
  return codes;
}
const throttled = (codes: number[]) => codes.filter((c) => c === 429).length;

describe('TRUST_PROXY setting', () => {
  it('true and false keep working, and so do the other spellings of them', () => {
    assert.equal(testConfig().trustProxy, false);
    assert.equal(testConfig({ TRUST_PROXY: '' }).trustProxy, false);
    for (const v of ['false', 'no', 'off', '0', 'FALSE']) assert.equal(testConfig({ TRUST_PROXY: v }).trustProxy, false, v);
    for (const v of ['true', 'yes', 'on', 'TRUE']) assert.equal(testConfig({ TRUST_PROXY: v }).trustProxy, true, v);
  });

  it('a whole number from 1 to 32 is a hop count', () => {
    assert.equal(testConfig({ TRUST_PROXY: '1' }).trustProxy, 1);
    assert.equal(testConfig({ TRUST_PROXY: ' 2 ' }).trustProxy, 2);
    assert.equal(testConfig({ TRUST_PROXY: '32' }).trustProxy, 32);
    assert.throws(() => testConfig({ TRUST_PROXY: '33' }), /TRUST_PROXY.*hop count must be 1 to 32/);
    assert.throws(() => testConfig({ TRUST_PROXY: '-1' }), /TRUST_PROXY/);
  });

  it('a comma separated list of addresses and ranges is a list of trusted proxies', () => {
    assert.deepEqual(testConfig({ TRUST_PROXY: '10.0.0.0/8, 192.168.1.5,fd00::/8' }).trustProxy, ['10.0.0.0/8', '192.168.1.5', 'fd00::/8']);
    assert.deepEqual(testConfig({ TRUST_PROXY: 'loopback,uniquelocal' }).trustProxy, ['loopback', 'uniquelocal']);
  });

  it('anything else fails startup and names the setting', () => {
    for (const v of ['maybe', '10.0.0.0/33', '300.1.1.1', '10.0.0.0/8, nonsense', 'fd00::/129', '1.5']) {
      assert.throws(() => testConfig({ TRUST_PROXY: v }), /TRUST_PROXY/, v);
    }
  });

  it('every form still refuses AUTH_MODE=local and lan, which are not behind a proxy', () => {
    for (const v of ['true', '1', '10.0.0.0/8']) {
      assert.throws(() => testConfig({ AUTH_MODE: 'local', API_KEYS: '', TRUST_PROXY: v }), /cannot be used with TRUST_PROXY/, v);
    }
  });
});

describe('TRUST_PROXY and the client address', () => {
  it('with true, a forged left-most X-Forwarded-For entry is the client address: every request is a new client and none is throttled', async () => {
    const app = await appWith({ TRUST_PROXY: 'true' });
    try {
      const codes = await forged(app, '10.1.2.3');
      assert.equal(throttled(codes), 0, codes.join(' '));
      assert.ok(codes.every((c) => c === 401));
    } finally {
      await app.close();
    }
  });

  it('with a hop count of 1, the forged entry is ignored: the entry the proxy added is the client, and its failures add up', async () => {
    const app = await appWith({ TRUST_PROXY: '1' });
    try {
      const codes = await forged(app, '10.1.2.3');
      assert.equal(codes.slice(0, 10).every((c) => c === 401), true, codes.join(' '));
      assert.equal(throttled(codes.slice(10)), 4, `the 11th failure from 203.0.113.9 and every later one is refused: ${codes.join(' ')}`);
    } finally {
      await app.close();
    }
  });

  it('with a hop count, a peer on a public address that connects directly cannot choose its client address', async () => {
    const app = await appWith({ TRUST_PROXY: '1' });
    try {
      // Not a proxy: it sends its own X-Forwarded-For, a new one on every request. Every failure counts against the peer.
      const codes: number[] = [];
      for (let i = 0; i < 14; i++) {
        const r = await app.inject({ method: 'GET', url: '/v1/status', remoteAddress: '198.51.100.7', headers: { ...BAD_KEY, 'x-forwarded-for': `6.6.${i}.${i + 1}` } });
        codes.push(r.statusCode);
      }
      assert.equal(codes.slice(0, 10).every((c) => c === 401), true, codes.join(' '));
      assert.equal(throttled(codes), 4, codes.join(' '));
      assert.equal(throttled(await forged(app, '198.51.100.8')), 4, 'a forged chain behind a public peer is ignored too');
    } finally {
      await app.close();
    }
  });

  it('with a hop count, loopback and private peers are still read as proxies (the ALB, a sidecar, a node)', async () => {
    for (const peer of ['127.0.0.1', '172.20.0.9', '::ffff:10.1.2.3']) {
      const app = await appWith({ TRUST_PROXY: '1' });
      try {
        assert.equal(throttled(await forged(app, peer)), 4, peer);
      } finally {
        await app.close();
      }
    }
  });

  it('with a hop count of 1, a different client behind the same proxy has its own count', async () => {
    const app = await appWith({ TRUST_PROXY: '1' });
    try {
      await forged(app, '10.1.2.3');
      const other = await app.inject({ method: 'GET', url: '/v1/status', remoteAddress: '10.1.2.3', headers: { ...BAD_KEY, 'x-forwarded-for': '6.6.6.6, 198.51.100.7' } });
      assert.equal(other.statusCode, 401);
    } finally {
      await app.close();
    }
  });

  it('with a hop count of 2, one more entry is trusted', async () => {
    const app = await appWith({ TRUST_PROXY: '2' });
    try {
      const codes: number[] = [];
      for (let i = 0; i < 14; i++) {
        const r = await app.inject({ method: 'GET', url: '/v1/status', remoteAddress: '10.1.2.3', headers: { ...BAD_KEY, 'x-forwarded-for': `6.6.${i}.${i + 1}, 203.0.113.9, 10.9.9.9` } });
        codes.push(r.statusCode);
      }
      // The two proxies are the peer and 10.9.9.9; the client is 203.0.113.9 whatever sits left of it.
      assert.equal(throttled(codes), 4, codes.join(' '));
    } finally {
      await app.close();
    }
  });

  it('with a list of ranges, X-Forwarded-For is read only from a peer inside them', async () => {
    const app = await appWith({ TRUST_PROXY: '10.0.0.0/8' });
    try {
      // From the proxy range: the client is the entry the proxy added.
      assert.equal(throttled(await forged(app, '10.1.2.3')), 4);
      // From anywhere else: the header is not the proxy's, so the client is the peer itself.
      const direct = await forged(app, '192.0.2.50');
      assert.equal(throttled(direct), 4, direct.join(' '));
      // ... and its failures are counted under its own address, not under 203.0.113.9 (already throttled above).
      assert.equal(direct.slice(0, 10).every((c) => c === 401), true, direct.join(' '));
    } finally {
      await app.close();
    }
  });

  it('with TRUST_PROXY unset, X-Forwarded-For is never read', async () => {
    const app = await appWith({});
    try {
      const codes = await forged(app, '192.0.2.50');
      assert.equal(throttled(codes), 4, codes.join(' '));
    } finally {
      await app.close();
    }
  });
});

describe('the trust setting is logged at startup', () => {
  const line = async (extra: Record<string, string>) => {
    const lines: string[] = [];
    const app = await appWith({ LOG_LEVEL: 'info', ...extra }, { write: (s: string) => void lines.push(s) });
    try {
      await app.ready();
    } finally {
      await app.close();
    }
    const found = lines.filter((l) => l.includes('client address from X-Forwarded-For'));
    assert.equal(found.length, 1, lines.join(''));
    return found[0];
  };
  it('says off, all hops, n hops, or the ranges', async () => {
    assert.match(await line({}), /off \(X-Forwarded-For is not read\)/);
    assert.match(await line({ TRUST_PROXY: 'true' }), /all hops/);
    assert.match(await line({ TRUST_PROXY: '1' }), /1 proxy hop, from a private or loopback peer/);
    assert.match(await line({ TRUST_PROXY: '2' }), /2 proxy hops/);
    assert.match(await line({ TRUST_PROXY: '10.0.0.0/8,fd00::/8' }), /proxies in 10\.0\.0\.0\/8, fd00::\/8/);
  });
});

describe('TRUST_PROXY=true in production', () => {
  const prod = { ENVIRONMENT: 'production', LOG_LEVEL: 'warn', ALLOW_INSECURE: 'true' };
  const collect = () => {
    const lines: string[] = [];
    return { lines, stream: { write: (s: string) => void lines.push(s) } };
  };
  const warnings = (lines: string[]) => lines.filter((l) => l.includes('TRUST_PROXY=true'));

  it('logs one warning at startup', async () => {
    const { lines, stream } = collect();
    const app = await appWith({ ...prod, TRUST_PROXY: 'true' }, stream);
    try {
      await app.ready();
      assert.equal(warnings(lines).length, 1, lines.join(''));
      assert.match(warnings(lines)[0], /"level":40/);
      assert.match(warnings(lines)[0], /number of proxies/);
    } finally {
      await app.close();
    }
  });

  it('says nothing for a hop count, a list, false, or true outside production', async () => {
    for (const env of [{ ...prod, TRUST_PROXY: '1' }, { ...prod, TRUST_PROXY: '10.0.0.0/8' }, { ...prod, TRUST_PROXY: 'false' }, { LOG_LEVEL: 'warn', TRUST_PROXY: 'true' }]) {
      const { lines, stream } = collect();
      const app = await appWith(env, stream);
      try {
        await app.ready();
        assert.equal(warnings(lines).length, 0, JSON.stringify(env));
      } finally {
        await app.close();
      }
    }
  });
});
