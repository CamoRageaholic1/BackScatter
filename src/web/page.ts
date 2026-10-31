/**
 * The web page: one self-contained HTML document (CSS and JS inlined, no external requests except
 * the same-origin API). The CSP allows exactly the inlined script and style by sha256 hash.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fingerprintAssetUrls } from './assets.js';

export interface Page {
  html: string;
  csp: string;
  favicon: string;
}

const FAVICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="#071116"/>' +
  '<path d="M3 8 L7 8 L8 5 L9 11 L20 17 L21 14 L22 20 L24 21 L25 27 L29 27" fill="none" stroke="#FF7536" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round"/></svg>';

function staticDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [join(here, 'static'), resolve(here, '../../../src/web/static'), resolve(process.cwd(), 'src/web/static')];
  for (const c of candidates) if (existsSync(join(c, 'index.html'))) return c;
  throw new Error('web page assets not found (looked in ' + candidates.join(', ') + ')');
}

const sha = (s: string) => "'sha256-" + createHash('sha256').update(s, 'utf8').digest('base64') + "'";

let cached: Page | null = null;

export function loadPage(): Page {
  if (cached) return cached;
  const dir = staticDir();
  // asset URLs get ?v=<content hash> before the CSS is inlined and hashed, so the CSP hash covers the final text
  const tpl = fingerprintAssetUrls(readFileSync(join(dir, 'index.html'), 'utf8'), dir);
  const css = fingerprintAssetUrls(readFileSync(join(dir, 'app.css'), 'utf8'), dir);
  const js = readFileSync(join(dir, 'app.js'), 'utf8');
  if (js.includes('</script') || css.includes('</style')) throw new Error('inline asset contains a closing tag');
  const html = tpl.replace('/*__CSS__*/', () => css).replace('/*__JS__*/', () => js);
  const csp = [
    "default-src 'none'",
    `script-src ${sha(js)}`,
    `style-src ${sha(css)}`,
    "img-src 'self' data:",
    "connect-src 'self'",
    "font-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
  cached = { html, csp, favicon: FAVICON };
  return cached;
}
