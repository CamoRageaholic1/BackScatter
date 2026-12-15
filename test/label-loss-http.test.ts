/**
 * Labels and hand-added events are a person's decision (non-negotiable 7). Storing a file again with another launch length
 * may drop a label that cannot be kept. Only a person's own REST upload may do that, and it says so (`carried`, the audit
 * log, the page); /v1/ask and the MCP analyze_trace refuse with 409 labels_would_be_lost and change nothing.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { openAudit } from '../src/http/audit.js';
import { buildApp } from '../src/http/app.js';
import type { Deps } from '../src/tools/types.js';
import { fakeAnalyzeTrace, fakeDeps, fakeSor, KEY, multipart, testConfig } from './service-doubles.js';

/** Events stay where the file puts them; with launch_m=300 the engine's eng-1 event is gone, so a label on it cannot be kept. */
function deps300DropsEng1(): Deps {
  const d = fakeDeps();
  return {
    ...d,
    analyzeTrace: (sor, o) => {
      let t = fakeAnalyzeTrace(sor, { ...o, launchM: undefined });
      if (o?.launchM !== undefined) t = { ...t, launch: { detected: o.launchM > 0, xM: o.launchM > 0 ? o.launchM : null, note: 'given' } };
      if (o?.launchM === 300) t = { ...t, events: t.events.filter((e) => e.id !== 'eng-1'), engineEvents: [] };
      return t;
    },
  };
}

const auth = { authorization: `Bearer ${KEY}` };
const SECRET = 'SECRET-COMMENT-TEXT';
const bytes = () => fakeSor({ comment: SECRET });

type App = Awaited<ReturnType<typeof buildApp>>;

