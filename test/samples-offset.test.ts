/**
 * /v1/traces/:id/samples says where sample 0 sits (offset_m, on the events' display scale), so a picture that
 * plots samples puts a launch-cable offset file's front panel and launch end connector under their markers.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';
import { buildApp } from '../src/http/app.js';
import { defaultDeps } from '../src/tools/deps.js';
import { KEY } from './service-doubles.js';

const auth = { authorization: `Bearer ${KEY}` };
const fixture = (n: string) => readFileSync(new URL(`./fixtures/sor/${n}`, import.meta.url));

async function appWith() {
  const config = loadConfig({ AUTH_MODE: 'apikey', API_KEYS: KEY, LOG_LEVEL: 'silent', RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000' });
  return buildApp({ config, deps: defaultDeps(config), logger: false });
}
type App = Awaited<ReturnType<typeof appWith>>;
async function upload(a: App, bytes: Buffer): Promise<{ id: string; trace: { events: Array<{ id: string; xM: number; type: string }> } }> {
  const r = await a.inject({ method: 'POST', url: '/v1/traces', headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: bytes });
  assert.equal(r.statusCode, 201, r.body);
  return r.json();
}

describe('/samples says where sample 0 sits', () => {
  it('example4 (launch offset set on the unit): offset_m is the front panel, and the launch end connector sits at display 0', async () => {
    const a = await appWith();
    try {
      const up = await upload(a, fixture('example4-exfo-ftb4ftbx730c-mfdgainer-1310nm.sor'));
      const s = (await a.inject({ method: 'GET', url: `/v1/traces/${up.id}/samples?max=4000`, headers: auth })).json();
      assert.ok(Math.abs(s.offset_m + 151.6) < 0.2, String(s.offset_m));
      const tr = (await a.inject({ method: 'GET', url: `/v1/traces/${up.id}`, headers: auth })).json().trace;
      const front = tr.events.find((e: { type: string }) => e.type === 'front');
      assert.ok(Math.abs(front.xM - s.offset_m) < 0.2, 'the front panel is sample 0');
      // the strong reflection in the samples is at display 0 (the launch cable end), where the OTDR's own launch event is
      let peak = 0;
      for (let k = 0; k < 400; k++) if (s.max[k] > s.max[peak]) peak = k;
      const peakX = s.offset_m + (peak + 0.5) * s.bin_m;
      const launch = tr.events.find((e: { type: string }) => e.type === 'launch');
      assert.ok(Math.abs(peakX - launch.xM) < 2 * s.bin_m + 5, `peak at ${peakX}, launch event at ${launch.xM}`);
    } finally {
      await a.close();
    }
  });

  it('a file without an offset starts at 0', async () => {
    const a = await appWith();
    try {
      const up = await upload(a, fixture('example5-exfo-rtu2ftbx735c-sm7r-ea-hrd.sor'));
      const s = (await a.inject({ method: 'GET', url: `/v1/traces/${up.id}/samples`, headers: auth })).json();
      assert.equal(s.offset_m, 0);
    } finally {
      await a.close();
    }
  });
});
