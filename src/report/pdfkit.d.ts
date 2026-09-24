/**
 * The part of the PDFKit API (https://pdfkit.org, MIT) that src/report uses. PDFKit ships no type
 * declarations; these are written from its documentation and js/pdfkit.node.mjs (0.20.2).
 */
declare module 'pdfkit' {
  interface PDFDocumentOptions {
    size?: string | [number, number];
    layout?: 'portrait' | 'landscape';
    margin?: number;
    margins?: { top: number; bottom: number; left: number; right: number };
    autoFirstPage?: boolean;
    bufferPages?: boolean;
    compress?: boolean;
    pdfVersion?: string;
    lang?: string;
    displayTitle?: boolean;
    font?: string;
    info?: Record<string, string | Date>;
  }
  interface PDFTextOptions {
    lineBreak?: boolean;
    width?: number;
    height?: number;
    align?: 'left' | 'right' | 'center' | 'justify';
    characterSpacing?: number;
    lineGap?: number;
  }
  class PDFDocument {
    constructor(options?: PDFDocumentOptions);
    page: { width: number; height: number; margins: { top: number; bottom: number; left: number; right: number } };
    x: number;
    y: number;
    font(name: string, size?: number): this;
    fontSize(size: number): this;
    text(text: string, x?: number, y?: number, options?: PDFTextOptions): this;
    widthOfString(text: string, options?: PDFTextOptions): number;
    currentLineHeight(includeGap?: boolean): number;
    fillColor(color: string, opacity?: number): this;
    strokeColor(color: string, opacity?: number): this;
    lineWidth(w: number): this;
    lineCap(c: 'butt' | 'round' | 'square'): this;
    lineJoin(j: 'miter' | 'round' | 'bevel'): this;
    dash(length: number, options?: { space?: number; phase?: number }): this;
    undash(): this;
    moveTo(x: number, y: number): this;
    lineTo(x: number, y: number): this;
    closePath(): this;
    rect(x: number, y: number, w: number, h: number): this;
    polygon(...points: Array<[number, number]>): this;
    circle(x: number, y: number, r: number): this;
    stroke(color?: string): this;
    fill(color?: string): this;
    fillAndStroke(fill?: string, stroke?: string): this;
    clip(rule?: string): this;
    save(): this;
    restore(): this;
    translate(x: number, y: number): this;
    rotate(angle: number, options?: { origin?: [number, number] }): this;
    addPage(options?: PDFDocumentOptions): this;
    switchToPage(n: number): this;
    bufferedPageRange(): { start: number; count: number };
    flushPages(): void;
    end(): void;
    /** stream.Readable: the buffered output, or null when nothing is buffered. */
    read(): Uint8Array | null;
  }
  export default PDFDocument;
}