/** An app with the audit log on and one stored file carrying two labels and one hand-added event. Returns the audit lines after close. */
async function withStored(fn: (app: App, id: string, manId: string) => Promise<void>): Promise<Array<Record<string, any>>> {
  const dir = mkdtempSync(join(tmpdir(), 'bsx-labelloss-'));
  const path = join(dir, 'audit.jsonl');
  const app = await buildApp({ config: testConfig({ AUDIT_LOG: path }), deps: deps300DropsEng1(), logger: false });
  try {
    const m = multipart({}, { name: 'a.sor', data: bytes() });
    const up = await app.inject({ method: 'POST', url: '/v1/traces', headers: { ...auth, ...m.headers }, payload: m.body });
    assert.equal(up.statusCode, 201, up.body);
    const id = up.json().id as string;
    assert.equal(up.json().carried, undefined, 'a first upload has nothing to carry');
    for (const [event_id, role] of [['sor-2', 'splice'], ['eng-1', 'bend']]) {
      const r = await app.inject({ method: 'POST', url: `/v1/traces/${id}/labels`, headers: auth, payload: { event_id, role } });
      assert.equal(r.statusCode, 200, r.body);
    }
    const ev = await app.inject({ method: 'POST', url: `/v1/traces/${id}/events`, headers: auth, payload: { x_m: 500 } });
    assert.equal(ev.statusCode, 201, ev.body);
    await fn(app, id, ev.json().event.id as string);
  } finally {
    await app.close();
  }
  try {
    assert.ok(readdirSync(dir).length > 0);
    return readFileSync(path, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const rolesOf = async (app: App, id: string) => {
  const r = await app.inject({ method: 'GET', url: `/v1/traces/${id}`, headers: auth });
  return Object.fromEntries((r.json().trace.events as Array<{ id: string; role?: string }>).filter((e) => e.role).map((e) => [e.id, e.role]));
};

describe('a label the new analysis cannot keep', () => {
  it("POST /v1/traces (a person's upload) replaces, answers 201 with carried, and the audit line has ids and roles only", async () => {
    let carried: any;
    let manId = '';
    const lines = await withStored(async (app, id, man) => {
      manId = man;
      const m = multipart({ launch_m: '300' }, { name: 'a.sor', data: bytes() });
      const r = await app.inject({ method: 'POST', url: '/v1/traces', headers: { ...auth, ...m.headers }, payload: m.body });
      assert.equal(r.statusCode, 201, r.body);
      assert.equal(r.json().id, id);
      carried = r.json().carried;
      assert.deepEqual(await rolesOf(app, id), { 'sor-2': 'splice' }, 'the label that could be kept is still on the trace, the other is gone');
      assert.ok(r.json().trace.events.some((e: { id: string }) => e.id === man), 'the hand-added event is kept');
    });
    assert.deepEqual(carried.labels_kept, [{ event_id: 'sor-2', role: 'splice' }]);
    assert.equal(carried.labels_dropped.length, 1);
    assert.equal(carried.labels_dropped[0].event_id, 'eng-1');
    assert.equal(carried.labels_dropped[0].role, 'bend');
    assert.equal(typeof carried.labels_dropped[0].reason, 'string');
    assert.deepEqual(carried.events_kept, [manId]);

    const uploads = lines.filter((l) => l.action === 'upload');
    assert.equal(uploads.length, 2, 'the first upload and the replace');
    assert.equal(uploads[0].labels_dropped, undefined, 'a first upload carries nothing');
    const rep = uploads[1];
    assert.match(rep.trace_id, /^[0-9a-f]{16}$/);
    assert.match(rep.trace_sha, /^[0-9a-f]{64}$/);
    assert.equal(rep.launch_m, 300);
    assert.equal(rep.labels_kept, 1);
    assert.deepEqual(rep.events_kept, [manId]);
    assert.deepEqual(rep.labels_dropped, [{ event_id: 'eng-1', role: 'bend' }]);
    assert.equal(rep.ok, undefined);
    const raw = JSON.stringify(lines);
    assert.ok(!raw.includes(carried.labels_dropped[0].reason), 'no reason text in the audit log');
    assert.ok(!raw.includes(SECRET), 'no file text in the audit log');
  });

  it('a replace that keeps everything says what it kept, and drops nothing', async () => {
    const lines = await withStored(async (app, id, man) => {
      const m = multipart({ launch_m: '400' }, { name: 'a.sor', data: bytes() });
      const r = await app.inject({ method: 'POST', url: '/v1/traces', headers: { ...auth, ...m.headers }, payload: m.body });
      assert.equal(r.statusCode, 201, r.body);
      assert.equal(r.json().carried.labels_dropped.length, 0);
      assert.equal(r.json().carried.labels_kept.length, 2);
      assert.deepEqual(r.json().carried.events_kept, [man]);
      assert.deepEqual(await rolesOf(app, id), { 'sor-2': 'splice', 'eng-1': 'bend' });
    });
    const rep = lines.filter((l) => l.action === 'upload')[1];
    assert.equal(rep.labels_kept, 2);
    assert.deepEqual(rep.labels_dropped, []);
  });

  it('a multipart /v1/ask upload is refused with 409 labels_would_be_lost, nothing stored changes, and the refusal is audited', async () => {
    const lines = await withStored(async (app, id, man) => {
      const before = await rolesOf(app, id);
      const m = multipart({ launch_m: '300' }, { name: 'a.sor', data: bytes() });
      const r = await app.inject({ method: 'POST', url: '/v1/ask', headers: { ...auth, ...m.headers }, payload: m.body });
      assert.equal(r.statusCode, 409, r.body);
      assert.equal(r.json().error.code, 'labels_would_be_lost');
      assert.match(r.json().error.message, /eng-1/);
      assert.deepEqual(await rolesOf(app, id), before);
      assert.deepEqual(before, { 'sor-2': 'splice', 'eng-1': 'bend' });
      const held = await app.inject({ method: 'GET', url: `/v1/traces/${id}`, headers: auth });
      assert.equal(held.json().trace.launch.xM, 1000, 'the old analysis is still stored');
      assert.ok(held.json().trace.events.some((e: { id: string }) => e.id === man));
    });
    const refused = lines.filter((l) => l.action === 'upload' && l.ok === false);
    assert.equal(refused.length, 1);
    assert.equal(refused[0].status, 'labels_would_be_lost');
    assert.equal(refused[0].launch_m, 300);
    assert.equal(refused[0].labels_kept, 1);
    assert.deepEqual(refused[0].labels_dropped, [{ event_id: 'eng-1', role: 'bend' }]);
    assert.match(refused[0].trace_sha, /^[0-9a-f]{64}$/);
    assert.ok(!JSON.stringify(lines).match(/no event eng-1|launch length|different place/), 'no reason text');
    assert.ok(!JSON.stringify(lines).includes(SECRET));
  });

  it('the MCP analyze_trace tool is refused the same way, and nothing stored changes', async () => {
    const lines = await withStored(async (app, id) => {
      await app.listen({ port: 0, host: '127.0.0.1' });
      const url = new URL(`http://127.0.0.1:${(app.server.address() as AddressInfo).port}/mcp`);
      const c = new Client({ name: 'test', version: '1.0.0' });
      await c.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: auth } }));
      try {
        const r = await c.callTool({ name: 'analyze_trace', arguments: { sor_base64: Buffer.from(bytes()).toString('base64'), launch_m: 300 } });
        assert.equal(r.isError, true);
        const body = JSON.parse((r.content as Array<{ text: string }>)[0].text);
        assert.equal(body.code, 'labels_would_be_lost');
        assert.match(body.error, /eng-1/);
      } finally {
        await c.close();
      }
      assert.deepEqual(await rolesOf(app, id), { 'sor-2': 'splice', 'eng-1': 'bend' });
      const held = await app.inject({ method: 'GET', url: `/v1/traces/${id}`, headers: auth });
      assert.equal(held.json().trace.launch.xM, 1000, 'the old analysis is still stored');
    });
    const refused = lines.filter((l) => l.action === 'upload' && l.ok === false);
    assert.equal(refused.length, 1);
    assert.deepEqual(refused[0].labels_dropped, [{ event_id: 'eng-1', role: 'bend' }]);
    const tool = lines.find((l) => l.action === 'mcp_tool' && l.tool === 'analyze_trace');
    assert.equal(tool?.ok, false);
    assert.ok(!JSON.stringify(lines).includes(SECRET));
  });
});

