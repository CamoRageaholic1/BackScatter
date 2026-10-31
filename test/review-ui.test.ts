// The AI second opinion section of the web page: shown only when the server offers it, advisory wording present, and every
// word the model wrote goes in as text (never markup). The page is plain JS, so the testable parts sit between markers.
import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildApp } from '../src/http/app.js';
import { fakeDeps, testConfig } from './service-doubles.js';

const STATIC = join(process.cwd(), 'src/web/static');
const js = readFileSync(join(STATIC, 'app.js'), 'utf8');
const html = readFileSync(join(STATIC, 'index.html'), 'utf8');
const css = readFileSync(join(STATIC, 'app.css'), 'utf8');

interface Obs { x_m: number; from_m?: number; to_m?: number; display?: string }
interface Review {
  reviewOffered: (s: unknown) => boolean;
  reviewKindName: (k: string) => string;
  reviewLevelName: (v: string) => string;
  reviewWhere: (o: Obs) => string;
  reviewWait: (s: number) => string;
  reviewErrorText: (e: { status?: number; retryAfter?: number; message: string }) => string;
}
let R: Review;

/** The part of app.js that builds the review's cards and wording, from its comment markers to the next function boundary. */
function reviewBlock(): string {
  const start = js.indexOf('// ───────────────────────── AI second opinion');
  const end = js.indexOf('// ───────────────────────── trace plot');
  assert.ok(start > 0 && end > start, 'the AI second opinion section sits before the trace plot section');
  return js.slice(start, end);
}

