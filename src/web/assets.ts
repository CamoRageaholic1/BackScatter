/**
 * The page's brand and font files: an explicit allowlist, served from src/web/static. No directory
 * listing, no path joining from the request (the request path is looked up in a fixed table), so a
 * traversal path is simply not in the table and answers 404. Public like GET /, because the page
 * shell needs them before anyone has signed in.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';

interface Asset {
  /** Path under the static folder. */
  file: string;
  type: string;
}

const T = {
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
  png: 'image/png',
  woff2: 'font/woff2',
  txt: 'text/plain; charset=utf-8',
};

/** URL path -> file. Everything the page may load besides the page itself. */
export const ASSETS: Readonly<Record<string, Asset>> = {
  '/brand/favicon.svg': { file: 'brand/favicon.svg', type: T.svg },
  '/brand/favicon.ico': { file: 'brand/favicon.ico', type: T.ico },
  '/brand/favicon-32.png': { file: 'brand/favicon-32.png', type: T.png },
  '/brand/favicon-16.png': { file: 'brand/favicon-16.png', type: T.png },
  '/brand/apple-touch-icon.png': { file: 'brand/apple-touch-icon.png', type: T.png },
  '/brand/backscatter-horizontal-primary.svg': { file: 'brand/backscatter-horizontal-primary.svg', type: T.svg },
  '/fonts/IBMPlexSans-Regular.woff2': { file: 'fonts/IBMPlexSans-Regular.woff2', type: T.woff2 },
  '/fonts/IBMPlexSans-Medium.woff2': { file: 'fonts/IBMPlexSans-Medium.woff2', type: T.woff2 },
  '/fonts/IBMPlexSans-SemiBold.woff2': { file: 'fonts/IBMPlexSans-SemiBold.woff2', type: T.woff2 },
  '/fonts/IBMPlexMono-Regular.woff2': { file: 'fonts/IBMPlexMono-Regular.woff2', type: T.woff2 },
  '/fonts/IBMPlexMono-Medium.woff2': { file: 'fonts/IBMPlexMono-Medium.woff2', type: T.woff2 },
  '/fonts/IBM-Plex-OFL.txt': { file: 'fonts/IBM-Plex-OFL.txt', type: T.txt },
};

/** The routes the auth gate lets through without a credential (GET and HEAD). */
export const PUBLIC_ASSET_ROUTES: string[] = Object.keys(ASSETS).flatMap((p) => [`GET ${p}`, `HEAD ${p}`]);

export function staticDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [join(here, 'static'), resolve(here, '../../../src/web/static'), resolve(process.cwd(), 'src/web/static')];
  for (const c of candidates) if (existsSync(join(c, 'index.html'))) return c;
  throw new Error('web page assets not found (looked in ' + candidates.join(', ') + ')');
}

const hashes = new Map<string, string>();

/**
 * Short content hash (first 10 hex chars of sha256) of an allowlisted asset, computed once per file
 * per process. The page references every asset as `<path>?v=<hash>`, so a changed logo or font gets a
 * new URL and reaches browsers that cached the old one for a year. `dir` exists for tests.
 */
export function assetHash(path: string, dir: string = staticDir()): string {
  const a = Object.prototype.hasOwnProperty.call(ASSETS, path) ? ASSETS[path] : undefined;
  if (!a) throw new Error('not an allowlisted asset: ' + path);
  const file = join(dir, a.file);
  let h = hashes.get(file);
  if (!h) {
    h = createHash('sha256').update(readFileSync(file)).digest('hex').slice(0, 10);
    hashes.set(file, h);
  }
  return h;
}

/**
 * Add `?v=<hash>` to every allowlisted asset URL in an HTML attribute (href / src) or a CSS
 * url("..."). Anything else, including comments and paths not on the list, is left as it is.
 */
export function fingerprintAssetUrls(text: string, dir: string = staticDir()): string {
  const rewrite = (path: string): string | null =>
    Object.prototype.hasOwnProperty.call(ASSETS, path) ? `${path}?v=${assetHash(path, dir)}` : null;
  return text
    .replace(/\b(href|src)="(\/(?:brand|fonts)\/[^"?#]+)"/g, (m, attr: string, p: string) => {
      const u = rewrite(p);
      return u ? `${attr}="${u}"` : m;
    })
    .replace(/url\("(\/(?:brand|fonts)\/[^"?#]+)"\)/g, (m, p: string) => {
      const u = rewrite(p);
      return u ? `url("${u}")` : m;
    });
}

export function registerAssets(app: FastifyInstance): void {
  const dir = staticDir();
  const cache = new Map<string, Buffer>();
  const read = (a: Asset): Buffer => {
    let b = cache.get(a.file);
    if (!b) {
      b = readFileSync(join(dir, a.file));
      cache.set(a.file, b);
    }
    return b;
  };
  app.get('/brand/:name', async (req, reply) => serve(req.url, reply));
  app.get('/fonts/:name', async (req, reply) => serve(req.url, reply));

  function serve(url: string, reply: import('fastify').FastifyReply) {
    const path = url.split('?')[0];
    const a = Object.prototype.hasOwnProperty.call(ASSETS, path) ? ASSETS[path] : undefined;
    if (!a) return reply.callNotFound();
    return reply
      .header('cache-control', 'public, max-age=31536000, immutable')
      .header('x-content-type-options', 'nosniff')
      .type(a.type)
      .send(read(a));
  }
}
