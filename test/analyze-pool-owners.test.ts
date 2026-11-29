// The analysis pool runs at most size - 1 jobs of one owner at once (at least 1), so with two workers a key with two slow
// files cannot hold both while another key's file waits; the no-key modes, one owner for everyone, keep every worker.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Worker } from 'node:worker_threads';
import { AnalyzerPool } from '../src/tools/analyze-pool.js';
import { testConfig } from './service-doubles.js';

// A worker that answers each file after the delay its name gives ("delay:300").
const SCRIPT = `const { parentPort } = require('node:worker_threads');
parentPort.on('message', (j) => setTimeout(() => parentPort.postMessage({ id: j.id, ok: true, sor: { f: j.fileName }, trace: { f: j.fileName } }), Number(String(j.fileName).split(':')[1])));`;
const scripted = () => new Worker(SCRIPT, { eval: true });
const file = (ms: number) => ({ fileName: `delay:${ms}`, sha256: '0'.repeat(64) });

describe('the analysis pool across owners', () => {
  it("with two workers, a second key's file starts while the first key's second file waits", async () => {
    const pool = new AnalyzerPool({ size: 2, timeoutMs: 5000, queue: 8, perOwner: 4, workerFactory: scripted });
    try {
      const t0 = Date.now();
      const done: Record<string, number> = {};
      const at = (name: string) => () => void (done[name] = Date.now() - t0);
      const a1 = pool.run(new Uint8Array(1), { ...file(400), owner: 'a' }).then(at('a1'));
      const a2 = pool.run(new Uint8Array(1), { ...file(400), owner: 'a' }).then(at('a2'));
      await new Promise((r) => setTimeout(r, 30));
      const b1 = pool.run(new Uint8Array(1), { ...file(400), owner: 'b' }).then(at('b1'));
      await Promise.all([a1, a2, b1]);
      assert.ok(done.b1 < done.a2, `b's file finished before a's second (${JSON.stringify(done)})`);
      assert.ok(done.b1 < 700, `b's file did not wait for a's two (${done.b1} ms)`);
    } finally {
      await pool.close();
    }
  });

  it('the service passes workers - 1 with keys, every worker in the no-key modes, and one worker stays one', () => {
    assert.equal(testConfig().analyze.runningPerKey, 1);
    assert.equal(testConfig({ ANALYZE_WORKERS: '4' }).analyze.runningPerKey, 3);
    assert.equal(testConfig({ ANALYZE_WORKERS: '1' }).analyze.runningPerKey, 1);
    assert.equal(testConfig({ AUTH_MODE: 'local', API_KEYS: '' }).analyze.runningPerKey, 2);
  });
});
