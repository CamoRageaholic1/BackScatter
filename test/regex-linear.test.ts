// Pins what the text and config regexes match (normal inputs and edge cases), and that each one runs in
// linear time on a long adversarial input. These regexes were rewritten for SonarQube S8786 (super-linear
// backtracking); the pinned cases are the behavior before and after the rewrite.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Gate, type GateSettings } from '../src/http/gate.js';
import { fmtTrim, safeDownloadName } from '../src/report/text.js';
import { fiberClassOf, fiberTypeKey } from '../src/trace/fiber.js';
import { DEFAULT_ROLE_SETTINGS } from '../src/roles.js';
import { reunitText, withUnits } from '../src/units.js';
import { testConfig } from './service-doubles.js';

const N = 50_000;
const BUDGET_MS = 500;

/** Run fn and fail when it takes longer than the budget (a quadratic regex takes seconds at this size). */
function fast<T>(why: string, fn: () => T): T {
  const t0 = performance.now();
  const r = fn();
  const ms = performance.now() - t0;
  assert.ok(ms < BUDGET_MS, `${why}: took ${ms.toFixed(0)} ms for ${N} characters`);
  return r;
}

describe('fiber type text (src/trace/fiber.ts)', () => {
  it('OM grades, with or without a space or one hyphen', () => {
    for (const [t, k] of [
      ['OM4', 'OM4'], ['om3', 'OM3'], ['OM 2', 'OM2'], ['OM-5', 'OM5'], ['OM - 1', 'OM1'], ['OM  -  4', 'OM4'], ['OM\t-\n3', 'OM3'],
      ['cable OM4 duplex', 'OM4'], ['(OM3)', 'OM3'], ['x-OM2', 'OM2'],
    ] as const) assert.equal(fiberTypeKey(t), k, t);
    // inside other words the type table (letters and digits only) does not apply, so the free-text rule decides
    for (const [t, k] of [
      ['cable OM4 x', 'OM4'], ['cable OM 3 x', 'OM3'], ['cable OM-2 x', 'OM2'], ['cable OM - 5 x', 'OM5'], ['cable OM \t - \n 1 x', 'OM1'],
      ['cable OM-- 4 x', null], ['cable OM - - 4 x', null], ['cable OM 6 x', null], ['cable OM 45 x', null], ['cable OM x4', null], ['cable ROM4 x', null], ['cable OM x', null],
    ] as const) assert.equal(fiberTypeKey(t), k, t);
    for (const t of ['OM', 'OM6', 'OM0', 'OM45', 'ROM4', 'OMx4']) assert.equal(fiberTypeKey(t), null, t);
  });
  it('G.651 and multimode wording', () => {
    for (const t of ['G.651.1', 'G651', 'G 651', 'G. 651', 'G .651', 'g . 651']) assert.equal(fiberTypeKey(t), 'MM50', t);
    for (const t of ['multimode', 'MULTI MODE', 'multi-mode', 'multi - mode', 'Multi  -  Mode', 'MMF', 'a MMF b', '(MMF)']) assert.equal(fiberTypeKey(t), 'MM', t);
    for (const t of ['MMFX', 'XMMF', 'MULTI--MODE', 'MULTI MO DE', '12.7 mm OD']) assert.equal(fiberTypeKey(t), null, t);
    assert.equal(fiberTypeKey('62.5 um'), 'MM625');
    assert.equal(fiberTypeKey('50/125'), 'MM50');
  });
  it('single-mode wording tells the class only when the type is unknown', () => {
    for (const t of ['OS2', 'os 1', 'OS-2A', 'OS - 2', 'OS  1A', 'SMF', 'a SMF b', 'SSMF', 'single-mode', 'SINGLE MODE', 'single - mode', '9/125', '9 / 125', 'x 9/125', 'G.652', 'G 655', 'G . 657']) {
      assert.equal(fiberClassOf(undefined, t), 'singlemode', t);
    }
    for (const t of ['OS', 'OS3', 'OS--2', 'XOS2', 'OS2X', 'SMFX', 'XSMF', 'SINGLE--MODE', '19/125', '.9/125', '9.9/125', 'G.650', 'G 658']) {
      assert.equal(fiberClassOf(undefined, t), null, t);
    }
    assert.equal(fiberClassOf(undefined, 'OM4'), 'multimode');
    assert.equal(fiberClassOf('G.652.D', null), 'singlemode');
  });
  it('long runs of whitespace finish fast', () => {
    const sp = ' '.repeat(N);
    for (const t of [`OM${sp}x`, `OM${sp}-${sp}x`, `G${sp}.${sp}x`, `G${sp}x`, `MULTI${sp}x`, `MULTI${sp}-${sp}x`, `${sp}OM${sp}`]) {
      fast(`fiberTypeKey ${t.slice(0, 12).trim()}`, () => fiberTypeKey(t));
    }
    for (const t of [`OS${sp}x`, `OS${sp}-${sp}x`, `SINGLE${sp}x`, `SINGLE${sp}-${sp}x`, `G${sp}.${sp}x`, `9${sp}/${sp}x`, `9${sp}x`]) {
      fast(`fiberClassOf ${t.slice(0, 12).trim()}`, () => fiberClassOf(undefined, t));
    }
    assert.equal(fiberClassOf(undefined, `OS${' '.repeat(N)}-${' '.repeat(N)}2`), 'singlemode');
    assert.equal(fiberTypeKey(`OM${' '.repeat(N)}-${' '.repeat(N)}4`), 'OM4');
  });
});