describe('AI second opinion: when the page offers it', () => {
  before(() => {
    const m = /\/\/ <review>([\s\S]*?)\/\/ <\/review>/.exec(js);
    assert.ok(m, 'review markers in app.js');
    R = new Function('D', `${m[1]}\nreturn { reviewOffered, reviewKindName, reviewLevelName, reviewWhere, reviewWait, reviewErrorText };`)((x: number) => `${Math.round(x / 0.3048).toLocaleString('en-US')} ft`) as Review;
  });

  it('the section is hidden unless the server says the review is available', () => {
    assert.equal(R.reviewOffered(null), false, 'no status yet');
    assert.equal(R.reviewOffered({}), false);
    assert.equal(R.reviewOffered({ ai: { provider: 'bedrock_mantle' } }), false, 'an older server without the field');
    assert.equal(R.reviewOffered({ ai: { review: { available: false, model: null } } }), false);
    assert.equal(R.reviewOffered({ ai: { review: { available: 'true' } } }), false, 'only a real true counts');
    assert.equal(R.reviewOffered({ ai: { review: { available: true, model: 'claude-opus-5-5' } } }), true);
  });

  it('a key without the ask scope does not see it either', () => {
    const ai = { review: { available: true, model: 'm' } };
    assert.equal(R.reviewOffered({ ai, auth: { scopes: ['read', 'locate'] } }), false);
    assert.equal(R.reviewOffered({ ai, auth: { scopes: ['read', 'ask'] } }), true);
    assert.equal(R.reviewOffered({ ai, auth: { mode: 'local' } }), true, 'no scope list: the page asks as the person');
  });

  it('a 409 hides the section, and the section is hidden in the HTML until the status arrives', () => {
    assert.match(js, /err\.status === 409\) state\.reviewGone = true/);
    assert.match(js, /var show = reviewOffered\(state\.status\) && !state\.reviewGone/);
    assert.match(html, /<section class="review" id="review"[^>]*\shidden>/);
    assert.match(js, /state\.reviewGone = false;\s*renderReview\(\);/, 'a fresh status look can bring it back');
  });

  it('it never runs by itself: the only caller of the review request is the button and its retry controls', () => {
    const calls = js.split('/review\'').length - 1;
    assert.equal(calls, 1, 'one request site');
    assert.match(js, /\$\('review-go'\)\.addEventListener\('click', runReview\)/);
    // runReview is not called from the load, upload, status or draw paths
    const callers = [...js.matchAll(/runReview\(/g)].length;
    assert.equal(callers, 3, 'definition, error Retry, and Try again (the button passes the function)');
  });

  it('kinds and levels have plain names, and an unknown one falls back instead of printing model text', () => {
    assert.equal(R.reviewKindName('unmarked_event'), 'Unmarked event');
    assert.equal(R.reviewKindName('launch_problem'), 'Launch problem');
    assert.equal(R.reviewKindName('receive_problem'), 'Receive problem');
    assert.equal(R.reviewKindName('noise_floor'), 'Noise floor');
    assert.equal(R.reviewKindName('dynamic_range'), 'Dynamic range');
    assert.equal(R.reviewKindName('suspicious_splice'), 'Suspicious splice');
    for (const k of ['bend', 'ghost', 'gainer', 'other']) assert.ok(R.reviewKindName(k).length > 0);
    assert.equal(R.reviewKindName('<img src=x onerror=alert(1)>'), 'Other');
    assert.equal(R.reviewKindName('constructor'), 'Other');
    assert.equal(R.reviewLevelName('likely'), 'Likely');
    assert.equal(R.reviewLevelName('toString'), 'Unknown');
  });

  it('positions read "about X" through the page distance formatter, with a range only for a stretch', () => {
    assert.equal(R.reviewWhere({ x_m: 1000, display: 'approx. 3,281 ft' }), 'about 3,281 ft');
    assert.equal(R.reviewWhere({ x_m: 1000, from_m: 900, to_m: 1100, display: 'approx. 2,953 ft to 3,609 ft' }), 'about 2,953 ft to 3,609 ft');
    assert.equal(R.reviewWhere({ x_m: 1000, from_m: 990, to_m: 1010, display: 'approx. 3,281 ft' }), 'about 3,281 ft', 'a point with a tolerance stays a point');
  });

  it('429 and 503 say the wait in plain words; 504 says nothing was changed', () => {
    assert.match(R.reviewErrorText({ status: 429, retryAfter: 12, message: 'x' }), /about 12 seconds/);
    assert.match(R.reviewErrorText({ status: 503, retryAfter: 1, message: 'x' }), /busy.*about 1 second\./);
    assert.match(R.reviewErrorText({ status: 429, retryAfter: 300, message: 'x' }), /about 5 minutes/);
    assert.match(R.reviewErrorText({ status: 429, message: 'x' }), /Try again in a moment/);
    assert.match(R.reviewErrorText({ status: 504, message: 'x' }), /Nothing was changed/);
    assert.equal(R.reviewErrorText({ status: 502, message: 'The review failed.' }), 'The review failed.');
    assert.equal(R.reviewWait(0), '1 second');
  });
});

