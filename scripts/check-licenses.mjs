// Checks that the license terms travel with what the service ships:
//   node scripts/check-licenses.mjs [--root <dir>] [--notices <file>]      (npm run check:licenses)
// Run it from the repository root, after `npm ci --omit=dev` in CI (it also works on a full install: dev-only packages in
// package-lock.json are skipped, as scripts/third-party-notices.ts skips them). The Dockerfile runs it in the build stage, on
// the pruned tree and the notices that build wrote, so an image that fails it is not built.
//
// It fails (exit 1) when:
//   (a) a runtime package has no license text: no LICENSE or COPYING file in its folder and no real text for it in
//       THIRD-PARTY-NOTICES.txt (a NOTICE file alone is not a license text, and neither is the "The package has no
//       license file" line the notices writer adds);
//   (b) a shipped font (src/web/static/fonts) has no license text covering it: a license file beside it whose name starts
//       the font file's name (IBM-Plex-OFL.txt covers IBMPlexSans-Regular.woff2), or a text file named OFL.txt or LICENSE
//       when every font in the folder is one family, or notices text under a heading that names the family;
//   (c) a runtime package's license, as its package.json says or as its license text reads, is AGPL, SSPL or a GPL variant
//       (LGPL included), or is anything not on the allowlist below. A package off the allowlist is not necessarily bad: a
//       person must decide, then add the license to ALLOWED_LICENSES with the reason.
// Why: permissive licenses (MIT, BSD, Apache, ISC) require their notices to travel with copies; a Docker image and a web
// font served to a browser are copies; the SIL Open Font License asks for its text to go with the font.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

// The licenses of the runtime packages today, read from the runtime install (146 MIT, 10 ISC, 6 BSD-3-Clause, 4 Apache-2.0,
// and one each of BSD-2-Clause, 0BSD and Unlicense). Everything here is permissive. Add one only after a person has read it.
const ALLOWED_LICENSES = {
  MIT: 'permissive, notice must travel',
  ISC: 'permissive, notice must travel',
  'BSD-2-Clause': 'permissive, notice must travel',
  'BSD-3-Clause': 'permissive, notice must travel',
  'Apache-2.0': 'permissive, license and any NOTICE must travel',
  '0BSD': 'permissive, no condition',
  Unlicense: 'public domain dedication (fast-sha256)',
};

const argv = process.argv.slice(2);
const opt = (name, dflt) => {
  const at = argv.indexOf(name);
  return at >= 0 && argv[at + 1] ? argv[at + 1] : dflt;
};
const root = resolve(opt('--root', process.cwd()));
const noticesPath = resolve(opt('--notices', join(root, 'THIRD-PARTY-NOTICES.txt')));
const fontsDir = join(root, 'src/web/static/fonts');

// A license text file: LICENSE, LICENSE.md, LICENSE.MIT, LICENSE-MIT, COPYING (not code files). NOTICE is kept apart: it is
// part of what must travel (Apache-2.0) but is not itself a license text.
const LICENSE_FILE = /^(licen[cs]e|copying)([-.][a-z0-9.-]+)?$/i;
const CODE_FILE = /\.(c?js|mjs|ts|json|map)$/i;
const FONT_FILE = /\.(woff2?|ttf|otf|eot)$/i;
const COPYLEFT = /(^|[^A-Za-z])(A|L)?GPL|SSPL|AFFERO|SERVER SIDE PUBLIC/i;
const COPYLEFT_TEXT = /GNU (AFFERO |LESSER |LIBRARY )?GENERAL PUBLIC LICENSE|SERVER SIDE PUBLIC LICENSE/i;
const MIN_TEXT = 100; // a license text is longer than this many characters
const RULE = '='.repeat(78);

const problems = [];
const warnings = [];

if (!existsSync(join(root, 'package-lock.json'))) {
  console.error(`no package-lock.json in ${root}: run this from the repository root`);
  process.exit(2);
}
if (!existsSync(noticesPath)) {
  console.error(`${noticesPath} is missing: run npm run notices`);
  process.exit(2);
}
const shown = (p) => p.replace(root + '/', '');