describe('number and file name text (src/report/text.ts)', () => {
  it('fmtTrim drops trailing zeros and then a bare point', () => {
    const cases: Array<[number, number | undefined, string]> = [
      [0.3, undefined, '0.3'], [0.3, 1, '0.3'], [-35, undefined, '-35'], [100, undefined, '100'], [0, undefined, '0'], [1.5, undefined, '1.5'],
      [10, 2, '10'], [100.25, 3, '100.25'], [1000, 3, '1,000'], [2.5, 0, '3'], [-0.0004, 3, '0'], [1.2349, 3, '1.235'], [0.1 + 0.2, 6, '0.3'],
    ];
    for (const [v, d, want] of cases) assert.equal(fmtTrim(v, d), want, `${v} / ${d}`);
    assert.equal(fmtTrim('x'), '-');
    assert.equal(fmtTrim(null), '-');
  });
  it('fmtTrim finishes fast at the most decimals', () => {
    fast('fmtTrim', () => fmtTrim(1, 100));
    assert.equal(fmtTrim(1, 100), '1');
  });
  it('safeDownloadName trims . _ - from both ends of each part and the end of the name', () => {
    const cases: Array<[unknown[], string, string]> = [
      [['..a..'], 'pdf', 'a.pdf'],
      [['__x__'], 'pdf', 'x.pdf'],
      [['---'], 'csv', 'report.csv'],
      [['a', 'b.'], 'csv', 'a-b.csv'],
      [['x.y'], 'sor', 'x.y.sor'],
      [['-_.a-b_c.-_.'], 'sor', 'a-b_c.sor'],
      [['a b  c'], 'pdf', 'a_b_c.pdf'],
      [['', '...', 'ok'], 'pdf', 'ok.pdf'],
      [[], '', 'report.bin'],
      [['Café'], 'pdf', 'Cafe.pdf'],
      [['a'.repeat(150)], 'pdf', 'a'.repeat(77) + '.pdf'],
      [['a'.repeat(60), 'b'.repeat(60)], 'pdf', 'a'.repeat(60) + '-' + 'b'.repeat(39) + '.pdf'],
      [['a'.repeat(77), 'b'.repeat(21) + '.' + 'c'.repeat(30)], 'pdf', 'a'.repeat(77) + '-' + 'b'.repeat(21) + '.pdf'],
    ];
    for (const [parts, ext, want] of cases) assert.equal(safeDownloadName(parts, ext), want, JSON.stringify(parts));
    assert.equal(safeDownloadName(['...'], 'pdf', 'x'), 'x.pdf');
  });
  it('safeDownloadName finishes fast on long runs of separators', () => {
    const runs = ['.'.repeat(N) + 'a' + '.'.repeat(N), '._-'.repeat(N) + 'a' + '-_.'.repeat(N), 'a' + '.'.repeat(N) + 'b', '.'.repeat(N)];
    for (const r of runs) fast('safeDownloadName', () => safeDownloadName([r], 'pdf'));
    fast('safeDownloadName many parts', () => safeDownloadName(runs.concat(runs, runs, runs), 'pdf'));
  });
});

