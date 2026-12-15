/**
 * The click to accept the terms (the terms dialog, POST /v1/terms/accept, the terms_accept audit record), the warranty and
 * liability wording, the cookie text and the storage notice by auth mode, and the 811 line on the page and in the reports.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { buildApp } from '../src/http/app.js';
import { loadConfig } from '../src/config.js';
import { fillLegal, legalFacts, termsVersionOf, type LegalFacts } from '../src/web/legal.js';
import { TERMS_VERSION } from '../src/web/terms.js';
import { DIG_SAFE_LINE } from '../src/report/text.js';
import { cableReportPdf, fiberReportPdf } from '../src/report/index.js';
import { fakeDeps, fakeSor, KEY, testConfig } from './service-doubles.js';
import { loadPage, said } from './page-dom.js';

/**
 * The terms text a person agrees to, per version: the Terms of use and the Privacy sections of the Legal dialog (the terms point
 * to the privacy text) and the whole terms dialog, as written in the page template. Change any of them and this table fails until TERMS_VERSION (src/web/terms.ts) moves
 * to a new version with its own entry here, so a wording change always asks every browser again. Never edit a past entry.
 */
const PINNED_TERMS: Record<string, string> = {
  // re-pinned before any release: the pinned text now also covers the Privacy section and the whole dialog, and the warranty
  // clause gained "To the extent the law allows" (nothing was released under the earlier pin, so the version stays)
  // re-pinned before any release (whole-branch audit, web finding 8): the Privacy section now says that the trace pictures
  // stay cached after a delete and that a PDF behind a sign-in prints the account as the technician (nothing was released
  // under the earlier text, so the version stays)
  // re-pinned before any release (wd-fixes follow-ups): the dialog's key help no longer says the key is never saved, and
  // the Privacy section names the measuring threads' sample cache (nothing was released, so the version stays)
  // re-pinned before any release (owner, 2026-12-15): the party to the terms and the contact are the operator's LEGAL_NAME and
  // CONTACT_EMAIL slots, no person is named, and a paragraph says what the terms allow (use of this copy, no right to the
  // source). Nothing was released under the earlier text, so the version stays; it moves to the release date at release
  // re-pinned before any release (2026-12-15, lead): the Privacy section names one more refusal the audit log records with
  // the address, a change sent from a page opened under older terms (409 terms_outdated)
  '2026-11-27': 'dba00c06b8b58e7f9b7b91cd631adfa07c6065a33ca0281418158a7dcfb7f368',
};

/**
 * The Privacy section as a person reads it. Its two slots (where traces are kept, which AI service gets data and what it
 * gets) are filled from src/web/legal.ts, so the raw template above cannot pin them. One hash per way the slots read: the
 * AI service (none, Anthropic, Bedrock) with and without the second opinion, and traces in memory, on disk or in the database,
 * and each AI service through a host in between (the sentence that says so, without naming the host, reads the same with any retention). A change to
 * any of that text needs a new TERMS_VERSION and its own entry here, like the table above. Never edit a past entry.
 */
const PINNED_PRIVACY_SHOWN: Record<string, Record<string, string>> = {
  // re-pinned before any release, with the second-opinion disclosure now saying that the second opinion always sends the file
  // text it finds (nothing was released under the earlier text, so the version stays)
  // re-pinned before any release (wd-fixes follow-ups): every reading names the measuring threads' sample cache, and the
  // database readings each instance's analysis cache
  // re-pinned again before any release (whole-branch audit, web finding 8): every reading gained the sentences on cached
  // pictures and the PDF's technician, and the database readings what each trace and person record also holds
  // every reading re-pinned the same day (2026-12-15, lead): one more refusal named, 409 terms_outdated
  '2026-11-27': {
    'no AI, traces in memory': '8b76c23d2e4d3af2657ec0d25084fe25d323cbf8bce7bd45633f632b5bbe5cc6',
    'no AI, traces on disk': 'b577ea3052bb449bb08210e0c8441b6a8df9cf7544c04fad3c04b4535a7cb17d',
    'Anthropic, traces in memory': 'de2b7886b13bd9235d24ebd8f70f50fb9fc2d9d6b52a3e358d984d13128023f2',
    'Anthropic, traces on disk': '873273c1ee4999c58c5bbb5dadd6a2efc3c31694e74cc38040e6fdb79edd1fae',
    'Anthropic with second opinion, traces in memory': 'e0d87529661d9498f0429e134b4e6d0370e3626a92b8bb7f3b1f2f15ef426f8a',
    'Anthropic with second opinion, traces on disk': '2530950138daa5cccada348ea5d4508a92eb630e8f6577ff0b6bf8691f0801f6',
    'Bedrock, traces in memory': 'd9b31946f3f478ee9744e72715a288247eed4d0658f9f1a1f7fc9fee7c3c6271',
    'Bedrock, traces on disk': '5a4a62b37fb29bd831b0833421bba84ffeb36589021c31ca5263738dbbee2f06',
    'Bedrock with second opinion, traces in memory': '2e5aa5f9126bf1ec5167f8639d09a3495ed5791c17a0d9233f8522dd5f4c2e2b',
    'Bedrock with second opinion, traces on disk': 'f5307f594a20dcee04c85a12965171897901ce59100d19bedad48586e151be49',
    // the database readings, added with backbone step I7 (the first build that keeps traces in a database) and re-pinned in
    // its fix round with what is kept about a person: no deployment showed them, and no tag holds this version, so nobody
    // agreed to another text under it; the readings above are unchanged
    // re-pinned again before any release: the quota sentence also names the per-person byte limit (TRACE_BYTES_PER_PERSON,
    // 2 GiB by default), and the readings with no byte limit (TRACE_BYTES_PER_PERSON=0) are added; nothing was released under
    // the earlier text, so the version stays, and the readings in memory and on disk are unchanged
    // re-pinned with the wd-fixes follow-ups: every database reading also names each instance's analysis cache and the
    // measuring threads' sample cache (the same text as the readings above gained); nothing was released, so the version stays
    'no AI, traces in the database': '12c3ebf8cbbfefbc09f02bc74684aeeb7f4da3142529b10a11181586db1716ac',
    'no AI, traces in the database with no byte limit': 'eca880ce4d5930a0314a1bcac4efd5aa31b39cda0bed6a1838f3038a9ca7e046',
    'Anthropic, traces in the database': '73864ecc30ac6fe20dc497ceb513635a5730154b85a7ca840ee67a4292f65ed8',
    'Anthropic, traces in the database with no byte limit': '6c7c6f00fae78d6617c999d9ba9e893e480bec344711c50415f2660c26784d8c',
    'Anthropic with second opinion, traces in the database': 'f2e61b451ad77aac31de0fb38d6282bbaa232731997a54c4563ad644775c138d',
    'Anthropic with second opinion, traces in the database with no byte limit': 'd13780d0f9701453d531d0d27242eaf5750e64ad2848d9c8f5c56969d5af0e53',
    'Bedrock, traces in the database': 'd4897f81960271f97aaf4e070a262d107da707f46dd569fad5352c63e4abdf74',
    'Bedrock, traces in the database with no byte limit': '96e1a94408f72d808674a72b8ac592f415cfd143b527dc7afa727e76eb3f2b53',
    'Bedrock with second opinion, traces in the database': '341fb231088fcbef0a327f2a056af146fb76effefda903d7f6cc43a55f3cb8d2',
    'Bedrock with second opinion, traces in the database with no byte limit': '4c6f710ddbd91b23cca804d0df77d1a61592575ed7ca121ef96d6a43e8c6c8a9',
    // added 2026-12-15, before any release: with the AI endpoint on a host in between (a gateway named in AI_ALLOWED_HOSTS)
    // the Privacy section names that host; the readings above are unchanged, and nothing was released under this version
    // re-pinned the same day (lead, 2026-12-15): the sentence no longer prints the gateway's host, since the dialog is public
    'Anthropic through a host in between, traces in memory': '27d1aadb077834bdc673302ef03512c2c759042f899eb3b83e7699c824b6d466',
    'Anthropic with second opinion through a host in between, traces in memory': '4920d0369c7a160da86a731b09e521f06e2c4c29d6791e83de698dd750f50dc5',
    'Bedrock through a host in between, traces in memory': '305eb64c8cd4c7a6b42e6e3d87bea974ad7b9d2b6a5b38297ed561c665cf8f91',
    'Bedrock with second opinion through a host in between, traces in memory': '538de3660d365ddcc75acc83f1343ae4cc4877bbeb232b00ba31d2a66c824d36',
  },
};
/** A gateway host as AI_ALLOWED_HOSTS names it (fictional). */
const VIA = 'ai-gw.northline.example:8443';
const AI_MODES: Array<[string, LegalFacts['ai'], boolean]> = [
  ['no AI', 'off', false],
  ['Anthropic', 'anthropic', false],
  ['Anthropic with second opinion', 'anthropic', true],
  ['Bedrock', 'bedrock_mantle', false],
  ['Bedrock with second opinion', 'bedrock_mantle', true],
];
/**
 * Where traces are kept, as the Privacy slot reads it: memory, disk, or the database (365 days, 2000 traces and 2 GiB a
 * person: the defaults), and the database with TRACE_BYTES_PER_PERSON=0 (no byte limit).
 */
