/**
 * Read a .sor file for the MCP analyze_trace tool (stdio transport only), confined to MCP_FILE_ROOT.
 * Containment is checked twice: on the normalized requested path (before touching the filesystem)
 * and again after symlinks are resolved. The final component is opened with O_NOFOLLOW. Every path
 * problem (outside the root, missing, a symlink out, a directory, not .sor) returns the same error,
 * so the tool cannot be used to probe what exists on the server.
 */
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import { ServiceError } from './service.js';

const unavailable = () => new ServiceError(404, 'file_unavailable', 'No readable .sor file at that path inside the MCP file root.');

function inside(root: string, p: string): boolean {
  const rel = relative(root, p);
  return !!rel && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

export async function readSorConfined(root: string | null, requested: string, maxBytes: number): Promise<{ bytes: Uint8Array; name: string }> {
  if (!root) throw new ServiceError(403, 'file_path_disabled', 'file_path is not available here. Send sor_base64 or a trace_id instead.');
  if (typeof requested !== 'string' || !requested || requested.length > 1024 || requested.includes('\0')) throw unavailable();
  const rootAbs = resolve(root);
  const candidate = isAbsolute(requested) ? resolve(requested) : resolve(rootAbs, requested);
  if (!inside(rootAbs, candidate) || !/\.sor$/i.test(candidate)) throw unavailable();
  let rootReal: string;
  let real: string;
  try {
    rootReal = await realpath(rootAbs);
    real = await realpath(candidate);
  } catch {
    throw unavailable();
  }
  if (!inside(rootReal, real) || !/\.sor$/i.test(real)) throw unavailable();
  let fh;
  try {
    fh = await open(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch {
    throw unavailable();
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw unavailable();
    if (st.size > maxBytes) throw new ServiceError(413, 'payload_too_large', `The file is over the ${Math.max(1, Math.round(maxBytes / 1048576))} MB limit.`);
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const { bytesRead } = await fh.read(buf, off, st.size - off, off);
      if (bytesRead === 0) break;
      off += bytesRead;
    }
    return { bytes: new Uint8Array(buf.buffer, buf.byteOffset, off), name: basename(real) };
  } finally {
    await fh.close();
  }
}
