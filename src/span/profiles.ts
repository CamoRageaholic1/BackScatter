/**
 * Limit profiles: what a fiber is graded against (src/span/grade.ts). A profile gives, per wavelength,
 * the maximum cable attenuation; the maximum loss per event kind (connector, splice, optionally a
 * mechanical splice, a splitter); the maximum reflectance per connector kind (UPC, APC, multimode);
 * optionally a minimum span ORL, a loss budget rule (length x attenuation + connectors x a + splices
 * x b) and a minimum launch / receive cord length.
 *
 * Every number carries its source: a key into CITATIONS (a title and a URL we read the value from),
 * 'default' (not from a standard: the note says where it comes from and why), or 'job' (a custom
 * profile sent with a job). Nothing here is invented: where a standard's own text could not be
 * checked, the value is taken from a vendor summary that quotes it, and both are named.
 *
 * Owner: span / pass-fail module. Pure data and validation (zod), no I/O.
 */
import { z } from 'zod';

export type FiberMode = 'singlemode' | 'multimode';
export type ConnectorKind = 'upc' | 'apc' | 'multimode';

/** A limit and where it comes from. `source` is a CITATIONS key, 'default' or 'job'. */
export interface Limit { value: number; source: string; note?: string }

export interface Citation { key: string; title: string; url: string; says: string }

export interface Profile {
  id: string;
  name: string;
  /** what the profile is for, in a sentence */
  description: string;
  /** maximum cable attenuation, dB/km, by wavelength in nm ('850', '1300', '1310', '1550', '1625', ...) */
  attenuationDbPerKm: Record<string, Limit>;
  /** maximum loss per event, dB */
  eventLossMaxDb: {
    connector: Limit;
    splice: Limit;
    /** only when the standard separates it from a fusion splice; otherwise the splice limit applies */
    mechanicalSplice?: Limit;
    /** expected (maximum) loss of a splitter on this job; without it splitters are not graded */
    splitter?: Limit;
    /** mated reference-grade test cord to standard-grade connector (the two end connections), when the job uses reference-grade cords */
    referenceGradeConnector?: { singlemode: Limit; multimode: Limit };
  };
  /** maximum reflectance, dB (negative: -35 means reflectance must be -35 dB or lower) */
  reflectanceMaxDb: {
    upc: Limit;
    apc: Limit;
    multimode: Limit;
    /** splices (a reflective splice is a mechanical splice); without these the connector limit of the fiber mode applies */
    spliceSinglemode?: Limit;
    spliceMultimode?: Limit;
  };
  /** minimum optical return loss of the span, dB (positive) */
  orlMinDb?: Limit;
  /** loss budget: span length (km) x the attenuation limit + connectors x connectorDb + splices x spliceDb (+ splitters x splitterDb) + marginDb */
  budget?: { connectorDb: Limit; spliceDb: Limit; splitterDb?: Limit; marginDb?: Limit };
  /** minimum launch / receive (tail) cord length the standard asks for, display m */
  launchCordMinM?: { singlemode: Limit; multimode: Limit };
  /** citations used by this profile (keys into CITATIONS) */
  sources: string[];
  notes: string[];
}

// ───────────────────────────── citations

