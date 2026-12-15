/**
 * A cable ID is text from the .sor file, and the page groups the trace list by it (cableGroup in app.js). Keyed on a
 * plain object, the IDs "constructor" and "__proto__" (any case, any spaces around) hit Object.prototype: `.push` threw,
 * and since every list render groups the list, the page opened none of that account's traces until the trace was gone
 * (whole-branch audit, web finding 1). The real app.js against the real server (test/page-dom.ts), simulated shots only.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildApp } from '../src/http/app.js';
import { defaultDeps } from '../src/tools/deps.js';
import { simShot } from '../src/multi/sim.js';
import { loadPage } from './page-dom.js';
import { KEY, testConfig } from './service-doubles.js';

type App = Awaited<ReturnType<typeof buildApp>>;
/* eslint-disable @typescript-eslint/no-explicit-any */
const LINK = { elements: [{ t: 'fiber', len: 500 }, { t: 'connector', loss: 0.3, refl: -50 }, { t: 'fiber', len: 1500 }, { t: 'end', refl: -14.7 }] } as any;
const shot = (cableId: string, fiberId: string, seed: number) => simShot(LINK, { lambda: 1550, seed }, { cableId, fiberId }).bytes;

async function withApp(run: (a: App) => Promise<void>) {
  const config = testConfig({ RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000' });
  const a = await buildApp({ config, deps: defaultDeps(config), logger: false });
  try { await run(a); } finally { await a.close(); }
}

describe('page: cable IDs that name Object.prototype members', () => {
  for (const id of ['constructor', '__proto__', ' Constructor ', '__PROTO__', 'hasOwnProperty', 'toString']) {
    it(`a trace with cable ID ${JSON.stringify(id)} opens, and two of them offer Summarize cable`, async () => {
      await withApp(async (a) => {
        const page = loadPage(a, KEY);
        await page.settle();
        page.upload('one.sor', shot(id, '1', 11));
        await page.settle();
        assert.equal(page.byId('trace-file').textContent, 'one.sor', 'the trace opened');
        assert.equal(page.byId('file-msg').textContent, '', 'no error box');
        assert.equal(page.byId('tl-cable').hidden, true, 'one fiber is not a cable');
        page.upload('two.sor', shot(id, '2', 12));
        await page.settle();
        assert.equal(page.byId('tl-cable').hidden, false, 'two fibers sharing the cable ID are offered as a cable');
        // a fresh page on the same account opens them too
        const again = loadPage(a, KEY);
        await again.settle();
        assert.notEqual(again.byId('trace-file').textContent, '', 'a reload opens a trace');
        again.openRow('one.sor');
        await again.settle();
        assert.equal(again.byId('trace-file').textContent, 'one.sor');
        assert.equal(again.byId('file-msg').textContent, '', 'no error box');
      });
    });
  }
});
