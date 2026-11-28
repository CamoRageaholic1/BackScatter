/**
 * The AI second opinion's `warnings` (the code's words, never the model's: for example, the trace changed while the review was
 * prepared) are shown in the second-opinion panel, as text, the way the answer's warnings are; a reply without the field shows
 * nothing extra. The real app.js against the real server (test/page-dom.ts), with the review reply stubbed on the link (no
 * model is reached), and a simulated shot.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildApp } from '../src/http/app.js';
import { defaultDeps } from '../src/tools/deps.js';
import { loadPage, type FakeEl } from './page-dom.js';
import { cutShot } from './page-shots.js';
import { KEY, testConfig } from './service-doubles.js';

const auth = { authorization: `Bearer ${KEY}` };
const CHANGED = 'The trace changed while this review was prepared (a label, an event, the expected length or the file). This review is for the trace as it was when asked.';

async function reviewWith(extra: Record<string, unknown>) {
  const config = testConfig({ RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000', AI_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'sk-test-not-used', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9', AGENT_ALLOW_NON_AWS: 'true', REVIEW_ENABLED: 'true' });
  const a = await buildApp({ config, deps: defaultDeps(config), logger: false });
  try {
    const A = cutShot('A', 21);
    const up = await a.inject({ method: 'POST', url: '/v1/traces?name=' + A.file, headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from(A.bytes) });
    const id = (up.json() as { id: string }).id;
    const reply = { trace_id: id, status: 'ok', observations: [], model: 'claude-opus-5-5', latency_ms: 1200, ...extra };
    const page = loadPage(a, KEY, { link: (method, url) => (method === 'POST' && url === `/v1/traces/${id}/review` ? { json: reply } : undefined) });
    await page.settle();
    assert.equal(page.byId('review').hidden, false, 'the server offers the second opinion');
    page.byId('review-go').click();
    await page.settle();
    const out = page.byId('review-out');
    return { out, warnings: out.all().filter((e: FakeEl) => e.tagName === 'UL' && e.className.split(/\s+/).includes('warnings')) };
  } finally {
    await a.close();
  }
}

describe('page: the second opinion shows its warnings', () => {
  it('a reply with a warning shows it, as text, in the panel', async () => {
    const { out, warnings } = await reviewWith({ warnings: [CHANGED] });
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].textContent, CHANGED);
    assert.match(out.textContent, /Second opinion: nothing found/, 'with the result');
  });

  it('a reply with markup in a warning shows the characters, never an element', async () => {
    const { warnings } = await reviewWith({ warnings: ['<img src=x onerror=alert(1)> changed'] });
    assert.equal(warnings[0].textContent, '<img src=x onerror=alert(1)> changed');
    assert.equal(warnings[0].all().filter((e: FakeEl) => e.tagName === 'IMG').length, 0);
  });

  it('a reply without the field shows nothing extra', async () => {
    const { out, warnings } = await reviewWith({});
    assert.equal(warnings.length, 0);
    assert.doesNotMatch(out.textContent, /changed while/);
  });
});
