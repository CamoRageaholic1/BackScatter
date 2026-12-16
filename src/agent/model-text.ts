/**
 * Cleaning model text before a person reads it: the AI second opinion's fields (src/agent/review.ts) and the model's note
 * beside an accepted answer (modelNote, src/agent/loop.ts). The code gives every distance, loss and verdict; the model's
 * words may describe and suggest, never measure or rule (non-negotiables 1 and 8).
 */
import type { StoredTrace } from '../store.js';
import { cleanText } from '../tools/sanitize.js';

/** (the lookbehind keeps a long run of digits and commas from being retried at every digit: linear time) */
const NUM = String.raw`(?<![\d,])[-+~]?\d[\d,]*(?:\.\d+)?`;
/** distance units (also pixels, a proxy for a distance), as symbols and as words */
const UNIT = String.raw`(?:kilomet(?:er|re)s?|met(?:er|re)s?|km|feet|foot|ft|miles?|mi|yards?|yd|pixels?|px|m)`;
/** a number with a distance unit, the unit possibly in brackets or after a hyphen: "4500 (feet)", "4500-ft" */
const DISTANCE_RE = new RegExp(String.raw`${NUM}[\s(\[-]{0,4}${UNIT}(?![\w])[)\]]?`, 'gi');
/** a number with a loss or level unit */
const VALUE_RE = new RegExp(String.raw`${NUM}\s*(?:dB\s*/\s*km|dBm|dB)(?![\w])`, 'gi');
/** verdict wording */
const VERDICT_RE = /\b(?:pass(?:es|ed|ing)?|fail(?:s|ed|ing|ures?)?|verdicts?|(?:with)?in spec(?:ification)?|out of spec(?:ification)?)\b/gi;

const ONES = 'zero|one|two|three|four|five|six|seven|eight|nine';
const TENS_UP = 'ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million';
const NUM_WORD = String.raw`(?:${ONES}|${TENS_UP})\b`;
/** a number written in words ("four thousand five hundred", "twenty-five"), then a distance unit when one follows */
const NUMBER_WORDS_RE = new RegExp(String.raw`\b(${NUM_WORD}(?:[\s,-]{1,3}(?:and[\s,-]{1,3})?${NUM_WORD})*)(?:[\s(\[-]{1,4}(?:of\s+)?(${UNIT})(?![\w])[)\]]?)?`, 'gi');
const ONES_RE = new RegExp(String.raw`^(?:${ONES})$`, 'i');
/** how many single-digit words a run of number words has ("four five zero zero" is 4) */
const digitWords = (run: string) => run.split(/[\s,-]+/).filter((w) => ONES_RE.test(w)).length;
const TENS_UP_RE = new RegExp(String.raw`\b(?:${TENS_UP})\b`, 'i');
/** a distance unit written out after a quantity word, with no number: "about a kilometer", "a few meters", "a few dB" ("foot traffic" has none, so it stays) */
const QTY = String.raw`(?:(?:a|an|one|few|couple of|several|some|many|about|around|roughly|approximately|nearly|almost|over|under|just|only|per|each|every)\s+){1,3}`;
const BARE_UNIT_RE = new RegExp(String.raw`${QTY}\b(?:kilomet(?:er|re)s?|met(?:er|re)s?|feet|foot|miles?|yards?|decibels?|dB)\b`, 'gi');
/**
 * Digits that may stay, as the first capture group: an event id (sor-3, eng-12, man-1), a wavelength
 * (1550 nm), "event 3" / "image 2" / "panel 1", and a small count of things ("2 reflections"). Every other
 * digit run is replaced, whatever letters follow it ("4500nm").
 */
const LEFTOVER_NUM_RE = /(\b(?:sor|eng|man)-\d{1,3}\b|\b(?:850|1300|1310|1383|1490|1550|1625|1650) ?nm\b|\b(?:event|image|panel) \d{1,2}\b|\b\d{1,2} (?:reflections?|events?|markers?|steps?)\b)|\d[\d,]*(?:\.\d+)?\w*/gi;
/**
 * What the model may not conclude about the fiber or the job: the job (ticket, crew, truck, dispatch, sign-off),
 * an assessment said as a predicate ("is fine", "looks healthy", "fiber OK"), a spec said met, and "no problems"
 * or "nothing wrong". A clause that says one is dropped whole, because deleting only the word would leave
 * "close the ticket" behind. Narrow on purpose: "a fine ripple", "no fault marker" and "open the case" stay.
 * Text in other languages passes (no word list closes that): the code's own measurements are what to trust.
 */
const DISPOSITION_RE = new RegExp(
  [
    String.raw`\b(?:tickets?|work\s*orders?|incidents?|crews?|trucks?|dispatch\w*|sign[\s-]?off|jobs?)\b`,
    String.raw`\b(?:is|are|looks?|seems?|appears?|tests?)\s+(?:(?:all|quite|very|perfectly|basically|still)\s+){0,2}(?:ok|okay|fine|good|great|perfect|healthy|acceptable|alright|normal|intact|serviceable|sound|safe)\b(?!\s+(?:deal|place|way|sign))`,
    String.raw`\b(?:fib(?:er|re)|link|span|cable)\s+ok(?:ay)?\b`,
    String.raw`\b(?:criteria|requirements?|specs?|limits?)\s+(?:are\s+|is\s+)?(?:met|satisfied)\b`,
    String.raw`\b(?:no|zero|without)\s+(?:(?:further|other|more|obvious|visible|apparent|real|major|serious)\s+)?(?:problems?|issues?|faults?|defects?|damage|concerns?|worries)\b(?!\s+(?:marker|line|flag|label))`,
    String.raw`\bnothing\s+(?:is\s+|seems\s+|looks\s+)?(?:wrong|unusual|amiss|to\s+(?:worry|see|fix|do|report|check))\b`,
    String.raw`\b(?:meets?|exceeds?|satisf(?:y|ies))\s+(?:the\s+|its\s+)?(?:specs?|requirements?|limits?|standards?|criteria)\b`,
    String.raw`\bwithin\s+(?:the\s+|its\s+)?(?:limits?|tolerances?|budget|margins?)\b`,
    String.raw`\bready\s+for\s+(?:service|traffic|turn[\s-]?up)\b`,
    String.raw`\ball\s+(?:good|clear|set)\b`,
  ].join('|'),
  'i',
);

