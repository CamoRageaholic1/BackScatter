import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// The page is plain JS in one file. Its distance formatter sits between markers so it can be tested here.
const js = readFileSync(join(process.cwd(), 'src/web/static/app.js'), 'utf8');
type Formatter = {
  formatDistance: (m: number, unit: 'ft' | 'm', withMiles?: boolean) => string;
  toDisplay: (m: number, unit: 'ft' | 'm') => number;
  fromDisplay: (v: number, unit: 'ft' | 'm') => number;
  inputValue: (m: number, unit: 'ft' | 'm') => string;
};
let F: Formatter;

describe('page distance formatter', () => {
  before(() => {
    const m = /\/\/ <format>([\s\S]*?)\/\/ <\/format>/.exec(js);
    assert.ok(m, 'format markers in app.js');
    F = new Function(`${m[1]}\nreturn { formatDistance, toDisplay, fromDisplay, inputValue };`)() as Formatter;
  });
  it('feet: 0 decimals with separators, 1 decimal under 100 ft', () => {
    assert.equal(F.formatDistance(1000, 'ft'), '3,281 ft');
    assert.equal(F.formatDistance(4335.8, 'ft'), '14,225 ft');
    assert.equal(F.formatDistance(10, 'ft'), '32.8 ft');
    assert.equal(F.formatDistance(0, 'ft'), '0.0 ft');
    assert.equal(F.formatDistance(30.4, 'ft'), '99.7 ft');
    assert.equal(F.formatDistance(30.48, 'ft'), '100 ft');
    assert.equal(F.formatDistance(-10, 'ft'), '-32.8 ft');
    assert.equal(F.formatDistance(-0.001, 'ft'), '0.0 ft', 'no negative zero');
  });
  it('feet: miles appended from 1 mile when asked', () => {
    assert.equal(F.formatDistance(1609.344, 'ft', true), '5,280 ft (1.00 mi)');
    assert.equal(F.formatDistance(5000, 'ft', true), '16,404 ft (3.11 mi)');
    assert.equal(F.formatDistance(5000, 'ft', false), '16,404 ft');
    assert.equal(F.formatDistance(1000, 'ft', true), '3,281 ft', 'under a mile has no suffix');
  });
  it('meters: 1 decimal, kilometers with 3 decimals from 10 km', () => {
    assert.equal(F.formatDistance(0, 'm'), '0.0 m');
    assert.equal(F.formatDistance(4335.84, 'm'), '4,335.8 m');
    assert.equal(F.formatDistance(9999.94, 'm'), '9,999.9 m');
    assert.equal(F.formatDistance(10000, 'm'), '10.000 km');
    assert.equal(F.formatDistance(12345.678, 'm'), '12.346 km');
    assert.equal(F.formatDistance(5000, 'm', true), '5,000.0 m', 'miles are a feet-only suffix');
  });
  it('bad numbers show a dash', () => {
    assert.equal(F.formatDistance(NaN, 'ft'), '-');
    assert.equal(F.formatDistance(null as unknown as number, 'm'), '-');
  });
  it('input conversion round-trips and stays in meters inside', () => {
    assert.ok(Math.abs(F.fromDisplay(F.toDisplay(1234.5, 'ft'), 'ft') - 1234.5) < 1e-9);
    assert.equal(F.fromDisplay(3280.839895, 'ft').toFixed(3), '1000.000');
    assert.equal(F.toDisplay(250, 'm'), 250);
    assert.equal(F.inputValue(1000, 'ft'), '3280.8');
    assert.equal(F.inputValue(250, 'm'), '250');
  });
});