describe('AI second opinion: the page text', () => {
  it('has the title, the advisory line and the button text', () => {
    assert.match(html, /<h3 id="review-h"[^>]*>AI second opinion<\/h3>/);
    assert.ok(html.includes('Advisory. Does not change the fault, verdict or next steps above.'));
    assert.match(html, /<button[^>]*id="review-go"[^>]*>Get a second opinion<\/button>/);
    assert.ok(js.includes('Claude is looking at the trace picture. This can take up to a minute.'));
    assert.ok(js.includes('Nothing extra spotted.'));
    assert.ok(js.includes('Show on the trace'));
    assert.ok(html.includes('Picture the AI saw'));
  });

  it('the section sits right under the fault answer, inside the fault tab, with a polite live region and a legend toggle', () => {
    const ai = html.indexOf('id="ai-out"'), rv = html.indexOf('id="review"'), grade = html.indexOf('id="pane-grade"');
    assert.ok(ai > 0 && rv > ai && rv < grade, 'after #ai-out, before the next tab');
    assert.match(html, /id="review-out" aria-live="polite"/);
    assert.match(html, /<input type="checkbox" id="t-ai" checked> AI second opinion/);
    assert.ok(!/class="review"[^>]*style=/.test(html));
  });

  it('is advisory in styling: dashed border, neutral badges, no pass / fail colors or status dots in the review rules', () => {
    const rules = css.slice(css.indexOf('/* AI second opinion'));
    assert.match(rules, /\.review \{[^}]*border: 1px dashed/);
    assert.ok(!/--ok|--bad|--warn|b-ok|b-bad|b-warn/.test(rules), 'no pass / fail colors');
    assert.ok(!/border-radius: 50%|border-radius: 999/.test(rules), 'no round dots');
    const block = reviewBlock();
    assert.ok(!/b-ok|b-bad|b-warn|pfBadge/.test(block), 'badges in the review code are neutral');
    assert.ok(!/state\.finding\s*=|state\.ask\s*=|state\.grade\s*=|renderAsk\(|renderResult\(|runGrade\(/.test(block), 'the review never touches the fault, the grade or the answer');
  });
});

describe('AI second opinion: model text is text', () => {
  it('no innerHTML, outerHTML, insertAdjacentHTML or document.write anywhere in the page script', () => {
    assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|createContextualFragment|DOMParser/.test(js));
  });

  it('every response field reaches the page through h() text, a text node or textContent', () => {
    const block = reviewBlock();
    // the fields the model wrote
    for (const field of ['check_next', 'rationale']) {
      const lines = block.split('\n').filter((l) => l.includes(`o.${field}`));
      assert.ok(lines.length > 0, field);
      for (const l of lines) assert.match(l, /String\(o\.\w+\)\)?|o\.\w+ \?/, `${field} is added as a string child (a text node)`);
    }
    assert.match(block, /h\('p', \{ class: 'rv-text' \}, h\('b', \{ text: 'Check next: ' \}\), String\(o\.check_next\)\)/);
    assert.match(block, /h\('p', \{ class: 'rv-text' \}, h\('b', \{ text: 'Why: ' \}\), String\(o\.rationale\)\)/);
    // no markup is built from strings, no attribute is set from the response, and the picture source is a data: URL made here
    assert.ok(!/setAttribute\(/.test(block));
    assert.ok(!/<[a-z]+[ >]/i.test(block.replace(/\/\/.*$/gm, '').replace(/'[^'\n]*'/g, "''")), 'no HTML in strings outside quotes');
    assert.ok(!/blob:|createObjectURL/.test(block), 'the CSP allows data: images, not blob:');
    assert.match(block, /'data:image\/png;base64,' \+ im\.png_base64/);
    assert.match(block, /\^\[A-Za-z0-9\+\\\/=\]\+\$/, 'the base64 is checked before it is used');
  });

  it('the markers on the chart use code-made labels (AI-n), not model text', () => {
    const draw = js.slice(js.indexOf('// the AI second opinion: a long dash-dot line'), js.indexOf('// what a person said an event is'));
    assert.match(draw, /var atxt = 'AI-' \+ \(i \+ 1\)/);
    assert.ok(!/rationale|check_next|\.kind/.test(draw));
  });
});

describe('AI second opinion: results belong to one trace and one state', () => {
  it('is cleared when a trace opens (switch, upload) and after a label or event edit; a unit switch only redraws', () => {
    assert.match(js, /state\.ask = null;\s*clearReview\(\);/);
    assert.match(js, /function afterEdit\(r\) \{\s*clearReview\(\);/);
    const setUnit = js.slice(js.indexOf('function setUnit('), js.indexOf('function refreshServerText'));
    assert.match(setUnit, /renderReview\(\);/);
    assert.ok(!/runReview\(|clearReview\(/.test(setUnit), 'a unit change makes no new call and keeps the result');
  });

  it('a cancel and a clear abort the request, and a late answer for another trace is dropped', () => {
    assert.match(js, /new AbortController\(\)/);
    assert.match(js, /signal: ctl \? ctl\.signal : undefined/);
    assert.match(js, /signal: opts\.signal/);
    assert.match(js, /if \(id !== state\.traceId \|\| ctl !== state\.reviewCtl\) return;/);
  });
});

describe('AI second opinion: the CSP still holds', () => {
  it('the page script has no inline handlers or closing tags, and the CSP is untouched (data: images yes, blob: no)', async () => {
    assert.ok(!/\son(click|change|load|error)\s*=/.test(html));
    assert.ok(!js.includes('</script') && !css.includes('</style'));
    const app = await buildApp({ config: testConfig(), deps: fakeDeps(), logger: false });
    try {
      const r = await app.inject({ method: 'GET', url: '/' });
      const csp = String(r.headers['content-security-policy']);
      assert.match(csp, /img-src 'self' data:(;|$)/);
      assert.ok(!/blob:/.test(csp));
      assert.match(csp, /connect-src 'self'/);
      assert.ok(r.body.includes('Advisory. Does not change the fault, verdict or next steps above.'), 'the served page carries the advisory line');
    } finally {
      await app.close();
    }
  });
});

describe('distance basis wording on the page', () => {
  const FT = 0.3048;
  const D = (x: number) => `${Math.round(x / FT).toLocaleString('en-US')} ft`;
  let B: { basisPos: (m: number, l: number) => string; traceRowEnds: (e: unknown, l: unknown) => string; launchOffsetM: (t: unknown) => number };
  let W: (o: Obs, l?: number) => string;
  before(() => {
    const m = /\/\/ <basis>([\s\S]*?)\/\/ <\/basis>/.exec(js);
    assert.ok(m, 'basis markers in app.js');
    B = new Function('D', `${m[1]}\nreturn { basisPos, traceRowEnds, launchOffsetM };`)(D) as typeof B;
    const r = /\/\/ <review>([\s\S]*?)\/\/ <\/review>/.exec(js);
    W = (new Function('D', `${r![1]}\nreturn reviewWhere;`)(D)) as typeof W;
  });
  const launch = 493 * FT, o3 = 12268 * FT;

  it('an AI card says past the launch cable first and labels the OTDR reading', () => {
    assert.equal(W({ x_m: o3 }, launch), 'about 11,775 ft past the launch cable (the OTDR reads 12,268 ft)');
    const wide = W({ x_m: o3, from_m: 12000 * FT, to_m: 12500 * FT, display: 'approx. 12,000 ft to 12,500 ft' }, launch);
    assert.equal(wide, 'about 11,507 ft to 12,007 ft past the launch cable (the OTDR reads 12,000 ft to 12,500 ft)');
  });

  it('an AI card with no launch cable keeps one plain number', () => {
    assert.equal(W({ x_m: o3 }, 0), 'about 12,268 ft');
    assert.equal(W({ x_m: o3 }), 'about 12,268 ft');
    assert.doesNotMatch(W({ x_m: o3 }, 0), /launch|OTDR/);
  });

  it('the trace row gives the end past the launch cable, or a plain end with none', () => {
    assert.equal(B.traceRowEnds(o3, o3 - launch), 'ends at 11,775 ft past the launch cable');
    assert.equal(B.traceRowEnds(o3, o3), 'ends at 12,268 ft');
    assert.equal(B.traceRowEnds(o3, null), 'ends at 12,268 ft');
    assert.equal(B.traceRowEnds(null, null), '');
  });

  it('a position in a sentence is labeled with a launch cable and plain without one', () => {
    assert.equal(B.basisPos(o3, launch), '11,775 ft past the launch cable (the OTDR reads 12,268 ft)');
    assert.equal(B.basisPos(o3, 0), '12,268 ft');
    assert.equal(B.launchOffsetM({ launch: { detected: false, xM: 150 } }), 0);
    assert.equal(B.launchOffsetM({ launch: { detected: true, xM: 150 } }), 150);
  });

  it('the columns, axis and cursor note that stay on the OTDR scale say so', () => {
    assert.match(html, /<th scope="col" class="num-h">Distance from the OTDR port<\/th>/);
    assert.match(html, /id="cur-basis"/);
    assert.match(js, /Distance from the OTDR port \('/);
    assert.match(js, /Cursor distances are on the OTDR scale, from the OTDR port/);
  });
});