// The notices file, as sections: heading ("name@version" or a font line) -> the text after the dashed line.
const sections = new Map();
for (const chunk of readFileSync(noticesPath, 'utf8').split(RULE + '\n').slice(1)) {
  const lines = chunk.split('\n');
  sections.set(lines[0].trim(), lines.slice(3).join('\n').trim());
}
const NO_FILE = /^The package has no license file\./;
const noticeBody = (nameVersion) => {
  const body = sections.get(nameVersion);
  return body !== undefined && !NO_FILE.test(body) && body.length >= MIN_TEXT ? body : null;
};

/** The license field of a package.json as one string, or '' when it states none. */
function licenseField(meta) {
  const l = meta.license;
  if (typeof l === 'string') return l;
  if (l && typeof l.type === 'string') return l.type;
  if (Array.isArray(meta.licenses)) return meta.licenses.map((x) => (typeof x === 'string' ? x : String(x?.type ?? ''))).join(' OR ');
  return '';
}

/** The heading of a license text: copyleft texts name themselves in their first lines. */
const head = (text) => text.trim().slice(0, 600);

/** Name a permissive license from its text, for a package whose field is empty or not an SPDX id. Null when it cannot. */
function identify(text) {
  const t = head(text);
  if (/^\s*(the )?mit license/i.test(t) || /Permission is hereby granted, free of charge/i.test(text)) return 'MIT';
  if (/Apache License\s+Version 2\.0/i.test(t)) return 'Apache-2.0';
  if (/\bISC License\b/i.test(t) || /^[\s\S]{0,300}Permission to use, copy, modify, and\/or distribute this software/i.test(t)) return 'ISC';
  if (/Redistribution and use in source and binary forms/i.test(text)) return /Neither the name/i.test(text) ? 'BSD-3-Clause' : 'BSD-2-Clause';
  if (/This is free and unencumbered software released into the public domain/i.test(text)) return 'Unlicense';
  return null;
}

/**
 * Judge a license expression against the allowlist. "A OR B" passes when one side is all allowed; "A AND B" needs both.
 * Returns '' when it passes, otherwise the reason.
 */
function judge(expr) {
  const alts = expr.replace(/[()]/g, ' ').split(/\s+OR\s+/i).map((a) => a.trim()).filter(Boolean);
  if (!alts.length) return 'states no license';
  const reasons = [];
  for (const alt of alts) {
    const terms = alt.split(/\s+AND\s+/i).map((t) => t.replace(/\s+WITH\s+.*/i, '').trim());
    const bad = terms.filter((t) => !(t in ALLOWED_LICENSES));
    if (!bad.length) return '';
    reasons.push(bad.some((t) => COPYLEFT.test(t)) ? 'copyleft' : `not on the allowlist (${bad.join(', ')})`);
  }
  return reasons.every((r) => r === 'copyleft') ? 'copyleft' : reasons.join('; ');
}

