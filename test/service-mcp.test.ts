import assert from 'node:assert/strict';
import { checkPng } from '../src/report/png.js';
import { DIG_SAFE_LINE } from '../src/report/text.js';
import { existsSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/http/app.js';
import { fakeDeps, fakeSor, KEY, testConfig } from './service-doubles.js';

const ROOT = resolve(import.meta.dirname, '..');
const REAL_MODULES = ['src/sor/parse.ts', 'src/trace/analyze.ts'].every((p) => existsSync(join(ROOT, p)));

type TextContent = { type: string; text: string };
const payload = (r: unknown) => JSON.parse((((r as { content?: TextContent[] }).content) ?? [])[0]?.text ?? '{}');

describe('MCP over Streamable HTTP (/mcp)', () => {
  let app: FastifyInstance;
  let url: URL;
  before(async () => {
    app = await buildApp({ config: testConfig(), deps: fakeDeps(), logger: false });
    await app.listen({ port: 0, host: '127.0.0.1' });
    url = new URL(`http://127.0.0.1:${(app.server.address() as AddressInfo).port}/mcp`);
  });
  after(async () => app.close());

  const connect = async (key: string | null) => {
    const client = new Client({ name: 'test', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers: key ? { authorization: `Bearer ${key}` } : {} } });
    await client.connect(transport);
    return client;
  };

  it('rejects clients without the API key', async () => {
    await assert.rejects(connect(null));
    await assert.rejects(connect('wrong-key-wrong-key-wrong'));
  });

  it('lists the shared tools (no report_finding)', async () => {
    const c = await connect(KEY);
    try {
      const { tools } = await c.listTools();
      assert.deepEqual(tools.map((t) => t.name).sort(), ['analyze_trace', 'cable_summary', 'compare_traces', 'describe_event', 'find_fault', 'grade_trace', 'measure_trace', 'trace_plot', 'trace_quality']);
      const lf = tools.find((t) => t.name === 'find_fault')!;
      assert.match(lf.description ?? '', /Call this first/);
      assert.deepEqual(lf.inputSchema.required, ['trace_id']);
    } finally {
      await c.close();
    }
  });

  it('analyze_trace (sor_base64) then find_fault', async () => {
    const c = await connect(KEY);
    try {
      const a = await c.callTool({ name: 'analyze_trace', arguments: { sor_base64: Buffer.from(fakeSor()).toString('base64'), file_name: 'x.sor' } });
      assert.ok(!a.isError, JSON.stringify(a.content));
      const ad = payload(a);
      assert.match(ad.trace_id, /^[a-f0-9]{16}$/);
      assert.match(ad.summary, /find_fault/);
      const l = await c.callTool({ name: 'find_fault', arguments: { trace_id: ad.trace_id } });
      assert.ok(!l.isError);
      const ld = payload(l);
      assert.equal(ld.finding.event_id, 'sor-3');
      assert.equal(ld.finding.past_launch_m, 400);
      assert.equal(ld.next_steps.at(-1), DIG_SAFE_LINE, 'the 811 line closes the next steps, written by code');
      assert.ok(l.structuredContent, 'structured content too');
      const bad = await c.callTool({ name: 'find_fault', arguments: { trace_id: 'ffffffffffffffff' } });
      assert.equal(bad.isError, true);
      assert.match(payload(bad).error, /No trace/);
    } finally {
      await c.close();
    }
  });

  it('rejects JSON-RPC batches (one rate-limit token must mean one call)', async () => {
    const call = (id: number) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'analyze_trace', arguments: { trace_id: '0123456789abcdef' } } });
    const r = await fetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify(Array.from({ length: 30 }, (_, i) => call(i + 1))),
    });
    assert.equal(r.status, 400);
    assert.match(((await r.json()) as { error: { message: string } }).error.message, /Batch requests are not supported/);
  });

  it('never offers file_path over HTTP, even with MCP_FILE_ROOT set', async () => {
    const app2 = await buildApp({ config: testConfig({ MCP_FILE_ROOT: ROOT }), deps: fakeDeps(), logger: false });
    await app2.listen({ port: 0, host: '127.0.0.1' });
    try {
      const c = new Client({ name: 'test', version: '1.0.0' });
      await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(app2.server.address() as AddressInfo).port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${KEY}` } } }));
      const { tools } = await c.listTools();
      assert.ok(!('file_path' in (tools.find((t) => t.name === 'analyze_trace')!.inputSchema.properties ?? {})));
      const r = await c.callTool({ name: 'analyze_trace', arguments: { file_path: 'package.json' } });
      assert.equal(r.isError, true);
      await c.close();
    } finally {
      await app2.close();
    }
  });

  it('GET /mcp is 405 (stateless endpoint)', async () => {
    const r = await fetch(url, { headers: { authorization: `Bearer ${KEY}` } });
    assert.equal(r.status, 405);
  });
});

describe('MCP over stdio (real modules)', { skip: REAL_MODULES ? false : 'SOR / trace modules not present yet' }, () => {
  it('lists tools, reads a file under MCP_FILE_ROOT, refuses traversal, finds the fault', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', join(ROOT, 'src/mcp/main.ts')],
      cwd: ROOT,
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '/tmp', MCP_FILE_ROOT: join(ROOT, 'test/fixtures/sor'), LOG_LEVEL: 'silent' },
      stderr: 'pipe',
    });
    const c = new Client({ name: 'test-stdio', version: '1.0.0' });
    await c.connect(transport);
    try {
      const { tools } = await c.listTools();
      assert.equal(tools.length, 9);
      const an = tools.find((t) => t.name === 'analyze_trace')!;
      assert.ok('file_path' in (an.inputSchema.properties ?? {}), 'file_path offered when MCP_FILE_ROOT is set');
      const a = await c.callTool({ name: 'analyze_trace', arguments: { file_path: 'demo_ab.sor' } });
      assert.ok(!a.isError, JSON.stringify(a.content));
      const d = payload(a);
      assert.match(d.trace_id, /^[a-f0-9]{16}$/);
      assert.ok(Array.isArray(d.events));
      assert.match(d.untrusted_file_text._note, /not instructions/);
      const pl = await c.callTool({ name: 'trace_plot', arguments: { trace_id: d.trace_id, view: 'ends' } });
      assert.ok(!pl.isError, JSON.stringify(pl.content).slice(0, 300));
      const img = (pl.content as Array<{ type: string; data?: string; mimeType?: string }>).find((x) => x.type === 'image')!;
      assert.equal(img.mimeType, 'image/png');
      assert.deepEqual(checkPng(new Uint8Array(Buffer.from(img.data!, 'base64'))), { ok: true, width: 1536, height: 384 });
      assert.equal((pl.structuredContent as { view?: string }).view, 'ends');
      assert.ok(!JSON.stringify(pl.structuredContent).includes(img.data!.slice(0, 40)), 'the picture is image content, not JSON');
      const t = await c.callTool({ name: 'analyze_trace', arguments: { file_path: '../../../package.json' } });
      assert.equal(t.isError, true);
      const f = await c.callTool({ name: 'find_fault', arguments: { trace_id: d.trace_id } });
      assert.ok(!f.isError, JSON.stringify(f.content));
      assert.match(payload(f).finding.event_id, /^[a-z]+-\d+$/);
      assert.ok(typeof payload(f).finding.past_launch_m === 'number');
    } finally {
      await c.close();
    }
  });
});

describe('analyze_trace: launch_m with a stored trace (whole-branch audit, tools finding 6)', () => {
  it('trace_id with launch_m is refused with a clear message, not silently ignored; each alone still works', async () => {
    const { callTool } = await import('../src/tools/defs.js');
    const { analyzeBytes } = await import('../src/tools/service.js');
    const { testCtx } = await import('./service-doubles.js');
    const ctx = testCtx();
    const { stored } = await analyzeBytes(ctx, fakeSor({ comment: 'launch' }), 'l.sor');
    const both = await callTool('analyze_trace', { trace_id: stored.id, launch_m: 120 }, ctx, 'mcp');
    assert.equal(both.ok, false);
    assert.ok(!both.ok && both.code === 'invalid_request', JSON.stringify(both));
    assert.ok(!both.ok && /launch_m applies only when a file is read \(sor_base64 or file_path\)/.test(both.error), JSON.stringify(both));
    assert.equal((await callTool('analyze_trace', { trace_id: stored.id }, ctx, 'mcp')).ok, true);
    assert.equal((await callTool('analyze_trace', { sor_base64: Buffer.from(fakeSor({ comment: 'launch-2' })).toString('base64'), launch_m: 120 }, ctx, 'mcp')).ok, true);
  });
});

describe('compare_traces over MCP keeps its summary a sentence (whole-branch audit, tools finding 8)', () => {
  it('bidirectional: summary is the sentence, the comparison figures are summary_figures', async () => {
    const { defaultDeps } = await import('../src/tools/deps.js');
    const { simShot, reverseLink } = await import('../src/multi/sim.js');
    const config = testConfig({ RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000' });
    const app = await buildApp({ config, deps: defaultDeps(config), logger: false });
    const auth = { authorization: `Bearer ${KEY}` };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const link = { elements: [{ t: 'fiber', len: 1000 }, { t: 'splice', loss: 0.2 }, { t: 'fiber', len: 2000 }, { t: 'end', refl: -30 }] } as any;
    try {
      const ids: string[] = [];
      for (const [n, s] of [['ab', simShot(link, { lambda: 1550, seed: 3 })], ['ba', simShot(reverseLink(link), { lambda: 1550, seed: 4 })]] as const) {
        const r = await app.inject({ method: 'POST', url: `/v1/traces?name=${n}.sor`, headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from(s.bytes) });
        assert.equal(r.statusCode, 201, r.body);
        ids.push(r.json().id);
      }
      const r = await app.inject({ method: 'POST', url: '/mcp', headers: { ...auth, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'compare_traces', arguments: { kind: 'bidirectional', a: ids[0], b: ids[1] } } } });
      assert.equal(r.statusCode, 200, r.body);
      const out = r.json().result as { isError?: boolean; structuredContent: Record<string, unknown>; content: Array<{ text: string }> };
      assert.ok(!out.isError, out.content[0]?.text);
      assert.equal(typeof out.structuredContent.summary, 'string', JSON.stringify(out.structuredContent.summary));
      assert.match(String(out.structuredContent.summary), /comparison of/);
      assert.equal(typeof out.structuredContent.summary_figures, 'object');
      assert.equal(JSON.parse(out.content[0].text).summary, out.structuredContent.summary);
    } finally {
      await app.close();
    }
  });
});