export const CITATIONS: Record<string, Citation> = {
  'tia-568.3-e': {
    key: 'tia-568.3-e',
    title: 'TIA Issues Updated Optical Fiber Cabling Component Standard, ANSI/TIA-568.3-E (TIA Online, 29 Sep 2022)',
    url: 'https://tiaonline.org/standardannouncement/tia-issues-updated-optical-fiber-cabling-component-standard-ansi-tia-568-3-e/',
    says: 'ANSI/TIA-568.3-E (September 2022) is the current revision; it revises 568.3-D and folds in 568.3-D-1. The announcement gives no numbers.',
  },
  'trend-568.3-e': {
    key: 'trend-568.3-e',
    title: 'Fiber Optic Cabling Loss Limits Explained (Trend Networks)',
    url: 'https://www.trend-networks.com/us/fibre-optic-cabling-how-much-loss-is-ok/',
    says: 'TIA-568.3-E (2022): OM3 / OM4 / OM5 3.0 dB/km at 850 nm and 1.5 dB/km at 1300 nm; single-mode indoor/outdoor 0.5 dB/km, OS1a inside plant 1.0 dB/km, OS2 outside plant 0.4 dB/km at 1310 / 1383 / 1550 nm; standard-to-standard grade connector 0.75 dB, reference-to-standard grade 0.50 dB; fusion or mechanical splice 0.30 dB.',
  },
  'corning-lan-1561': {
    key: 'corning-lan-1561',
    title: 'Corning Recommended Fiber Optic Test Guidelines, LAN-1561-AEN (February 2020)',
    url: 'https://www.corning.com/catalog/coc/documents/misc/LAN-1561-AEN.pdf',
    says: 'TIA-568.3-D values: multimode 50/125 3.0 dB/km at 850 nm (OM1 3.5) and 1.5 dB/km at 1300 nm; single-mode indoor/outdoor 0.5, inside plant 1.0, outside plant 0.4 dB/km at 1310 and 1550 nm; 0.75 dB per connector pair; 0.3 dB per splice. Total link-loss budget = fiber loss + connector loss + splice loss. OTDR splice loss: shoot both directions and average.',
  },
  'hexatronic-568.3-d': {
    key: 'hexatronic-568.3-d',
    title: 'Understanding Telecommunications Industry Association (TIA) Standards (Hexatronic Data Center)',
    url: 'https://hexatronicdatacenter.com/en/knowledge/understanding-telecommunications-industry-association-tia-standards',
    says: 'TIA-568.3-D: "The minimum return loss of single mode connections and splices has been raised from 26 dB to 35 dB"; OM3 and OM4 attenuation at 850 nm lowered to 3.0 dB/km.',
  },
  'foa-568-b3': {
    key: 'foa-568-b3',
    title: 'EIA/TIA 568 B.3 For Fiber Optics (The Fiber Optic Association)',
    url: 'https://www.thefoa.org/tech/tia568b3.htm',
    says: 'TIA-568-B.3 (superseded): connector 0.75 dB with 20 dB return loss multimode, 26 dB single-mode (55 dB for CATV); splice 0.3 dB, return loss better than 20 dB multimode, 26 dB single-mode.',
  },
  'ieee-802.3-liaison-2013': {
    key: 'ieee-802.3-liaison-2013',
    title: 'IEEE 802.3 liaison to TIA TR-42.11 (July 2013)',
    url: 'https://grouper.ieee.org/groups/802/3/minutes/jul13/outgoing/IEEE_802d3_to_TIA_TR-42d11_0713.pdf',
    says: 'IEEE 802.3 asked TR-42.11 to harmonize the single-mode connection return loss with ISO/IEC 11801 (35 dB) in the 568-D revision.',
  },
  'fluke-ref-grade': {
    key: 'fluke-ref-grade',
    title: 'New Loss Budget Values for Reference Grade Connectors in ANSI/TIA-568.3-E (Fluke Networks)',
    url: 'https://www.flukenetworks.com/knowledge-base/certifiber-pro/new-loss-budget-values-reference-grade-connectors-ansitia-5683-d',
    says: 'TIA-568.3-E: a mated pair of reference-grade to standard-grade connectors is <= 0.50 dB for multimode and <= 0.50 dB for single-mode; standard grade 0.75 dB.',
  },
  'vti-tb004': {
    key: 'vti-tb004',
    title: 'TB004 - OTDR Measurement of Installed Optical Fibre Cabling Permanent Links and Links (VTI Services, 30 Sep 2019)',
    url: 'https://vti.net.au/node/11528',
    says: 'AS/NZS 14763.3:2017 (ISO/IEC 14763-3 testing, AS/NZS 11801.1 cabling): non-reference to non-reference connection 0.75 dB MMF and SMF; reference to non-reference 0.50 dB MMF, 0.75 dB SMF; splice 0.30 dB; OM3 / OM4 3.50 dB/km at 850 nm (OM5 3.00), 1.50 dB/km at 1300 nm; OS1a 1.00 and OS2 0.40 dB/km at 1310 and 1550 nm; return loss of mated connectors SM APC 60 dB, SM PC 35 dB, MM PC 20 dB; launch and tail cords at least 75 m MMF and 150 m SMF; component attenuation from the average of both directions.',
  },
  'itu-g652': {
    key: 'itu-g652',
    title: 'Rec. ITU-T G.652 (11/2009) Table 4, ITU-T G.652.D attributes (copy); current revision G.652 (08/2024)',
    url: 'https://www.unicorsa.com.ar/archivos/datasheet/ITU-T-G652D.pdf',
    says: 'G.652.D cable attributes: maximum attenuation coefficient 0.4 dB/km from 1310 nm to 1625 nm, 0.4 dB/km at 1383 nm, 0.3 dB/km at 1550 nm. Current revision listed at https://www.itu.int/epublications/publication/itu-t-g-652-2024-08-characteristics-of-a-single-mode-optical-fibre-and-cable (not re-read here).',
  },
  'viavi-launch': {
    key: 'viavi-launch',
    title: 'OTDR recommended launch cable sizes (VIAVI Solutions knowledge base)',
    url: 'https://www.viavisolutions.com/en-us/support/knowledge-base/faq/otdr-recommended-launch-cable-sizes',
    says: '10 to 20 m for short pulses (3 / 10 / 30 ns), 100 to 200 m for medium pulses (100 / 300 ns), 1 to 2 km for long pulses (3 us and up): the launch cable has to clear the launch dead zone, which grows with the pulse.',
  },
  'afl-otdr-faq': {
    key: 'afl-otdr-faq',
    title: 'OTDR FAQs: General Questions (AFL)',
    url: 'https://www.aflglobal.com/en/resources/product-related-materials/frequently-asked-questions/faq-test-and-inspection/otdr-general-questions',
    says: 'A 150 m launch / tail cord works for links of 2 km or less; 1 km for PON and point-to-point links up to 50 km. The range must be longer than launch + fiber + tail. Use the shortest pulse that still shows the end of the fiber.',
  },
  'huawei-otdr': {
    key: 'huawei-otdr',
    title: 'Using the OTDR to Locate Abnormal Attenuation Points on the Optical Line (Huawei ODN fault location guide)',
    url: 'https://info.support.huawei.com/network/ptmngsys/Web/tsrev_access/en/content/access/15_odn_fault_location/coper_6018.html',
    says: '"The best measurement range is between 1.5 times and twice the length of the tested optical fiber." Average time: "generally around 30 s; the recommended average time is 20 s or 30 s." A refractive index error of 0.001 gives about 0.7 m/km of distance error.',
  },
  'exfo-an142': {
    key: 'exfo-an142',
    title: 'Selecting the Right OTDR, Application Note 142 (EXFO)',
    url: 'https://www.exfo.com/contentassets/7529986731fd4ce69ef4852cdc4855a2/exfo_anote142_otdr-selection_en.pdf',
    says: 'Choose an OTDR whose dynamic range is 5 to 8 dB higher than the maximum loss. Event dead zone: minimum distance for consecutive reflective events to be resolved. Attenuation dead zone: distance after a reflective event before a following loss can be measured.',
  },
  'sor-fiber-type': {
    key: 'sor-fiber-type',
    title: 'The OTDR (Optical Time Domain Reflectometer) Data Format (pubOTDR wiki)',
    url: 'https://github.com/sid5432/pubOTDR/wiki/The-OTDR-(Optical-Time-Domain-Reflectometer)-Data-Format',
    says: 'SR-4731 GenParams fiber type: 651 = ITU-T G.651 multimode; 652 standard single-mode; 653 dispersion shifted; 654 loss minimized; 655 non-zero dispersion shifted.',
  },
  'fluke-olts-otdr': {
    key: 'fluke-olts-otdr',
    title: 'OLTS & OTDR: A Complete Testing Strategy (Fluke Networks)',
    url: 'https://www.flukenetworks.com/edocs/olts-otdr-complete-testing-strategy',
    says: 'A launch fiber lets the OTDR characterize the first connector of the link; a tail fiber at the far end does the same for the last. OTDR plus OLTS is Tier 2 (TIA) / extended (ISO) testing. Keep the launch and receive fibers connected for the bidirectional test.',
  },
};