describe('the audit log keeps the replace fields to their shapes', () => {
  it('drops ids, roles and numbers that are not plain, and never passes a reason through', () => {
    const got: Array<Record<string, any>> = [];
    const sink = openAudit(null, { stdout: { write: (line) => void got.push(JSON.parse(line)) } });
    sink.write({ action: 'upload', launch_m: 300, labels_kept: 2, events_kept: ['man-1'], labels_dropped: [{ event_id: 'eng-1', role: 'bend', reason: 'SECRET' } as never] });
    sink.write({ action: 'upload', launch_m: Number.NaN, labels_kept: '2' as never, events_kept: ['<script>'], labels_dropped: [{ event_id: 'eng-1', role: 'not a role' }] });
    assert.deepEqual(got[0].labels_dropped, [{ event_id: 'eng-1', role: 'bend' }]);
    assert.ok(!JSON.stringify(got[0]).includes('SECRET'));
    assert.equal(got[0].launch_m, 300);
    assert.equal(got[1].launch_m, undefined);
    assert.equal(got[1].labels_kept, undefined);
    assert.equal(got[1].events_kept, undefined);
    assert.equal(got[1].labels_dropped, undefined);
  });
});

describe('the page says what a stored-again file could not keep', () => {
  const js = readFileSync(join(process.cwd(), 'src/web/static/app.js'), 'utf8');
  const src = /\/\/ <carried>([\s\S]*?)\/\/ <\/carried>/.exec(js)?.[1] ?? '';
  const note = new Function(`${src}\nreturn carriedNote;`)() as (r: unknown, w?: Record<string, string>) => string | null;
  const words = { bend: 'bend', fault: 'break / fault' };

  it('app.js has the markers', () => assert.ok(src));

  it('names each dropped label by event id and role, and says nothing when none was dropped', () => {
    const r = { trace: { fileName: 'a.sor' }, carried: { labels_kept: [], events_kept: [], labels_dropped: [{ event_id: 'eng-1', role: 'bend', reason: 'REASON-TEXT' }, { event_id: 'sor-4', role: 'fault', reason: 'x' }] } };
    const t = note(r, words)!;
    assert.match(t, /a\.sor/);
    assert.match(t, /2 labels were not kept/);
    assert.match(t, /eng-1 \(bend\), sor-4 \(break \/ fault\)/);
    assert.ok(!t.includes('REASON-TEXT'), 'only ids and roles');
    assert.ok(!t.includes('\u2014'));
    assert.equal(note({ trace: { fileName: 'a.sor' }, carried: { labels_kept: [{ event_id: 'sor-2', role: 'splice' }], events_kept: [], labels_dropped: [] } }, words), null);
    assert.equal(note({ trace: { fileName: 'a.sor' } }, words), null);
  });

  it('the page builds it with textContent: no innerHTML, no em dash, no new storage key', () => {
    assert.ok(!/innerHTML/.test(js), 'no innerHTML anywhere in app.js');
    assert.ok(!js.includes('\u2014'), 'no em dash in app.js');
    const fn = /function noteDropped[\s\S]*?\n  }\n  function renderRestored[\s\S]*?\n  }\n  function undoRestored/.exec(js)?.[0] ?? '';
    assert.ok(/text: (idText\()?state\.dropped\[id\]/.test(fn), 'rendered as text (event ids shown as the page shows them everywhere, O3 for sor-3)');
    assert.ok(!/localStorage|sessionStorage/.test(fn));
  });
});