const KEPT: Array<[string, Pick<LegalFacts, 'ttlMin' | 'onDisk' | 'db' | 'quota' | 'bytesQuota'>]> = [
  ['in memory', { ttlMin: 60, onDisk: false, db: false, quota: null, bytesQuota: null }],
  ['on disk', { ttlMin: 60, onDisk: true, db: false, quota: null, bytesQuota: null }],
  ['in the database', { ttlMin: 365 * 1440, onDisk: false, db: true, quota: 2000, bytesQuota: 2 * 1024 ** 3 }],
  ['in the database with no byte limit', { ttlMin: 365 * 1440, onDisk: false, db: true, quota: 2000, bytesQuota: 0 }],
];
/** Every fact set the Privacy section can read differently for, by label. */
function privacyCases(): Array<[string, LegalFacts]> {
  const out: Array<[string, LegalFacts]> = [];
  for (const [aiLabel, ai, review] of AI_MODES) {
    for (const [keptLabel, kept] of KEPT) out.push([`${aiLabel}, traces ${keptLabel}`, { ...kept, ai, aiVia: null, review, auth: 'apikey', gate: null, idp: [], vendor: 'CamoZeroDay', contact: 'security@osisekfamily.com' }]);
  }
  // The AI endpoint on a host in between (a gateway named in AI_ALLOWED_HOSTS): one more sentence, the same with any retention.
  for (const [aiLabel, ai, review] of AI_MODES.filter(([, x]) => x !== 'off')) {
    out.push([`${aiLabel} through a host in between, traces in memory`, { ...KEPT[0]![1], ai, aiVia: VIA, review, auth: 'apikey', gate: null, idp: [], vendor: 'CamoZeroDay', contact: 'security@osisekfamily.com' }]);
  }
  return out;
}

const GATE = { AUTH_MODE: 'proxy', AUTH_PROXY: 'cloudflare', AUTH_CF_TEAM: 'team-test', AUTH_CF_AUD: 'a'.repeat(64) };
const LAN = { AUTH_MODE: 'lan', LAN_HOSTS: 'localhost' };
const MODES: Array<Record<string, string>> = [{}, GATE, { AUTH_MODE: 'local' }, LAN, { AUTH_MODE: 'disabled' }];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
type App = Awaited<ReturnType<typeof buildApp>>;

async function pageWith(env: Record<string, string> = {}): Promise<string> {
  const app = await buildApp({ config: testConfig(env), deps: fakeDeps(), logger: false });
  try {
    const r = await app.inject({ method: 'GET', url: '/', headers: { host: 'localhost' } });
    assert.equal(r.statusCode, 200);
    return r.body;
  } finally {
    await app.close();
  }
}
const between = (html: string, from: string, to: string) => {
  const a = html.indexOf(from);
  assert.ok(a >= 0, from);
  return html.slice(a, html.indexOf(to, a) + to.length);
};
const legalOf = (html: string) => between(html, '<dialog class="legal"', '</dialog>');
const gateOf = (html: string) => between(html, '<dialog class="terms-gate"', '</dialog>');
function termsText(html: string): string {
  return [
    between(html, '<section aria-labelledby="legal-terms">', '</section>'),
    between(html, '<section aria-labelledby="legal-privacy">', '</section>'),
    between(html, '<dialog class="terms-gate"', '</dialog>'),
  ].join('\n');
}
const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