// ───────────────────────────── named profiles

const L = (value: number, ...sources: string[]): Limit => ({ value, source: sources.join(' + ') });
const D = (value: number, note: string): Limit => ({ value, source: 'default', note });

const TIA_EVENTS: Profile['eventLossMaxDb'] = {
  connector: L(0.75, 'trend-568.3-e', 'corning-lan-1561'),
  splice: L(0.3, 'trend-568.3-e', 'corning-lan-1561'),       // "fusion or mechanical splice": not separated
  referenceGradeConnector: { singlemode: L(0.5, 'trend-568.3-e', 'fluke-ref-grade'), multimode: L(0.5, 'trend-568.3-e', 'fluke-ref-grade') },
};
const TIA_REFLECTANCE: Profile['reflectanceMaxDb'] = {
  upc: L(-35, 'hexatronic-568.3-d'),
  apc: D(-55, 'TIA-568.3-E gives no APC reflectance we could check. -55 dB is the 55 dB return loss TIA-568-B.3 gave for single-mode CATV connections (FOA summary, https://www.thefoa.org/tech/tia568b3.htm); set a job value for the APC connectors you install.'),
  multimode: { value: -20, source: 'foa-568-b3', note: 'Multimode 20 dB return loss from TIA-568-B.3; the 568.3-D change raised only the single-mode value (Hexatronic).' },
  spliceSinglemode: L(-35, 'hexatronic-568.3-d'),
  spliceMultimode: { value: -20, source: 'foa-568-b3', note: 'Multimode splice return loss better than 20 dB (TIA-568-B.3).' },
};
const TIA_MM_ATT = {
  '850': L(3.0, 'trend-568.3-e', 'corning-lan-1561', 'hexatronic-568.3-d'),
  '1300': L(1.5, 'trend-568.3-e', 'corning-lan-1561'),
};
const TIA_BUDGET: Profile['budget'] = { connectorDb: L(0.75, 'corning-lan-1561', 'trend-568.3-e'), spliceDb: L(0.3, 'corning-lan-1561', 'trend-568.3-e') };
const TIA_SOURCES = ['tia-568.3-e', 'trend-568.3-e', 'corning-lan-1561', 'hexatronic-568.3-d', 'foa-568-b3', 'fluke-ref-grade'];
const TIA_NOTES = [
  'Multimode values are for OM3 / OM4 / OM5 (50 um laser optimized). OM1 is 3.5 dB/km at 850 nm (Corning LAN-1561): use a custom profile.',
  'TIA-568.3-E holds fusion and mechanical splices to the same 0.30 dB, so there is no separate mechanical splice limit.',
  'TIA-568.3-E sets no span ORL and no splitter loss here: add them in a custom profile for a PON job.',
];
const ISP_1625 = D(1.0, 'TIA-568.3-E lists 1310 and 1550 nm only; the inside plant 1.0 dB/km is applied at 1625 nm too.');

