import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { ASSETS } from '../src/web/assets.js';
import { buildApp } from '../src/http/app.js';
import { fakeDeps, KEY, testConfig } from './service-doubles.js';

const STATIC = join(process.cwd(), 'src/web/static');

describe('page assets (brand and fonts)', () => {
  let app: FastifyInstance;
  before(async () => {
    // an API key is required for everything else, so a 200 here proves the assets need no credential
    app = await buildApp({ config: testConfig(), deps: fakeDeps(), logger: false });
  });
  after(async () => app.close());

  for (const [path, a] of Object.entries(ASSETS)) {
    it(`GET ${path} is public and typed ${a.type}`, async () => {
      const r = await app.inject({ method: 'GET', url: path });
      assert.equal(r.statusCode, 200);
      assert.equal(String(r.headers['content-type']), a.type);
      assert.match(String(r.headers['cache-control']), /max-age=31536000/);
      assert.deepEqual(r.rawPayload, readFileSync(join(STATIC, a.file)));
      const h = await app.inject({ method: 'HEAD', url: path });
      assert.equal(h.statusCode, 200);
    });
  }

  it('answers 404 for anything not on the list, including traversal', async () => {
    for (const url of [
      '/brand/', '/fonts/', '/brand', '/brand/nope.png', '/fonts/IBMPlexSans-Bold.woff2',
      '/brand/../app.js', '/brand/..%2Fapp.js', '/brand/%2e%2e%2fapp.js', '/fonts/..%2F..%2Fpackage.json',
      '/fonts/%2e%2e/index.html', '/brand/favicon.svg/x', '/brand/FAVICON.SVG', '/static/app.js', '/app.js',
    ]) {
      const r = await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${KEY}` } });
      assert.equal(r.statusCode, 404, url);
      assert.ok(!String(r.headers['content-type']).startsWith('font/'), url);
    }
  });

  it('still requires a key for the API, and for an unlisted path under /brand or /fonts', async () => {
    assert.equal((await app.inject({ method: 'GET', url: '/v1/status' })).statusCode, 401);
    assert.equal((await app.inject({ method: 'GET', url: '/brand/nope.png' })).statusCode, 401);
  });

  it('the page links only files the route serves', async () => {
    const page = await app.inject({ method: 'GET', url: '/' });
    for (const m of page.body.matchAll(/(?:href|src)="(\/(?:brand|fonts)\/[^"]+)"/g)) assert.ok(ASSETS[m[1]], m[1]);
    for (const m of page.body.matchAll(/url\("(\/fonts\/[^"]+)"\)/g)) assert.ok(ASSETS[m[1]], m[1]);
  });
});
