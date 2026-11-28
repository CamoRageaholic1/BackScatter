// Checks that the license terms travel with what the service ships:
//   node scripts/check-licenses.mjs [--root <dir>] [--notices <file>]      (npm run check:licenses)
// Run it from the repository root, after `npm ci --omit=dev` in CI (it also works on a full install: dev-only packages in
// package-lock.json are skipped, as scripts/third-party-notices.ts skips them).
//
// It fails (exit 1) when:
//   (a) a runtime package has no license text: no license file in its folder and no real text for it in
//       THIRD-PARTY-NOTICES.txt (the "The package has no license file" line the notices writer adds does not count);
//   (b) a shipped font (src/web/static/fonts) has no license text beside it and none in the notices naming its family;
//   (c) a runtime package's license is AGPL, SSPL or a GPL variant (LGPL included: a person decides). An SPDX "OR"
//       expression passes when one alternative is not of that kind.
// Why: permissive licenses (MIT, BSD, Apache, ISC) require their notices to travel with copies; a Docker image and a web
// font served to a browser are copies; the SIL Open Font License asks for its text to go with the font.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const argv = process.argv.slice(2);
const opt = (name, dflt) => {
  const at = argv.indexOf(name);
  return at >= 0 && argv[at + 1] ? argv[at + 1] : dflt;
};
const root = resolve(opt('--root', process.cwd()));
const noticesPath = resolve(opt('--notices', join(root, 'THIRD-PARTY-NOTICES.txt')));
const fontsDir = join(root, 'src/web/static/fonts');

// The same rule as scripts/third-party-notices.ts: LICENSE, LICENSE.md, LICENSE.MIT, COPYING, NOTICE, not code files.
const LICENSE_FILE = /^(licen[cs]e|copying|notice)([-.][a-z0-9.-]+)?$/i;
const CODE_FILE = /\.(c?js|mjs|ts|json|map)$/i;
const FONT_FILE = /\.(woff2?|ttf|otf|eot)$/i;
const FONT_LICENSE_FILE = /(ofl|licen[cs]e|copying)/i;
const COPYLEFT = /(^|[^A-Za-z])(A|L)?GPL|SSPL|AFFERO|SERVER SIDE PUBLIC/i;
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

// The notices file, as sections: heading ("name@version" or a font line) -> the text after the dashed line.
const sections = new Map();
for (const chunk of readFileSync(noticesPath, 'utf8').split(RULE + '\n').slice(1)) {
  const lines = chunk.split('\n');
  const heading = lines[0].trim();
  const body = lines.slice(3).join('\n').trim();
  sections.set(heading, body);
}
const NO_FILE = /^The package has no license file\./;
const noticeTextFor = (nameVersion) => {
  const body = sections.get(nameVersion);
  return body !== undefined && !NO_FILE.test(body) && body.length >= MIN_TEXT;
};

/** The license field of a package.json as one SPDX-like string, or '' when it states none. */
function licenseField(meta) {
  const l = meta.license;
  if (typeof l === 'string') return l;
  if (l && typeof l.type === 'string') return l.type;
  if (Array.isArray(meta.licenses)) return meta.licenses.map((x) => (typeof x === 'string' ? x : String(x?.type ?? ''))).join(' OR ');
  return '';
}

/** True when every alternative of an "A OR B" expression has a copyleft term. */
function copyleftOnly(expr) {
  const alts = expr.replace(/[()]/g, ' ').split(/\s+OR\s+/i).map((a) => a.trim()).filter(Boolean);
  return alts.length > 0 && alts.every((a) => a.split(/\s+AND\s+/i).some((t) => COPYLEFT.test(t)));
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
  const fileText = files.map((f) => readFileSync(join(dir, f), 'utf8')).join('\n');
  const lic = licenseField(meta);

  // (a) license text available
  const hasFile = files.some((f) => readFileSync(join(dir, f), 'utf8').trim().length >= MIN_TEXT);
  if (!hasFile && !noticeTextFor(nv)) problems.push(`(a) ${nv} (${lic || 'no license field'}): no license text in its folder or in ${noticesPath.replace(root + '/', '')}`);

  // (c) copyleft
  if (lic && copyleftOnly(lic)) problems.push(`(c) ${nv}: license ${lic} is AGPL, SSPL or a GPL variant`);
  else if (!lic) {
    if (/GNU AFFERO|GNU (LESSER )?GENERAL PUBLIC LICENSE|SERVER SIDE PUBLIC LICENSE/i.test(fileText.slice(0, 600))) problems.push(`(c) ${nv}: no license field, and its license file reads as AGPL, SSPL or a GPL variant`);
    else warnings.push(`${nv}: package.json states no license`);
  }
}

// (b) fonts
const fontFiles = existsSync(fontsDir) ? readdirSync(fontsDir).filter((f) => FONT_FILE.test(f)) : [];
const besides = existsSync(fontsDir) ? readdirSync(fontsDir).filter((f) => FONT_LICENSE_FILE.test(f) && !FONT_FILE.test(f)) : [];
const besideText = besides.map((f) => readFileSync(join(fontsDir, f), 'utf8')).some((t) => t.trim().length >= MIN_TEXT);
const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const fontSections = [...sections.entries()].filter(([h, b]) => !/@\d/.test(h) && b.length >= MIN_TEXT).map(([h]) => norm(h));
for (const f of fontFiles) {
  const family = norm(f.replace(FONT_FILE, '').split('-')[0]);
  const inNotices = family.length >= 3 && fontSections.some((h) => h.includes(family));
  if (!besideText && !inNotices) problems.push(`(b) font ${f}: no license text beside it in src/web/static/fonts and none in the notices naming "${family}"`);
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
console.log('license check passed: every runtime package and shipped font has its license text, and none is AGPL, SSPL or a GPL variant');
