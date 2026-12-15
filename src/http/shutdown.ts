/**
 * Stopping the service: what main.ts does on SIGTERM, SIGINT and SIGHUP, kept apart so tests can run it.
 *
 * SIGTERM or SIGINT:
 *   1. Stop taking requests. The server stops listening (a new connection is refused outright) and closes idle
 *      connections; a request that still arrives on a connection that is already open gets 503 shutting_down
 *      (GET /healthz keeps its answer there). Requests already running carry on.
 *   2. Wait for them, up to SHUTDOWN_DEADLINE_MS. As soon as no request has reached the request pipeline, every
 *      connection is cut: one that has sent half a request's headers is not a request and must not hold the process.
 *   3. At the deadline, end what is left: every open ask and review is aborted through its abort path and answered
 *      503 shutting_down (the client can send it again), the worker pools are closed (a running analysis or
 *      measurement is answered 503 shutting_down), and after a short grace the remaining connections are cut.
 *   4. Close the worker pools and exit: status 0 when everything finished by itself or was answered, 1 when
 *      connections had to be cut.
 *   A second SIGTERM or SIGINT exits at once (status 1), unless it comes within a second of the first (`npm start`
 *   delivers one Ctrl-C twice).
 *
 * SIGHUP reopens the audit file, for rename-based log rotation (it does nothing when there is no audit file). A handler
 * is always installed, because without one the default action of SIGHUP ends the process. When standard output is a
 * terminal SIGHUP means the terminal was closed, and it stops the service like SIGTERM.
 *
 * Why 200 s is the default deadline (the EKS numbers; docs/operations.md has the same table):
 *   terminationGracePeriodSeconds                       270 s, counted from the start of preStop
 *   - preStop sleep (the load balancer stops routing)    30 s
 *   = time between SIGTERM and SIGKILL                  240 s
 *   longest request the server allows: AGENT_DEADLINE_MS 90 s + analysis queue and time 90 s
 *     (ANALYZE_TIMEOUT_MS 10 s x (queue 16 / 2 workers + 1)) = 180 s; a measurement request is at most its deadline and
 *     one tool (MEASURE_TIMEOUT_MS 7 s x (48 / 2) + 7 s = 175 s); src/config.ts takes the longer of the two
 *   deadline = 180 s + 20 s                             200 s   (a request that began before the target was deregistered finishes on its own)
 *   after the deadline: abort and answer <= 5 s, cut connections <= 2 s, close the pool: about 8 s -> exit by ~208 s
 *   slack before SIGKILL                                >= 30 s
 */
import type { FastifyInstance } from 'fastify';
import type { Deps } from '../tools/types.js';

export interface ShutdownOptions {
  /** SHUTDOWN_DEADLINE_MS */
  deadlineMs: number;
  /** After the deadline: how long aborted asks get to send their error before connections are cut (default 5000). */
  answerMs?: number;
  /** After connections are cut: how long to wait for the server to finish closing (default 2000). */
  cutMs?: number;
  /** How often to check that something is still running (default 100). */
  pollMs?: number;
}

export interface ShutdownResult {
  /** the running requests finished or were answered; no connection had to be cut */
  clean: boolean;
  /** asks and reviews aborted at the deadline */
  aborted: number;
  /** the deadline was reached with requests still running */
  deadlineReached: boolean;
  ms: number;
}

/** Resolves true when p settles within ms, false on timeout. A rejection counts as settled. */
async function within(p: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const t = new Promise<false>((r) => {
    timer = setTimeout(() => r(false), ms);
  });
  try {
    return await Promise.race([p.then(() => true, () => true), t]);
  } finally {
    clearTimeout(timer);
  }
}

