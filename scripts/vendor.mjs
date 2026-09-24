// Copy the Backscatter physics engine, route model and scenarios into vendor/ (single source of truth: ../backscatter/src).
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));
const src = resolve(process.env.BACKSCATTER_SRC || join(here, '..', '..', 'backscatter', 'src'));
const out = join(here, '..', 'vendor');
mkdirSync(out, { recursive: true });
for (const f of ['engine.js', 'route.js', 'scenarios.js']) {
  const p = join(src, f);
  if (!existsSync(p)) { console.error('missing', p); process.exit(1); }
  copyFileSync(p, join(out, f.replace('.js', '.cjs')));
  console.log('vendored', f);
}
