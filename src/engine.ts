// Loads the vendored Backscatter physics engine, route model and scenarios (CommonJS, plain JS).
// Refresh with `npm run vendor` after changing ../backscatter/src.
// Works from source (src/engine.ts via tsx) and from the build (dist/src/engine.js): the vendor/
// directory is found by walking up from this file, or set BACKSCATTER_VENDOR_DIR explicitly.
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);

function vendorDir(): string {
  const fromEnv = process.env.BACKSCATTER_VENDOR_DIR;
  if (fromEnv && existsSync(join(fromEnv, 'engine.cjs'))) return fromEnv;
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 5; i++) {
    const cand = join(dir, 'vendor');
    if (existsSync(join(cand, 'engine.cjs'))) return cand;
    dir = dirname(dir);
  }
  throw new Error('Backscatter vendor files not found. Run `npm run vendor` or set BACKSCATTER_VENDOR_DIR.');
}
const V = vendorDir();

/* eslint-disable @typescript-eslint/no-explicit-any */
export const BSEngine: any = require(join(V, 'engine.cjs'));
(globalThis as any).BSEngine = BSEngine;
export const BSRoute: any = require(join(V, 'route.cjs'));
(globalThis as any).BSRoute = BSRoute;
export const BS_SCENARIOS: any[] = require(join(V, 'scenarios.cjs'));
