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