describe('page files and the CSP rules', () => {
  const css = readFileSync(join(process.cwd(), 'src/web/static/app.css'), 'utf8');
  const html = readFileSync(join(process.cwd(), 'src/web/static/index.html'), 'utf8');
  it('no closing style or script tag inside the inlined files', () => {
    assert.ok(!css.includes('</style'));
    assert.ok(!js.includes('</script'));
  });
  it('no inline style attributes and no setAttribute("style") in the page', () => {
    assert.ok(!/\sstyle\s*=/.test(html));
    assert.ok(!/setAttribute\(\s*['"]style['"]/.test(js));
    assert.ok(!/['"]style['"]\s*:/.test(js), 'no style prop through h()');
  });
  it('no em dashes in the page files', () => {
    for (const t of [css, js, html]) assert.ok(!t.includes('—'));
  });
  it('fonts and images are same-origin only', () => {
    assert.ok(!/url\(\s*["']?https?:/.test(css));
    assert.ok(!/(?:src|href)="https?:/.test(html.replace('xmlns="http://www.w3.org/2000/svg"', '')));
    assert.ok(!/font-display:\s*(?!swap)\S/.test(css));
    assert.equal((css.match(/font-display: swap/g) ?? []).length, 5);
    assert.equal((css.match(/@font-face/g) ?? []).length, 5);
  });
  it('no status lights: no circles made with border-radius 50%', () => {
    assert.ok(!/border-radius:\s*50%/.test(css));
  });
});

describe('page unit conversion of kept text', () => {
  let convert: (text: string, from: 'ft' | 'm', to: 'ft' | 'm') => string;
  before(() => {
    const f = /\/\/ <format>([\s\S]*?)\/\/ <\/format>/.exec(js);
    const c = /\/\/ <convert>([\s\S]*?)\/\/ <\/convert>/.exec(js);
    assert.ok(f && c, 'format and convert markers in app.js');
    convert = new Function(`${f[1]}\n${c[1]}\nreturn convertText;`)() as typeof convert;
  });
  it('rewrites a number followed by ft, m or km, and nothing else', () => {
    assert.equal(convert('Added man-1 at 2,251.6 m (0.19 dB/km, 1550 nm)', 'm', 'ft'), 'Added man-1 at 7,387 ft (0.19 dB/km, 1550 nm)');
    assert.equal(convert('range 12.346 km, 1,000.0 m', 'm', 'm'), 'range 12.346 km, 1,000.0 m');
    assert.equal(convert('the end at 45,933 ft (8.70 mi), 100 ns', 'ft', 'm'), 'the end at 14.000 km, 100 ns');
    assert.equal(convert('3,281 ft past 1,640 ft', 'ft', 'm'), '1,000.0 m past 499.9 m');
    assert.equal(convert('x', undefined as never, 'm'), 'x');
  });
  it('a long run of digits takes linear time', () => {
    const t0 = performance.now();
    const s = '1'.repeat(50_000) + ',1'.repeat(25_000);
    assert.equal(convert(s, 'm', 'ft'), s);
    assert.ok(performance.now() - t0 < 500);
  });
});

describe('page keyboard and accessibility structure', () => {
  const html = readFileSync(join(process.cwd(), 'src/web/static/index.html'), 'utf8');
  it('has skip links to the content, trace, traces and tools, and each target exists', () => {
    for (const [text, id] of [['Skip to content', 'main'], ['Skip to trace', 'trace-h'], ['Skip to traces', 'traces-h'], ['Skip to tools', 'tools']]) {
      assert.match(html, new RegExp(`<a class="skip" href="#${id}">${text}</a>`));
      assert.match(html, new RegExp(`id="${id}"`));
    }
  });
  it('the plot is a slider (S6845) with a name, range and text, and nothing else is a positive tab stop', () => {
    const screen = /<div class="screen" id="screen"[^>]*>/.exec(html)![0];
    for (const a of ['role="slider"', 'aria-label=', 'aria-valuemin=', 'aria-valuemax=', 'aria-valuenow=', 'aria-valuetext=', 'tabindex="0"']) assert.ok(screen.includes(a), a);
    assert.ok(!/role="toolbar"[^>]*id="screen"|id="screen"[^>]*role="toolbar"/.test(html));
    assert.deepEqual([...html.matchAll(/tabindex="([^"]+)"/g)].map((m) => m[1]).filter((v) => v !== '0' && v !== '-1'), []);
  });
  it('one tab stop for adding files, and jargon is explained', () => {
    assert.match(html, /<input type="file" id="file"[^>]*tabindex="-1"/);
    for (const t of ['LSA', 'ORL', 'FDP']) assert.ok(html.includes(`<dt>${t}</dt>`), t);
    assert.ok(!/engine: /.test(js), 'no "engine: nonreflective" style labels');
    assert.ok(!/MAX_UPLOAD_MB|AUTH_MODE|AUTH_USER_SCOPES/.test(js + html), 'no setting names in the page');
  });
});

// One display ID per event across the chart, the legend, the table, the result area and the card (O3 for sor-3).
describe('page event display IDs', () => {
  type Ids = { dispId: (id: string) => string; idText: (t: string) => string };
  let I: Ids;
  before(() => {
    const m = /\/\/ <ids>([\s\S]*?)\/\/ <\/ids>/.exec(js);
    assert.ok(m, 'ids markers in app.js');
    I = new Function(`${m[1]}\nreturn { dispId, idText };`)() as Ids;
  });
  it('the OTDR\'s, the engine\'s and the hand-added events', () => {
    assert.equal(I.dispId('sor-3'), 'O3');
    assert.equal(I.dispId('eng-12'), 'E12');
    assert.equal(I.dispId('man-1'), 'M1');
    assert.equal(I.dispId('other'), 'other');
  });
  it('server sentences name the same events the same way; nothing else changes', () => {
    assert.equal(I.idText('Far end of the light at 20,957 ft, event sor-3. Check eng-2 and man-1.'), 'Far end of the light at 20,957 ft, event O3. Check E2 and M1.');
    assert.equal(I.idText('pulse-30 sorted engine'), 'pulse-30 sorted engine');
  });
  it('the table, the chart, the result area and the card use it; the API id stays for the API', () => {
    const fn = (name: string) => { const i = js.indexOf(`function ${name}(`); const j = js.indexOf('\n  function ', i + 10); return js.slice(i, j < 0 ? undefined : j); };
    assert.match(fn('renderEvents'), /h\('td', \{ class: 'c-id', title: e\.id \}, dispId\(e\.id\)/);
    assert.match(fn('renderEvents'), /'data-ev': e\.id/, 'requests still use the API id');
    assert.match(fn('shortId'), /dispId\(e\.id\)/);
    assert.match(fn('renderAnswer'), /dispId\(f\.event_id\)/);
    assert.match(fn('termify'), /idText\(/, 'every server sentence shown through termify');
    assert.match(js, /h\('p', \{ text: idText\(state\.dropped\[id\]\) \}\)/, 'the note about labels not kept names events the same way');
    assert.doesNotMatch(js, /past launch'/, 'the chart labels the finding on its own axis, not past the launch cable');
  });
  it('every distance in the events table names its frame, at every width', () => {
    const page = readFileSync(join(process.cwd(), 'src/web/static/index.html'), 'utf8');
    assert.match(js, /h\('td', \{ class: 'num c-x', 'data-label': 'from port '/, 'the stacked phone rows too');
    assert.match(page, /<th scope="col" class="num-h">Distance from the OTDR port<\/th>/);
  });
});
