import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/http/app.js';
import { DEFAULT_LEGAL_NAME, loadConfig } from '../src/config.js';
import { legalFacts, termsVersionOf } from '../src/web/legal.js';
import { SECURITY_CONTACT, SECURITY_TXT_EXPIRES, SECURITY_TXT_PATH, securityTxt, securityTxtNeedsRenewal } from '../src/web/security-txt.js';
import { fakeDeps, testConfig } from './service-doubles.js';

const DAY = 24 * 3600_000;
const GATE = { AUTH_MODE: 'proxy', AUTH_PROXY: 'cloudflare', AUTH_CF_TEAM: 'team-test', AUTH_CF_AUD: 'a'.repeat(64) };
const FIELD = /^(Contact|Expires|Preferred-Languages|Canonical|Policy|Encryption|Acknowledgments|Hiring|CSAF): (.+)$/;

async function get(env: Record<string, string> = {}, method: 'GET' | 'HEAD' = 'GET') {
  const app = await buildApp({ config: testConfig(env), deps: fakeDeps(), logger: false });
  try {
    return await app.inject({ method, url: SECURITY_TXT_PATH });
  } finally {
    await app.close();
  }
}

describe('/.well-known/security.txt (RFC 9116)', () => {
  it('is public, plain text and cacheable, with no credential', async () => {
    const envs: Array<Record<string, string>> = [{}, GATE, { AUTH_MODE: 'local' }];
    for (const env of envs) {
      const r = await get(env);
      assert.equal(r.statusCode, 200, JSON.stringify(env));
      assert.equal(String(r.headers['content-type']), 'text/plain; charset=utf-8');
      assert.equal(String(r.headers['cache-control']), 'public, max-age=86400');
      assert.equal(String(r.headers['x-content-type-options']), 'nosniff');
    }
    assert.equal((await get({}, 'HEAD')).statusCode, 200);
  });

  it('has the required fields, once each where the RFC says so, and nothing else', async () => {
    const body = (await get()).body;
    const lines = body.split('\n');
    assert.equal(lines.pop(), '', 'ends with a newline');
    const fields = lines.filter((l) => !l.startsWith('#'));
    for (const l of fields) assert.match(l, FIELD, `not a known field: ${l}`);
    const values = (name: string) => fields.filter((l) => l.startsWith(name + ': ')).map((l) => l.slice(name.length + 2));
    assert.deepEqual(values('Contact'), [`mailto:${SECURITY_CONTACT}`]);
    assert.deepEqual(values('Expires'), [SECURITY_TXT_EXPIRES], 'exactly one Expires');
    assert.deepEqual(values('Preferred-Languages'), ['en']);
    assert.deepEqual(values('Canonical'), [], 'no Canonical without PUBLIC_URL');
    assert.ok(!body.includes('—'), 'no em dashes');
    assert.match(body, /do not post it publicly/);
  });

  it('adds the Canonical line from PUBLIC_URL', async () => {
    const body = (await get({ PUBLIC_URL: 'https://backscatter.example.com/' })).body;
    assert.match(body, /^Canonical: https:\/\/backscatter\.example\.com\/\.well-known\/security\.txt$/m);
    assert.equal(securityTxt({ publicUrl: null, legal: { name: 'CamoZeroDay', contact: SECURITY_CONTACT } }).includes('Canonical'), false);
  });

  it('Expires is a valid date, under a year away and not due for renewal (move SECURITY_TXT_EXPIRES forward if this fails)', () => {
    const t = Date.parse(SECURITY_TXT_EXPIRES);
    assert.ok(Number.isFinite(t), 'parses');
    assert.match(SECURITY_TXT_EXPIRES, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/, 'RFC 3339 in UTC');
    assert.ok(t - Date.now() <= 366 * DAY, 'RFC 9116 recommends less than a year ahead');
    assert.equal(securityTxtNeedsRenewal(), false, `Expires ${SECURITY_TXT_EXPIRES} is under 30 days away or past`);
    assert.equal(securityTxtNeedsRenewal(t - 29 * DAY), true);
    assert.equal(securityTxtNeedsRenewal(t - 31 * DAY), false);
  });

  it('matches the contact on the page, which links to it', async () => {
    const app = await buildApp({ config: testConfig(), deps: fakeDeps(), logger: false });
    try {
      const html = (await app.inject({ method: 'GET', url: '/' })).body;
      assert.ok(html.includes(`mailto:${SECURITY_CONTACT}`));
      assert.ok(html.includes(`<a href="${SECURITY_TXT_PATH}">${SECURITY_TXT_PATH}</a>`));
    } finally {
      await app.close();
    }
  });

  it('PUBLIC_URL must be an https origin', () => {
    const base = { AUTH_MODE: 'apikey', API_KEYS: 'k'.repeat(24), LOG_LEVEL: 'silent' };
    assert.equal(loadConfig({ ...base, PUBLIC_URL: 'https://bs.example.com' }).publicUrl, 'https://bs.example.com');
    assert.equal(loadConfig({ ...base, PUBLIC_URL: 'http://127.0.0.1:8080/' }).publicUrl, 'http://127.0.0.1:8080');
    assert.equal(loadConfig(base).publicUrl, null);
    for (const bad of ['http://bs.example.com', 'https://bs.example.com/app', 'https://bs.example.com/?x=1', 'https://u:p@bs.example.com', 'bs.example.com']) {
      assert.throws(() => loadConfig({ ...base, PUBLIC_URL: bad }), /PUBLIC_URL/, bad);
    }
  });
});