export const PROFILES: Record<string, Profile> = {
  'tia-568.3-e-osp': {
    id: 'tia-568.3-e-osp',
    name: 'TIA-568.3-E, outside plant (OS2) single-mode and multimode',
    description: 'Acceptance limits from ANSI/TIA-568.3-E for outside plant single-mode cable (0.4 dB/km) and OM3 / OM4 / OM5 multimode.',
    attenuationDbPerKm: {
      ...TIA_MM_ATT,
      '1310': L(0.4, 'trend-568.3-e', 'corning-lan-1561'),
      '1550': L(0.4, 'trend-568.3-e', 'corning-lan-1561'),
      '1625': { value: 0.4, source: 'itu-g652', note: 'TIA-568.3-E lists 1310 / 1383 / 1550 nm only; 0.4 dB/km at 1625 nm is the ITU-T G.652.D cable maximum from 1310 to 1625 nm.' },
    },
    eventLossMaxDb: TIA_EVENTS,
    reflectanceMaxDb: TIA_REFLECTANCE,
    budget: TIA_BUDGET,
    sources: [...TIA_SOURCES, 'itu-g652'],
    notes: TIA_NOTES,
  },
  'tia-568.3-e-isp': {
    id: 'tia-568.3-e-isp',
    name: 'TIA-568.3-E, inside plant (OS1a) single-mode and multimode',
    description: 'Acceptance limits from ANSI/TIA-568.3-E for inside plant single-mode cable (1.0 dB/km) and OM3 / OM4 / OM5 multimode.',
    attenuationDbPerKm: {
      ...TIA_MM_ATT,
      '1310': L(1.0, 'trend-568.3-e', 'corning-lan-1561'),
      '1550': L(1.0, 'trend-568.3-e', 'corning-lan-1561'),
      '1625': ISP_1625,
    },
    eventLossMaxDb: TIA_EVENTS,
    reflectanceMaxDb: TIA_REFLECTANCE,
    budget: TIA_BUDGET,
    sources: TIA_SOURCES,
    notes: TIA_NOTES,
  },
  'tia-568.3-e-indoor-outdoor': {
    id: 'tia-568.3-e-indoor-outdoor',
    name: 'TIA-568.3-E, indoor/outdoor single-mode and multimode',
    description: 'Acceptance limits from ANSI/TIA-568.3-E for indoor/outdoor single-mode cable (0.5 dB/km) and OM3 / OM4 / OM5 multimode.',
    attenuationDbPerKm: {
      ...TIA_MM_ATT,
      '1310': L(0.5, 'trend-568.3-e', 'corning-lan-1561'),
      '1550': L(0.5, 'trend-568.3-e', 'corning-lan-1561'),
      '1625': D(0.5, 'TIA-568.3-E lists 1310 and 1550 nm only; the indoor/outdoor 0.5 dB/km is applied at 1625 nm too.'),
    },
    eventLossMaxDb: TIA_EVENTS,
    reflectanceMaxDb: TIA_REFLECTANCE,
    budget: TIA_BUDGET,
    sources: TIA_SOURCES,
    notes: TIA_NOTES,
  },
};

