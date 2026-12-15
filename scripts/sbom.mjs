// Writes a CycloneDX SBOM of the runtime npm packages to standard output (`npm run sbom > sbom.cdx.json`).
//
// Why not `npm sbom --omit=dev` on this tree: its selector drops runtime packages that dev tools also depend on
// (semver, debug, cross-spawn and others), so it under-reports. It is right on a tree that has no dev packages at all.
// So this installs the runtime packages only, in a scratch directory, from the same lockfile, and runs `npm sbom` there.
// The Dockerfile does the same thing in place after `npm prune --omit=dev`.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(fileURLToPath(import.meta.url), '..', '..');
const scratch = mkdtempSync(join(tmpdir(), 'bsx-sbom-'));
const dir = join(scratch, 'backscatter-api'); // the SBOM's root component is named after this directory
mkdirSync(dir);
try {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  delete pkg.devDependencies;
  writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
  copyFileSync(join(root, 'package-lock.json'), join(dir, 'package-lock.json'));
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const quiet = { cwd: dir, stdio: ['ignore', 'ignore', 'inherit'] };
  execFileSync(npm, ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], quiet);
  const out = execFileSync(npm, ['sbom', '--sbom-format=cyclonedx', '--sbom-type=application'], { cwd: dir, stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 64 * 1024 * 1024 });
  process.stdout.write(out);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
