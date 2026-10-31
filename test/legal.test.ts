import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/http/app.js';
import { fillLegal, legalFacts, ttlText, type LegalFacts } from '../src/web/legal.js';
import { runtimePackages } from '../scripts/third-party-notices.js';
import { fakeDeps, testConfig } from './service-doubles.js';

const ANTHROPIC = { AI_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'test-anthropic-key' };
const BEDROCK = { AI_PROVIDER: 'bedrock_mantle', BEDROCK_API_KEY: 'test-bedrock-key' };

async function pageWith(env: Record<string, string> = {}): Promise<string> {
  const app = await buildApp({ config: testConfig(env), deps: fakeDeps(), logger: false });
  try {
    const r = await app.inject({ method: 'GET', url: '/' });
    assert.equal(r.statusCode, 200);
    return r.body;
  } finally {
    await app.close();
  }
}

/** The dialog's markup, from the opening tag to the closing one. */
const dialogOf = (html: string) => html.slice(html.indexOf('<dialog class="legal"'), html.indexOf('</dialog>') + 9);

describe('Legal dialog', () => {
  it('is in the public page shell, closed, behind a footer link', async () => {
    const html = await pageWith();
    assert.match(html, /<a href="#legal" id="legal-open">Legal<\/a><\/footer>/);
    const d = dialogOf(html);
    assert.match(d, /^<dialog class="legal" id="legal" aria-labelledby="legal-h">/, 'closed: no open attribute');
    for (const h of ['1. Terms of use', '2. Privacy', '3. Open-source software', '4. Copyright']) assert.ok(d.includes(h), h);
    assert.ok(!html.includes('<!--legal:'), 'every slot is filled');
  });

  it('carries the disclaimer, the verify-first rule and the copyright', async () => {
    const d = dialogOf(await pageWith());
    assert.match(d, /<strong>No warranty\. BackScatteR is provided "as is"/);
    assert.match(d, /<strong>Limit of liability\./);
    assert.match(d, /Verify before you dig, cut or dispatch\./);
    assert.match(d, /&copy; 2026 David Osisek\. All rights reserved\./);
    assert.match(d, /governed by the laws of the State of Maine/);
  });

  it('says what the browser stores, and that there are no cookies', async () => {
    const d = dialogOf(await pageWith());
    assert.match(d, /No cookies, no tracking, no ads, no analytics\./);
    assert.match(d, /the distance unit \(feet or meters\) and the theme/);
    // the page's own storage keys, so this text goes stale loudly if the page starts storing more
    const js = readFileSync(join(process.cwd(), 'src/web/static/app.js'), 'utf8');
    const keys = [...js.matchAll(/store\('([^']+)'/g)].map((m) => m[1]).sort();
    assert.deepEqual([...new Set(keys)], ['bs-theme', 'bs-units']);
    assert.ok(!/document\.cookie|sessionStorage|indexedDB/.test(js), 'no other browser storage');
  });

  it('states this server\'s retention: memory only by default, disk with PERSIST_DIR', async () => {
    const mem = dialogOf(await pageWith());
    assert.match(mem, /kept only in the server's memory so they can be analyzed, never on its disk\. Each one is deleted 1 hour after/);
    const dir = mkdtempSync(join(tmpdir(), 'bs-legal-'));
    try {
      const disk = dialogOf(await pageWith({ PERSIST_DIR: dir, TRACE_TTL_MIN: '90' }));
      assert.match(disk, /on its disk in files only the server can read\. Each one is deleted from disk 90 minutes after/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('names the AI service that receives data, and only that one', async () => {
    const off = dialogOf(await pageWith());
    assert.match(off, /This server has no AI service turned on\. Nothing you upload or type is sent to an outside service\./);
    assert.ok(!/Anthropic handles|AWS handles/.test(off));

    const claude = dialogOf(await pageWith(ANTHROPIC));
    assert.match(claude, /the Claude API from Anthropic/);
    assert.match(claude, /href="https:\/\/www\.anthropic\.com\/legal\/commercial-terms" target="_blank" rel="noopener noreferrer"/);
    assert.match(claude, /href="https:\/\/www\.anthropic\.com\/legal\/privacy"/);
    assert.match(claude, /the operator name, comments, the OTDR maker and the test date/);
    assert.ok(!claude.includes('Get a second opinion'), 'no second opinion unless REVIEW_ENABLED');
    assert.ok(!claude.includes('Amazon Bedrock'));

    const review = dialogOf(await pageWith({ ...ANTHROPIC, REVIEW_ENABLED: 'true' }));
    assert.match(review, /<b>Find the fault<\/b> or <b>Get a second opinion<\/b>/);
    assert.match(review, /two pictures of the trace/);

    const aws = dialogOf(await pageWith(BEDROCK));
    assert.match(aws, /Amazon Bedrock, a service of Amazon Web Services \(AWS\)/);
    assert.match(aws, /href="https:\/\/aws\.amazon\.com\/service-terms\/"/);
    assert.match(aws, /href="https:\/\/aws\.amazon\.com\/privacy\/"/);
    assert.ok(!aws.includes('Anthropic handles'));
  });

  it('reads the facts from the configuration', () => {
    assert.deepEqual(legalFacts(testConfig()), { ttlMin: 60, onDisk: false, ai: 'off', review: false });
    assert.equal(legalFacts(testConfig(ANTHROPIC)).ai, 'anthropic');
    assert.equal(legalFacts(testConfig({ ...ANTHROPIC, REVIEW_ENABLED: 'true' })).review, true);
    assert.equal(legalFacts(testConfig({ ...BEDROCK, REVIEW_ENABLED: 'true' })).review, false, 'the review is Anthropic only');
    assert.equal(legalFacts(testConfig(BEDROCK)).ai, 'bedrock_mantle');
  });

  it('writes the retention time in plain words', () => {
    assert.equal(ttlText(1), '1 minute');
    assert.equal(ttlText(45), '45 minutes');
    assert.equal(ttlText(60), '1 hour');
    assert.equal(ttlText(90), '90 minutes');
    assert.equal(ttlText(180), '3 hours');
    assert.equal(ttlText(1440), '1 day');
    assert.equal(ttlText(10080), '7 days');
  });

  it('refuses a template that lost a slot', () => {
    const f: LegalFacts = { ttlMin: 60, onDisk: false, ai: 'off', review: false };
    assert.throws(() => fillLegal('<!--legal:retention-->', f), /missing <!--legal:ai-->/);
    assert.throws(() => fillLegal('<!--legal:ai-->', f), /missing <!--legal:retention-->/);
  });

  it('has no em dashes in any version of the text', async () => {
    for (const env of [{}, ANTHROPIC, { ...ANTHROPIC, REVIEW_ENABLED: 'true' }, BEDROCK]) {
      assert.ok(!dialogOf(await pageWith(env)).includes('—'), JSON.stringify(env));
    }
  });
});

describe('open-source credits', () => {
  const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as { dependencies: Record<string, string>; license: string; private: boolean };
  const installedLicense = (name: string) =>
    (JSON.parse(readFileSync(join(process.cwd(), 'node_modules', name, 'package.json'), 'utf8')) as { license: string }).license;

  it('the dialog lists every direct dependency with its license, and nothing else', async () => {
    const d = dialogOf(await pageWith());
    const listed = [...d.matchAll(/data-pkg="([^"]+)">[^<]+<\/span>: ([^<]+)<\/li>/g)].map((m) => [m[1], m[2]]);
    const expected = Object.keys(pkg.dependencies).sort().map((n) => [n, installedLicense(n)]);
    assert.deepEqual(listed.sort(), expected);
    assert.match(d, /href="\/fonts\/IBM-Plex-OFL\.txt\?v=[0-9a-f]{10}">SIL Open Font License 1\.1<\/a>/);
  });

  it('THIRD-PARTY-NOTICES.txt lists every runtime package with its license (run `npm run notices` if this fails)', () => {
    const txt = readFileSync(join(process.cwd(), 'THIRD-PARTY-NOTICES.txt'), 'utf8');
    const pkgs = runtimePackages();
    assert.ok(pkgs.length > 100, 'found the runtime tree');
    const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    // version-agnostic, so a patch bump does not fail the suite; a new package or a license change does
    const missing = pkgs.filter((p) => !new RegExp(`^  ${esc(p.name)}@\\S+ +${esc(p.license)}$`, 'm').test(txt)).map((p) => `${p.name} (${p.license})`);
    assert.deepEqual(missing, []);
    assert.ok(!pkgs.some((p) => p.license === 'UNKNOWN'), 'every runtime package has a known license');
    assert.ok(!pkgs.some((p) => /\bA?GPL\b|LGPL|SSPL/.test(p.license)), 'no copyleft runtime package');
    assert.match(txt, /IBM Plex Sans, IBM Plex Mono +OFL-1\.1/);
    assert.match(txt, /This Font Software is licensed under the SIL Open Font License, Version 1\.1\./);
  });

  it('the code itself is all rights reserved', () => {
    const lic = readFileSync(join(process.cwd(), 'LICENSE'), 'utf8');
    assert.match(lic, /Copyright \(c\) 2026 David Osisek\. All rights reserved\./);
    assert.match(lic, /See THIRD-PARTY-NOTICES\.txt\./);
    assert.equal(pkg.license, 'UNLICENSED');
    assert.equal(pkg.private, true);
  });
});
