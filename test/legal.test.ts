import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/http/app.js';
import { loadConfig } from '../src/config.js';
import { bytesText, fillLegal, legalFacts, termsVersionOf, ttlText, type LegalFacts } from '../src/web/legal.js';
import { runtimePackages } from '../scripts/third-party-notices.js';
import { fakeDeps, fakeSor, KEY, testConfig } from './service-doubles.js';
import { loadPage } from './page-dom.js';

const ANTHROPIC = { AI_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'test-anthropic-key' };
const BEDROCK = { AI_PROVIDER: 'bedrock_mantle', BEDROCK_API_KEY: 'test-bedrock-key' };
const GATE = { AUTH_MODE: 'proxy', AUTH_PROXY: 'cloudflare', AUTH_CF_TEAM: 'team-test', AUTH_CF_AUD: 'a'.repeat(64) };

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
  it('is in the public page shell, closed, behind two footer links', async () => {
    const html = await pageWith();
    assert.match(html, /<footer class="foot"><p class="foot-line">[^\n]*<a href="#legal" id="legal-open">Legal<\/a> &middot; <a href="#security" id="security-open">Security<\/a><\/p>/);
    const d = dialogOf(html);
    assert.match(d, /^<dialog class="legal" id="legal" aria-labelledby="legal-h">/, 'closed: no open attribute');
    const heads = [...d.matchAll(/<h3 id="([^"]+)">([^<]+)<\/h3>/g)].map((m) => `${m[1]} ${m[2]}`);
    assert.deepEqual(heads, ['legal-terms 1. Terms of use', 'legal-privacy 2. Privacy', 'legal-storage 3. Cookies and browser storage', 'legal-security 4. Security', 'legal-oss 5. Open-source software', 'legal-copy 6. Copyright']);
    assert.match(d, /The open-source parts in section 5 keep their own licenses\./);
    assert.ok(!html.includes('<!--legal:'), 'every slot is filled');
  });

  it('carries the disclaimer, the verify-first rule and the copyright', async () => {
    const d = dialogOf(await pageWith());
    assert.match(d, /<p class="legal-conspicuous"><strong>NO WARRANTY\. To the extent the law allows, BackScatteR is provided "as is" and "as available", without warranties of any kind, express or implied\./);
    assert.match(d, /<p class="legal-conspicuous"><strong>LIMIT OF LIABILITY\. To the fullest extent the law allows, CamoZeroDay is not liable/);
    assert.match(d, /Verify before you dig, cut or dispatch\./);
    assert.match(d, /&copy; 2026 David Osisek\. All rights reserved\./);
    assert.match(d, /governed by the laws of the State of Maine/);
  });

  it('ends the page with the product signature, drawn inline, and keeps the legal name in the dialog', async () => {
    const html = await pageWith();
    const foot = html.slice(html.indexOf('<footer class="foot">'), html.indexOf('</footer>') + 9);
    // The four lines of the signature, in order, as the last thing in the footer: by-line, mark, name, line.
    assert.match(
      foot,
      /<div class="sig-block"><span class="sig-by">Engineered by<\/span><svg class="sig" viewBox="0 0 340 85" aria-hidden="true" focusable="false">.*<\/svg><span class="sig-name">CamoZeroDay<\/span><span class="sig-tag">Engineered with intent\.<\/span><\/div><\/footer>$/,
    );
    assert.ok(!foot.includes('David Osisek'), 'the footer no longer prints the name');
    assert.ok(!foot.includes('&copy;'), 'the copyright line lives in the Legal dialog, not beside the signature');
    const sig = foot.slice(foot.indexOf('<svg'), foot.indexOf('</svg>') + 6);
    // The policy allows only the hashed stylesheet: an inline style attribute or block would be dropped by the browser.
    assert.ok(!/\sstyle=|<style|<script|href=|<image|<foreignObject|\son[a-z]+=/.test(sig), 'no inline style, script, link or embedded image');
    assert.match(sig, /<g class="sig-letters" fill-rule="evenodd">/, 'the letters take their colour from the stylesheet');
    // Inline, so no new public path: the allowlisted asset set is unchanged.
    assert.ok(!/src="[^"]*[Ss]ignature/.test(html));
    // The party to the terms is the operator's LEGAL_NAME, the maker's handle by default: no person is named there (owner,
    // 2026-12-15). The copyright line still names the copyright holder.
    assert.match(dialogOf(html), /CamoZeroDay is not liable/);
    assert.ok(!/David Osisek (is not liable|himself)|liability of David Osisek/.test(html), 'the terms name no person');
  });

  it('says what the browser stores, key by key, and the page stores exactly those', async () => {
    const d = dialogOf(await pageWith());
    assert.match(d, /<b>No tracking, no ads, no outside analytics\.<\/b>/);
    assert.match(d, /<b>No outside analytics, ads or third-party trackers\.<\/b>/);
    // the page's own storage keys, so this text goes stale loudly if the page starts storing more
    const js = readFileSync(join(process.cwd(), 'src/web/static/app.js'), 'utf8');
    const keys = [...new Set([...js.matchAll(/store\('([^']+)'/g)].map((m) => m[1]))].sort();
    assert.deepEqual(keys, ['bs-notice', 'bs-terms', 'bs-theme', 'bs-units']);
    const listed = [...d.matchAll(/<li><code>(bs-[a-z]+)<\/code>: /g)].map((m) => m[1]).sort();
    assert.deepEqual(listed, keys, 'the Legal dialog lists every key the page stores, and nothing else');
    assert.match(d, /The page keeps four items in your browser's local storage/);
    assert.ok(!/document\.cookie|sessionStorage|indexedDB/.test(js), 'no other browser storage');
    // Reset clears the unit, theme and notice keys (never the agreement), and says so.
    const forgot = [...js.matchAll(/forget\('([^']+)'\)/g)].map((m) => m[1]).sort();
    assert.deepEqual(forgot, ['bs-notice', 'bs-theme', 'bs-units']);
    assert.match(d, /<button type="button" class="btn" id="reset-choices">Reset saved choices<\/button>/);
    assert.match(d, /Reset clears the saved unit, theme and notice, and the page goes back to its defaults at once/);
    assert.match(d, /It keeps your agreement to the terms\./);
  });

  it('Reset saved choices clears the unit, theme and notice keys on the page and applies the defaults at once', async () => {
    const app = await buildApp({ config: testConfig(), deps: fakeDeps(), logger: false });
    try {
      // A browser that agreed to the terms, chose meters and the dark theme, and closed the notice.
      const page = loadPage(app, KEY, {
        storage: { 'bs-terms': 'agreed-version', 'bs-units': 'm', 'bs-theme': 'dark', 'bs-notice': 'seen' },
        before: (byId) => {
          // what the page shell carries: the terms version, and the unit and theme buttons
          byId('tg-ver').textContent = 'agreed-version';
          for (const u of ['ft', 'm']) byId('u-' + u).setAttribute('data-unit', u);
          for (const t of ['system', 'light', 'dark']) byId('t-' + t).setAttribute('data-theme-choice', t);
        },
      });
      await page.settle();
      assert.equal(page.byId('terms-gate').open, false, 'agreed: not asked again');
      assert.equal(page.byId('store-note').hidden, true, 'the notice was closed before');
      assert.equal(page.byId('u-m').getAttribute('aria-pressed'), 'true');
      assert.equal(page.byId('t-dark').getAttribute('aria-pressed'), 'true');
      page.byId('reset-choices').click();
      assert.deepEqual(page.storage, { 'bs-terms': 'agreed-version' }, 'unit, theme and notice cleared; the agreement kept');
      assert.equal(page.byId('u-ft').getAttribute('aria-pressed'), 'true', "the server's unit (feet by default)");
      assert.equal(page.byId('t-system').getAttribute('aria-pressed'), 'true', 'the system theme');
      assert.equal(page.byId('store-note').hidden, false, 'the notice is back at once');
      assert.match(page.byId('reset-msg').textContent, /^Saved choices cleared\./);
    } finally {
      await app.close();
    }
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

  it('says what the logs hold: the audit log records the address on writes and refusals, the request log never does', async () => {
    const d = dialogOf(await pageWith());
    assert.match(d, /The server's request log records each request's method, path, result code and a request ID \(and the ID your software sent, if any\), and no IP address\./);
    assert.match(d, /The audit log also records your IP address when you upload a trace file with the page or the API's upload call, delete one or all of yours, change a label or event or set a trace's expected length, and when the server refuses a request \(for example /);
    assert.match(d, /so that misuse can be traced\. A flood of refusals is not written one by one: it is cut to one record per address and reason a minute, plus a summary that names the addresses left out, so the log cannot be used to fill the disk\. Uploads sent through the AI tools \(MCP\) or together with an AI question are recorded without an address\./);
    assert.match(d, /The audit log is a file on the server or, when the server has no audit file, lines in the same output stream as the request log, so it is then kept as long as that stream is, addresses included\. While the audit file cannot be written, its records are copied to that stream too\. Neither log holds file names, file text, notes or keys\./);
    assert.ok(!d.includes('Logs never contain IP addresses') && !d.includes("The server's log holds no IP addresses"), 'the old sentences are gone');
    // Every refusal the request pipeline can make is one the text names (so a new refusal makes this test ask for a word).
    const named: Record<string, RegExp> = {
      unauthorized: /wrong or missing key or sign-in/, signin_required: /wrong or missing key or sign-in/, account_not_allowed: /missing permission/, forbidden: /missing permission/,
      cross_site: /another site/, rate_limited: /too many requests/, not_local: /outside the allowed network/, not_lan: /outside the allowed network/, host_not_allowed: /unexpected host name/,
      auth_unavailable: /cannot check sign-ins/, audit_unavailable: /write its audit log/,
      // the upload budget (src/http/app.ts, BodyBudget): too many uploads at once, for the key or for the server
      too_many_uploads: /too many requests/, uploads_busy: /too many requests/,
      // a write from a page that agreed to other terms than the server's (X-Terms-Version)
      terms_outdated: /a change sent from a page opened under older terms/,
    };
    const src = readFileSync(join(process.cwd(), 'src/http/app.ts'), 'utf8');
    const codes = new Set([...src.matchAll(/refuse\(\d{3}, '([a-z_]+)'/g), ...src.matchAll(/fail\(\d{3}, '([a-z_]+)'/g)].map((m) => m[1]));
    for (const c of codes) assert.ok(named[c] && named[c].test(d), `the privacy text names the refusal ${c}`);
    assert.ok(codes.size >= 8, [...codes].join(','));
    // The same claims, checked against the running server: the address is in the audit lines (upload, refusal) and in no service log line.
    const logs: string[] = [];
    const audit: string[] = [];
    const app = await buildApp({ config: testConfig({ LOG_LEVEL: 'info' }), deps: fakeDeps(), logStream: { write: (l) => void logs.push(l) }, auditStream: { write: (l) => void audit.push(l) } });
    try {
      const up = await app.inject({ method: 'POST', url: '/v1/traces', headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/octet-stream' }, payload: Buffer.from(fakeSor()), remoteAddress: '203.0.113.9' });
      assert.equal(up.statusCode, 201);
      const bad = await app.inject({ method: 'GET', url: '/v1/status', headers: { authorization: 'Bearer nope' }, remoteAddress: '203.0.113.10' });
      assert.equal(bad.statusCode, 401);
    } finally {
      await app.close();
    }
    const recs = audit.map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.deepEqual(recs.map((r) => [r.action, r.ip]), [['upload', '203.0.113.9'], ['refused', '203.0.113.10']]);
    assert.ok(logs.length > 0);
    assert.ok(!logs.join('').includes('203.0.113'), 'no address in the request log');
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
    // Find the fault can send file text; the second opinion always does, and the dialog says which is which.
    assert.match(review, /with <b>Find the fault<\/b> this can include cable and fiber IDs, .*the OTDR maker and the test date;<\/li>/);
    assert.match(review, /<b>Get a second opinion<\/b> always sends the text it finds in the file \(the file name, cable and fiber IDs, the A and B locations, the operator name, comments and the event comments stored in the file\)/);
    assert.ok(!claude.includes('always sends'), 'the second-opinion bullet is only there when the second opinion is');

    const aws = dialogOf(await pageWith(BEDROCK));
    assert.match(aws, /Amazon Bedrock, a service of Amazon Web Services \(AWS\)/);
    assert.match(aws, /href="https:\/\/aws\.amazon\.com\/service-terms\/"/);
    assert.match(aws, /href="https:\/\/aws\.amazon\.com\/privacy\/"/);
    assert.ok(!aws.includes('Anthropic handles'));
  });

  it('tells a researcher how to report a problem, and what protects the service', async () => {
    const d = dialogOf(await pageWith());
    assert.match(d, /<h4>Report a problem privately<\/h4>\s*<p>If you find a security problem, email <a href="mailto:security@osisekfamily\.com">/);
    assert.match(d, /Please do not post it publicly before it is fixed, and do not attach real trace files/);
    for (const b of ['Uploaded files are treated as untrusted.', 'The page loads nothing from other sites.', 'The AI cannot take over.', 'Exports are safe to open.', 'Limits against abuse.', 'The server is locked down.', 'It is tested and scanned.']) {
      assert.ok(d.includes(`<li><b>${b}</b>`), b);
    }
    assert.match(d, /full threat model .* in SECURITY\.md/);
  });

  it('says who can get in, for the sign-in mode this server runs', async () => {
    const key = dialogOf(await pageWith());
    assert.match(key, /<li><b>Who can get in\.<\/b> Everything except this page itself, its logo, favicon and fonts, a health check and the security contact file needs an access key\./);
    assert.match(key, /The page keeps your key only in the open tab and does not save it in your browser \(your browser's password manager may offer to, which is your choice\)\./);
    assert.match(key, /the keys themselves stay in the settings its operator gave it\./);
    const gate = dialogOf(await pageWith(GATE));
    assert.match(gate, /needs you to sign in\. The server trusts only the sign-in service's signed token/);
    assert.ok(!/<li><b>Who can get in\.<\/b>[^<]*access key/.test(gate), 'no key talk behind a gate');
    const local = dialogOf(await pageWith({ AUTH_MODE: 'local' }));
    assert.match(local, /This server runs in local mode: it answers only this computer/);
    const lan = dialogOf(await pageWith({ AUTH_MODE: 'lan', LAN_HOSTS: 'localhost' }));
    assert.match(lan, /No sign-in: this server answers only devices on this home network/);
    assert.match(lan, /Anyone on the network can use it, including the AI features\./);
    const open = dialogOf(await pageWith({ AUTH_MODE: 'disabled' }));
    assert.match(open, /set up without sign-in, for testing only\. Do not upload real data to it\./);
    for (const d of [key, gate, local, lan, open]) assert.equal(d.match(/<b>Who can get in\.<\/b>/g)?.length, 1);
  });

  it('reads the facts from the configuration', () => {
    assert.deepEqual(legalFacts(testConfig()), { ttlMin: 60, onDisk: false, db: false, quota: null, bytesQuota: null, ai: 'off', aiVia: null, review: false, auth: 'apikey', gate: null, idp: [], vendor: 'CamoZeroDay', contact: 'security@osisekfamily.com', stats: null });
    assert.deepEqual(legalFacts(testConfig({ LEGAL_NAME: 'Northline Fiber', CONTACT_EMAIL: 'noc@northline.example' })).vendor, 'Northline Fiber');
    assert.equal(legalFacts(testConfig(GATE)).gate, 'cloudflare');
    assert.equal(legalFacts(testConfig({ AUTH_MODE: 'local' })).auth, 'local');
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
    const f: LegalFacts = { ttlMin: 60, onDisk: false, db: false, quota: null, bytesQuota: null, ai: 'off', aiVia: null, review: false, auth: 'apikey', gate: null, idp: [], vendor: 'CamoZeroDay', contact: 'security@osisekfamily.com', stats: null };
    assert.throws(() => fillLegal('<!--legal:retention-->', f), /missing <!--legal:ai-->/);
    assert.throws(() => fillLegal('<!--legal:ai-->', f), /missing <!--legal:retention-->/);
    assert.throws(() => fillLegal('<!--legal:retention--><!--legal:ai-->', f), /missing <!--legal:access-->/);
    assert.throws(() => fillLegal('<!--legal:retention--><!--legal:ai--><!--legal:access-->', f), /missing <!--legal:cookies-->/);
    assert.throws(() => fillLegal('<!--legal:retention--><!--legal:ai--><!--legal:access--><!--legal:cookies--><!--legal:notice-->', f), /missing <!--legal:vendor-->/);
    assert.throws(() => fillLegal('<!--legal:retention--><!--legal:ai--><!--legal:access--><!--legal:cookies--><!--legal:notice--><!--legal:vendor-->', f), /missing <!--legal:contact-->/);
    assert.throws(() => fillLegal('<!--legal:retention--><!--legal:ai--><!--legal:access--><!--legal:cookies--><!--legal:notice--><!--legal:vendor--><!--legal:contact-->', f), /missing <!--legal:version-->/);
  });

  it('has no em dashes in any version of the text', async () => {
    const envs: Array<Record<string, string>> = [{}, ANTHROPIC, { ...ANTHROPIC, REVIEW_ENABLED: 'true' }, BEDROCK, GATE, { AUTH_MODE: 'local' }, { AUTH_MODE: 'lan', LAN_HOSTS: 'localhost' }, { AUTH_MODE: 'disabled' }];
    for (const env of envs) {
      // the whole page: the Legal dialog, the terms dialog, the storage notice and the 811 lines
      assert.ok(!(await pageWith(env)).includes(String.fromCharCode(0x2014)), JSON.stringify(env));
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

describe('the Privacy text names what else is kept (whole-branch audit, web finding 8)', () => {
  const html = readFileSync(join(process.cwd(), 'src/web/static/index.html'), 'utf8');
  const privacy = (f: LegalFacts) => {
    const s = fillLegal(html, f);
    const a = s.indexOf('<section aria-labelledby="legal-privacy">');
    return s.slice(a, s.indexOf('</section>', a));
  };
  const base: LegalFacts = { ttlMin: 60, onDisk: false, db: false, quota: null, bytesQuota: null, ai: 'off', aiVia: null, review: false, auth: 'apikey', gate: null, idp: [], vendor: 'CamoZeroDay', contact: 'security@osisekfamily.com', stats: null };
  const STATS = { perPerson: false, rawDays: 90, dailyDays: 730 };
  it('the cached pictures after a delete, and the account printed as the technician behind a sign-in', () => {
    for (const f of [base, { ...base, onDisk: true }, { ...base, db: true, ttlMin: 365 * 1440, quota: 2000, bytesQuota: 2 * 1024 ** 3 }]) {
      const p = privacy(f);
      assert.match(p, /Pictures of a trace that the server draws for the page stay in its memory for a while after the trace is deleted/);
      assert.match(p, /when you give none and you are signed in through a sign-in service, it prints the name or email of your account as the technician, and as the PDF's author\./);
      assert.match(p, /So do the samples of a trace that the server's measuring threads keep, as numbers only, for up to 32 traces in each thread\./);
    }
    assert.match(privacy({ ...base, db: true, ttlMin: 365 * 1440, quota: 2000 }), /Each server instance also keeps the analysis of a trace it opened in its memory for up to an hour: after a delete, the instance that deleted it drops it unless another trace uses the same file, and another instance can still hold it for that hour\./);
    assert.doesNotMatch(html, /is never saved/, 'no key text says never saved');
  });
  it('with a database: when each trace was last opened, and the person record\'s role source, status and first-seen time', () => {
    const p = privacy({ ...base, db: true, ttlMin: 365 * 1440, quota: 2000, bytesQuota: 2 * 1024 ** 3 });
    assert.match(p, /Each trace's record also holds when it was last opened\./);
    assert.match(p, /the role worked out from them and where that role came from, the account's status \(in use, or turned off or erased by an administrator\), when it was first seen and the last day it was used\./);
  });
  it('with a database: the most traces and the most bytes one person keeps, and the reading with no byte limit', () => {
    const db = { ...base, db: true, ttlMin: 365 * 1440, quota: 2000 };
    assert.match(privacy({ ...db, bytesQuota: 2 * 1024 ** 3 }), /One person keeps at most 2000 traces and 2 GiB of trace files: past either, a new upload is refused, and nothing is deleted to make room\./);
    const off = privacy({ ...db, bytesQuota: 0 });
    assert.match(off, /One person keeps at most 2000 traces, with no limit on their total size: past that, a new upload is refused, and nothing is deleted to make room\./);
    assert.doesNotMatch(off, /GiB|MiB|bytes of trace files/);
    for (const f of [base, { ...base, onDisk: true }]) assert.doesNotMatch(privacy(f), /One person keeps at most/);
  });
  it('with a database: what the usage counts hold and never hold, whether they name anyone, and how long they are kept (backbone step I8)', () => {
    const db = { ...base, db: true, ttlMin: 365 * 1440, quota: 2000, bytesQuota: 2 * 1024 ** 3 };
    const org = privacy({ ...db, stats: STATS });
    assert.match(org, /The server also counts how it is used\./);
    assert.match(org, /These counts never hold file names or file text, cable or fiber IDs, locations, notes, trace IDs, distances, IP addresses or keys\./);
    assert.match(org, /On this server the counts are for the whole organization and name no one; the server's administrators see only those totals\./);
    assert.match(org, /The record of each request is deleted after 90 days, and the daily totals after 730 days\./);
    assert.doesNotMatch(org, /names the account or key/);
    const each = privacy({ ...db, stats: { perPerson: true, rawDays: 1, dailyDays: 30 } });
    assert.match(each, /On this server each count also names the account or key that made the request, and the server's administrators can see each person's counts\./);
    assert.match(each, /deleted after 1 day, and the daily totals after 30 days\./);
    for (const f of [base, { ...base, onDisk: true }]) assert.doesNotMatch(privacy(f), /counts how it is used/, 'nothing is counted without a database');
  });
  it('with a database: how long traces are kept, what is kept about a person, what administrators see, how to delete it and get erased, and the backups (ISC-59)', () => {
    const db = { ...base, db: true, ttlMin: 365 * 1440, quota: 2000, bytesQuota: 2 * 1024 ** 3 };
    const org = privacy({ ...db, stats: STATS });
    // how long traces are kept, from TRACE_RETENTION_DAYS
    assert.match(org, /Each one is deleted 365 days after it was last uploaded \(uploading the same file again restarts the clock\), or when you delete it\./);
    assert.match(privacy({ ...db, ttlMin: 30 * 1440, stats: STATS }), /Each one is deleted 30 days after it was last uploaded/);
    // what is kept about a person, and for how long
    assert.match(org, /For each person who signs in, the database also keeps the account id the sign-in service gives \(its issuer and subject\), the email and name it states, the role worked out from them/);
    assert.match(org, /This record is kept until an administrator erases the account, even after all its traces are deleted\./);
    assert.match(org, /The server also counts how it is used\./, 'the usage counts are part of what is kept');
    // what administrators see, and what they cannot
    assert.match(org, /<b>What administrators see\.<\/b> The server's administrators see the usage counts above, which hold no file content, and a list of the people and access keys that have used this server, with the account id, email, name, role, status and last day used of each\./);
    assert.match(org, /They can turn an account off or erase it, but they cannot open, read or download your traces through the service\./);
    assert.match(org, /The audit log records each time an administrator looks at the list of people or changes an account, by the account's id\./);
    // how to delete one's own traces, and get the account erased
    assert.match(org, /You can delete one trace from the list of your traces, or all of your traces at once with the API's delete-all call \(<code>DELETE \/v1\/me\/traces<\/code>\), if your access key or account may delete traces\./);
    assert.match(org, /Either way the stored file is deleted too, unless another person uploaded the same file, and your account record stays\./);
    assert.match(org, /To have your account erased as well, ask this server's administrator, normally through your employer\./);
    assert.match(org, /Erasing deletes your traces, the files only you used, and forgets your email, name and last day used\. The account id stays, so the same sign-in is still refused\./);
    assert.match(org, /The audit log keeps its records, which can name your account by its email, for as long as this server keeps its logs\./);
    // the backups, and who holds the data for whom
    assert.match(org, /Deleted traces, files and account details can stay in backups of the database and its file storage until those backups expire; how long that is depends on how this server is run\./);
    assert.match(org, /This server is run for an organization, normally your employer, which decides who may use it and how long data is kept\./);
    assert.match(org, /If another company runs or hosts it for that organization \(the database and file storage can be on a cloud provider's servers\), that company holds this data for the organization and under its instructions, not for its own use\./);
    assert.doesNotMatch(org, /not deleted yet|last day used and agreement/, 'no record the server does not keep, and no "not deleted yet"');
    assert.doesNotMatch(org, /record of each of your requests|daily totals keep only that id/, 'with counts that name no one, an erase has no per-person counts to mention');
    // counting per person: an erase also deletes the per-request records, and the daily totals keep only the id
    const each = privacy({ ...db, stats: { ...STATS, perPerson: true } });
    assert.match(each, /Erasing deletes your traces, the files only you used and the record of each of your requests, and forgets your email, name and last day used\. The account id stays, so the same sign-in is still refused, and the daily totals keep only that id\./);
    // none of this without a database
    for (const f of [base, { ...base, onDisk: true }]) {
      const p = privacy(f);
      assert.doesNotMatch(p, /What administrators see|DELETE \/v1\/me\/traces|erase|backups of the database|run for an organization/, 'no accounts, administrators or database backups without a database');
    }
  });
  it('reads the statistics settings from the configuration, with a database only', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bsx-legal-stats-'));
    try {
      const env = { DATABASE_URL: 'postgres://bsx:pw@db.internal.example:5432/backscatter', BLOB_DIR: join(dir, 'blobs') };
      assert.deepEqual(legalFacts(testConfig(env)).stats, STATS);
      assert.deepEqual(legalFacts(testConfig({ ...env, STATS_PER_PERSON: 'true', STATS_RAW_DAYS: '7', STATS_DAILY_DAYS: '365' })).stats, { perPerson: true, rawDays: 7, dailyDays: 365 });
      assert.notEqual(termsVersionOf(legalFacts(testConfig(env))), termsVersionOf(legalFacts(testConfig({ ...env, STATS_PER_PERSON: 'true' }))), 'counting per person is another text, so the page asks again');
      assert.equal(legalFacts(testConfig({ STATS_PER_PERSON: 'true' })).stats, null, 'no database, nothing counted');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('reads TRACE_BYTES_PER_PERSON from the configuration, the way the trace count is read', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bsx-legal-db-'));
    try {
      const env = { DATABASE_URL: 'postgres://bsx:pw@db.internal.example:5432/backscatter', BLOB_DIR: join(dir, 'blobs') };
      const f = legalFacts(testConfig(env));
      assert.equal(f.db, true);
      assert.equal(f.quota, 2000);
      assert.equal(f.bytesQuota, 2 * 1024 ** 3, '2 GiB by default');
      assert.equal(legalFacts(testConfig({ ...env, TRACE_BYTES_PER_PERSON: '0' })).bytesQuota, 0, '0 is no byte limit');
      assert.equal(legalFacts(testConfig({ ...env, TRACE_BYTES_PER_PERSON: String(500 * 1024 ** 2) })).bytesQuota, 500 * 1024 ** 2);
      assert.equal(legalFacts(testConfig()).bytesQuota, null, 'no database, no byte limit to name');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('writes a byte limit exactly, in the largest whole unit', () => {
    assert.equal(bytesText(2 * 1024 ** 3), '2 GiB');
    assert.equal(bytesText(1024 ** 4), '1024 GiB');
    assert.equal(bytesText(500 * 1024 ** 2), '500 MiB');
    assert.equal(bytesText(20 * 1024 ** 2), '20 MiB');
    assert.equal(bytesText(1_500_000_000), '1,500,000,000 bytes');
    assert.equal(bytesText(20_971_521), '20,971,521 bytes');
  });
});

// AI_ALLOWED_HOSTS: in production the model client may reach a host named there besides the provider's own. The Privacy
// section says the requests go through a service in between when the address really used is not the provider's own, and
// says nothing more otherwise. It does not print that host: the Legal dialog is readable before sign-in, and an internal
// gateway's name is not for anyone who loads the page (lead, 2026-12-15).
describe('the Privacy text says when the AI requests go through a gateway, without naming it', () => {
  const prod = { LOG_LEVEL: 'silent', ENVIRONMENT: 'production', AUTH_MODE: 'apikey', API_KEYS: KEY };
  const GW = 'ai-gw.northline.example:8443';
  const html = readFileSync(join(process.cwd(), 'src/web/static/index.html'), 'utf8');
  const privacy = (f: LegalFacts) => {
    const s = fillLegal(html, f);
    const a = s.indexOf('<section aria-labelledby="legal-privacy">');
    return s.slice(a, s.indexOf('</section>', a));
  };
  const via = (env: Record<string, string>) => legalFacts(loadConfig({ ...prod, ...env })).aiVia;

  it('reads the host from the base URL the model client uses, never from a list entry it does not use', () => {
    assert.equal(via(ANTHROPIC), null, 'api.anthropic.com is the provider\'s own');
    assert.equal(via({ ...ANTHROPIC, AI_ALLOWED_HOSTS: GW }), null, 'named in AI_ALLOWED_HOSTS but not used: nothing goes there');
    assert.equal(via({ ...ANTHROPIC, AI_ALLOWED_HOSTS: `AI-GW.northline.example:8443,other.northline.example`, ANTHROPIC_BASE_URL: `https://${GW}/anthropic` }), GW, 'a gateway in production');
    assert.equal(via(BEDROCK), null, 'the Bedrock Mantle address is the provider\'s own');
    assert.equal(via({ ...BEDROCK, BEDROCK_MANTLE_BASE_URL: 'https://bedrock-mantle.us-west-2.api.aws/v1' }), null, 'in any region');
    assert.equal(via({ ...BEDROCK, AI_ALLOWED_HOSTS: GW, BEDROCK_MANTLE_BASE_URL: `https://${GW}/v1` }), GW);
    assert.equal(via({ AI_ALLOWED_HOSTS: GW, ANTHROPIC_BASE_URL: `https://${GW}` }), null, 'no AI service: nothing is sent anywhere');
    assert.equal(legalFacts(testConfig({ ...ANTHROPIC, ANTHROPIC_BASE_URL: 'https://llm.northline.example' })).aiVia, 'llm.northline.example', 'outside production any https host the base URL names');
  });

  it('says so in one more sentence that names no host; without a gateway the text is as before', () => {
    const base: LegalFacts = { ...legalFacts(testConfig(ANTHROPIC)), aiVia: null };
    const plain = privacy(base);
    assert.doesNotMatch(plain, /own address|in between/);
    const p = privacy({ ...base, aiVia: GW });
    assert.match(p, /<p>The server does not send this data to Anthropic's own address: it sends it to a service this server's operator set up in between \(such as a gateway that passes it on to Anthropic\)\. That service receives the same data\. Ask whoever runs this server who runs that service and what it keeps\.<\/p><p>Anthropic handles that data under its own/);
    assert.match(privacy({ ...base, ai: 'bedrock_mantle', aiVia: GW }), /does not send this data to AWS's own address: it sends it to a service this server's operator set up in between/);
    assert.doesNotMatch(p, /ai-gw|northline|<code>/, 'the gateway is not named on the public page');
    assert.equal(p.replace(/<p>The server does not send this data[^]*?<\/p>/, ''), plain, 'the one sentence is all that changes');
    assert.doesNotMatch(privacy({ ...base, aiVia: 'a<b>"&\'' }), /a<b>|a&lt;b/, 'nothing of the host reaches the page, whatever it is');
    assert.doesNotMatch(privacy({ ...base, ai: 'off', aiVia: GW }), /ai-gw/, 'no AI service, no host');
  });

  it('is in the page a server with a gateway serves, and is a new terms version, so the page asks again', async () => {
    const gw = { ...ANTHROPIC, ANTHROPIC_BASE_URL: `https://${GW}` };
    const d = dialogOf(await pageWith(gw));
    assert.match(d, /it sends it to a service this server's operator set up in between/);
    assert.ok(!d.includes('ai-gw.northline.example'), 'the public page does not print the gateway host');
    assert.doesNotMatch(dialogOf(await pageWith(ANTHROPIC)), /own address/);
    assert.notEqual(termsVersionOf(legalFacts(testConfig(gw))), termsVersionOf(legalFacts(testConfig(ANTHROPIC))));
    assert.equal(termsVersionOf(legalFacts(testConfig({ ...ANTHROPIC, AI_ALLOWED_HOSTS: GW }))), termsVersionOf(legalFacts(testConfig(ANTHROPIC))), 'a list entry nothing uses changes nothing');
  });
});
