// Google Drive as a read-only .sor source, against a FAKE Google (test/fake-google.ts) with a fictional tree:
// a shared drive "Fictional Ops" and a My Drive folder "Traces" are allowed; a folder "HR" is not.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import type { FastifyInstance } from 'fastify';
import { ConfigError, loadConfig } from '../src/config.js';
import { driveLogin } from '../src/drive/login.js';
import { parseDriveRef, parseIdList } from '../src/drive/refs.js';
import { DriveClient } from '../src/drive/client.js';
import { driveReady, setDriveClientOptions } from '../src/drive/index.js';
import { buildApp } from '../src/http/app.js';
import { callTool, toolsFor } from '../src/tools/defs.js';
import { defaultDeps } from '../src/tools/deps.js';
import { TraceStore } from '../src/store.js';
import { makeAnalyzer } from '../src/tools/service.js';
import type { ServiceCtx } from '../src/tools/types.js';
import { FOLDER, SHORTCUT, oauthClientJson, saKeyJson, startFakeGoogle, type FakeGoogle } from './fake-google.js';
import { KEY } from './service-doubles.js';

/* eslint-disable @typescript-eslint/no-explicit-any */

const SOR = new Uint8Array(readFileSync(join('test', 'fixtures', 'sor', 'demo_ab.sor')));
const GEO = readFileSync(join('examples', 'geojson', 'fictional-harrow-ridge.geojson'));
const MAP = readFileSync(join('examples', 'geojson', 'fictional-mapping.json'));
const ID = {
  drive: '0AFictionalOps0000', otdr: 'fOTDRfolder01', f12: 'fF12folder001', sorF12: 'sorF12strand1',
  traces: 'fTracesFolder', sub: 'fSubfolder001', sorMy: 'sorHrgShot001', sorDeep: 'sorDeepShot01',
  hr: 'fHRfolder0001', secret: 'sorPayroll001', scGood: 'scGoodShortcut', scBad: 'scBadShortcut0',
  gdoc: 'gdocNotes0001', txt: 'txtReadme0001', big: 'sorBigFile001', lying: 'sorLyingSize1', trashed: 'sorTrashed001',
  geo: 'geoHarrow0001', map: 'geoMapping001',
};

let fake: FakeGoogle;
let dir = '';
let keyFile = '';
let clientFile = '';

function env(extra: Record<string, string> = {}): Record<string, string> {
  return {
    AUTH_MODE: 'apikey', API_KEYS: `${KEY},readonly-key-0123456789ab:read`, LOG_LEVEL: 'silent', MAX_UPLOAD_MB: '1',
    RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000',
    GDRIVE_SERVICE_ACCOUNT_FILE: keyFile, GDRIVE_FOLDER_IDS: ID.traces, GDRIVE_DRIVE_IDS: ID.drive,
    GDRIVE_ALLOW_TEST_ENDPOINTS: 'true', GDRIVE_API_BASE: fake.base, GDRIVE_TOKEN_URL: `${fake.base}/token`, GDRIVE_AUTH_URL: `${fake.base}/o/oauth2/v2/auth`,
    ...extra,
  };
}