describe('settings text (src/config.ts)', () => {
  const ai = { AI_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'sk-ant-test-0123456789abcdef' };
  const baseUrl = (url: string) => testConfig({ ...ai, ANTHROPIC_BASE_URL: url }).ai.baseUrl;

  it('ANTHROPIC_BASE_URL loses its trailing slashes and nothing else', () => {
    assert.equal(baseUrl('https://gateway.example.net'), 'https://gateway.example.net');
    assert.equal(baseUrl('https://gateway.example.net/'), 'https://gateway.example.net');
    assert.equal(baseUrl('https://gateway.example.net/anthropic/'), 'https://gateway.example.net/anthropic');
    assert.equal(baseUrl('https://gateway.example.net/a//b///'), 'https://gateway.example.net/a//b');
    assert.equal(baseUrl('https://gateway.example.net/v1?x=1/'), 'https://gateway.example.net/v1?x=1');
  });
  it('ANTHROPIC_BASE_URL with a very long run of slashes finishes fast', () => {
    const url = 'https://gateway.example.net/' + '/'.repeat(N) + 'x' + '/'.repeat(N);
    assert.equal(fast('base URL', () => baseUrl(url)), 'https://gateway.example.net/' + '/'.repeat(N) + 'x');
    assert.equal(fast('base URL slashes', () => baseUrl('https://gateway.example.net' + '/'.repeat(N))), 'https://gateway.example.net');
  });

  const cf = (team: string) => testConfig({ AUTH_MODE: 'proxy', AUTH_PROXY: 'cloudflare', AUTH_CF_TEAM: team, AUTH_CF_AUD: 'a'.repeat(64) }).auth.gate?.cloudflare?.issuer;
  const cfRefused = (team: string) => assert.throws(() => cf(team), /AUTH_CF_TEAM/, JSON.stringify(team.slice(0, 30)));

  it('AUTH_CF_TEAM takes a team name, a host or a URL, and cuts everything from the first slash', () => {
    assert.equal(cf('gwi-test'), 'https://gwi-test.cloudflareaccess.com');
    assert.equal(cf('GWI-Test'), 'https://gwi-test.cloudflareaccess.com');
    assert.equal(cf('gwi-test.cloudflareaccess.com'), 'https://gwi-test.cloudflareaccess.com');
    assert.equal(cf('https://gwi-test.cloudflareaccess.com'), 'https://gwi-test.cloudflareaccess.com');
    assert.equal(cf('https://gwi-test.cloudflareaccess.com/'), 'https://gwi-test.cloudflareaccess.com');
    assert.equal(cf('https://gwi-test.cloudflareaccess.com/cdn-cgi/access/certs'), 'https://gwi-test.cloudflareaccess.com');
    assert.equal(cf('gwi-test/anything//else/'), 'https://gwi-test.cloudflareaccess.com');
    cfRefused('');
    cfRefused('/');
    cfRefused('gwi test');
    cfRefused('other.example.com');
    cfRefused('a/b\nc/d');
    cfRefused('a\n/b');
  });
  it('AUTH_CF_TEAM with a very long run of slashes finishes fast', () => {
    assert.equal(fast('team slashes', () => cf('gwi-test' + '/'.repeat(N))), 'https://gwi-test.cloudflareaccess.com');
    assert.equal(fast('team slashes then text', () => cf('gwi-test/' + 'x'.repeat(N))), 'https://gwi-test.cloudflareaccess.com');
    fast('team slashes then a line break', () => cfRefused('gwi-test' + '/'.repeat(N) + '\nx'));
    fast('team slashes, line breaks', () => cfRefused('gwi-test' + '/\n'.repeat(N / 2)));
  });
});

