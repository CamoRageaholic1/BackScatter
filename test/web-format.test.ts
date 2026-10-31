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
