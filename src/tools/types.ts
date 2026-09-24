/**
 * Service dependencies (the SOR, trace, plant and locate modules), injected so the service layer can
 * be tested with small doubles. The real wiring lives in ./deps.ts.
 */
import type {
  AnalyzedTrace,
  FaultPick,
  LocateInput,
  LocateResult,
  PlantProvider,
  PlantRoute,
  RouteHint,
  RouteSummary,
  SorFile,
} from '../contract.js';
import type { Config } from '../config.js';
import type { Analysis, TraceStore } from '../store.js';

export interface Deps {
  parseSor(buf: Uint8Array): SorFile;
  analyzeTrace(sor: SorFile, opts?: { fileName?: string; sha256?: string; launchM?: number; keepResult?: boolean }): AnalyzedTrace;
  pickFaultEvent(t: AnalyzedTrace, opts?: { prefer?: 'auto' | 'end' | 'largest-loss' | number; expectedEndM?: number; thresholdDb?: number }): FaultPick;
  /** Providers the service may use (already filtered to PLANT_PROVIDERS). */
  providers(): PlantProvider[];
  /** Ranked matches across the ready providers. */
  findRoutesAcross(hint: RouteHint): Promise<RouteSummary[]>;
  /** Route by id across the ready providers. */
  getRouteAcross(id: string): Promise<PlantRoute>;
  locate(input: LocateInput): LocateResult;
  /** Expected display distance of the far end of the route for this shot (lets the fault pick tell a break from the far end). */
  expectedEndM?(route: PlantRoute, ctx: ShotCtx): number | null;
  /**
   * Splices where the as-built records a fiber-type change, with their expected display position and
   * the one-way loss offset the backscatter difference causes for this shot (apparent = true + offset).
   */
  fiberTypeChanges?(route: PlantRoute, ctx: ShotCtx): FiberTypeChange[];
  /** Parse + analyze off the main thread with a hard timeout (the real wiring uses a worker pool). */
  analyzeAsync?(bytes: Uint8Array, info: { fileName: string; sha256: string; launchM?: number; owner?: string }): Promise<Analysis>;
  /** Release workers and other resources. */
  close?(): Promise<void>;
}

export interface ShotCtx {
  iorUsed: number;
  lambdaNm: number;
  launchM?: number;
  direction?: 'A' | 'B';
}

export interface FiberTypeChange {
  structureId: string;
  spliceId: string;
  displayM: number;
  /** apparent one-way loss minus true loss, dB (negative = the splice reads low, a "gainer") */
  offsetDb: number;
  from: string;
  to: string;
}

/** Everything a tool handler or HTTP route needs. `owner` scopes stored traces to one API key. */
export interface ServiceCtx {
  config: Config;
  store: TraceStore;
  deps: Deps;
  owner: string;
  /** true only for MCP over stdio with MCP_FILE_ROOT set: offers analyze_trace.file_path */
  fileAccess?: boolean;
  /** append-only audit sink (no file text) */
  audit?: (e: AuditEvent) => void;
}

export interface AuditEvent {
  action: 'upload' | 'locate' | 'locate_fault' | 'ask' | 'delete' | 'mcp_tool' | 'vetro_webhook' | 'label' | 'event_add' | 'event_remove' | 'export';
  key_id?: string;
  /** AUTH_MODE=proxy: the signed-in account (email or sign-in name from the gate's signed token) */
  user?: string;
  request_id?: string;
  trace_id?: string;
  trace_sha?: string;
  route_id?: string | null;
  span?: { from: string; to: string | null; offset_ft: number | null; structure?: string } | null;
  source?: 'deterministic' | 'model';
  fallback?: boolean;
  tool?: string;
  ok?: boolean;
  /** upload from Google Drive: the Drive file id (never its content) */
  drive_file_id?: string;
  /** vetro_webhook: events received by type, and how many providers dropped cached data */
  events?: Record<string, number>;
  invalidated?: number;
  /** label / event_add / event_remove: the event, and the role set (or cleared) */
  event_id?: string;
  role?: string;
  /** export: pdf, csv, sor, cable-pdf, cable-csv */
  format?: string;
}

export type Surface = 'mcp' | 'agent';