describe('sign-in token text (src/http/gate.ts)', () => {
  const settings: GateSettings = {
    preset: 'alb', headers: ['x-amzn-oidc-data'], cloudflare: null, iap: null, entra: null, google: null, allowedDomains: [], allowedEmails: [], scopes: ['read'], roles: DEFAULT_ROLE_SETTINGS, skewS: 60,
    alb: { arn: 'arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/backscatter/0123456789abcdef', region: 'us-east-1', issuers: ['https://issuer.example.net'], clients: [], keysBase: 'https://keys.example.net' },
  };
  const gate = new Gate(settings, { fetchText: async () => { throw new Error('no network in this test'); } });
  const verify = (token: string) => gate.verify({ 'x-amzn-oidc-data': token });
  const seg = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');

  it('padded segments are accepted up to two = signs; more, or = in the middle, is malformed', async () => {
    // A well-formed token shape with a header that is not usable: it gets past the segment check and is refused later.
    const h = seg({ alg: 'ES256' });
    for (const pad of ['', '=', '==']) {
      const r = await verify(`${h}${pad}.${seg({ sub: 'x' })}${pad}.${seg({ s: 1 })}${pad}`);
      assert.equal(r.ok, false);
      assert.notEqual((r as { reason: string }).reason, 'malformed token', `pad "${pad}"`);
    }
    for (const t of [`${h}===.${seg({})}.${seg({})}`, `${h}.${seg({})}.${seg({})}=a`, `${h}.${seg({})}.`, `.${seg({})}.${seg({})}`, `${h}.${seg({})}`]) {
      const r = await verify(t);
      assert.equal((r as { reason: string }).reason, 'malformed token', t.slice(-12));
    }
  });
  it('a token at the size limit made of = signs finishes fast', async () => {
    const eq = '='.repeat(16 * 1024 - 10);
    for (const t of [`a${eq}.b.c`, `a.b.c${eq}`, `a.${eq}.c`]) {
      const t0 = performance.now();
      const r = await verify(t);
      assert.ok(performance.now() - t0 < BUDGET_MS, 'long = run');
      assert.equal(r.ok, false);
    }
  });
});

describe('error text (src/cli.ts)', () => {
  it('the message loses its trailing whitespace and gets one newline', async () => {
    const { spawnSync } = await import('node:child_process');
    const { join } = await import('node:path');
    const t0 = performance.now();
    const r = spawnSync(process.execPath, ['--import', 'tsx', join(process.cwd(), 'src/cli.ts'), 'nope   '], { encoding: 'utf8', timeout: 20_000, env: { ...process.env, NODE_ENV: 'test' } });
    assert.ok(performance.now() - t0 < 15_000);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /^Unknown command "/);
    assert.ok(r.stderr.endsWith('\n') && !r.stderr.endsWith('\n\n'), 'one final newline');
  });
});

describe('distance text in meters (src/units.ts reunitText)', () => {
  const ft = (t: string) => withUnits('ft', () => reunitText(t));
  const m = (t: string) => withUnits('m', () => reunitText(t));
  it('a number followed by m or km is rewritten, anything else is left alone', () => {
    assert.equal(ft('end at 1,000.0 m (+/- 5 m)'), 'end at 3,281 ft (+/- 16.4 ft)');
    assert.equal(ft('2 x 3,739.2 m - 100 m'), '2 x 12,268 ft - 328 ft');
    assert.equal(ft('range 12.346 km'), 'range 40,505 ft');
    assert.equal(ft('-5 m and 3-5 m'), '-16.4 ft and 3-16.4 ft');
    assert.equal(ft(',5 m'), ',16.4 ft');
    assert.equal(ft('1,,,5 m'), '49.2 ft');
    assert.equal(ft('1.5.3 m'), '1.17.4 ft');
    assert.equal(m('12.346 km, 500 m'), '12.346 km, 500.0 m');
    for (const keep of ['0.19 dB/km', '10 m/s', '5 mm', '5 m-x', '5 m_x', '5 min', '1550 nm', '100 ns', '5m', '12 kmh']) assert.equal(ft(keep), keep, keep);
  });
  it('a long run of digits or commas with no unit after it takes linear time', () => {
    const N = 50_000;
    const shapes = ['1'.repeat(N), '1,'.repeat(N / 2), ','.repeat(N / 2) + '1', '1.' + '1'.repeat(N), '-1'.repeat(N / 2), '1 '.repeat(N / 2) + 'x'];
    for (const t of shapes) {
      const t0 = performance.now();
      assert.equal(ft(t), t);
      const ms = performance.now() - t0;
      assert.ok(ms < BUDGET_MS, `took ${ms.toFixed(0)} ms for ${t.slice(0, 8)}...`);
    }
    // a number too large to be a distance is kept as written
    const big = '1'.repeat(N) + ' m';
    const t0 = performance.now();
    assert.equal(ft(big), big);
    assert.ok(performance.now() - t0 < BUDGET_MS);
  });
});