const ISO_EVENTS: Profile['eventLossMaxDb'] = {
  connector: L(0.75, 'vti-tb004'),
  splice: L(0.3, 'vti-tb004'),
  referenceGradeConnector: { singlemode: L(0.75, 'vti-tb004'), multimode: L(0.5, 'vti-tb004') },
};
const ISO_REFLECTANCE: Profile['reflectanceMaxDb'] = {
  upc: L(-35, 'vti-tb004'),
  apc: L(-60, 'vti-tb004'),
  multimode: L(-20, 'vti-tb004'),
};
const ISO_MM_ATT = {
  '850': { value: 3.5, source: 'vti-tb004', note: 'OM3 / OM4; OM5 is 3.0 dB/km at 850 nm (use a custom profile for OM5).' },
  '1300': L(1.5, 'vti-tb004'),
};
const ISO_COMMON = {
  eventLossMaxDb: ISO_EVENTS,
  reflectanceMaxDb: ISO_REFLECTANCE,
  budget: { connectorDb: L(0.75, 'vti-tb004'), spliceDb: L(0.3, 'vti-tb004') },
  launchCordMinM: { singlemode: L(150, 'vti-tb004'), multimode: L(75, 'vti-tb004') },
};
const ISO_NOTES = [
  'Values as AS/NZS 14763.3:2017 (the Australian / New Zealand adoption of ISO/IEC 14763-3 OTDR testing) states them, summarized in VTI Services TB004. ISO/IEC 14763-3 is now at edition 3 (2024); check the current text before relying on this for a contract.',
  'IEC 61300-3-35 is connector end-face inspection, not a loss or reflectance limit, so it is not a grading source here.',
  'The end connections to reference-grade test cords are 0.50 dB multimode / 0.75 dB single-mode (grade with referenceGradeCords: true).',
];

PROFILES['iso-iec-14763-3-os2'] = {
  id: 'iso-iec-14763-3-os2',
  name: 'ISO/IEC 14763-3 / 11801-1, OS2 single-mode and OM3 / OM4 multimode',
  description: 'OTDR acceptance for premises cabling per ISO/IEC 14763-3 (via AS/NZS 14763.3:2017) with OS2 single-mode (0.4 dB/km) and OM3 / OM4 multimode.',
  attenuationDbPerKm: {
    ...ISO_MM_ATT,
    '1310': L(0.4, 'vti-tb004'),
    '1550': L(0.4, 'vti-tb004'),
    '1625': { value: 0.4, source: 'itu-g652', note: 'The ISO summary lists 1310 and 1550 nm only; 0.4 dB/km at 1625 nm is the ITU-T G.652.D cable maximum from 1310 to 1625 nm.' },
  },
  ...ISO_COMMON,
  sources: ['vti-tb004', 'itu-g652'],
  notes: ISO_NOTES,
};
PROFILES['iso-iec-14763-3-os1a'] = {
  id: 'iso-iec-14763-3-os1a',
  name: 'ISO/IEC 14763-3 / 11801-1, OS1a single-mode and OM3 / OM4 multimode',
  description: 'OTDR acceptance for premises cabling per ISO/IEC 14763-3 (via AS/NZS 14763.3:2017) with OS1a single-mode (1.0 dB/km) and OM3 / OM4 multimode.',
  attenuationDbPerKm: {
    ...ISO_MM_ATT,
    '1310': L(1.0, 'vti-tb004'),
    '1550': L(1.0, 'vti-tb004'),
    '1625': D(1.0, 'The ISO summary lists 1310 and 1550 nm only; the OS1a 1.0 dB/km is applied at 1625 nm too.'),
  },
  ...ISO_COMMON,
  sources: ['vti-tb004'],
  notes: ISO_NOTES,
};