before(async () => {
  fake = await startFakeGoogle();
  dir = mkdtempSync(join(tmpdir(), 'bsx-drive-'));
  keyFile = join(dir, 'sa.json');
  clientFile = join(dir, 'client.json');
  writeFileSync(keyFile, saKeyJson(fake));
  writeFileSync(clientFile, oauthClientJson(fake));
  const F = (f: any) => fake.files.set(f.id, f);
  fake.drives.set(ID.drive, 'Fictional Ops');
  F({ id: ID.drive, name: 'Fictional Ops', mimeType: FOLDER, parents: [], driveId: ID.drive });
  F({ id: ID.otdr, name: 'OTDR', mimeType: FOLDER, parents: [ID.drive], driveId: ID.drive });
  F({ id: ID.f12, name: 'F12', mimeType: FOLDER, parents: [ID.otdr], driveId: ID.drive });
  F({ id: ID.sorF12, name: 'F12-strand1-1550.sor', mimeType: 'application/octet-stream', parents: [ID.f12], driveId: ID.drive, content: SOR });
  F({ id: ID.traces, name: 'Traces', mimeType: FOLDER, parents: ['rootMyDrive01'] });
  F({ id: ID.sub, name: 'Job 4471', mimeType: FOLDER, parents: [ID.traces] });
  F({ id: ID.sorMy, name: 'HRG shot.sor', mimeType: 'application/octet-stream', parents: [ID.traces], content: SOR, modifiedTime: '2026-09-23T08:00:00.000Z' });
  F({ id: ID.sorDeep, name: 'deep.SOR', mimeType: 'application/octet-stream', parents: [ID.sub], content: SOR });
  F({ id: ID.hr, name: 'HR', mimeType: FOLDER, parents: ['rootMyDrive01'] });
  F({ id: ID.secret, name: 'payroll.sor', mimeType: 'application/octet-stream', parents: [ID.hr], content: SOR });
  F({ id: ID.scGood, name: 'F12 shortcut.sor', mimeType: SHORTCUT, parents: [ID.traces], shortcutDetails: { targetId: ID.sorF12, targetMimeType: 'application/octet-stream' } });
  F({ id: ID.scBad, name: 'sneaky.sor', mimeType: SHORTCUT, parents: [ID.traces], shortcutDetails: { targetId: ID.secret, targetMimeType: 'application/octet-stream' } });
  F({ id: ID.gdoc, name: 'Shot notes', mimeType: 'application/vnd.google-apps.document', parents: [ID.traces] });
  F({ id: ID.txt, name: 'readme.txt', mimeType: 'text/plain', parents: [ID.traces], content: new TextEncoder().encode('hello') });
  F({ id: ID.big, name: 'huge.sor', mimeType: 'application/octet-stream', parents: [ID.traces], content: SOR, size: 50 * 1024 * 1024 });
  F({ id: ID.lying, name: 'lying.sor', mimeType: 'application/octet-stream', parents: [ID.traces], content: new Uint8Array(1_600_000), size: 1000 });
  F({ id: ID.trashed, name: 'old.sor', mimeType: 'application/octet-stream', parents: [ID.traces], content: SOR, trashed: true });
  F({ id: ID.geo, name: 'harrow.geojson', mimeType: 'application/geo+json', parents: [ID.traces], content: new Uint8Array(GEO) });
  F({ id: ID.map, name: 'harrow.mapping.json', mimeType: 'application/json', parents: [ID.traces], content: new Uint8Array(MAP) });
});
after(async () => {
  setDriveClientOptions(undefined);
  await fake.close();
});

