/**
 * Service dependencies (the SOR and trace modules), injected so the service layer can be tested with
 * small doubles. The real wiring lives in ./deps.ts.
 */
import type { AnalyzedTrace, FaultPick, SorFile } from '../contract.js';
import type { Config } from '../config.js';
import type { Principal } from '../principal.js';
import type { Analysis, StoredTrace } from '../store.js';
import type { TraceRepo } from '../trace-repo.js';
import type { Units } from '../units.js';
import type { AnyJob, AnyJobOut } from './measure-job.js';
import type { CableComputed, CableEntry, CableWorkArgs } from './workbench.js';

export interface Deps {
  parseSor(buf: Uint8Array): SorFile;
  analyzeTrace(sor: SorFile, opts?: { fileName?: string; sha256?: string; launchM?: number; keepResult?: boolean }): AnalyzedTrace;
  pickFaultEvent(t: AnalyzedTrace, opts?: { prefer?: 'auto' | 'end' | 'largest-loss' | number; expectedEndM?: number; thresholdDb?: number }): FaultPick;
  /** Parse + analyze off the main thread with a hard timeout (the real wiring uses a worker pool). */
  analyzeAsync?(bytes: Uint8Array, info: { fileName: string; sha256: string; launchM?: number; owner?: string }): Promise<Analysis>;
  /**
   * A job on a stored trace's samples (the cursor measurements and the possible-gainer readings, measure-job.ts) off the main thread with a hard timeout (the
   * real wiring uses the measure worker pool). `sor` and `sha256` are the entry the caller read after its owner check.
   * Without it the job runs in process.
   */
  sampleJob?(sor: SorFile, sha256: string, job: AnyJob, info: { owner: string; units: Units; signal?: AbortSignal; deadlineMs?: number }): Promise<AnyJobOut>;
  /**
   * The cable batch's work (workbench.ts cableWork: the summary and every fiber's grade and shot quality) off the main
   * thread with a hard timeout and the per-key cap (the real wiring uses the analysis worker pool). `entries` are the
   * labeled views the caller read after its owner check, in order. Without it the work runs in process.
   */
  cableJob?(entries: CableEntry[], args: CableWorkArgs, info: { owner: string; units: Units }): Promise<CableComputed>;
  /** Release workers and other resources. */
  close?(): Promise<void>;
}

/** Everything a tool handler or HTTP route needs. `principal` scopes stored traces to one API key or signed-in account. */
export interface ServiceCtx {
  config: Config;
  /** The stored traces, always through the async seam (src/trace-repo.ts), never the TraceStore itself. */
  repo: TraceRepo;
  deps: Deps;
  principal: Principal;
  /** true only for MCP over stdio with MCP_FILE_ROOT set: offers analyze_trace.file_path */
  fileAccess?: boolean;
  /** append-only audit sink (no file text) */
  audit?: (e: AuditEvent) => void;
  /** aborts when the HTTP client has gone: measurements not yet started are dropped (src/tools/measure-pool.ts) */
  signal?: AbortSignal;
  /**
   * The one entry an ask or a review rests on (a labeled view), from the read its route made after its own expected length
   * change. Every read of this trace inside that request returns it (getStored), so the model's tool calls, the
   * deterministic reference and the rebuilt alternative all see one version and one length: its expectedM, where
   * undefined means none. Nothing falls back to a later read, whatever another request changes meanwhile.
   */
  pinned?: StoredTrace;
}

export interface AuditEvent {
  action: 'upload' | 'ask' | 'review' | 'delete' | 'mcp_tool' | 'label' | 'event_add' | 'event_remove' | 'expected_length' | 'export' | 'compare' | 'cable' | 'terms_accept' | 'refused' | 'audit_recovered' | 'people_list' | 'person_status' | 'erase';
  key_id?: string;
  /** AUTH_MODE=proxy: the signed-in account (email or sign-in name from the gate's signed token) */
  user?: string;
  /** always the server's own id (never the client's header) */
  request_id?: string;
  /** the id the client sent in X-Request-Id, when it matches the id pattern; kept apart so it cannot stand in for request_id */
  client_request_id?: string;
  /** the client's address (TRUST_PROXY decides which hop): on a refusal and on a write (upload, delete, label, event_add, event_remove, expected_length) */
  ip?: string;
  trace_id?: string;
  trace_sha?: string;
  /** ask / mcp_tool: the display distance of the reported finding (meters on the OTDR, file IOR) */
  display_m?: number | null;
  source?: 'deterministic' | 'model';
  fallback?: boolean;
  /** ask: true when the caller asked for the deterministic answer alone (no model call) */
  deterministic_only?: boolean;
  tool?: string;
  ok?: boolean;
  /** label / event_add / event_remove / ask: the event, and the role set (or cleared) */
  event_id?: string;
  role?: string;
  /** expected_length: the expected length past the launch cable (m) a person set for the trace, or null when cleared */
  expected_length_m?: number | null;
  /** export: pdf, csv, sor, cable-pdf, cable-csv, plot-overview, plot-ends */
  format?: string;
  /** review: how many observations, their kinds and the status (no model text); delete of all traces, erase: how many traces were deleted; people_list: how many rows were shown */
  count?: number;
  kinds?: string[];
  status?: string;
  /** refused: the route pattern the router matched, the HTTP status, and (in `status`) the error code; `suppressed` is how many refusals were left out since the last record */
  route?: string;
  http_status?: number;
  suppressed?: number;
  /** refused summary: the busiest (address, reason) pairs among the refusals left out, with counts */
  left_out?: Array<{ ip?: string; status: string; count: number }>;
  /**
   * upload: a replace of the same file with another launch length. launch_m is the length given; labels_kept counts the
   * labels carried over; events_kept and labels_dropped are ids and roles only, never the reason text (non-negotiable 7).
   * A refused replace (ok false, status labels_would_be_lost) carries the same ids.
   */
  launch_m?: number;
  labels_kept?: number;
  events_kept?: string[];
  labels_dropped?: Array<{ event_id: string; role: string }>;
  /** terms_accept: the version of the terms of use the person agreed to on the page (src/web/terms.ts) */
  terms_version?: string;
  /** person_status / erase: the account an administrator changed (principals.id, never its email or name) and its new status */
  person_id?: string;
  account?: 'active' | 'disabled' | 'erased';
}

export type Surface = 'mcp' | 'agent';