/** The profile used when a job names none: outside plant, the plant this service locates faults on. */
export const DEFAULT_PROFILE_ID = 'tia-568.3-e-osp';

export function listProfiles(): Array<{ id: string; name: string; description: string }> {
  return Object.values(PROFILES).map((p) => ({ id: p.id, name: p.name, description: p.description }));
}

// ───────────────────────────── custom profiles (zod)

export class ProfileError extends Error {
  readonly errors: string[];
  constructor(errors: string[]) {
    super('Invalid limit profile:\n' + errors.join('\n'));
    this.name = 'ProfileError';
    this.errors = errors;
  }
}

const finite = z.number().refine(Number.isFinite, 'must be a finite number');
/** a limit: a number (source 'job') or { value, source?, note? } */
const limitOf = (check: z.ZodType<number>) =>
  z.union([
    check,
    z.object({ value: check, source: z.string().min(1).max(80).optional(), note: z.string().max(400).optional() }).strict(),
  ]);
const lossDb = finite.refine((v) => v >= 0 && v <= 40, 'a loss limit must be 0 to 40 dB');
const reflDb = finite.refine((v) => v < 0 && v >= -90, 'a reflectance limit is negative dB, -90 to below 0 (for example -35)');
const attDb = finite.refine((v) => v >= 0 && v <= 10, 'an attenuation limit must be 0 to 10 dB/km');
const lenM = finite.refine((v) => v >= 0 && v <= 10000, 'a cord length must be 0 to 10000 m');
const wlKey = z.string().regex(/^\d{3,4}$/, 'wavelength keys are nm, e.g. "1550"').refine((k) => Number(k) >= 600 && Number(k) <= 1700, 'wavelength must be 600 to 1700 nm');

export const ProfileInputSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9.\-_]{0,63}$/, 'id: lower case letters, digits, dot, dash, underscore (up to 64)').optional(),
    name: z.string().min(1).max(120).optional(),
    description: z.string().max(400).optional(),
    extends: z.string().max(64).optional().describe('a named profile to start from'),
    attenuationDbPerKm: z.record(wlKey, limitOf(attDb)).optional(),
    eventLossMaxDb: z
      .object({
        connector: limitOf(lossDb).optional(),
        splice: limitOf(lossDb).optional(),
        mechanicalSplice: limitOf(lossDb).optional(),
        splitter: limitOf(lossDb).optional(),
        referenceGradeConnector: z.object({ singlemode: limitOf(lossDb), multimode: limitOf(lossDb) }).strict().optional(),
      })
      .strict()
      .optional(),
    reflectanceMaxDb: z
      .object({ upc: limitOf(reflDb).optional(), apc: limitOf(reflDb).optional(), multimode: limitOf(reflDb).optional(), spliceSinglemode: limitOf(reflDb).optional(), spliceMultimode: limitOf(reflDb).optional() })
      .strict()
      .optional(),
    orlMinDb: limitOf(finite.refine((v) => v > 0 && v <= 80, 'ORL minimum is positive dB, up to 80 (for example 27)')).optional(),
    budget: z
      .object({ connectorDb: limitOf(lossDb).optional(), spliceDb: limitOf(lossDb).optional(), splitterDb: limitOf(lossDb).optional(), marginDb: limitOf(finite.refine((v) => v >= 0 && v <= 20, 'margin must be 0 to 20 dB')).optional() })
      .strict()
      .optional(),
    launchCordMinM: z.object({ singlemode: limitOf(lenM), multimode: limitOf(lenM) }).strict().optional(),
    notes: z.array(z.string().max(400)).max(20).optional(),
  })
  .strict();

export type ProfileInput = z.infer<typeof ProfileInputSchema>;

function toLimit(x: number | { value: number; source?: string; note?: string } | undefined, fallback?: Limit): Limit | undefined {
  if (x === undefined) return fallback;
  if (typeof x === 'number') return { value: x, source: 'job' };
  return { value: x.value, source: x.source ?? 'job', ...(x.note ? { note: x.note } : {}) };
}