describe('Drive references and settings', () => {
  it('takes only the id from a Drive or Docs link, and never another host', () => {
    assert.deepEqual(parseDriveRef('https://drive.google.com/file/d/1AbCdEfGhIjKlMnOp/view?usp=sharing'), { id: '1AbCdEfGhIjKlMnOp', kind: 'file' });
    assert.deepEqual(parseDriveRef('https://drive.google.com/drive/u/0/folders/1FolderIdAbcdef'), { id: '1FolderIdAbcdef', kind: 'folder' });
    assert.deepEqual(parseDriveRef('https://drive.google.com/open?id=1AbCdEfGhIjKlMnOp'), { id: '1AbCdEfGhIjKlMnOp', kind: 'unknown' });
    assert.deepEqual(parseDriveRef('https://drive.google.com/uc?id=1AbCdEfGhIjKlMnOp&export=download'), { id: '1AbCdEfGhIjKlMnOp', kind: 'unknown' });
    assert.deepEqual(parseDriveRef('drive:1AbCdEfGhIjKlMnOp'), { id: '1AbCdEfGhIjKlMnOp', kind: 'unknown' });
    assert.deepEqual(parseDriveRef('1AbCdEfGhIjKlMnOp'), { id: '1AbCdEfGhIjKlMnOp', kind: 'unknown' });
    for (const bad of ['https://evil.example/file/d/1AbCdEfGhIjKlMnOp', 'http://drive.google.com/file/d/1AbCdEfGhIjKlMnOp', 'https://drive.google.com.evil.example/file/d/1AbCdEfGhIjKlMnOp', 'drive:../../etc', 'short', 'x'.repeat(3000), '']) {
      assert.equal(parseDriveRef(bad), null, bad);
    }
    assert.deepEqual(parseIdList('fTracesFolder, https://drive.google.com/drive/folders/1FolderIdAbcdef, nope'), { ids: ['fTracesFolder', '1FolderIdAbcdef'], bad: ['nope'] });
  });

  it('test endpoints need the flag and are refused in production; one auth mode; folders required to be ready', () => {
    assert.throws(() => loadConfig({ ...env(), GDRIVE_ALLOW_TEST_ENDPOINTS: '' }), (e: unknown) => e instanceof ConfigError && /GDRIVE_ALLOW_TEST_ENDPOINTS/.test(e.message));
    assert.throws(() => loadConfig({ ...env(), ENVIRONMENT: 'production' }), /refused in production/);
    assert.throws(() => loadConfig({ ...env(), GDRIVE_OAUTH_CLIENT_FILE: clientFile, GDRIVE_TOKEN_FILE: join(dir, 't.json') }), /not both/);
    assert.throws(() => loadConfig({ ...env(), GDRIVE_FOLDER_IDS: 'not an id!' }), /not a Drive folder id/);
    assert.throws(() => loadConfig({ ...env(), GDRIVE_API_BASE: 'http://10.0.0.5/x' }), /loopback/);
    const noRoots = loadConfig({ ...env(), GDRIVE_FOLDER_IDS: '', GDRIVE_DRIVE_IDS: '' });
    assert.equal(driveReady(noRoots.drive).ready, false);
    assert.match(driveReady(noRoots.drive).status, /GDRIVE_FOLDER_IDS/);
    const plain = loadConfig({ AUTH_MODE: 'apikey', API_KEYS: KEY, GDRIVE_SERVICE_ACCOUNT_FILE: keyFile, GDRIVE_FOLDER_IDS: ID.traces });
    assert.equal(plain.drive.apiBase, 'https://www.googleapis.com');
    assert.equal(plain.drive.tokenUrl, 'https://oauth2.googleapis.com/token');
  });
});

