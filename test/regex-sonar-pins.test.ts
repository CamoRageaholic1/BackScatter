// Pins the hand-written scanners that replaced four regexes for SonarQube S8786 (super-linear backtracking): each new
// version must give the same output as the old regex (copied here) on a table of normal, edge and hostile inputs,
// and run a 50,000-character hostile input in under 100 ms.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { cleanReviewText, dropSpaceBeforePunct, fencedBody } from '../src/agent/review.js';
import { meterLabel, trimNum } from '../src/report/trace-png.js';
import { currentUnits, formatDistance, reunitText, withUnits } from '../src/units.js';

const N = 50_000;
const LIMIT_MS = 100;

function quick<T>(why: string, fn: () => T): T {
  const t0 = performance.now();
  const r = fn();
  const ms = performance.now() - t0;
  assert.ok(ms < LIMIT_MS, `${why}: ${ms.toFixed(1)} ms`);
  return r;
}

const oldSpaceBeforePunct = (s: string) => s.replace(/\s+([,.;:!?])/g, '$1');
const oldFence = (t: string) => /```(?:json)?\s*([\s\S]*?)```/.exec(t)?.[1] ?? '';
const oldTrim = (v: number, d: number) => {
  const s = v.toFixed(d);
  return d > 0 ? s.replace(/\.?0+$/, '') : s;
};
const METER_TEXT = /((?:-|(?<!\d)(?<!\d,+))\d[\d,]*(?:\.\d+)?) (km|m)\b(?![/\w-])/g;
const oldReunit = (text: string, f: (m: number) => string) =>
  text.replace(METER_TEXT, (all, num: string, unit: string) => {
    const v = Number(num.replace(/,/g, ''));
    return Number.isFinite(v) ? f(unit === 'km' ? v * 1000 : v) : all;
  });

describe('dropSpaceBeforePunct (review.ts)', () => {
  const table = ['', ' ', 'a b', 'a , b', 'a  \t\n; b', 'x !', ' ?', 'a ,', 'a   ', '   ,,, ', 'a ,b', 'a .b', 'end .  \n', ', , ,', 'a ,b ;c :d !e ?f', 'a - b', 'a  b  ,c'];
  it('matches the regex', () => {
    for (const t of table) assert.equal(dropSpaceBeforePunct(t), oldSpaceBeforePunct(t), JSON.stringify(t));
  });
  it('is linear on hostile input', () => {
    for (const t of [' '.repeat(N) + 'x', 'a' + ' '.repeat(N), ' \t'.repeat(N / 2) + 'x']) assert.equal(quick('spaces', () => dropSpaceBeforePunct(t)), t);
    assert.equal(quick('spaces', () => dropSpaceBeforePunct(' '.repeat(N) + ',')), ',');
  });
});

describe('fencedBody (review.ts)', () => {
  const table = [
    '', '{"a":1}', '```json\n{"a":1}\n```', '```\n{"a":1}\n```', '```JSON\n{}\n```', '```jsonx\n{}\n```', '```json{}```', '``````', '```json```', '```json  ```',
    '```', '````', '`````', '``` x', 'a ```json\n{}\n``` b ```c```', '```json\n  \n{ "a": [1, 2] }\n```\n```', '```json\n```json\n{}\n```', '```  json\n{}```', '``````json```',
  ];
  it('matches the regex', () => {
    for (const t of table) assert.equal(fencedBody(t), oldFence(t), JSON.stringify(t));
  });
  it('is linear on hostile input', () => {
    for (const t of ['```json' + ' '.repeat(N), '```' + 'a'.repeat(N), '``' + ' '.repeat(N) + '``']) assert.equal(quick('fence', () => fencedBody(t)), '');
    assert.equal(quick('fence', () => fencedBody('`'.repeat(N))), oldFence('`'.repeat(12)));
    assert.equal(quick('fence', () => fencedBody('```' + '\n'.repeat(N) + '```')), '');
  });
});

describe('trimNum (trace-png.ts)', () => {
  it('matches the regex', () => {
    for (const v of [0, -0, 1, 10, 100, 1000, 0.5, 0.05, 2.5, 10.5, 1234.5678, -3.2, -100, 1e21, 1e20, 0.0004, 99.999, 5e-7, Number.NaN, Infinity, -Infinity]) {
      for (const d of [0, 1, 2, 3]) assert.equal(trimNum(v, d), oldTrim(v, d), `${v} ${d}`);
    }
  });
  it('keeps the tick labels', () => {
    assert.equal(meterLabel(1500, 1500), '1.5 km');
    assert.equal(meterLabel(12000, 5000), '12 km');
    assert.equal(meterLabel(250, 50), '250 m');
    assert.equal(meterLabel(0.5, 0.5), '0.5 m');
  });
  it('is linear on a long run of zeros', () => {
    const big = Number('1' + '0'.repeat(20));
    quick('zeros', () => { for (let i = 0; i < 20_000; i++) trimNum(big, 2); });
  });
});

describe('reunitText (units.ts)', () => {
  const table = [
    '', 'end at 1,000.0 m (+/- 5 m)', '2 x 3,739.2 m - 100 m', 'range 12.346 km', '-5 m and 3-5 m', ',5 m', '1,,,5 m', '1.5.3 m', '12.346 km, 500 m',
    '0.19 dB/km', '10 m/s', '5 mm', '5 m-x', '5 m_x', '5 min', '1550 nm', '100 ns', '5m', '12 kmh', '5 km/h', '5 km-x', '5 km.', '5 m.', '5 m', '5 km', '5 k', '5 ',
    'a,5 m', 'a,,5 m', '1,5 m', '1,,5 m', '-,5 m', '--5 m', '-1,234.5 m', '1.m', '.5 m', '1.2 m', '1..2 m', '1,2.3,4 m', '5 m', '5  m', ' 5 m', '5 mé', '5 mé',
    '9'.repeat(400) + ' m', '1,' .repeat(30) + '2 km', 'x1 m', '_1 m', '1 m 2 m 3 km', '1 km 2 m', '1 mm 2 m',
  ];
  it('matches the regex in every unit', () => {
    for (const u of ['m', 'ft'] as const) {
      for (const t of table) {
        const got = withUnits(u, () => reunitText(t));
        const want = withUnits(u, () => oldReunit(t, (m) => formatDistance(m, currentUnits())));
        assert.equal(got, want, `${u} ${JSON.stringify(t)}`);
      }
    }
  });
  it('is linear on hostile input', () => {
    const shapes = ['1'.repeat(N), '1,'.repeat(N / 2), ','.repeat(N / 2) + '1', '1.' + '1'.repeat(N), '-1'.repeat(N / 2), '1 '.repeat(N / 2) + 'x', '-'.repeat(N), '1'.repeat(N) + ' m', ',1'.repeat(N / 2) + ' km'];
    for (const t of shapes) {
      const got = quick('meters', () => withUnits('ft', () => reunitText(t)));
      assert.equal(typeof got, 'string');
    }
  });
});

describe('cleanReviewText still strips as before', () => {
  it('removes distances, values, verdict words and stray spaces before punctuation', () => {
    const cases: Array<[string, string]> = [
      ['Verdict: PASS , the splice at 1,234.5 m (4,050 ft, 2.3 km) is 0.45 dB ; fiber fails .', ''],
    ];
    for (const [t] of cases) {
      const out = cleanReviewText(t, 300, 'fallback');
      assert.doesNotMatch(out, /\d\s*(m|km|ft|dB)\b|pass|fail|verdict|\s[,.;:!?]/i, out);
    }
    assert.equal(cleanReviewText('a , b', 50, 'x'), 'a, b');
  });
});
