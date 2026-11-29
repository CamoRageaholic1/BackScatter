/**
 * The page says where traces are kept by the store the server reports (/v1/status store.persist): memory, memory and disk
 * (PERSIST_DIR), or the database (test/suites/http-db.ts), and the shell's static line names none of them until the status
 * has said which (whole-branch audit, web finding 5). The real app.js against the real server (test/page-dom.ts).
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { buildApp } from '../src/http/app.js';
import { loadPage } from './page-dom.js';
import { fakeDeps, KEY, testConfig } from './service-doubles.js';

describe('page: where traces are kept', () => {
  it('memory, or memory and disk with PERSIST_DIR; the static shell line names no store', async () => {
    const html = readFileSync(join(process.cwd(), 'src/web/static/index.html'), 'utf8');
    const line = /id="drop-sub"[^>]*>([^<]*)</.exec(html)?.[1] ?? '';
    assert.equal(line, 'or press to choose.');
    const dir = mkdtempSync(join(tmpdir(), 'bsx-words-'));
    try {
      for (const [env, want] of [[{}, /Traces stay in memory on the server and expire\.$/], [{ PERSIST_DIR: dir }, /Traces are kept in memory and on the server's disk, and expire\.$/]] as const) {
        const app = await buildApp({ config: testConfig(env), deps: fakeDeps(), logger: false });
        try {
          const page = loadPage(app, KEY);
          await page.settle();
          assert.match(page.byId('drop-sub').textContent, want, JSON.stringify(env));
        } finally {
          await app.close();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('page: the per-person byte cap (TRACE_BYTES_PER_PERSON, database mode)', () => {
  it('a status with limits.trace_bytes_per_person shows a Storage row; without it, or at 0, none', async () => {
    const app = await buildApp({ config: testConfig(), deps: fakeDeps(), logger: false });
    try {
      const real = (await app.inject({ method: 'GET', url: '/v1/status', headers: { authorization: `Bearer ${KEY}` } })).json();
      assert.equal(real.limits.trace_bytes_per_person, undefined, 'this server has no byte cap');
      const withCap = (bytes: number) => ({ ...real, limits: { ...real.limits, trace_bytes_per_person: bytes }, store: { ...real.store, persist: 'database' } });
      for (const [bytes, want] of [[2 * 1024 ** 3, /Storage\s*up to 2 GiB/], [512 * 1024 ** 2, /Storage\s*up to 512 MiB/], [1.5 * 1024 ** 3, /Storage\s*up to 1\.5 GiB/]] as const) {
        const page = loadPage(app, KEY, { link: (m, url) => (m === 'GET' && url.includes('/v1/status') ? { json: withCap(bytes) } : undefined) });
        await page.settle();
        assert.match(page.byId('status-panel').textContent, want);
      }
      for (const status of [real, withCap(0)]) {
        const page = loadPage(app, KEY, { link: (m, url) => (m === 'GET' && url.includes('/v1/status') ? { json: status } : undefined) });
        await page.settle();
        assert.doesNotMatch(page.byId('status-panel').textContent, /Storage/);
      }
    } finally {
      await app.close();
    }
  });
});
