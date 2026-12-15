// Checks that an SBOM lists exactly the packages in an installed node_modules:
//   node scripts/check-sbom.mjs <sbom.cdx.json> <node_modules dir>
// Every name@version under the directory (nested copies included) must be a component of the SBOM, and the SBOM must have
// no component the directory lacks. Exit 1 with the differences otherwise. Used by CI, on the runtime-only install and on the
// image's /app/node_modules.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const [sbomPath, modulesDir] = process.argv.slice(2);
if (!sbomPath || !modulesDir) {
  console.error('usage: node scripts/check-sbom.mjs <sbom.cdx.json> <node_modules dir>');
  process.exit(2);
}

/** Every name@version of the packages installed under a node_modules directory, nested node_modules included. */
function installed(dir, out = new Set()) {
  for (const entry of readdirSync(dir)) {
    if (entry.startsWith('.')) continue;
    const path = join(dir, entry);
    if (!statSync(path).isDirectory()) continue;
    if (entry.startsWith('@')) {
      for (const inner of readdirSync(path)) one(join(path, inner), out);
    } else {
      one(path, out);
    }
  }
  return out;
}
function one(path, out) {
  const pj = join(path, 'package.json');
  if (existsSync(pj)) {
    const p = JSON.parse(readFileSync(pj, 'utf8'));
    if (p.name && p.version) out.add(`${p.name}@${p.version}`);
  }
  const nested = join(path, 'node_modules');
  if (existsSync(nested)) installed(nested, out);
}

const sbom = JSON.parse(readFileSync(sbomPath, 'utf8'));
if (sbom.bomFormat !== 'CycloneDX' || !Array.isArray(sbom.components)) {
  console.error(`${sbomPath} is not a CycloneDX document with components`);
  process.exit(1);
}
const listed = new Set(
  sbom.components.map((c) => decodeURIComponent(String(c.purl ?? '').replace(/^pkg:npm\//, '')).split('?')[0]),
);
const have = installed(modulesDir);
const missing = [...have].filter((x) => !listed.has(x)).sort();
const extra = [...listed].filter((x) => !have.has(x)).sort();
console.log(`SBOM components: ${listed.size}; packages in ${modulesDir}: ${have.size}`);
if (have.size === 0) {
  console.error('no packages found: wrong directory?');
  process.exit(1);
}
if (missing.length || extra.length) {
  if (missing.length) console.error(`installed but not in the SBOM (${missing.length}): ${missing.join(', ')}`);
  if (extra.length) console.error(`in the SBOM but not installed (${extra.length}): ${extra.join(', ')}`);
  process.exit(1);
}
console.log('SBOM matches the installed packages exactly');
