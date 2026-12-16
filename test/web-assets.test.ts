import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { ASSETS, assetHash, fingerprintAssetUrls } from '../src/web/assets.js';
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
    for (const m of page.body.matchAll(/(?:href|src)="(\/(?:brand|fonts)\/[^"?]+)(?:\?[^"]*)?"/g)) assert.ok(ASSETS[m[1]], m[1]);
    for (const m of page.body.matchAll(/url\("(\/fonts\/[^"?]+)(?:\?[^"]*)?"\)/g)) assert.ok(ASSETS[m[1]], m[1]);
  });

  it('every asset URL in the served page carries ?v=<content hash>', async () => {
    const page = await app.inject({ method: 'GET', url: '/' });
    const urls = [
      ...page.body.matchAll(/(?:href|src)="(\/(?:brand|fonts)\/[^"]+)"/g),
      ...page.body.matchAll(/url\("(\/fonts\/[^"]+)"\)/g),
    ].map((m) => m[1]);
    assert.ok(urls.length >= 10, 'found ' + urls.length);
    for (const u of urls) {
      const [path, q] = u.split('?');
      assert.equal(q, 'v=' + assetHash(path), u);
      assert.match(q, /^v=[0-9a-f]{10}$/, u);
      const want = createHash('sha256').update(readFileSync(join(STATIC, ASSETS[path].file))).digest('hex').slice(0, 10);
      assert.equal(q, 'v=' + want, u);
    }
  });

  it('the CSP style hash matches the inlined CSS after the URL rewrite', async () => {
    const page = await app.inject({ method: 'GET', url: '/' });
    const css = /<style[^>]*>([\s\S]*?)<\/style>/.exec(page.body)![1];
    assert.match(css, /url\("\/fonts\/IBMPlexSans-Regular\.woff2\?v=[0-9a-f]{10}"\)/);
    const want = "'sha256-" + createHash('sha256').update(css, 'utf8').digest('base64') + "'";
    assert.ok(String(page.headers['content-security-policy']).includes('style-src ' + want));
  });

  it('serves an asset requested with its ?v= query string', async () => {
    for (const path of Object.keys(ASSETS)) {
      const r = await app.inject({ method: 'GET', url: `${path}?v=${assetHash(path)}` });
      assert.equal(r.statusCode, 200, path);
      assert.equal(String(r.headers['content-type']), ASSETS[path].type);
      assert.match(String(r.headers['cache-control']), /immutable/);
      assert.deepEqual(r.rawPayload, readFileSync(join(STATIC, ASSETS[path].file)));
    }
  });

  it('the hash changes when the file content changes, and the rewrite follows it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bs-assets-'));
    cpSync(STATIC, dir, { recursive: true });
    const css = 'a{src:url("/fonts/IBMPlexSans-Medium.woff2")} /* "/fonts/IBM-Plex-OFL.txt" */';
    const before = fingerprintAssetUrls(css, dir);
    assert.match(before, /IBMPlexSans-Medium\.woff2\?v=[0-9a-f]{10}"\)/);
    assert.ok(before.endsWith('/* "/fonts/IBM-Plex-OFL.txt" */'), 'comments and bare strings are left alone');
    const h1 = assetHash('/fonts/IBMPlexSans-Medium.woff2', dir);
    writeFileSync(join(dir, 'fonts/IBMPlexSans-Medium.woff2'), Buffer.from('changed font bytes'));
    const dir2 = mkdtempSync(join(tmpdir(), 'bs-assets-'));
    cpSync(dir, dir2, { recursive: true });
    const h2 = assetHash('/fonts/IBMPlexSans-Medium.woff2', dir2);
    assert.notEqual(h1, h2);
    assert.ok(fingerprintAssetUrls(css, dir2).includes('?v=' + h2));
    assert.equal(fingerprintAssetUrls('x="/brand/nope.png"', dir), 'x="/brand/nope.png"');
  });
});

describe('the page shell is not to be rewritten on the way (whole-branch audit, web finding 10)', () => {
  it('GET / is sent no-store, no-transform', async () => {
    const app = await buildApp({ config: testConfig(), deps: fakeDeps(), logger: false });
    try {
      const r = await app.inject({ method: 'GET', url: '/', headers: { host: 'localhost' } });
      assert.equal(r.statusCode, 200);
      assert.equal(r.headers['cache-control'], 'no-store, no-transform');
    } finally {
      await app.close();
    }
  });
});
