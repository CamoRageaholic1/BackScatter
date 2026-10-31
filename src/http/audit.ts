/**
 * Append-only audit log: one JSON line per upload, ask, delete, MCP find / compare / cable tool call,
 * label change, hand-added event, and export.
 * Records who (key id, never the key; the signed-in account's email behind a sign-in gate), what (trace sha256, the reported event and its display distance, deterministic or model)
 * and when. Never file text, notes, comments or file names. With AUDIT_LOG the lines are appended to
 * that file (opened O_APPEND, 0600); without it they go to the service log as `audit` records.
 */
import { closeSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import type { AuditEvent } from '../tools/types.js';

export interface AuditSink {
  write(e: AuditEvent): void;
  close(): void;
}

const ALLOWED = ['action', 'key_id', 'user', 'request_id', 'trace_id', 'trace_sha', 'display_m', 'source', 'fallback', 'deterministic_only', 'tool', 'ok', 'event_id', 'role', 'format'] as const;

const TOKEN = /^[a-z_]{1,32}$/;

function clean(e: AuditEvent): Record<string, unknown> {
  const out: Record<string, unknown> = { ts: new Date().toISOString() };
  for (const k of ALLOWED) if (e[k] !== undefined) out[k] = e[k];
  // Review fields: kept only when they have the expected plain shape (no model or file text can ride along).
  if (typeof e.count === 'number' && Number.isFinite(e.count)) out.count = e.count;
  if (Array.isArray(e.kinds) && e.kinds.length <= 10 && e.kinds.every((x) => typeof x === 'string' && TOKEN.test(x))) out.kinds = e.kinds;
  if (typeof e.status === 'string' && TOKEN.test(e.status)) out.status = e.status;
  return out;
}

export function openAudit(path: string | null, log: (obj: Record<string, unknown>) => void): AuditSink {
  if (!path) {
    return { write: (e) => log({ audit: clean(e) }), close: () => undefined };
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const fd = openSync(path, 'a', 0o600);
  let open = true;
  return {
    write(e) {
      if (!open) return;
      writeSync(fd, JSON.stringify(clean(e)) + '\n');
    },
    close() {
      if (open) closeSync(fd);
      open = false;
    },
  };
}