// Runtime packages: the lock's entries that are not dev-only and are installed here.
const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
let checked = 0;
let skippedMissing = 0;
for (const [path, entry] of Object.entries(lock.packages ?? {})) {
  if (!path || entry.dev || entry.devOptional) continue;
  const dir = join(root, path);
  const pj = join(dir, 'package.json');
  if (!existsSync(pj)) {
    skippedMissing++; // an optional package not installed on this platform
    continue;
  }
  const meta = JSON.parse(readFileSync(pj, 'utf8'));
  const name = path.replace(/^.*node_modules\//, '');
  const nv = `${name}@${String(meta.version ?? entry.version ?? '')}`;
  checked++;
  const files = readdirSync(dir).filter((f) => LICENSE_FILE.test(f) && !CODE_FILE.test(f) && statSync(join(dir, f)).isFile());
  const texts = files.map((f) => readFileSync(join(dir, f), 'utf8').trim());
  const noticed = noticeBody(nv);
  const field = licenseField(meta).trim();

  // (a) license text available: a real license file, or text in the notices. A NOTICE file alone does not count.
  if (!texts.some((t) => t.length >= MIN_TEXT) && !noticed) {
    problems.push(`(a) ${nv} (${field || 'no license field'}): no license text (LICENSE or COPYING) in its folder and none in ${shown(noticesPath)}`);
  }

  // (c) Whatever the field says, read the text. Copyleft heading in any license file or the notices text: fail.
  const readable = [...texts, ...(noticed ? [noticed] : [])];
  const textCopyleft = readable.some((t) => COPYLEFT_TEXT.test(head(t)));
  if (textCopyleft) problems.push(`(c) ${nv}: its license text reads as AGPL, SSPL or a GPL variant (package.json says "${field || 'nothing'}")`);

  // (c) The field, against the allowlist. A field that is not an SPDX expression ("SEE LICENSE IN COPYING", empty) is read from the text.
  const spdx = /^[A-Za-z0-9.+\-() ]+$/.test(field) && !/^SEE LICENSE/i.test(field) && field !== 'UNLICENSED';
  let effective = field;
  if (!spdx) {
    const named = readable.map(identify).find(Boolean);
    if (!named) {
      if (!textCopyleft) problems.push(`(c) ${nv}: license field is "${field || 'empty'}" and the text is not one of the allowlisted licenses: a person must decide`);
      continue;
    }
    warnings.push(`${nv}: package.json field is "${field || 'empty'}"; read as ${named} from its license text`);
    effective = named;
  }
  const why = judge(effective);
  if (why === 'copyleft') {
    if (!textCopyleft) problems.push(`(c) ${nv}: license ${effective} is AGPL, SSPL or a GPL variant`);
  } else if (why) {
    problems.push(`(c) ${nv}: license ${effective} is ${why}: a person must decide, then add it to ALLOWED_LICENSES with the reason`);
  }
}

// (b) fonts, by family. Each font file needs a license text that covers it.
const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const dirFiles = existsSync(fontsDir) ? readdirSync(fontsDir).filter((f) => statSync(join(fontsDir, f)).isFile()) : [];
const fontFiles = dirFiles.filter((f) => FONT_FILE.test(f));
const familyOf = (f) => norm(f.replace(FONT_FILE, '').split('-')[0]);
const families = new Set(fontFiles.map(familyOf));
// Each license text file beside the fonts, with the prefix of font names it covers (IBM-Plex-OFL.txt covers "ibmplex...").
const covers = [];
for (const f of dirFiles) {
  if (FONT_FILE.test(f) || !/\.(txt|md)$/i.test(f)) continue;
  const text = readFileSync(join(fontsDir, f), 'utf8').trim();
  if (text.length < MIN_TEXT || !/licen[cs]e/i.test(text)) continue;
  const prefix = norm(f.replace(/\.(txt|md)$/i, '').replace(/(^|[-_. ])(ofl|licen[cs]e|copying)\b.*$/i, ''));
  covers.push({ file: f, prefix });
}
const fontSections = [...sections.entries()].filter(([h, b]) => !/@\d/.test(h) && b.length >= MIN_TEXT).map(([h]) => norm(h));
for (const f of fontFiles) {
  const fn = norm(f.replace(FONT_FILE, ''));
  const beside = covers.some((c) => (c.prefix ? fn.startsWith(c.prefix) : families.size === 1));
  const inNotices = familyOf(f).length >= 3 && fontSections.some((h) => h.includes(familyOf(f)));
  if (!beside && !inNotices) problems.push(`(b) font ${f}: no license text covers it. Put one beside it whose name starts with the font's name (for example ${f.split('-')[0]}-OFL.txt), or give the family a section in ${shown(noticesPath)}`);
}

console.log(`runtime packages checked: ${checked}${skippedMissing ? ` (${skippedMissing} optional, not installed here)` : ''}; fonts checked: ${fontFiles.length}`);
if (checked === 0) {
  console.error('no runtime packages found: run npm ci first (or npm ci --omit=dev)');
  process.exit(1);
}
for (const w of warnings) console.warn(`warning: ${w}`);
if (problems.length) {
  console.error(`license check FAILED (${problems.length}):`);
  for (const p of problems) console.error(`  ${p}`);
  process.exit(1);
}
console.log('license check passed: every runtime package and shipped font has its license text, and every license is on the allowlist');