async function withAudit(fn: (app: App) => Promise<void>, config = testConfig()): Promise<Array<Record<string, unknown>>> {
  const audit: string[] = [];
  const app = await buildApp({ config, deps: fakeDeps(), logger: false, auditStream: { write: (l) => void audit.push(l) } });
  try {
    await fn(app);
  } finally {
    await app.close();
  }
  return audit.map((l) => JSON.parse(l) as Record<string, unknown>);
}
/** The version a server with this configuration shows and accepts: TERMS_VERSION, then + and the digest of its Privacy text. */
const served = (config = testConfig()): string => termsVersionOf(legalFacts(config));
const SERVED = served();

const accept = (app: App, body: unknown, headers: Record<string, string> = { authorization: `Bearer ${KEY}` }) =>
  app.inject({ method: 'POST', url: '/v1/terms/accept', headers: { host: 'localhost', ...headers, 'content-type': 'application/json' }, payload: JSON.stringify(body) });

describe('terms of use: a click to accept', () => {
  it('pins the terms text to its version: a wording change needs a new version', () => {
    const got = sha256(termsText(readFileSync(join(process.cwd(), 'src/web/static/index.html'), 'utf8')));
    assert.ok(PINNED_TERMS[TERMS_VERSION], `no pinned hash for terms version ${TERMS_VERSION}: add one (the text hashes to ${got})`);
    assert.equal(got, PINNED_TERMS[TERMS_VERSION], `the terms text changed without a new TERMS_VERSION in src/web/terms.ts (it now hashes to ${got})`);
    assert.equal(new Set(Object.values(PINNED_TERMS)).size, Object.keys(PINNED_TERMS).length, 'each version has its own text');
  });

  it('pins the Privacy text as shown, for every AI mode and for where traces are kept', () => {
    const html = readFileSync(join(process.cwd(), 'src/web/static/index.html'), 'utf8');
    const pinned = PINNED_PRIVACY_SHOWN[TERMS_VERSION];
    assert.ok(pinned, `no pinned Privacy hashes for terms version ${TERMS_VERSION}: add them (run this test and copy the hashes it reports)`);
    const got: Record<string, string> = {};
    for (const [label, facts] of privacyCases()) {
      const shown = between(fillLegal(html, facts), '<section aria-labelledby="legal-privacy">', '</section>');
      assert.ok(!shown.includes('<!--legal:'), `${label}: every slot is filled`);
      got[label] = sha256(shown);
    }
    assert.deepEqual(Object.keys(pinned).sort(), Object.keys(got).sort(), 'one pinned hash for each way the Privacy text can read');
    for (const label of Object.keys(got)) {
      assert.equal(got[label], pinned[label], `the Privacy text shown for "${label}" changed without a new TERMS_VERSION in src/web/terms.ts (it now hashes to ${got[label]})`);
    }
    assert.equal(new Set(Object.values(got)).size, Object.keys(got).length, 'each way of reading the Privacy text is different, so a slot that stopped varying is noticed');
  });

  it('shows the version in both dialogs, and its date as the last-updated date', async () => {
    const html = await pageWith();
    const [y, m, d] = TERMS_VERSION.split(/[-.]/).map(Number);
    // the version is the wording's date, then + and the digest of this server's Privacy text
    assert.match(SERVED, new RegExp(`^${TERMS_VERSION.replace('.', '\\.')}\\+[0-9a-f]{8}$`));
    const v = SERVED.replace('.', '\\.').replace('+', '\\+');
    assert.match(legalOf(html), new RegExp(`Last updated ${MONTHS[m - 1]} ${d}, ${y} \\(terms version <span class="terms-ver">${v}</span>\\)`));
    assert.match(gateOf(html), new RegExp(`Terms version <span class="terms-ver" id="tg-ver">${v}</span>\\.`));
    assert.ok(!html.includes('<!--legal:'), 'every slot is filled');
  });

  it('asks with a labelled dialog in the page shell, in every auth mode, and the terms match the click', async () => {
    for (const env of MODES) {
      const g = gateOf(await pageWith(env));
      assert.match(g, /^<dialog class="terms-gate" id="terms-gate" aria-labelledby="tg-h" aria-describedby="tg-sum">/, JSON.stringify(env));
      assert.match(g, /<h2 id="tg-h" tabindex="-1">Before you start: the terms of use<\/h2>/);
      assert.match(g, /<button type="button" class="btn" id="tg-read">Read the full terms<\/button>/);
      assert.match(g, /<button type="submit" class="btn btn-primary" id="tg-agree">I agree<\/button>/);
      assert.match(g, /Pressing <b>I agree<\/b> means you agree to the full terms of use\./);
      assert.ok(!/\sstyle=|\son[a-z]+=|<script/.test(g), 'no inline style or handler');
    }
    const d = legalOf(await pageWith());
    assert.ok(!d.includes('By using BackScatteR you agree'), 'the use-means-agreement sentence is gone');
    assert.match(d, /The page asks you to agree to these terms before you use BackScatteR: you agree by pressing <b>I agree<\/b>\. It asks again whenever the terms change\./);
    assert.match(d, /These terms may change\. When they do, the version above changes and the page asks you to agree again\./);
  });

  it('words the warranty and liability clauses to the Maine standard, set off as conspicuous', async () => {
    const d = legalOf(await pageWith());
    const w = /<p class="legal-conspicuous"><strong>(NO WARRANTY\.[^<]*)<\/strong><\/p>/.exec(d)?.[1] ?? '';
    const l = /<p class="legal-conspicuous"><strong>(LIMIT OF LIABILITY\.[^<]*)<\/strong><\/p>/.exec(d)?.[1] ?? '';
    assert.ok(w.startsWith('NO WARRANTY. To the extent the law allows, BackScatteR is provided "as is"'), 'claims no more than the law permits');
    for (const p of ['"as is" and "as available"', 'express or implied', 'All warranties are disclaimed', 'implied warranty of merchantability', 'implied warranty of fitness for a particular purpose', 'warranty of accuracy or of non-infringement']) assert.ok(w.includes(p), p);
    for (const p of [
      'To the fullest extent the law allows, CamoZeroDay is not liable', 'indirect, incidental, special, consequential or punitive damages',
      'lost profits, lost data, repair or excavation costs, truck rolls or service outages', 'arising from your use of BackScatteR or your reliance on its results',
      'including for direct damages, it is limited in total to the amount you paid to use BackScatteR, if any', 'contract, warranty, strict liability or negligence',
      'the negligence (carelessness) of CamoZeroDay', 'Nothing in these terms limits or excludes any liability that the law does not allow to be limited or excluded', 'gross negligence',
    ]) assert.ok(l.includes(p), p);
    const css = readFileSync(join(process.cwd(), 'src/web/static/app.css'), 'utf8');
    assert.match(css, /\.legal-body \.legal-conspicuous \{ font-size: var\(--fs-4\);[^}]*border: 2px solid/, 'larger type than the text around it, set off in a box');
    assert.match(d, /Verify before you dig, cut or dispatch\./);
    assert.match(d, /governed by the laws of the State of Maine/);
  });

  it('records the agreement: current version only, any read credential, audited as terms_accept with the who-fields', async () => {
    const recs = await withAudit(async (app) => {
      const ok = await accept(app, { version: SERVED }, { authorization: `Bearer ${KEY}`, 'x-request-id': 'page-req-0001' });
      assert.equal(ok.statusCode, 200, ok.body);
      const body = JSON.parse(ok.body) as { accepted: boolean; version: string; accepted_at: string };
      assert.equal(body.accepted, true);
      assert.equal(body.version, SERVED);
      assert.ok(!Number.isNaN(Date.parse(body.accepted_at)));
      const old = await accept(app, { version: '2020-01-01' });
      assert.equal(old.statusCode, 409);
      // the wording's version alone, or with another server's digest, is not the text this server shows
      for (const v of [TERMS_VERSION, `${TERMS_VERSION}+00000000`]) assert.equal((await accept(app, { version: v })).statusCode, 409, v);
      assert.equal((JSON.parse(old.body) as { error: { code: string } }).error.code, 'terms_outdated');
      for (const bad of [{}, { version: 'latest' }, { version: SERVED, extra: 1 }, { version: `${TERMS_VERSION}+ABCDEF12` }]) assert.equal((await accept(app, bad)).statusCode, 400, JSON.stringify(bad));
      assert.equal((await accept(app, { version: SERVED }, {})).statusCode, 401, 'the same credential as any other route');
    });
    const t = recs.filter((r) => r.action === 'terms_accept');
    assert.equal(t.length, 1, 'only the accepted agreement is recorded');
    assert.equal(t[0].terms_version, SERVED, 'the record names the text that was shown');
    assert.match(String(t[0].key_id), /^k[0-9a-f]{10}$/);
    assert.equal(t[0].client_request_id, 'page-req-0001');
    assert.match(String(t[0].request_id), /^[0-9a-f-]{36}$/);
    assert.equal(t[0].ip, undefined, 'no address: the privacy text lists where the address is kept, and this is not one');
    // A read-only key may agree; the no-key home-network mode too (recorded as anon).
    const READ = 'read-only-key-0123456789abcdef';
    const readConfig = loadConfig({ AUTH_MODE: 'apikey', API_KEYS: `${READ}:read`, LOG_LEVEL: 'silent' });
    const scoped = await withAudit(async (app) => {
      assert.equal((await accept(app, { version: served(readConfig) }, { authorization: `Bearer ${READ}` })).statusCode, 200);
    }, readConfig);
    assert.equal(scoped.filter((r) => r.action === 'terms_accept').length, 1);
    const lan = await withAudit(async (app) => {
      assert.equal((await accept(app, { version: served(testConfig(LAN)) }, {})).statusCode, 200);
    }, testConfig(LAN));
    assert.deepEqual(lan.filter((r) => r.action === 'terms_accept').map((r) => [r.key_id, r.terms_version]), [['anon', served(testConfig(LAN))]]);
  });

  it('is in the API description and the docs', async () => {
    const app = await buildApp({ config: testConfig(), deps: fakeDeps(), logger: false });
    try {
      const r = await app.inject({ method: 'GET', url: '/openapi.json', headers: { authorization: `Bearer ${KEY}` } });
      const doc = JSON.parse(r.body) as { paths: Record<string, Record<string, { requestBody?: unknown }>> };
      assert.ok(doc.paths['/v1/terms/accept']?.post?.requestBody, 'POST /v1/terms/accept with its body');
    } finally {
      await app.close();
    }
    assert.match(readFileSync(join(process.cwd(), 'docs/api.md'), 'utf8'), /### POST \/v1\/terms\/accept/);
    assert.match(readFileSync(join(process.cwd(), 'docs/operations.md'), 'utf8'), /`terms_accept`/);
    const dh = readFileSync(join(process.cwd(), 'docs/data-handling.md'), 'utf8');
    assert.match(dh, /per-browser record plus the audit line/);
    assert.match(dh, /API and MCP clients are not asked/);
  });

  it('runs on the page: blocks until I agree, then shows the notice, and an agreed browser is not asked again', async () => {
    const app = await buildApp({ config: testConfig(), deps: fakeDeps(), logger: false });
    // what the page shell carries: the version, and the key box hidden until the server asks for a key
    const shell = (byId: (id: string) => { textContent: string; hidden: boolean }) => { byId('tg-ver').textContent = SERVED; byId('tg-key').hidden = true; };
    try {
      const page = loadPage(app, KEY, { storage: { 'bs-units': 'm' }, before: shell });
      await page.settle();
      assert.equal(page.byId('terms-gate').open, true, 'the terms dialog is up on a first visit');
      assert.equal(page.byId('store-note').hidden, true, 'the notice waits for the agreement');
      page.byId('terms-gate').close();
      page.byId('terms-gate').dispatch('close');
      assert.equal(page.byId('terms-gate').open, true, 'closing it without agreeing opens it again');
      page.byId('tg-form').dispatch('submit');
      await page.settle();
      assert.equal(page.storage['bs-terms'], SERVED);
      assert.equal(page.byId('terms-gate').open, false);
      assert.equal(page.byId('store-note').hidden, false, 'the notice shows once the terms are accepted');
      page.byId('store-note-ok').click();
      assert.equal(page.storage['bs-notice'], 'seen');
      assert.equal(page.byId('store-note').hidden, true, 'Got it dismisses it and remembers');

      const again = loadPage(app, KEY, { storage: { 'bs-terms': SERVED, 'bs-notice': 'seen' }, before: shell });
      await again.settle();
      assert.equal(again.byId('terms-gate').open, false, 'this version was agreed to in this browser');
      assert.equal(again.byId('store-note').hidden, true);

      const older = loadPage(app, KEY, { storage: { 'bs-terms': '2020-01-01', 'bs-notice': 'seen' }, before: shell });
      await older.settle();
      assert.equal(older.byId('terms-gate').open, true, 'an agreement to older terms asks again');
    } finally {
      await app.close();
    }
  });

  it('a setting that changes the Privacy text is a new version: a browser that agreed under one configuration is asked again under the other', async () => {
    // the version as the served page carries it (#tg-ver), for two servers whose Privacy text differs only by a setting
    const shown = async (app: App) => /id="tg-ver">([^<]*)</.exec((await app.inject({ method: 'GET', url: '/', headers: { host: 'localhost' } })).body)?.[1] ?? '';
    const one = await buildApp({ config: testConfig(), deps: fakeDeps(), logger: false });
    const two = await buildApp({ config: testConfig({ TRACE_TTL_MIN: '120' }), deps: fakeDeps(), logger: false });
    try {
      const v1 = await shown(one), v2 = await shown(two);
      assert.equal(v1, SERVED);
      assert.equal(v2, served(testConfig({ TRACE_TTL_MIN: '120' })));
      assert.notEqual(v1, v2, 'two Privacy texts, two versions');
      assert.equal(v1.split('+')[0], v2.split('+')[0], 'the same wording');
      const shell = (v: string) => (byId: (id: string) => { textContent: string; hidden: boolean }) => { byId('tg-ver').textContent = v; byId('tg-key').hidden = true; };
      const agreed = { 'bs-terms': v1, 'bs-notice': 'seen' };
      const same = loadPage(one, KEY, { storage: { ...agreed }, before: shell(v1) });
      await same.settle();
      assert.equal(same.byId('terms-gate').open, false, 'agreed under this text');
      const other = loadPage(two, KEY, { storage: { ...agreed }, before: shell(v2) });
      await other.settle();
      assert.equal(other.byId('terms-gate').open, true, 'the other server says something else in its Privacy section: asked again');
      other.byId('tg-form').dispatch('submit');
      await other.settle();
      assert.equal(other.storage['bs-terms'], v2, 'and the agreement names that text');
      assert.equal((await accept(two, { version: v1 })).statusCode, 409, 'the first text is not the one this server shows');
    } finally {
      await one.close();
      await two.close();
    }
  });

  it('/v1/status names the terms version; when it changes while a tab is open, the tab asks again (web recheck i)', async () => {
    const app = await buildApp({ config: testConfig(), deps: fakeDeps(), logger: false });
    try {
      const status = (await app.inject({ method: 'GET', url: '/v1/status', headers: { host: 'localhost', authorization: `Bearer ${KEY}` } })).json();
      assert.equal(status.terms_version, SERVED, 'the version the page shows and the server accepts');
      let reads = 0;
      const shell = (byId: (id: string) => { textContent: string; hidden: boolean }) => { byId('tg-ver').textContent = SERVED; byId('tg-key').hidden = true; };
      const page = loadPage(app, KEY, {
        storage: { 'bs-terms': SERVED, 'bs-notice': 'seen', 'bs-units': 'm' },
        before: shell,
        link: (m, url) => (m === 'GET' && url.endsWith('/v1/status') && ++reads > 1 ? { json: { ...status, terms_version: `${TERMS_VERSION}+0badc0de` } } : undefined),
      });
      await page.settle();
      assert.equal(page.byId('terms-gate').open, false, 'agreed to what the server shows');
      page.upload('a.sor', fakeSor({ comment: 'terms-change' }));
      await page.settle();
      assert.ok(reads >= 2, 'the status was read again after the upload');
      assert.equal(page.byId('terms-gate').open, true, 'the server now shows other terms: asked again');
      assert.match(page.byId('tg-msg').textContent, /changed while this page was open\. Reload the page to read the new terms, then agree again\./);
    } finally {
      await app.close();
    }
  });

  it("the first status read is compared with the version the page shows, not with itself (web recheck of 1dfc106, 2)", async () => {
    const app = await buildApp({ config: testConfig(), deps: fakeDeps(), logger: false });
    try {
      const status = (await app.inject({ method: 'GET', url: '/v1/status', headers: { host: 'localhost', authorization: `Bearer ${KEY}` } })).json();
      const shell = (byId: (id: string) => { textContent: string; hidden: boolean }) => { byId('tg-ver').textContent = SERVED; byId('tg-key').hidden = true; };
      // a page served before the server's Privacy text changed: its very first status read already says another version
      const page = loadPage(app, KEY, { storage: { 'bs-terms': SERVED, 'bs-notice': 'seen', 'bs-units': 'm' }, before: shell, link: (m, url) => (m === 'GET' && url.endsWith('/v1/status') ? { json: { ...status, terms_version: `${TERMS_VERSION}+0badc0de` } } : undefined) });
      await page.settle();
      assert.equal(page.byId('terms-gate').open, true);
      assert.match(page.byId('tg-msg').textContent, /Reload the page to read the new terms, then agree again\./);
    } finally {
      await app.close();
    }
  });

  it('every answer carries the terms version (X-Terms-Version): a page whose version is not the server\'s asks again, with no extra request (web recheck of 1dfc106, 3)', async () => {
    // the page was served by a server with one Privacy text; the server now runs with another (a longer retention)
    const now = await buildApp({ config: testConfig({ TRACE_TTL_MIN: '120' }), deps: fakeDeps(), logger: false });
    try {
      const r = await now.inject({ method: 'GET', url: '/healthz' });
      assert.equal(r.headers['x-terms-version'], served(testConfig({ TRACE_TTL_MIN: '120' })), 'on every answer');
      assert.notEqual(served(testConfig({ TRACE_TTL_MIN: '120' })), SERVED);
      const status = (await now.inject({ method: 'GET', url: '/v1/status', headers: { host: 'localhost', authorization: `Bearer ${KEY}` } })).json();
      const shell = (byId: (id: string) => { textContent: string; hidden: boolean }) => { byId('tg-ver').textContent = SERVED; byId('tg-key').hidden = true; };
      // the status is stubbed to the page's own version, so only the header can tell
      const page = loadPage(now, KEY, { storage: { 'bs-terms': SERVED, 'bs-notice': 'seen', 'bs-units': 'm' }, before: shell, link: (m, url) => (m === 'GET' && url.endsWith('/v1/status') ? { json: { ...status, terms_version: SERVED } } : undefined) });
      await page.settle();
      assert.equal(page.byId('terms-gate').open, true, 'a request answered with another version: asked again');
      assert.ok(!said(page.requests).some((x) => /terms/.test(x) && !/accept/.test(x)), 'no request of its own to ask');
    } finally {
      await now.close();
    }
  });

  it('a write made under other terms is refused before it is done (409 terms_outdated); reads, the agreement and clients that do not say are not (web recheck of a8005dd, low 1)', async () => {
    // a tab served under one Privacy text, the server now under another: the tab's first write must not reach the model,
    // the store or the audit log under the old text
    const cfg = testConfig({ TRACE_TTL_MIN: '120' });
    const now = await buildApp({ config: cfg, deps: fakeDeps(), logger: false });
    try {
      const cur = served(cfg);
      const h = (v?: string): Record<string, string> => ({ host: 'localhost', authorization: `Bearer ${KEY}`, ...(v === undefined ? {} : { 'x-terms-version': v }) });
      const ask = (v?: string) => now.inject({ method: 'POST', url: '/v1/ask', headers: h(v), payload: { trace_id: '0123456789abcdef', deterministic_only: true } });
      const old = await ask(SERVED);
      assert.equal(old.statusCode, 409, old.body);
      assert.equal((old.json() as { error: { code: string } }).error.code, 'terms_outdated');
      assert.equal(old.headers['x-terms-version'], cur, 'the answer carries the current version, which makes the page ask again');
      for (const v of [cur, undefined]) assert.notEqual((await ask(v)).statusCode, 409, `${v ?? 'no header'}: not refused for the terms`);
      const up = await now.inject({ method: 'POST', url: '/v1/traces?name=a.sor', headers: { ...h(SERVED), 'content-type': 'application/octet-stream' }, payload: Buffer.from('x') });
      assert.equal(up.statusCode, 409, 'an upload is refused too, before its body is read');
      assert.equal((await now.inject({ method: 'GET', url: '/v1/traces', headers: h(SERVED) })).statusCode, 200, 'reads stay open');
      const acc = await now.inject({ method: 'POST', url: '/v1/terms/accept', headers: h(SERVED), payload: { version: cur } });
      assert.equal(acc.statusCode, 200, 'the agreement checks its own body, not the header');
      assert.equal((await now.inject({ method: 'POST', url: '/v1/ask', headers: { host: 'localhost', authorization: 'Bearer wrong-key-000000000000', 'x-terms-version': SERVED }, payload: {} })).statusCode, 401, 'no credential, no terms answer: the check is after sign-in');
    } finally {
      await now.close();
    }
  });

  it('asks for the access key inside the dialog when the server needs one', async () => {
    const app = await buildApp({ config: testConfig(), deps: fakeDeps(), logger: false });
    try {
      // the stand-in browser sends no key (an unknown one)
      const page = loadPage(app, 'not-a-key', { storage: {}, before: (byId) => { byId('tg-ver').textContent = SERVED; byId('tg-key').hidden = true; } });
      await page.settle();
      assert.equal(page.byId('tg-key').hidden, false, 'the status answered 401: the key box is in the dialog');
      assert.equal(page.byId('tg-msg').textContent, '', 'no error yet: the box carries its own help line');
      page.byId('tg-form').dispatch('submit');
      await page.settle();
      assert.equal(page.byId('tg-msg').textContent, 'Paste your access key, then press I agree.');
      assert.equal(page.storage['bs-terms'], undefined, 'nothing is remembered without the server record');
      assert.equal(page.byId('terms-gate').open, true);
    } finally {
      await app.close();
    }
  });
});

describe('nothing leaves the page before I agree', () => {
  const sor = new File([new Uint8Array(2048)], 'dropped.sor', { type: 'application/octet-stream' });
  const uploads = (rs: string[]) => rs.filter((r) => r === 'POST /v1/traces');

  it('a file dropped on the terms dialog, or chosen in the file box, is not uploaded; after I agree it is', async () => {
    const app = await buildApp({ config: testConfig(), deps: fakeDeps(), logger: false });
    try {
      // a first visit: nothing stored, the dialog up
      const page = loadPage(app, KEY, { storage: {}, before: (byId) => { byId('tg-ver').textContent = SERVED; } });
      await page.settle();
      assert.equal(page.byId('terms-gate').open, true);
      // a drag over the page shows no drop cursor and no drop highlight while the dialog is up
      const dt = { files: [sor], dropEffect: 'copy' };
      page.dispatchDoc('dragover', { target: page.byId('terms-gate'), dataTransfer: dt });
      assert.equal(dt.dropEffect, 'none');
      assert.ok(!page.byId('drop').className.includes('over'));
      // a drop that lands on the dialog bubbles to the document; the file box's change event is the other way in
      page.dispatchDoc('drop', { target: page.byId('terms-gate'), dataTransfer: { files: [sor] } });
      page.byId('file').dispatch('change', { target: { files: [sor], value: 'dropped.sor' } });
      await page.settle();
      assert.deepEqual(uploads(said(page.requests)), [], 'no upload before the agreement');
      assert.deepEqual([...new Set(said(page.requests))].sort(), ['GET /v1/profiles', 'GET /v1/status'], 'only the reads that draw the page; not even the trace list');
      assert.equal(page.byId('tg-msg').textContent, 'Agree to the terms first, then add your files.');
      assert.equal(page.storage['bs-terms'], undefined);

      // the same drop after I agree is uploaded (so the check above can see an upload when there is one)
      page.byId('tg-form').dispatch('submit');
      await page.settle();
      assert.equal(page.storage['bs-terms'], SERVED);
      assert.ok(said(page.requests).includes('POST /v1/terms/accept'));
      assert.ok(said(page.requests).includes('GET /v1/traces'), 'the trace list is read once the terms are agreed');
      page.dispatchDoc('drop', { dataTransfer: { files: [sor] } });
      await page.settle();
      assert.deepEqual(uploads(said(page.requests)), ['POST /v1/traces']);
    } finally {
      await app.close();
    }
  });

  it('every request goes through the two senders, and both check the agreement first', () => {
    const js = readFileSync(join(process.cwd(), 'src/web/static/app.js'), 'utf8');
    const code = js.split('\n').filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l)).join('\n'); // the code lines, not the comment lines
    assert.equal((code.match(/\bfetch\(/g) ?? []).length, 1, 'one fetch call, in send()');
    assert.equal((code.match(/new XMLHttpRequest\(/g) ?? []).length, 1, 'one XMLHttpRequest, in postFile()');
    assert.ok(!/sendBeacon|EventSource|WebSocket|\.submit\(\)|requestSubmit|location\.href\s*=|location\.(assign|replace)\(|window\.open\(|new Image\(/.test(code), 'no other way to send');
    // A link, a picture or a form pointed at the server would send a request the browser makes by itself, past both senders.
    assert.ok(!/\.(src|action|href)\s*=[^=]|setAttribute\(\s*['"](src|action|href)['"]/.test(code), 'no src, action or href set on an element directly');
    assert.ok(!/\b(href|src|action)\s*[:=]\s*['"`]\s*\/?v1/.test(code), 'no link, picture or form addressed to /v1 by a literal path');
    // The two that exist take a blob: URL made from bytes send() already fetched: the download link and the trace picture.
    assert.equal((code.match(/\bhref\s*:/g) ?? []).length, 1, 'one href, the download link (a blob: URL)');
    assert.equal((code.match(/\bsrc\s*:/g) ?? []).length, 1, 'one src, the trace picture (a blob: URL)');
    const send = between(js, '  function send(path, opts) {', 'return fetch(');
    assert.match(send, /if \(termsHold\(method, path\)\) return Promise\.reject\(termsError\(\)\);/);
    const post = between(js, '  function postFile(file, ctx) {', 'new XMLHttpRequest()');
    assert.match(post, /if \(termsHold\('POST', '\/v1\/traces'\)\) \{ reject\(termsError\(\)\); return; \}/);
    // and both say which terms the page agreed to, so the server can refuse a write made under other ones
    assert.match(send, /if \(termsVersion\(\)\) headers\['x-terms-version'\] = termsVersion\(\);/);
    assert.match(between(js, 'new XMLHttpRequest()', 'xhr.upload.onprogress'), /if \(termsVersion\(\)\) xhr\.setRequestHeader\('x-terms-version', termsVersion\(\)\);/);
    const hold = between(js, '  function termsHold(method, path) {', '\n  }');
    assert.match(hold, /\{ 'GET \/v1\/status': 1, 'GET \/v1\/profiles': 1, 'POST \/v1\/terms\/accept': 1 \}/, 'before the agreement: the status, the profiles and the agreement, nothing else');
  });
});

describe('cookies and the storage notice, by auth mode', () => {
  const cookiesOf = (html: string) => between(legalOf(html), '<h3 id="legal-storage">', '<ul class="legal-keys">');
  const noticeOf = (html: string) => /<p class="store-note-text">([^<]*)<\/p>/.exec(html)?.[1] ?? '';

  it('says this server sets no cookie and reads none, and who else sets one', async () => {
    assert.match(cookiesOf(await pageWith()), /<b>This server sets no cookie and reads none\.<\/b> You get in with an access key, not a cookie\./);
    const gc = cookiesOf(await pageWith(GATE));
    assert.match(gc, /You reach it through a sign-in service, Cloudflare Access, which sets its own cookie in your browser to keep you signed in\./);
    assert.match(gc, /While you sign in, the account service you sign in with, such as Microsoft or Google, sets its own cookies too\./);
    assert.match(cookiesOf(await pageWith({ AUTH_MODE: 'local' })), /It answers only this computer, with no sign-in, so no sign-in cookie is involved\./);
    assert.match(cookiesOf(await pageWith(LAN)), /It answers only devices on this home network, with no sign-in, so no sign-in cookie is involved\./);
    assert.match(cookiesOf(await pageWith({ AUTH_MODE: 'disabled' })), /It runs without sign-in, so no sign-in cookie is involved\./);
    for (const env of MODES) assert.equal(cookiesOf(await pageWith(env)).match(/This server sets no cookie and reads none\./g)?.length, 1, JSON.stringify(env));
    // No response sets one: the page, the status and the agreement, with a key and in a no-key mode.
    for (const config of [testConfig(), testConfig(LAN)]) {
      await withAudit(async (app) => {
        const rs = [
          await app.inject({ method: 'GET', url: '/', headers: { host: 'localhost' } }),
          await app.inject({ method: 'GET', url: '/v1/status', headers: { host: 'localhost', authorization: `Bearer ${KEY}` } }),
          await accept(app, { version: served(config) }),
        ];
        for (const r of rs) assert.equal(r.headers['set-cookie'], undefined);
      }, config);
    }
    const src = ['src/http/app.ts', 'src/http/gate.ts', 'src/http/security.ts'].map((f) => readFileSync(join(process.cwd(), f), 'utf8')).join('\n');
    // the one mention is the log redaction list, which keeps a cookie a proxy passes along out of the request log
    assert.ok(!/set-cookie|setCookie|headers\.cookie\b|headers\[['"]cookie['"]\]/i.test(src.replace("'req.headers.cookie'", '')), 'no cookie is set or read anywhere in the server');
  });

  it('names the account services the configuration pins', () => {
    assert.deepEqual(legalFacts(testConfig()).idp, []);
    assert.deepEqual(legalFacts(testConfig(GATE)).idp, []);
    assert.equal(legalFacts(testConfig(GATE)).gate, 'cloudflare');
    const f = { ...legalFacts(testConfig()), auth: 'proxy' as const, gate: 'oidc' as const, idp: ['Microsoft' as const] };
    const all = '<!--legal:retention--><!--legal:ai--><!--legal:access--><!--legal:cookies--><!--legal:notice--><!--legal:vendor--><!--legal:contact--><!--legal:version-->';
    assert.match(fillLegal(all, f), /through a sign-in service, the sign-in proxy, which sets its own cookie[^.]*\. While you sign in, Microsoft sets its own cookies too\./);
    assert.match(fillLegal(all, { ...f, gate: 'iap', idp: ['Google'] }), /Google Identity-Aware Proxy, which sets its own cookie[^.]*\. While you sign in, Google sets its own cookies too\./);
  });

  it('puts a slim, honest notice bar in the page: what is stored, Details and Got it, no fake choice', async () => {
    const key = await pageWith();
    assert.match(key, /<div class="store-note" id="store-note" role="region" aria-label="Browser storage notice" hidden>/);
    const keep = "This page keeps your choices (that you agreed to the terms, the unit, the theme, and that you saw this notice) in your browser's storage.";
    assert.equal(noticeOf(key), `${keep} No cookies, no tracking, no ads.`);
    for (const env of [{ AUTH_MODE: 'local' }, LAN, { AUTH_MODE: 'disabled' }]) assert.equal(noticeOf(await pageWith(env)), `${keep} No cookies, no tracking, no ads.`);
    assert.equal(noticeOf(await pageWith(GATE)), `${keep} This server sets no cookies; the sign-in service sets its own to keep you signed in. No tracking, no ads.`);
    const bar = between(key, '<div class="store-note"', '<footer class="foot">');
    assert.deepEqual([...bar.matchAll(/<button [^>]*>([^<]+)<\/button>/g)].map((m) => m[1]), ['Details', 'Got it'], 'two buttons, both do what they say');
    assert.ok(!/accept|reject|decline|consent|allow/i.test(bar.replace(/<!--[\s\S]*?-->/g, '')), 'not a consent banner');
    // In the flow just before the footer: at the end of the page it sits above the signature block and never covers it.
    assert.ok(key.indexOf('<div class="store-note"') < key.indexOf('<footer class="foot">'));
    const css = readFileSync(join(process.cwd(), 'src/web/static/app.css'), 'utf8');
    assert.match(css, /\.store-note \{ position: sticky; bottom: 0;/);
    assert.ok(!/\.store-note \{[^}]*position: fixed/.test(css));
  });
});

describe('the 811 line', () => {
  it('stands wherever a fault or verdict is read on the page, and in the terms', async () => {
    const html = await pageWith();
    const notes = [...html.matchAll(/<p class="dig-note">([^<]+)<\/p>/g)].map((m) => m[1]);
    assert.deepEqual(notes, [DIG_SAFE_LINE, DIG_SAFE_LINE, DIG_SAFE_LINE], 'the result bar, the whole-cable card and the fault card');
    assert.ok(between(html, '<section class="verdict" id="result"', '</section>').includes(DIG_SAFE_LINE), 'in the result bar');
    assert.ok(between(html, '<section class="panel cable-card"', '</section>').includes(DIG_SAFE_LINE), 'in the whole-cable card');
    const fault = between(html, 'id="pane-fault"', 'id="pane-grade"');
    assert.ok(fault.indexOf('id="ai-out"') < fault.indexOf(DIG_SAFE_LINE), 'under the fault card, outside what the page redraws');
    assert.ok(between(legalOf(html), '<section aria-labelledby="legal-terms">', '</section>').includes(DIG_SAFE_LINE), 'in the terms');
    assert.equal(DIG_SAFE_LINE, 'BackScatteR does not locate buried utilities and does not replace calling 811 before you dig.');
  });

  it('closes the deterministic next steps of every answer: /v1/ask, with and without an expected length', async () => {
    const app = await buildApp({ config: testConfig(), deps: fakeDeps(), logger: false });
    try {
      const auth = { authorization: `Bearer ${KEY}` };
      const up = await app.inject({ method: 'POST', url: '/v1/traces', headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from(fakeSor()) });
      assert.equal(up.statusCode, 201, up.body);
      const id = (JSON.parse(up.body) as { id: string }).id;
      for (const body of [{ trace_id: id }, { trace_id: id, expected_length_m: 300 }, { trace_id: id, expected_length_m: 5000 }]) {
        const r = await app.inject({ method: 'POST', url: '/v1/ask', headers: { ...auth, 'content-type': 'application/json' }, payload: JSON.stringify(body) });
        assert.equal(r.statusCode, 200, r.body);
        const steps = (JSON.parse(r.body) as { nextSteps: string[] }).nextSteps;
        assert.equal(steps.at(-1), DIG_SAFE_LINE, JSON.stringify(body));
        assert.equal(steps.filter((s) => s === DIG_SAFE_LINE).length, 1);
      }
    } finally {
      await app.close();
    }
  });

  it('is printed on the fiber and the cable PDF reports', () => {
    const textOf = (b: Uint8Array) => {
      const s = Buffer.from(b).toString('latin1');
      const out: string[] = [];
      const re = /\/Length (\d+)\s*\/Filter \/FlateDecode\s*>>\s*stream\n/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(s))) {
        const start = m.index + m[0].length;
        const raw = inflateSync(Buffer.from(b.subarray(start, start + Number(m[1])))).toString('latin1');
        for (const t of raw.matchAll(/\[((?:<[0-9a-fA-F]*>|[-\d.\s])*)\]\s*TJ/g)) out.push([...t[1].matchAll(/<([0-9a-fA-F]*)>/g)].map((x) => Buffer.from(x[1], 'hex').toString('latin1')).join(''));
      }
      return out.join('\n');
    };
    const at = new Date('2026-11-27T12:00:00Z');
    const graded = fiberReportPdf({ generatedAt: at, file: { name: 'sim.sor' }, events: [], verdict: { pass: false, reasons: ['A check failed.'] } } as never);
    const ungraded = fiberReportPdf({ generatedAt: at, file: { name: 'sim.sor' }, events: [] } as never);
    const cable = cableReportPdf({ generatedAt: at, cable: { id: 'NF-TEST' }, fibers: [] } as never);
    for (const [name, pdf] of [['fiber, graded', graded], ['fiber, not graded', ungraded], ['cable', cable]] as const) assert.ok(textOf(pdf).includes(DIG_SAFE_LINE), name);
  });
});
