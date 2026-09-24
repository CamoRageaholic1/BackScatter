/**
 * Real wiring of the service dependencies: SOR parser, trace analysis, plant registry and locate.
 * The plant registry reads its own settings (PLANT_PROVIDERS, ROUTES_DIR, VETRO_*) from an env
 * object; we hand it the validated config values so the service and the registry agree.
 */
import type { Config } from '../config.js';
import type { PlantProvider } from '../contract.js';
import { BSEngine } from '../engine.js';
import { displayForFiberA, expectedDisplayM } from '../locate/forward.js';
import { locate } from '../locate/locate.js';
import { buildCableModel } from '../plant/model.js';
import { findRoutesAcross, getProviders, getRouteAcross, providerNames } from '../plant/registry.js';
import { parseSor } from '../sor/parse.js';
import { analyzeTrace, pickFaultEvent } from '../trace/analyze.js';
import { AnalyzerPool } from './analyze-pool.js';
import type { Deps, FiberTypeChange } from './types.js';

export function plantEnv(config: Config, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, PLANT_PROVIDERS: config.plantProviders.join(',') };
  if (config.routesDir) env.ROUTES_DIR = config.routesDir;
  return env;
}

export function defaultDeps(config: Config, base: NodeJS.ProcessEnv = process.env): Deps {
  const env = plantEnv(config, base);
  providerNames(env); // throws with the known names if PLANT_PROVIDERS is wrong
  const providers = (): PlantProvider[] => getProviders(env);
  // Parse + analysis run in worker threads: a crafted file cannot block the event loop.
  const pool = new AnalyzerPool({ size: config.analyze.workers, timeoutMs: config.analyze.timeoutMs, queue: config.analyze.queue, perOwner: config.analyze.perKey });
  return {
    analyzeAsync: (bytes, info) => pool.run(bytes, info),
    close: () => pool.close(),
    parseSor,
    analyzeTrace,
    pickFaultEvent,
    providers,
    findRoutesAcross: (hint) => findRoutesAcross(hint, env),
    getRouteAcross: (id) => getRouteAcross(id, env),
    locate,
    expectedEndM(route, ctx) {
      const m = buildCableModel(route, { lambdaNm: ctx.lambdaNm });
      return displayForFiberA(m, ctx.direction === 'B' ? 0 : m.totalFiberM, ctx);
    },
    fiberTypeChanges(route, ctx) {
      const out: FiberTypeChange[] = [];
      let current = route.cable.fiberType;
      for (const s of route.structures) {
        const after = s.splice?.fiberTypeAfter;
        if (!s.splice || !after || after === current) continue;
        const before = current;
        current = after;
        const bsBefore = typicalBackscatter(before, ctx.lambdaNm);
        const bsAfter = typicalBackscatter(after, ctx.lambdaNm);
        if (bsBefore === null || bsAfter === null) continue;
        // OTDR one-way splice reading = true loss + (BSC of the fiber before - BSC of the fiber after) / 2,
        // "before" and "after" in the direction the light travels.
        const offsetDb = ctx.direction === 'B' ? (bsAfter - bsBefore) / 2 : (bsBefore - bsAfter) / 2;
        let displayM: number;
        try {
          displayM = expectedDisplayM(route, { structureId: s.id }, { iorUsed: ctx.iorUsed, lambdaNm: ctx.lambdaNm, launchM: ctx.launchM, direction: ctx.direction });
        } catch {
          continue;
        }
        out.push({ structureId: s.id, spliceId: s.splice.id, displayM, offsetDb, from: before, to: after });
      }
      return out;
    },
  };
}

/** Typical backscatter coefficient (dB at 1 ns) for a fiber type at a wavelength, from the engine's fiber table. */
function typicalBackscatter(type: string, lambdaNm: number): number | null {
  const key = String(type).toUpperCase().replace(/[^A-Z0-9]/g, '');
  const t = BSEngine.FIBER_TYPES?.[key];
  if (!t || !t.bs) return null;
  const v = BSEngine.atLambda(t.bs, lambdaNm);
  return Number.isFinite(v) ? v : null;
}
