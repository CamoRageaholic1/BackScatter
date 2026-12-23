/**
 * Input types for reports and exports (src/report). They are this module's own: the lead maps the
 * results of the other modules (analysis, labels, span and pass/fail grading, multi-trace)
 * onto them. Every string in them may come from a .sor file or a person and is treated as untrusted
 * plain text: it is cleaned (control and format characters removed, length capped) and printed as
 * data, never interpreted.
 *
 * Units follow src/contract.ts: display metres (key-event frame, file IOR) for distances, dB for loss,
 * negative dB for reflectance, dB/km for attenuation, nm for wavelength, ns for pulse width.
 */
import type { EventRole } from '../contract.js';

export interface ReportJob {
  title?: string;
  company?: string;
  tech?: string;
  /** As the job states it (free text, e.g. "2026-09-24"). */
  date?: string;
  /** The pass/fail profile the grading used, e.g. "TIA-568 backbone". */
  profileName?: string;
}

/** One pass/fail check on an event (from the grading module). */
export interface ReportCheck {
  name: string;
  value: number | string | null;
  limit: number | string | null;
  unit?: string;
  pass: boolean | null;
}

export interface ReportEvent {
  id: string;
  xM: number;
  /** TraceEventType ('reflective', 'nonreflective', 'end', ...) or free text. */
  type: string;
  /** What a person says the event is (src/trace/labels.ts); printed as "marked by hand". */
  role?: EventRole | null;
  lossDb: number | null;
  reflDb: number | null;
  /** A break the trace cannot place closer than a stretch: display metres, the shot's +/- at each side (absent for the plain +/-). */
  rangeFromM?: number | null;
  rangeToM?: number | null;
  attBeforeDbPerKm: number | null;
  checks?: ReportCheck[];
  /** false fails the row; otherwise its checks decide (src/report/row-result.ts) */
  pass?: boolean | null;
  /** 'sor' (the OTDR's own), 'engine' (found by the analysis), anything else counts as added by hand. */
  source?: string;
  flags?: string[];
}

/**
 * The trace to draw: the display samples (one per spacingM), or a min/max series already decimated
 * (src/tools/service.ts decimate(): each bin holds binSamples samples). offsetM is the display distance
 * of sample 0 (SorFile.data.offsetM, 0 when absent), so events and samples line up.
 */
export interface ReportTrace {
  spacingM: number;
  offsetM?: number;
  samplesDb?: ArrayLike<number>;
  min?: ArrayLike<number>;
  max?: ArrayLike<number>;
  binSamples?: number;
}

export interface FiberReportFile {
  name: string;
  cableId: string;
  fiberId: string;
  locationA: string;
  locationB: string;
  wavelengthNm: number;
  pulseNs: number;
  ior: number;
  rangeM: number;
  dateIso: string;
}

export interface FiberReportInput {
  job?: ReportJob;
  file: FiberReportFile;
  trace: ReportTrace;
  events: ReportEvent[];
  span?: { startM: number; endM: number; lengthM: number; lossDb: number | null; dbPerKm?: number | null };
  verdict?: { pass: boolean; reasons: string[] };
  /** no verdict although a profile was applied: the grade's first reason (without it the report says that no profile was applied) */
  notGraded?: string;
  notes?: string[];
  /** Display meters of the end of the launch cable (0 or absent: none detected). The events CSV adds a past-the-launch-cable distance column from it. */
  launchM?: number;
  /** The zero point set on the OTDR, m past its port (the file's user offset; absent: none). Its readings count from there. Whether that is the end of the launch cable the file does not say. */
  zeroPointM?: number;
  /** The fault event: marked FAULT in the event table and on the plot (a label of role fault does the same). */
  fault?: { eventId?: string; xM?: number };
  /** When the report was made (PDF creation date and footer). Default: now. Pass it for byte-identical output. */
  generatedAt?: string | Date;
}

/** One summary row per fiber (per wavelength when a fiber was shot at more than one). */
export interface CableFiberRow {
  fiberId: string;
  fileName?: string;
  wavelengthNm?: number | number[] | null;
  lengthM?: number | null;
  /** The zero point set on the OTDR for this fiber's shot, m past its port (the file's user offset; absent: none): faultM and worst.xM count from there. */
  zeroPointM?: number;
  /** lengthM counts from where the OTDR's readings do (its port, or that zero point), not from the start of the fiber: no launch cable is known there (entered, labeled or detected). */
  lengthFromOtdrZero?: boolean;
  lossDb?: number | null;
  dbPerKm?: number | null;
  events?: number | null;
  /** The worst event on the fiber (largest loss or the failing one). */
  worst?: { id?: string; xM: number; lossDb?: number | null; reflDb?: number | null; what?: string } | null;
  /** Where the fault or break is on this fiber, display metres. */
  faultM?: number | null;
  /** The stretch the break can be in, display metres, the shot's +/- at each side (absent for the plain +/-). */
  rangeFromM?: number | null;
  rangeToM?: number | null;
  /** The range in words (one sentence), which the PDF sets on a line of its own so a long reason cannot cut it off; it is also among `reasons`. */
  rangeWords?: string;
  pass?: boolean | null;
  reasons?: string[];
}

export interface CableCluster {
  /** Display metres where several fibers show an event (likely cable damage). */
  distanceM: number;
  fibers: string[];
  note: string;
}

export interface CableReportInput {
  job?: ReportJob;
  cable: { id: string; name?: string };
  fibers: CableFiberRow[];
  clusters?: CableCluster[];
  notes?: string[];
  generatedAt?: string | Date;
}