/** Check a custom profile (from a job). Never throws. */
/** A named profile by its id, or undefined: only the table's own entries (an id such as "constructor" or "__proto__" is no profile). */
function namedProfile(id: string): Profile | undefined {
  return Object.hasOwn(PROFILES, id) ? PROFILES[id] : undefined;
}

export function checkProfile(x: unknown): { ok: boolean; profile: Profile | null; errors: string[] } {
  const r = ProfileInputSchema.safeParse(x);
  if (!r.success) {
    // (a bad record key comes back as "Invalid key in record" with the key's own issue nested inside)
    const msg = (i: { message: string; code?: string; issues?: Array<{ message: string }> }) => (i.code === 'invalid_key' && i.issues?.[0]?.message ? i.issues[0].message : i.message);
    return { ok: false, profile: null, errors: r.error.issues.map((i) => `${i.path.length ? i.path.join('.') : 'profile'}: ${msg(i as never)}`) };
  }
  const p = r.data;
  const errors: string[] = [];
  let base: Profile | undefined;
  if (p.extends !== undefined) {
    base = namedProfile(p.extends);
    if (!base) errors.push(`extends: "${p.extends}" is not a named profile (${Object.keys(PROFILES).join(', ')})`);
  }
  const ev = p.eventLossMaxDb ?? {};
  const rf = p.reflectanceMaxDb ?? {};
  const connector = toLimit(ev.connector, base?.eventLossMaxDb.connector);
  const splice = toLimit(ev.splice, base?.eventLossMaxDb.splice);
  const upc = toLimit(rf.upc, base?.reflectanceMaxDb.upc);
  const apc = toLimit(rf.apc, base?.reflectanceMaxDb.apc);
  const mm = toLimit(rf.multimode, base?.reflectanceMaxDb.multimode);
  if (!connector) errors.push('eventLossMaxDb.connector: required (or extend a named profile)');
  if (!splice) errors.push('eventLossMaxDb.splice: required (or extend a named profile)');
  if (!upc) errors.push('reflectanceMaxDb.upc: required (or extend a named profile)');
  if (!apc) errors.push('reflectanceMaxDb.apc: required (or extend a named profile)');
  if (!mm) errors.push('reflectanceMaxDb.multimode: required (or extend a named profile)');
  const att: Record<string, Limit> = { ...(base?.attenuationDbPerKm ?? {}) };
  for (const [k, v] of Object.entries(p.attenuationDbPerKm ?? {})) att[k] = toLimit(v)!;
  if (!Object.keys(att).length) errors.push('attenuationDbPerKm: give at least one wavelength (for example {"1310": 0.4, "1550": 0.4}) or extend a named profile');
  if (upc && apc && apc.value > upc.value) errors.push(`reflectanceMaxDb.apc (${apc.value} dB) must be at or below the UPC limit (${upc.value} dB): an APC connector reflects less`);
  if (connector && splice && splice.value > connector.value) errors.push(`eventLossMaxDb.splice (${splice.value} dB) is above the connector limit (${connector.value} dB); check the numbers`);
  if (errors.length) return { ok: false, profile: null, errors };

  const rg = ev.referenceGradeConnector;
  const b = p.budget;
  const baseB = base?.budget;
  const budgetConn = toLimit(b?.connectorDb, baseB?.connectorDb);
  const budgetSplice = toLimit(b?.spliceDb, baseB?.spliceDb);
  const lc = p.launchCordMinM;
  const profile: Profile = {
    id: p.id ?? (base ? `${base.id}+job` : 'job'),
    name: p.name ?? (base ? `${base.name} (job changes)` : 'Job profile'),
    description: p.description ?? (base ? `${base.description} Changed by the job.` : 'Limits sent with the job.'),
    attenuationDbPerKm: att,
    eventLossMaxDb: {
      connector: connector!,
      splice: splice!,
      ...(toLimit(ev.mechanicalSplice, base?.eventLossMaxDb.mechanicalSplice) ? { mechanicalSplice: toLimit(ev.mechanicalSplice, base?.eventLossMaxDb.mechanicalSplice) } : {}),
      ...(toLimit(ev.splitter, base?.eventLossMaxDb.splitter) ? { splitter: toLimit(ev.splitter, base?.eventLossMaxDb.splitter) } : {}),
      ...(rg ? { referenceGradeConnector: { singlemode: toLimit(rg.singlemode)!, multimode: toLimit(rg.multimode)! } } : base?.eventLossMaxDb.referenceGradeConnector ? { referenceGradeConnector: base.eventLossMaxDb.referenceGradeConnector } : {}),
    },
    reflectanceMaxDb: {
      upc: upc!,
      apc: apc!,
      multimode: mm!,
      ...(toLimit(rf.spliceSinglemode, base?.reflectanceMaxDb.spliceSinglemode) ? { spliceSinglemode: toLimit(rf.spliceSinglemode, base?.reflectanceMaxDb.spliceSinglemode) } : {}),
      ...(toLimit(rf.spliceMultimode, base?.reflectanceMaxDb.spliceMultimode) ? { spliceMultimode: toLimit(rf.spliceMultimode, base?.reflectanceMaxDb.spliceMultimode) } : {}),
    },
    ...(toLimit(p.orlMinDb, base?.orlMinDb) ? { orlMinDb: toLimit(p.orlMinDb, base?.orlMinDb) } : {}),
    ...(budgetConn && budgetSplice
      ? { budget: {
        connectorDb: budgetConn,
        spliceDb: budgetSplice,
        ...(toLimit(b?.splitterDb, baseB?.splitterDb) ? { splitterDb: toLimit(b?.splitterDb, baseB?.splitterDb) } : {}),
        ...(toLimit(b?.marginDb, baseB?.marginDb) ? { marginDb: toLimit(b?.marginDb, baseB?.marginDb) } : {}),
      } }
      : {}),
    ...(lc ? { launchCordMinM: { singlemode: toLimit(lc.singlemode)!, multimode: toLimit(lc.multimode)! } } : base?.launchCordMinM ? { launchCordMinM: base.launchCordMinM } : {}),
    sources: base ? base.sources.slice() : [],
    notes: [...(base?.notes ?? []), ...(p.notes ?? [])],
  };
  return { ok: true, profile, errors: [] };
}