describe('who offers this copy, and the contact (LEGAL_NAME, CONTACT_EMAIL; owner, 2026-12-15)', () => {
  const base = { AUTH_MODE: 'apikey', API_KEYS: 'k'.repeat(24), LOG_LEVEL: 'silent' };
  async function page(env: Record<string, string> = {}) {
    const app = await buildApp({ config: testConfig(env), deps: fakeDeps(), logger: false });
    try {
      return (await app.inject({ method: 'GET', url: '/' })).body;
    } finally {
      await app.close();
    }
  }

  it('defaults to the maker\'s handle and security mailbox, so the terms name no person', async () => {
    const c = loadConfig(base);
    assert.deepEqual(c.legal, { name: DEFAULT_LEGAL_NAME, contact: SECURITY_CONTACT });
    assert.equal(DEFAULT_LEGAL_NAME, 'CamoZeroDay');
    const html = await page();
    assert.match(html, /LIMIT OF LIABILITY\. To the fullest extent the law allows, CamoZeroDay is not liable/);
    assert.match(html, /the liability of CamoZeroDay is limited, as the full terms say\./);
    assert.match(html, /BackScatteR here is offered by CamoZeroDay\. Questions about these terms or your data: <a href="mailto:security@osisekfamily\.com">security@osisekfamily\.com<\/a>\./);
    assert.match(html, /What these terms allow\.<\/b> They let you use the copy of BackScatteR that CamoZeroDay runs here, through this page and its API, for your own work\./);
    assert.ok(!html.includes('<!--legal:'), 'every slot filled');
  });

  it('an operator names itself and its mailbox: the terms, the Legal dialog and security.txt all say so', async () => {
    const env = { LEGAL_NAME: "Northline Fiber & Co. (Maine)", CONTACT_EMAIL: 'noc-security@northline.example' };
    const html = await page(env);
    assert.match(html, /To the fullest extent the law allows, Northline Fiber &amp; Co\. \(Maine\) is not liable/);
    assert.ok(!html.includes('CamoZeroDay is not liable'));
    assert.equal((html.match(/mailto:noc-security@northline\.example/g) ?? []).length, 3, 'the terms, privacy and security sections');
    assert.ok(!html.includes('mailto:security@osisekfamily.com'));
    const body = (await get(env)).body;
    assert.match(body, /^Contact: mailto:noc-security@northline\.example$/m);
  });

  it('another name or contact is another terms version, so people agree again', () => {
    const v = (env: Record<string, string>) => termsVersionOf(legalFacts(loadConfig({ ...base, ...env })));
    const plain = v({});
    assert.notEqual(v({ LEGAL_NAME: 'Northline Fiber' }), plain);
    assert.notEqual(v({ CONTACT_EMAIL: 'noc@northline.example' }), plain);
    assert.equal(v({ LEGAL_NAME: 'CamoZeroDay', CONTACT_EMAIL: 'security@osisekfamily.com' }), plain, 'the defaults written out are the same text');
  });

  it('refuses markup, line breaks and anything that is not one address', () => {
    for (const empty of ['', '   ']) assert.equal(loadConfig({ ...base, LEGAL_NAME: empty }).legal.name, 'CamoZeroDay', 'empty is unset, like every setting');
    for (const bad of ['<script>x</script>', 'A "quoted" name', 'Line\nbreak', 'Semi;colon', 'x'.repeat(81)]) {
      assert.throws(() => loadConfig({ ...base, LEGAL_NAME: bad }), /LEGAL_NAME/, JSON.stringify(bad));
    }
    for (const bad of ['security', 'a@b', 'a b@example.com', 'a@example.com, b@example.com', '<a@example.com>', 'a@example.com\nCanonical: x', '"a"@example.com']) {
      assert.throws(() => loadConfig({ ...base, CONTACT_EMAIL: bad }), /CONTACT_EMAIL/, JSON.stringify(bad));
    }
    assert.equal(loadConfig({ ...base, LEGAL_NAME: 'Fibra Óptica Nórdica' }).legal.name, 'Fibra Óptica Nórdica', 'letters of any script');
  });
});
