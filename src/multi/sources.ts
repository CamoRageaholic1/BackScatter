/**
 * Where the numbers in src/multi come from. Every threshold is either taken from a vendor application
 * note, a datasheet or a standard quoted in one (title and URL below), or it is a named default: our
 * own choice, stated as such, and overridable per call.
 */

export interface Source {
  id: string;
  title: string;
  publisher: string;
  url: string;
  /** what we take from it (paraphrased) */
  says: string;
}

export const SOURCES = {
  corningAN3060: {
    id: 'corning-an3060',
    title: 'Guidance for OTDR Assessment of Fusion Spliced Single-mode Fibers (Application Note AN3060)',
    publisher: 'Corning',
    url: 'https://www.corning.com/content/dam/corning/media/worldwide/coc/documents/Fiber/application-notes/AN3060.pdf',
    says: 'The true splice loss is the bi-directional average of the two uni-directional OTDR measurements; IEC 60793-1-40 and TIA-FOTP-61 call for splice and attenuation measurements from both directions. Backscatter is inversely proportional to the square of the MFD, so a one-way reading is off by about 10 log(MFD_B / MFD_A); measuring from the larger MFD into the smaller one reads as a gainer.',
  },
  commscopeGainer: {
    id: 'commscope-gainer',
    title: 'Gainer or High Splice Loss: The Effects of Mode Field Diameter',
    publisher: 'CommScope',
    url: 'https://www.commscope.com/blog/2018/gainer-or-high-splice-loss-the-effects-of-mode-field-diameter/',
    says: 'Per ANSI/TIA/EIA-455-8-2000 (FOTP-8), OTDR splice loss is measured from both directions and averaged, adding with signs: loss = (loss A to B + loss B to A) / 2.',
  },
  exfoAN043: {
    id: 'exfo-an043',
    title: 'Bidirectional OTDR Testing: Multimode vs. Singlemode Fibers (Application Note 043)',
    publisher: 'EXFO',
    url: 'https://www.exfo.com/contentassets/1c3d2597099e4d68bdbc1c8e0687f905/exfo_anote043_bidirectional-otdr-testing_en.pdf',
    says: 'In singlemode fiber, averaging the two unidirectional results gives the true loss of an event and removes gainers. The principle does not apply to multimode fiber: the loss of a splice depends on the direction of propagation and on the mode distribution of the launch.',
  },
  viaviMacrobend: {
    id: 'viavi-macrobend',
    title: 'Macrobend Detection Using an OTDR',
    publisher: 'VIAVI Solutions',
    url: 'https://www.viavisolutions.com/en-us/literature/macrobend-detection-using-otdr-white-papers-books-en.pdf',
    says: 'Without a bend, an event loss is about the same at any wavelength; a difference of more than 0.2 dB between the two wavelengths is due to a macrobend.',
  },
  veexThresholds: {
    id: 'veex-thresholds',
    title: 'OTDR Thresholds (FX150+ product documentation)',
    publisher: 'VeEX',
    url: 'https://resources.veexinc.com/assets/productdocs/FX150-plus/content/procedures/otdr-faultscout/otdr-thresholds.htm',
    says: 'Macrobend threshold, default 0.2 dB: a non-reflective event is reported as a macrobend when its loss at the longer singlemode wavelength exceeds its loss at the shorter one.',
  },
  aflFaq: {
    id: 'afl-otdr-faq',
    title: 'OTDR Product FAQs',
    publisher: 'AFL',
    url: 'https://www.aflglobal.com/en/resources/product-related-materials/frequently-asked-questions/faq-test-and-inspection/otdr-product-specific-questions',
    says: 'A micro- or macrobend is detected when the loss of a point defect at 1550 nm exceeds the loss at 1310 nm by 0.2 dB or more; an event seen only at 1550 nm is compared against a 0 dB point at 1310 nm.',
  },
  corningSmf28Ultra: {
    id: 'corning-pi1424',
    title: 'Corning SMF-28 Ultra Optical Fiber, Product Information (PI-1424)',
    publisher: 'Corning',
    url: 'https://www.corning.com/media/worldwide/coc/documents/Fiber/product-information-sheets/PI-1424-AEN.pdf',
    says: 'Maximum attenuation 0.32 dB/km at 1310 nm, 0.18 dB/km at 1550 nm, 0.20 dB/km at 1625 nm; effective group index 1.4676 at 1310 nm and 1.4682 at 1550 nm; MFD 9.2 um at 1310 nm and 10.4 um at 1550 nm.',
  },
  corningClearCurveMM: {
    id: 'corning-pi1468',
    title: 'Corning ClearCurve OM2, OM3 and OM4 Optical Fibers, Product Information (PI-1468)',
    publisher: 'Corning',
    url: 'https://www.corning.com/media/worldwide/coc/documents/Fiber/product-information-sheets/PI-1468-AEN.pdf',
    says: 'Macrobend loss for 2 turns: 15 mm radius at most 0.1 dB at 850 nm and 0.3 dB at 1300 nm; 7.5 mm radius at most 0.2 dB at 850 nm and 0.5 dB at 1300 nm. Attenuation (OM3, OM4) at most 2.3 dB/km at 850 nm and 0.6 dB/km at 1300 nm.',
  },
  flukeBimmf: {
    id: 'fluke-bimmf',
    title: 'The Ins and Outs of Testing Bend Insensitive Multimode Fiber (BIMMF): The Need for Encircled Flux',
    publisher: 'Fluke Networks',
    url: 'https://www.flukenetworks.com/content/white-paper-ins-and-outs-testing-bend-insensitive-multimode-fiber-bimmf-need-encircled-flux',
    says: 'Multimode loss readings depend on the launch (modal power distribution); higher-order modes at 850 nm are not stripped by a standard mandrel in bend-insensitive fiber, so losses read pessimistic unless the launch is encircled-flux controlled.',
  },
  foaLoss: {
    id: 'foa-loss',
    title: 'Guidelines On What Loss To Expect When Testing Fiber Optic Cables',
    publisher: 'The Fiber Optic Association',
    url: 'https://www.thefoa.org/tech/loss-est.htm',
    says: 'Multimode fiber loss is about 3 dB/km at 850 nm and 1 dB/km at 1300 nm.',
  },
} satisfies Record<string, Source>;

