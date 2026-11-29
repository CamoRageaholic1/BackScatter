/**
 * The server keeps, per trace, the last expected length a person gave (src/store.ts `expectedM`), and every verdict
 * path uses it when the request carries none. Set only through the REST routes that take `expected_length_m` (ask,
 * grade, the cable batch); a number replaces it, null clears it; audited like a label; never set by a tool. Also:
 *   R2 a length-blind grade never overwrites the recorded length-aware one (the list records the kept length's grade)
 *   R3 a failing grade is never `notGraded`, also when the far end cannot be told
 *   R5 the PDF and CSV say the far end beside the FAIL
 * Simulated shots only (test/page-shots.ts).
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { inflateSync } from 'node:zlib';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp } from '../src/http/app.js';
import { defaultDeps } from '../src/tools/deps.js';
import { cutShot, failCannotTellShot, mateShot, type VerdictShot } from './page-shots.js';
import { KEY, testConfig } from './service-doubles.js';

type App = Awaited<ReturnType<typeof buildApp>>;
const auth = { authorization: `Bearer ${KEY}` };
async function appWith(env: Record<string, string> = {}): Promise<App> {
  const config = testConfig({ RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000', ...env });
  return buildApp({ config, deps: defaultDeps(config), logger: false });
}
async function upload(a: App, s: VerdictShot): Promise<string> {
  const r = await a.inject({ method: 'POST', url: '/v1/traces?name=' + s.file, headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from(s.bytes) });
  assert.equal(r.statusCode, 201, r.body);
  return (r.json() as { id: string }).id;
}
async function post(a: App, url: string, payload: unknown) {
  const r = await a.inject({ method: 'POST', url, headers: auth, payload: payload as Record<string, unknown> });
  assert.equal(r.statusCode, 200, r.body);
  return r.json();
}
const row = async (a: App, id: string) =>
  ((await a.inject({ method: 'GET', url: '/v1/traces', headers: auth })).json() as { traces: Array<{ id: string; graded: unknown; expected_length_m: number | null }> }).traces.find((t) => t.id === id);
const keptOf = async (a: App, id: string) => (await a.inject({ method: 'GET', url: `/v1/traces/${id}`, headers: auth })).json().expected_length_m;
function pdfText(bytes: Buffer): string {
  const s = bytes.toString('latin1');
  let out = '';
  const re = /stream\r?\n/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    const from = m.index + m[0].length;
    let body = '';
    try { body = inflateSync(bytes.subarray(from, s.indexOf('endstream', from))).toString('latin1'); } catch { continue; }
    for (const tj of body.matchAll(/\[([^\]]*)\]\s*TJ/g)) for (const h of tj[1].matchAll(/<([0-9a-f]*)>/g)) out += Buffer.from(h[1], 'hex').toString('latin1');
    out += '\n';
  }
  return out;
}

describe('R1: the server keeps the expected length per trace', () => {
  it('a grade keeps it; the trace, the list row, ask, grade and the files use it; null clears it; each change is audited', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bsx-explen-'));
    const a = await appWith({ AUDIT_LOG: join(dir, 'audit.jsonl') });
    let id = '';
    try {
      id = await upload(a, cutShot('A', 21));
      await upload(a, cutShot('B', 22));
      assert.equal(await keptOf(a, id), null, 'nothing kept before a person gives a length');
      assert.equal((await row(a, id))?.expected_length_m, null);

      assert.equal((await post(a, `/v1/traces/${id}/grade`, { expected_length_m: 4000 })).grade.pass, false);
      assert.equal(await keptOf(a, id), 4000, 'returned with the trace');
      assert.equal((await row(a, id))?.expected_length_m, 4000, 'returned with the list row');

      // Without a length in the request, every verdict path answers at the kept one.
      const g = (await post(a, `/v1/traces/${id}/grade`, {})).grade;
      assert.deepEqual([g.pass, g.continuity], [false, 'break'], 'grade');
      assert.equal((await post(a, '/v1/ask', { trace_id: id, deterministic_only: true })).outcome, 'break', 'ask');
      assert.match(pdfText((await a.inject({ method: 'GET', url: `/v1/traces/${id}/report.pdf`, headers: auth })).rawPayload), /no continuity/, 'the fiber PDF');
      const c = await post(a, '/v1/cable', { trace_ids: [id, (await row(a, id)) && (await a.inject({ method: 'GET', url: '/v1/traces', headers: auth })).json().traces.find((t: { id: string }) => t.id !== id).id] });
      assert.equal(c.grades[id].pass, false, 'the cable batch grades the fiber at its kept length');
      assert.deepEqual((await row(a, id))?.graded, { pass: false });

      // A length in the request wins and replaces the kept one.
      await post(a, '/v1/ask', { trace_id: id, expected_length_m: 1990, deterministic_only: true });
      assert.equal(await keptOf(a, id), 1990);
      // An explicit null clears it: the grade is the profile's own again.
      const cleared = (await post(a, `/v1/traces/${id}/grade`, { expected_length_m: null })).grade;
      assert.equal(cleared.continuity, undefined);
      assert.equal(await keptOf(a, id), null);
      assert.equal((await row(a, id))?.expected_length_m, null);
      // The same length again is no change, so no new audit record.
      await post(a, `/v1/traces/${id}/grade`, { expected_length_m: null });
    } finally {
      await a.close();
    }
    try {
      const lines = readFileSync(join(dir, 'audit.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
      const changes = lines.filter((l) => l.action === 'expected_length');
      assert.deepEqual(changes.map((l) => l.expected_length_m), [4000, 1990, null], 'one record per change, none for a repeat');
      for (const l of changes) {
        assert.equal(l.trace_id, id);
        assert.match(String(l.trace_sha), /^[0-9a-f]{64}$/);
        assert.equal(typeof l.ip, 'string', 'a write carries the address, as a label does');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a cable batch length is kept for each fiber; a bad value is a 400 and changes nothing', async () => {
    const a = await appWith();
    try {
      const ids = [await upload(a, cutShot('A', 21)), await upload(a, cutShot('B', 22))];
      await post(a, '/v1/cable', { trace_ids: ids, expected_length_m: 4000 });
      for (const id of ids) assert.equal(await keptOf(a, id), 4000);
      const bad = await a.inject({ method: 'POST', url: `/v1/traces/${ids[0]}/grade`, headers: auth, payload: { expected_length_m: 0 } });
      assert.equal(bad.statusCode, 400);
      assert.equal(await keptOf(a, ids[0]), 4000);
    } finally {
      await a.close();
    }
  });

  it('no MCP tool sets it: grade_trace and find_fault with a length leave the kept one as it was', async () => {
    const a = await appWith();
    try {
      const id = await upload(a, cutShot('A', 21));
      await post(a, `/v1/traces/${id}/grade`, { expected_length_m: 4000 });
      await a.listen({ port: 0, host: '127.0.0.1' });
      const url = new URL(`http://127.0.0.1:${(a.server.address() as AddressInfo).port}/mcp`);
      const c = new Client({ name: 'test', version: '1.0.0' });
      await c.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: auth } }));
      try {
        for (const name of ['grade_trace', 'find_fault']) {
          const r = await c.callTool({ name, arguments: { trace_id: id, expected_length_m: 1990 } });
          assert.notEqual(r.isError, true, name);
        }
      } finally {
        await c.close();
      }
      assert.equal(await keptOf(a, id), 4000);
    } finally {
      await a.close();
    }
  });

  it('find_fault and describe_event grade at the length the caller gives, not the kept one (kept 4,000 m, asked at 2,000 m)', async () => {
    // cut-a ends at 2,000 m: at the kept 4,000 m it is a break, at 2,000 m it reaches. One answer must not say both.
    const a = await appWith();
    try {
      const id = await upload(a, cutShot('A', 21));
      assert.equal((await post(a, `/v1/traces/${id}/grade`, { expected_length_m: 4000 })).grade.pass, false, 'a break at the kept length');
      await a.listen({ port: 0, host: '127.0.0.1' });
      const url = new URL(`http://127.0.0.1:${(a.server.address() as AddressInfo).port}/mcp`);
      const c = new Client({ name: 'test', version: '1.0.0' });
      await c.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: auth } }));
      try {
        const at = async (name: string, args: Record<string, unknown>) => {
          const r = await c.callTool({ name, arguments: { trace_id: id, ...args } });
          assert.notEqual(r.isError, true, name);
          return (r.structuredContent ?? JSON.parse((r.content as Array<{ text: string }>)[0].text)) as { outcome: string; continuity: string; grade: { pass: boolean; summary: string } | null };
        };
        for (const [name, args] of [['find_fault', { expected_length_m: 2000 }], ['describe_event', { event_id: 'end', expected_length_m: 2000 }]] as const) {
          const f = await at(name, args);
          assert.equal(f.continuity, 'reaches', `${name}: continuity at the caller's length`);
          assert.ok(f.grade, `${name}: graded`);
          assert.equal(f.grade.pass, true, `${name}: graded at 2,000 m, not at the kept 4,000 m: ${f.grade.summary}`);
          assert.doesNotMatch(f.grade.summary, /break/, name);
        }
        // and with no length, both answer at the kept one
        for (const [name, args] of [['find_fault', {}], ['describe_event', { event_id: 'end' }]] as const) {
          const f = await at(name, args);
          assert.equal(f.grade?.pass, false, `${name}: the kept length`);
          assert.match(f.grade?.summary ?? '', /break/, name);
        }
      } finally {
        await c.close();
      }
      assert.equal(await keptOf(a, id), 4000, 'still kept: no tool sets it');
    } finally {
      await a.close();
    }
  });

  it('with PERSIST_DIR it survives a restart, and the restarted server grades at it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bsx-explen-persist-'));
    try {
      const first = await appWith({ PERSIST_DIR: dir });
      let id: string;
      try {
        id = await upload(first, cutShot('A', 21));
        await post(first, `/v1/traces/${id}/grade`, { expected_length_m: 4000 });
      } finally {
        await first.close();
      }
      const second = await appWith({ PERSIST_DIR: dir });
      try {
        const r = await row(second, id);
        assert.equal(r?.expected_length_m, 4000, 'the list row after the restart');
        assert.equal(await keptOf(second, id), 4000, 'the trace after the restart');
        assert.equal((await post(second, `/v1/traces/${id}/grade`, {})).grade.pass, false);
      } finally {
        await second.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('R2: a length-blind grade never outranks the length-aware one', () => {
  it('a break graded at 4,000 m, then a cable batch without a length: the list still records Fail', async () => {
    const a = await appWith();
    try {
      const idA = await upload(a, cutShot('A', 21));
      const idB = await upload(a, cutShot('B', 22));
      await post(a, `/v1/traces/${idA}/grade`, { expected_length_m: 4000 });
      const c = await post(a, '/v1/cable', { trace_ids: [idA, idB] });
      assert.equal(c.grades[idA].pass, false);
      assert.equal(c.grades[idA].continuity, 'break');
      assert.deepEqual((await row(a, idA))?.graded, { pass: false }, 'never the length-blind Pass');
      assert.deepEqual((await row(a, idB))?.graded, { pass: true }, 'the other fiber has no length: its own grade');
    } finally {
      await a.close();
    }
  });
});

describe('R3 and R5: a failing grade whose far end cannot be told stays a FAIL, and says so', () => {
  it('grade, cable batch, PDF and CSV', async () => {
    const a = await appWith();
    try {
      await upload(a, mateShot());
      const id = await upload(a, failCannotTellShot());
      const mate = (await a.inject({ method: 'GET', url: '/v1/traces', headers: auth })).json().traces.find((t: { id: string }) => t.id !== id).id;
      const g = (await post(a, `/v1/traces/${id}/grade`, { expected_length_m: 60000 })).grade;
      assert.deepEqual([g.pass, g.notGraded, g.continuity], [false, undefined, 'cannot_tell'], 'the grade');
      assert.ok(g.reasons.some((x: string) => /^The far end is not confirmed/.test(x)), 'the grade says the far end');
      const c = await post(a, '/v1/cable', { trace_ids: [mate, id] });
      assert.deepEqual([c.grades[id].pass, c.grades[id].notGraded, c.grades[id].continuity], [false, undefined, 'cannot_tell'], 'the cable batch');
      assert.equal(c.grades[id].reasons.filter((x: string) => /far end is not confirmed/.test(x)).length, 1, 'said once');
      assert.deepEqual((await row(a, id))?.graded, { pass: false });

      const pdf = pdfText((await a.inject({ method: 'GET', url: `/v1/traces/${id}/report.pdf`, headers: auth })).rawPayload).replace(/\s+/g, ' ');
      assert.match(pdf, /FAIL/);
      assert.match(pdf, /far end is not confirmed/, 'the fiber PDF says the far end beside the FAIL');
      const fiberCsv = (await a.inject({ method: 'GET', url: `/v1/traces/${id}/events.csv`, headers: auth })).body;
      assert.match(fiberCsv, /,fail,/, 'the failing connector row');
      assert.match(fiberCsv, /far end not confirmed [0-9]+ ft limit 196850 not graded/, 'the fiber CSV says the far end on the end row');
      const cablePdf = pdfText((await a.inject({ method: 'POST', url: '/v1/cable/report.pdf', headers: auth, payload: { trace_ids: [mate, id] } })).rawPayload).replace(/\s+/g, ' ');
      assert.match(cablePdf, /FAIL ?Far end not confirmed;/, 'the cable PDF says it on the reason line under the FAIL');
      const csv = (await a.inject({ method: 'POST', url: '/v1/cable/report.csv', headers: auth, payload: { trace_ids: [mate, id] } })).body;
      const line = csv.split('\r\n').find((l) => l.includes('fail-far-end.sor')) ?? '';
      assert.match(line, /,fail,"Far end not confirmed; /, 'the result, then the far end first among the reasons');
      assert.match(line, /far end is not confirmed/, 'the cable CSV row');
    } finally {
      await a.close();
    }
  });
});