describe('Drive client', () => {
  it('signs a service-account JWT for the read-only scope, caches the token, and refreshes it when it expires', async () => {
    let t = Date.now();
    const cfg = loadConfig(env());
    const c = new DriveClient(cfg.drive, { now: () => t });
    const before = fake.tokensIssued;
    const roots = await c.roots();
    assert.deepEqual(roots.map((r) => [r.name, r.kind]), [['Traces', 'folder'], ['Fictional Ops', 'shared_drive']]);
    await c.list(ID.traces);
    assert.equal(fake.tokensIssued - before, 1, 'one token for several calls');
    t += 3600_000;
    await c.list(ID.sub);
    assert.equal(fake.tokensIssued - before, 2, 'refreshed after expiry');
    assert.match(c.auth.describe(), /bsx-reader@fictional-project/);
  });

  it('walks up the parents: allowed inside a root at any depth, refused outside, shortcuts resolved to their target', async () => {
    const c = new DriveClient(loadConfig(env()).drive);
    assert.equal((await c.allowed(ID.sorF12)).root, ID.drive, 'in the shared drive');
    assert.equal((await c.allowed(ID.sorDeep)).root, ID.traces, 'two levels down');
    await assert.rejects(c.allowed(ID.secret), /not in the Drive folders this service reads/);
    const sc = await c.allowed(ID.scGood);
    assert.equal(sc.file.id, ID.sorF12);
    await assert.rejects(c.allowed(ID.scBad), /payroll\.sor" is not in the Drive folders/);
    await assert.rejects(c.list(ID.hr), /not in the Drive folders/);
  });
});

describe('Drive over HTTP', () => {
  let app: FastifyInstance;
  const lines: string[] = [];
  const auth = { authorization: `Bearer ${KEY}` };
  before(async () => {
    const config = loadConfig({ ...env(), LOG_LEVEL: 'info' });
    app = await buildApp({ config, deps: defaultDeps(config), logStream: { write: (s) => void lines.push(s) } });
  });
  after(async () => app.close());

  it('status and listing: the configured roots, a folder (folders and .sor files, newest first), a name search', async () => {
    const st = (await app.inject({ method: 'GET', url: '/v1/drive', headers: auth })).json();
    assert.equal(st.ready, true, st.status);
    assert.equal(st.roots.length, 2);
    const s2 = (await app.inject({ method: 'GET', url: '/v1/status', headers: auth })).json();
    assert.equal(s2.drive.ready, true);
    assert.equal(s2.config.drive.mode, 'service_account');
    const roots = (await app.inject({ method: 'GET', url: '/v1/drive/files', headers: auth })).json();
    assert.deepEqual(roots.items.map((x: any) => x.name), ['Traces', 'Fictional Ops']);
    const f = (await app.inject({ method: 'GET', url: `/v1/drive/files?folder=${ID.traces}`, headers: auth })).json();
    const names = f.items.map((x: any) => x.name);
    assert.ok(names.includes('Job 4471') && names.includes('HRG shot.sor') && names.includes('F12-strand1-1550.sor'), names.join(', '));
    assert.ok(!names.includes('sneaky.sor') && !names.includes('payroll.sor'), 'a shortcut to a file outside the folders is not even listed');
    assert.ok(!names.includes('old.sor'), 'trashed files are not listed');
    assert.ok(!names.includes('readme.txt') && !names.includes('Shot notes'));
    assert.ok(f.other_files >= 2, 'other files are counted, not hidden silently');
    assert.equal(f.items.find((x: any) => x.name === 'F12-strand1-1550.sor').id, ID.sorF12, 'a shortcut lists its target');
    const out = await app.inject({ method: 'GET', url: `/v1/drive/files?folder=${ID.hr}`, headers: auth });
    assert.equal(out.statusCode, 403);
    assert.equal(out.json().error.code, 'drive_outside_folders');
    const hits = (await app.inject({ method: 'GET', url: '/v1/drive/files?q=F12', headers: auth })).json();
    assert.deepEqual(hits.items.map((x: any) => x.id), [ID.sorF12]);
    const pay = (await app.inject({ method: 'GET', url: '/v1/drive/files?q=payroll', headers: auth })).json();
    assert.deepEqual(pay.items, [], 'search never returns files outside the roots');
  });

  it('imports a .sor by id or link and analyzes it like an upload; refuses what it must', async () => {
    const r = await app.inject({ method: 'POST', url: '/v1/drive/import', headers: auth, payload: { file: `https://drive.google.com/file/d/${ID.sorF12}/view?usp=sharing` } });
    assert.equal(r.statusCode, 201, r.body);
    const j = r.json();
    assert.match(j.id, /^[a-f0-9]{16}$/);
    assert.equal(j.trace.fileName, 'F12-strand1-1550.sor');
    assert.deepEqual(j.drive, { file_id: ID.sorF12, name: 'F12-strand1-1550.sor', modified_time: '2026-09-20T12:00:00.000Z', root: ID.drive });
    const loc = await app.inject({ method: 'POST', url: '/v1/locate-fault', headers: auth, payload: { trace_id: j.id, route_id: 'bs:first-light' } });
    assert.equal(loc.statusCode, 200, 'the imported trace is a normal trace');
    assert.equal((await app.inject({ method: 'POST', url: '/v1/drive/import', headers: auth, payload: { file: `drive:${ID.sorDeep}` } })).statusCode, 201);
    const cases: Array<[string, number, string]> = [
      [ID.secret, 403, 'drive_outside_folders'], [ID.scBad, 403, 'drive_outside_folders'], [ID.gdoc, 415, 'drive_native_doc'],
      [ID.txt, 415, 'drive_wrong_type'], [ID.big, 413, 'payload_too_large'], [ID.lying, 413, 'payload_too_large'], [ID.trashed, 404, 'drive_trashed'],
      ['doesNotExist01', 404, 'drive_not_found'], [ID.traces, 400, 'drive_is_folder'], ['https://evil.example/file/d/sorF12strand1', 400, 'invalid_drive_ref'],
    ];
    for (const [file, status, code] of cases) {
      const x = await app.inject({ method: 'POST', url: '/v1/drive/import', headers: auth, payload: { file } });
      assert.equal(x.statusCode, status, `${file}: ${x.body}`);
      assert.equal(x.json().error.code, code, file);
    }
    assert.ok(!fake.seen.some((x) => x.path === `/drive/v3/files/${ID.big}` && /alt=media/.test(x.query)), 'an oversize file is refused from its metadata, before downloading');
    assert.ok(!fake.seen.some((x) => x.path === `/drive/v3/files/${ID.secret}` && /alt=media/.test(x.query)), 'a file outside the folders is never downloaded');
    const ro = await app.inject({ method: 'POST', url: '/v1/drive/import', headers: { authorization: 'Bearer readonly-key-0123456789ab' }, payload: { file: ID.sorMy } });
    assert.equal(ro.statusCode, 403, 'importing needs the locate scope');
    assert.equal((await app.inject({ method: 'GET', url: '/v1/drive/files', headers: { authorization: 'Bearer readonly-key-0123456789ab' } })).statusCode, 200, 'listing is read');
  });

  it('no credential reaches a response or the log, and imports are audited with the Drive file id', async () => {
    const log = lines.join('');
    const tokenCalls = fake.seen.filter((x) => x.path === '/token');
    assert.ok(tokenCalls.length > 0);
    const issued = fake.seen.filter((x) => x.auth).map((x) => String(x.auth).replace('Bearer ', ''));
    for (const secret of [...new Set(issued), fake.keyPem.split('\n')[1]]) assert.ok(!log.includes(secret), 'no token or key in the log');
    assert.match(log, /"action":"upload"[^}]*"drive_file_id":"sorF12strand1"/);
    assert.ok(fake.seen.every((x) => x.method === 'GET' || x.path === '/token'), 'only reads against Drive');
  });
});