export type SourceKey = keyof typeof SOURCES;

export function sources(...keys: SourceKey[]): Source[] {
  return keys.map((k) => SOURCES[k]);
}

/**
 * Thresholds and tolerances. `src` names the source; 'named default' means our own choice (stated in
 * the docs), overridable in the options of the function that uses it.
 */
export const DEFAULTS = {
  /** singlemode bend rule: loss(longer) - loss(shorter) >= this (VIAVI, VeEX, AFL all use 0.2 dB) */
  bendDeltaSmDb: { value: 0.2, src: 'viaviMacrobend, veexThresholds, aflFaq' },
  /**
   * multimode 850 / 1300: no vendor publishes a two-wavelength bend rule we could find. Named default:
   * the Corning ClearCurve spec allows up to 0.5 - 0.2 = 0.3 dB more at 1300 than at 850 nm for the same
   * tight bend, so a smaller difference is not called a bend.
   */
  bendDeltaMmDb: { value: 0.3, src: 'named default (from corningClearCurveMM)' },
  /** section attenuation at the longer wavelength over what the shorter one predicts (dB/km), singlemode */
  sectionExcessSmDbPerKm: { value: 0.05, src: 'named default' },
  /** same, multimode */
  sectionExcessMmDbPerKm: { value: 0.3, src: 'named default' },
  /** sections shorter than this are not judged (their slope is too noisy) */
  sectionMinM: { value: 500, src: 'named default' },
  /** one-way readings that differ by this much get a fiber type / mode field note */
  mfdNoteDb: { value: 0.3, src: 'named default (Corning AN3060 Table 1: one-way errors of several tenths are typical)' },
  /** an averaged loss below this is not physical for a passive event */
  negativeAverageDb: { value: -0.05, src: 'named default' },
  /** a one-way reading this small can fall under the other shot's event threshold */
  oneEndSmallDb: { value: 0.15, src: 'named default' },
  /** baseline: event loss change that counts */
  lossChangeDb: { value: 0.2, src: 'named default' },
  /** baseline: reflectance change that counts */
  reflChangeDb: { value: 3, src: 'named default' },
  /** baseline: a new or gone non-reflective event smaller than this is not listed */
  newEventMinDb: { value: 0.1, src: 'named default' },
  /** cable batch: a loss this large on several fibers at one place is damage */
  largeLossDb: { value: 0.5, src: 'named default' },
  /** reflective loss limit (TIA-568, as in src/trace/analyze.ts): a patch panel is not damage */
  connectorMaxDb: { value: 0.75, src: 'TIA-568 connector limit (src/trace/analyze.ts)' },
  /** cable batch: fibers in different tubes of one cable differ in length by up to this fraction */
  clusterRelTol: { value: 0.002, src: 'named default' },
  /** cable batch: an expected length from the as-built is uncertain by this fraction (as pickFaultEvent) */
  endRelTol: { value: 0.02, src: 'src/trace/analyze.ts pickFaultEvent convention' },
  /** cable batch outliers: total loss this far from the median (and 3 MADs) */
  outlierLossDb: { value: 0.5, src: 'named default' },
  /** cable batch outliers: this many more or fewer events than the median (and 3 MADs) */
  outlierEvents: { value: 3, src: 'named default' },
  /** distance scale uncertainty between two shots at the same wavelength (fraction of distance) */
  relTolSameLambda: { value: 1e-4, src: 'named default' },
  /**
   * distance scale uncertainty between wavelengths: the group index differs by about 4e-4 between 1310
   * and 1550 nm (1.4676 vs 1.4682), which shows when a unit uses one IOR for both.
   */
  relTolDiffLambda: { value: 5e-4, src: 'corningSmf28Ultra (group index 1.4676 / 1.4682)' },
  /** smallest search window for a shift between two shots (m), beyond 3 matching tolerances */
  maxShiftMinM: { value: 30, src: 'named default' },
} as const;

/**
 * Typical maximum fiber attenuation (dB/km) by wavelength, used only as a ratio (longer / shorter) to
 * predict the longer wavelength's section attenuation from the shorter one's.
 * Singlemode: Corning SMF-28 Ultra (PI-1424). Multimode: Corning ClearCurve OM3/OM4 (PI-1468).
 */
export const TYPICAL_ATT_DB_PER_KM: Record<number, number> = { 1310: 0.32, 1550: 0.18, 1625: 0.2, 850: 2.3, 1300: 0.6 };