/**
 * A profile from a name or a job object: a string is a named profile id; an object is a custom
 * profile (validated; it may `extends` a named one); undefined is the default profile. Throws
 * ProfileError with one message per problem.
 */
export function resolveProfile(input?: string | unknown): Profile {
  if (input === undefined || input === null) return PROFILES[DEFAULT_PROFILE_ID];
  if (typeof input === 'string') {
    const p = namedProfile(input);
    if (!p) throw new ProfileError([`"${input}" is not a named profile (${Object.keys(PROFILES).join(', ')})`]);
    return p;
  }
  const r = checkProfile(input);
  if (!r.ok || !r.profile) throw new ProfileError(r.errors);
  return r.profile;
}

// ───────────────────────────── lookups

/** Fiber mode a wavelength implies: 850 / 1300 nm are multimode OTDR wavelengths; 1310 / 1490 / 1550 / 1625 / 1650 single-mode. */
export function modeForWavelength(nm: number): FiberMode {
  return nm < 1000 || Math.abs(nm - 1300) <= 5 ? 'multimode' : 'singlemode';
}

/**
 * The attenuation limit for a wavelength: the exact key, else the nearest key within 15 nm of the
 * same fiber mode (so 1300 nm multimode never picks up the 1310 nm single-mode limit).
 */
export function attenuationLimit(p: Profile, nm: number, mode: FiberMode = modeForWavelength(nm)): (Limit & { nm: number }) | null {
  const exact = p.attenuationDbPerKm[String(Math.round(nm))];
  if (exact && modeForWavelength(Math.round(nm)) === mode) return { ...exact, nm: Math.round(nm) };
  let best: { k: number; d: number } | null = null;
  for (const k of Object.keys(p.attenuationDbPerKm).map(Number)) {
    if (modeForWavelength(k) !== mode) continue;
    const d = Math.abs(k - nm);
    if (d <= 15 && (!best || d < best.d)) best = { k, d };
  }
  return best ? { ...p.attenuationDbPerKm[String(best.k)], nm: best.k } : null;
}

/** "TIA ... (URL)" for a limit's source, for messages and the doc. */
export function sourceText(l: Limit): string {
  if (l.source === 'job') return 'set by the job';
  if (l.source === 'default') return 'default, not from a standard' + (l.note ? `: ${l.note}` : '');
  const parts = l.source.split(' + ').map((k) => CITATIONS[k]?.title ?? k);
  return parts.join('; ') + (l.note ? ` (${l.note})` : '');
}