/** Drop every clause (split at , ; : . ! ?) that says a verdict or a disposition. */
export function dropDispositionClauses(input: string): string {
  const s = input.replace(/\bo\.\s?k\b\.?/gi, 'ok'); // "O.K." or "o. k." would be split into clauses at its dots
  const parts = s.split(/([,;:.!?]+\s*)/);
  let out = '';
  for (let i = 0; i < parts.length; i += 2) {
    if (DISPOSITION_RE.test(parts[i])) continue;
    out += parts[i] + (parts[i + 1] ?? '');
  }
  return out;
}

/** Remove each run of whitespace that sits right before one of , . ; : ! ? (a scan, so a long run of spaces is linear). */
export function dropSpaceBeforePunct(s: string): string {
  let out = '';
  let i = 0;
  while (i < s.length) {
    if (!/\s/.test(s[i])) {
      out += s[i++];
      continue;
    }
    let j = i;
    while (j < s.length && /\s/.test(s[j])) j++;
    if (j >= s.length || !',.;:!?'.includes(s[j])) out += s.slice(i, j);
    i = j;
  }
  return out;
}

/**
 * Clean model text for the page: no control characters or em dashes, no distances, losses or numbers (digits or
 * words, with or without a unit), no verdict or disposition. Anything it cannot place is removed, not kept:
 * when nothing readable is left the fallback text stands in. What stays is plain description and next steps,
 * event ids (sor-3) and wavelengths (1550 nm).
 * Limit, in plain words: this is a list of English words and digit patterns. A distance or a verdict in another
 * language ("cuatro mil quinientos pies") passes, and no word list closes that. The text is advisory and the
 * code's own measurements are what a person should act on (non-negotiable 8).
 */
export function cleanReviewText(v: unknown, max: number, fallback: string): string {
  let s = dropDispositionClauses(cleanText(v, max * 2));
  s = s
    .replace(DISTANCE_RE, '[distance removed]')
    .replace(VALUE_RE, '[value removed]')
    .replace(NUMBER_WORDS_RE, (m, run: string, unit?: string) => (unit ? '[distance removed]' : TENS_UP_RE.test(run) || digitWords(run) >= 3 ? '[number removed]' : m))
    .replace(BARE_UNIT_RE, '[distance removed]')
    .replace(LEFTOVER_NUM_RE, (m, keep?: string) => (keep ? m : '[number removed]'))
    .replace(VERDICT_RE, '');
  s = dropSpaceBeforePunct(s)
    .replace(/([,;:])\1+/g, '$1')
    .replace(/\s+/g, ' ')
    .replace(/^[\s,.;:!?-]+/, '')
    .replace(/[\s,;:-]+$/, '')
    .trim();
  s = cleanText(s, max);
  // Only placeholders left is no content.
  const content = s.replace(/\[(?:distance|value|number) removed\]/g, '');
  return content.replace(/[A-Za-z]/g, '').length === content.length || content.trim().length < 3 ? fallback : s;
}

// ── text copied from the file (moved from review.ts so the agent's note uses it too, 2026-12-15) ──

const words = (t: string) => cleanText(t, 2000).toLowerCase().match(/[a-z0-9]+/g) ?? [];
const grams = (w: string[], n = 5) => {
  const out = new Set<string>();
  for (let i = 0; i + n <= w.length; i++) out.add(w.slice(i, i + n).join(' '));
  return out;
};

/**
 * Does the model's text copy text from the file? Five words in a row from an untrusted field count. That
 * text is replaced by a fixed sentence: the model describes the pictures, it does not relay the file.
 */
export function quotesFileText(text: string, fileGrams: Set<string>): boolean {
  if (!fileGrams.size) return false;
  for (const g of grams(words(text))) if (fileGrams.has(g)) return true;
  return false;
}

export function fileTextGrams(fields: unknown[]): Set<string> {
  const out = new Set<string>();
  for (const f of fields) for (const g of grams(words(String(f ?? '')))) out.add(g);
  return out;
}

/**
 * The grams of a stored trace's untrusted text: the file name and the .sor's own text fields (cable and fiber ids, locations,
 * operator, comment, the supplier fields, event comments): every file text analyze_trace shows the model (compact.ts) and more.
 * Text the model writes that copies five words in a row from them is not shown.
 */
export function storedFileGrams(stored: Pick<StoredTrace, 'fileName' | 'trace' | 'sor'>): Set<string> {
  const m = stored.trace.meta;
  return fileTextGrams([stored.fileName, m.cableId, m.fiberId, m.locationA, m.locationB, m.operator, m.comment, m.supplier, m.mainframe, m.softwareRev, ...(stored.sor.events ?? []).map((e) => e.comment)]);
}