export async function shutdownService(app: FastifyInstance, deps: Pick<Deps, 'close'>, opts: ShutdownOptions): Promise<ShutdownResult> {
  const t0 = Date.now();
  app.lifecycle.beginDrain();
  const closing = app.close(); // stops listening, closes idle connections, waits for running requests
  closing.catch(() => undefined);
  // Nothing has reached the request pipeline: whatever connections are left hold no request (idle keep-alive, half a header).
  const cutWhenIdle = () => {
    if (app.lifecycle.activeRequests() === 0) app.server.closeAllConnections();
  };
  cutWhenIdle();
  const poll = setInterval(cutWhenIdle, opts.pollMs ?? 100);
  closing.finally(() => clearInterval(poll)).catch(() => undefined);
  let aborted = 0;
  let deadlineReached = false;
  let clean = true;
  if (!(await within(closing, opts.deadlineMs))) {
    deadlineReached = true;
    aborted = app.lifecycle.abortRunning();
    app.log.warn({ aborted, deadline_ms: opts.deadlineMs }, 'shutdown deadline reached: open asks and reviews are being aborted');
    // The pools close now, so an analysis or a measurement still running is answered 503 shutting_down instead of being cut.
    await deps.close?.().catch(() => undefined);
    if (!(await within(closing, opts.answerMs ?? 5000))) {
      clean = false;
      app.log.warn({}, 'shutdown: requests still running after the abort; cutting their connections');
      app.server.closeAllConnections();
      await within(closing, opts.cutMs ?? 2000);
    }
  }
  clearInterval(poll);
  await deps.close?.().catch(() => undefined);
  return { clean, aborted, deadlineReached, ms: Date.now() - t0 };
}

export interface SignalSource {
  on(sig: NodeJS.Signals, fn: () => void): unknown;
  off(sig: NodeJS.Signals, fn: () => void): unknown;
}

export interface SignalOptions extends ShutdownOptions {
  /** default process; tests pass an EventEmitter */
  proc?: SignalSource;
  /** default process.exit */
  exit?: (code: number) => void;
  /** AUDIT_LOG is set: SIGHUP reopens it (without one SIGHUP is caught and ignored) */
  auditFile: boolean;
  /** A repeat of SIGTERM or SIGINT within this long of the first is ignored (default 1000). */
  repeatMs?: number;
  /** Standard output is a terminal (default process.stdout.isTTY): SIGHUP then means the terminal was closed, and stops the service like SIGTERM. */
  tty?: boolean;
}

/** Install the handlers. `dispose` removes them; `done` is the shutdown's promise once one has started. */
export function installSignalHandlers(app: FastifyInstance, deps: Pick<Deps, 'close'>, opts: SignalOptions): { dispose(): void; done(): Promise<ShutdownResult> | null } {
  const proc = opts.proc ?? (process as unknown as SignalSource);
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  let running: Promise<ShutdownResult> | null = null;
  let firstAt = 0;
  const stop = (sig: NodeJS.Signals) => {
    if (running) {
      if (Date.now() - firstAt < (opts.repeatMs ?? 1000)) return; // the same keypress, delivered twice
      app.log.warn({ sig }, 'second signal: exiting now');
      exit(1);
      return;
    }
    app.log.info({ sig, deadline_ms: opts.deadlineMs }, 'shutting down');
    firstAt = Date.now();
    running = shutdownService(app, deps, opts).then((r) => {
      app.log.info({ clean: r.clean, aborted: r.aborted, ms: r.ms }, 'shutdown complete');
      exit(r.clean ? 0 : 1);
      return r;
    });
  };
  const onTerm = () => stop('SIGTERM');
  const onInt = () => stop('SIGINT');
  const tty = opts.tty ?? !!process.stdout.isTTY;
  const onHup = () => {
    if (tty) {
      stop('SIGHUP'); // the terminal this service runs in was closed: stop it as SIGTERM does, instead of leaving it holding the port
      return;
    }
    if (!opts.auditFile) {
      app.log.info({}, 'SIGHUP ignored: no AUDIT_LOG file to reopen');
      return;
    }
    if (app.lifecycle.reopenAudit()) app.log.info({}, 'audit file reopened');
    else app.log.error({}, 'audit file could not be reopened: still writing to the old one');
  };
  proc.on('SIGTERM', onTerm);
  proc.on('SIGINT', onInt);
  proc.on('SIGHUP', onHup);
  return {
    dispose() {
      proc.off('SIGTERM', onTerm);
      proc.off('SIGINT', onInt);
      proc.off('SIGHUP', onHup);
    },
    done: () => running,
  };
}