describe('Drive with a user login (OAuth)', () => {
  it('bsx drive login: PKCE and state on a loopback redirect, a 0600 token file, then reads as that user', async () => {
    const tokenFile = join(dir, 'user-token.json');
    const cfg = loadConfig({ ...env(), GDRIVE_SERVICE_ACCOUNT_FILE: '', GDRIVE_OAUTH_CLIENT_FILE: clientFile, GDRIVE_TOKEN_FILE: tokenFile });
    assert.equal(cfg.drive.mode, 'oauth');
    const r = await driveLogin(cfg.drive, { account: 'tech@fictional.example', openUrl: async (url) => { await fetch(url, { redirect: 'follow' }); } });
    assert.equal(r.tokenFile, tokenFile);
    assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
    const saved = JSON.parse(readFileSync(tokenFile, 'utf8'));
    assert.equal(saved.refresh_token, fake.refreshToken);
    const q = fake.lastAuth!;
    assert.equal(q.get('code_challenge_method'), 'S256');
    assert.equal(q.get('scope'), 'https://www.googleapis.com/auth/drive.readonly');
    assert.equal(q.get('access_type'), 'offline');
    assert.match(q.get('redirect_uri') ?? '', /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.ok((q.get('state') ?? '').length >= 24);
    const c = new DriveClient(cfg.drive);
    assert.equal((await c.allowed(ID.sorMy)).root, ID.traces);
    assert.match(c.auth.describe(), /tech@fictional\.example/);
  });

  it('a revoked refresh token is a clean error without the token in it', async () => {
    const tokenFile = join(dir, 'bad-token.json');
    writeFileSync(tokenFile, JSON.stringify({ refresh_token: '1//revoked-REFRESH-9z8y7x' }));
    const cfg = loadConfig({ ...env(), GDRIVE_SERVICE_ACCOUNT_FILE: '', GDRIVE_OAUTH_CLIENT_FILE: clientFile, GDRIVE_TOKEN_FILE: tokenFile });
    const app = await buildApp({ config: cfg, deps: defaultDeps(cfg), logger: false });
    try {
      const r = await app.inject({ method: 'POST', url: '/v1/drive/import', headers: { authorization: `Bearer ${KEY}` }, payload: { file: ID.sorMy } });
      assert.equal(r.statusCode, 502);
      assert.equal(r.json().error.code, 'drive_auth');
      assert.match(r.json().error.message, /invalid_grant/);
      assert.ok(!r.body.includes('revoked-REFRESH') && !r.body.includes(fake.client.secret));
    } finally {
      await app.close();
    }
  });
});

describe('Drive over MCP and the CLI', () => {
  it('MCP drive_list and drive_import (names marked untrusted); not offered to the AI agent', async () => {
    const config = loadConfig(env());
    const deps = defaultDeps(config);
    const store = new TraceStore({ ttlMs: config.traceTtlMs, maxEntries: 50, maxBytes: 1 << 26, analyze: makeAnalyzer(deps), sweepIntervalMs: 0 });
    const audits: any[] = [];
    const ctx: ServiceCtx = { config, store, deps, owner: 'mcp-test', audit: (e) => audits.push(e) };
    const l = await callTool('drive_list', { folder: ID.traces }, ctx, 'mcp');
    assert.ok(l.ok, JSON.stringify(l));
    const items = (l as any).output.data.items as any[];
    assert.ok(items.every((x) => x.untrusted_file_text?._note && !('name' in x)), 'names only inside untrusted_file_text');
    assert.ok(!/HRG shot/.test((l as any).output.summary), 'no names in the summary');
    const im = await callTool('drive_import', { file: ID.sorMy }, ctx, 'mcp');
    assert.ok(im.ok, JSON.stringify(im));
    assert.match((im as any).output.data.trace_id, /^[a-f0-9]{16}$/);
    assert.equal(audits[0].drive_file_id, ID.sorMy);
    assert.deepEqual(toolsFor('agent', config).filter((t) => t.name.startsWith('drive_')), []);
    assert.deepEqual(toolsFor('mcp', config).filter((t) => t.name.startsWith('drive_')).map((t) => t.name).sort(), ['drive_import', 'drive_list'], 'offered when Drive is configured');
    const no = await callTool('drive_import', { file: ID.secret }, ctx, 'mcp');
    assert.equal(no.ok, false);
    await deps.close?.();
    store.close();
  });

  it('bsx analyze drive:<id>, bsx drive ls, and bsx geojson inspect from Drive', async () => {
    const run = promisify(execFile);
    const e = { ...process.env, ...env(), AUTH_MODE: '', API_KEYS: '' };
    const a = await run('npx', ['tsx', 'src/cli.ts', 'analyze', `drive:${ID.sorMy}`, '--json'], { env: e, timeout: 60_000 });
    assert.equal(JSON.parse(a.stdout).trace.fileName, 'HRG shot.sor');
    const ls = await run('npx', ['tsx', 'src/cli.ts', 'drive', 'ls', ID.traces], { env: e, timeout: 60_000 });
    assert.match(ls.stdout, /folder\s+fSubfolder001\s+Job 4471/);
    assert.match(ls.stdout, /\.sor\s+sorHrgShot001\s+HRG shot\.sor/);
    const g = await run('npx', ['tsx', 'src/cli.ts', 'geojson', 'inspect', `https://drive.google.com/file/d/${ID.geo}/view`], { env: e, timeout: 60_000 });
    assert.match(g.stdout, /harrow\.geojson: \d+ features/);
    const im = await run('npx', ['tsx', 'src/cli.ts', 'geojson', 'import', `drive:${ID.geo}`, '--mapping', `drive:${ID.map}`], { env: e, timeout: 60_000 });
    assert.match(im.stdout, /Imported file:/);
  });
});
