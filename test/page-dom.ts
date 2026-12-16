/**
 * Run the real page (src/web/static/app.js) against the real server in-process, with a small stand-in for the browser: enough
 * of the DOM for the page's own code to build its elements, and fetch() bound to app.inject. The tests then read what the page
 * put on screen (textContent), not how the code is written. PAGE_JS points at another copy of app.js (to prove a mutation is
 * caught). No dependency: the stand-in is below.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Listener = (e: any) => void;

class FakeText {
  parentNode: FakeEl | null = null;
  constructor(public data: string) {}
  get textContent(): string { return this.data; }
  set textContent(v: string) { this.data = String(v); }
}
type Node = FakeEl | FakeText;

/** One compound selector: tag, #id, .class, [attr] and [attr="value"]; :checked and the like are ignored. */
function matches(el: FakeEl, compound: string): boolean {
  const re = /([a-zA-Z][\w-]*)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\]|:[\w-]+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(compound))) {
    if (m[1] && el.tagName !== m[1].toUpperCase()) return false;
    if (m[2] && el.getAttribute('id') !== m[2]) return false;
    if (m[3] && !el.className.split(/\s+/).includes(m[3])) return false;
    if (m[4] !== undefined && m[4]) {
      const v = el.getAttribute(m[4]);
      if (v === null) return false;
      if (m[5] !== undefined && v !== m[5]) return false;
    }
  }
  return true;
}
function matchSel(el: FakeEl, sel: string): boolean {
  return sel.split(',').some((part) => { const p = part.trim().split(/\s+/); return matches(el, p[p.length - 1]); });
}

export class FakeEl {
  tagName: string;
  children: Node[] = [];
  parentNode: FakeEl | null = null;
  attrs: Record<string, string> = {};
  listeners: Record<string, Listener[]> = {};
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  /** The page this element belongs to, for focus (set by loadPage when it makes the element). */
  doc: { focused: FakeEl | null } | null = null;
  hidden = false; disabled = false; checked = false; open = false; tabIndex = 0; scrollTop = 0; width = 0; height = 0;
  clientWidth = 0; clientHeight = 0; offsetTop = 0; offsetHeight = 0; max = ''; title = '';
  private _value = '';
  constructor(tag: string) { this.tagName = tag.toUpperCase(); }
  get className(): string { return this.attrs['class'] ?? ''; }
  set className(v: string) { this.attrs['class'] = String(v); }
  get id(): string { return this.attrs['id'] ?? ''; }
  get classList() {
    const self = this;
    const list = () => self.className.split(/\s+/).filter(Boolean);
    return {
      add: (...c: string[]) => { self.className = [...new Set([...list(), ...c])].join(' '); },
      remove: (...c: string[]) => { self.className = list().filter((x) => !c.includes(x)).join(' '); },
      toggle: (c: string, on?: boolean) => { const has = list().includes(c); const want = on === undefined ? !has : on; if (want && !has) self.className = [...list(), c].join(' '); if (!want && has) self.className = list().filter((x) => x !== c).join(' '); return want; },
      contains: (c: string) => list().includes(c),
    };
  }
  setAttribute(k: string, v: string) { if (k === 'class') this.className = v; else this.attrs[k] = String(v); if (k === 'hidden') this.hidden = true; }
  getAttribute(k: string): string | null { return k === 'class' ? this.className || null : Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; }
  hasAttribute(k: string) { return this.getAttribute(k) !== null; }
  removeAttribute(k: string) { delete this.attrs[k]; }
  get value(): string {
    if (this.tagName === 'SELECT' && !this._value) { const o = this.options[0]; return o ? o.value : ''; }
    return this._value;
  }
  set value(v: string) { this._value = String(v); }
  get options(): FakeEl[] { return this.children.filter((c): c is FakeEl => c instanceof FakeEl && c.tagName === 'OPTION'); }
  get selectedIndex(): number { const i = this.options.findIndex((o) => o.value === this.value); return i < 0 ? 0 : i; }
  get firstChild(): Node | null { return this.children[0] ?? null; }
  appendChild<T extends Node>(c: T): T { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.children.push(c); return c; }
  removeChild<T extends Node>(c: T): T { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentNode = null; return c; }
  get textContent(): string { return this.children.map((c) => c.textContent).join(''); }
  set textContent(v: string) { this.children.forEach((c) => { c.parentNode = null; }); this.children = []; if (v !== '' && v !== null && v !== undefined) this.appendChild(new FakeText(String(v))); }
  addEventListener(type: string, fn: Listener) { (this.listeners[type] ||= []).push(fn); }
  removeEventListener() { /* not needed */ }
  dispatch(type: string, extra: Record<string, unknown> = {}) {
    const ev = { type, target: this, currentTarget: this, key: '', preventDefault() {}, stopPropagation() {}, ...extra };
    for (const fn of this.listeners[type] ?? []) fn.call(this, ev);
  }
  click() { this.dispatch('click'); }
  // As a browser does: a disabled element, or one inside something hidden, does not take the focus.
  focus() {
    if (!this.doc || this.disabled || this.hasAttribute('disabled')) return;
    for (let n: FakeEl | null = this; n; n = n.parentNode) if (n.hidden) return;
    this.doc.focused = this;
  }
  blur() { if (this.doc && this.doc.focused === this) this.doc.focused = null; }
  scrollIntoView() {} setPointerCapture() {} showModal() { this.open = true; } close() { this.open = false; }
  getBoundingClientRect() { return { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 }; }
  contains(x: unknown): boolean { let n = x as Node | null; while (n) { if (n === this) return true; n = n.parentNode; } return false; }
  closest(sel: string): FakeEl | null { let n: FakeEl | null = this; while (n) { if (matchSel(n, sel)) return n; n = n.parentNode; } return null; }
  all(): FakeEl[] { const out: FakeEl[] = []; const walk = (e: FakeEl) => { for (const c of e.children) if (c instanceof FakeEl) { out.push(c); walk(c); } }; walk(this); return out; }
  querySelectorAll(sel: string): FakeEl[] { return this.all().filter((e) => matchSel(e, sel)); }
  querySelector(sel: string): FakeEl | null { return this.querySelectorAll(sel)[0] ?? null; }
  getContext() {
    return new Proxy({}, { get: (_t, k) => (k === 'measureText' ? (s: string) => ({ width: String(s).length * 7 }) : () => undefined), set: () => true });
  }
}

export interface Page {
  /** The page's localStorage, as the page left it. */
  storage: Record<string, string>;
  /**
   * Every request the page sent, in the order it sent them (fetch and the upload's XMLHttpRequest alike): `said` is
   * "METHOD /path" with no query, `url` the whole address, `body` the JSON body (null for none or a file), and the reply's
   * status and bytes once it came (status 0 until then).
   */
  requests: PageRequest[];
  /** Fire an event at the document, as a drop or a key press that bubbled up would (the page listens there). */
  dispatchDoc: (type: string, extra?: Record<string, unknown>) => void;
  byId: (id: string) => FakeEl;
  /**
   * The element with the keyboard focus, as document.activeElement says: the element last focused while it is still in the
   * page (an element the page drew is in the page while it hangs under one of the page's elements by id), else the body,
   * as in a browser when the focused element is removed.
   */
  active: () => FakeEl;
  /** True when the element is the page's body. */
  isBody: (el: FakeEl | null) => boolean;
  /** Wait until the page has nothing on its way (a held-back request included, unless `held` is false). */
  settle: (opts?: { held?: boolean }) => Promise<void>;
  /** The text of the trace list row of a file: its badge. */
  listBadge: (file: string) => string;
  /** The class of that badge (b-ok is the pass colour, b-bad the fail colour). */
  listBadgeClass: (file: string) => string;
  /** Press a file's row in the trace list (opens it). */
  openRow: (file: string) => void;
  /** The badge of the open trace's row in the cable table, or of the row of a fiber id. */
  cableBadge: (fiberId?: string) => string;
  cableBadgeClass: (fiberId?: string) => string;
  /** The spoken label (aria-label) of a fiber's row in the cable table. */
  cableRowLabel: (fiberId: string) => string;
  /** Press a fiber's row in the cable table (Enter on the row opens that fiber). */
  openCableRow: (fiberId: string) => void;
  /** The badge beside "Verdict" in the fault card, or null when there is none. */
  cardVerdict: () => { text: string; cls: string } | null;
  /** Choose a file in the page's file input, as a person does (it goes through the page's upload queue). */
  upload: (name: string, bytes: Uint8Array) => void;
  /** Press the Feet or Meters switch. */
  setUnit: (u: 'ft' | 'm') => void;
  /** How many listeners the page has on window for an event type. */
  windowListeners: (type: string) => number;
  /** Fire an event at window (as the browser does for beforeunload or focus); returns the event the listeners saw. */
  dispatchWindow: (type: string) => { defaultPrevented: boolean; returnValue: unknown; results: unknown[] };
}

/** One request the page sent (see Page.requests). */
export interface PageRequest { said: string; method: string; url: string; body: unknown; status: number; raw: Buffer }
/** The requests as "METHOD /path" lines, the shape the terms tests compare. */
export const said = (rs: PageRequest[]): string[] => rs.map((r) => r.said);

/** The terms version the stand-in page shell carries, and that its default storage has agreed to. */
export const TEST_TERMS = 'test-terms';

/**
 * Options. `storage` replaces the starting localStorage (by default the browser has agreed to the terms, and the unit is
 * meters); `units` is the unit remembered in it (`bs-units`), also over `storage`; `before` runs before the page script (to
 * fill text the server put in the shell, after the defaults).
 */
export interface PageOptions {
  storage?: Record<string, string>;
  units?: 'ft' | 'm';
  before?: (byId: (id: string) => FakeEl) => void;
  /**
   * A slow or failing link, per request: hold the request `delayMs` before it reaches the app (fetch only), answer it with
   * `status` (and an error body) without sending it, or answer it with `json` (status 200 unless given; on an upload, the
   * json is the body whatever the status). Return undefined to send it as usual.
   */
  link?: (method: string, url: string) => { delayMs?: number; status?: number; json?: unknown } | undefined;
}

/**
 * Load the page against an app (buildApp), with every request sent as the given key. By default the browser has agreed to the
 * terms (the shell's version is TEST_TERMS and bs-terms holds it), so the page is past the terms dialog, and the unit is meters.
 */
export function loadPage(app: { inject: (o: any) => Promise<any> }, key: string, opts: PageOptions = {}): Page {
  const js = readFileSync(process.env.PAGE_JS || join(process.cwd(), 'src/web/static/app.js'), 'utf8');
  const ids = new Map<string, FakeEl>();
  const docListeners: Record<string, Listener[]> = {};
  const focusState: { focused: FakeEl | null } = { focused: null };
  const make = (tag: string) => { const e = new FakeEl(tag); e.doc = focusState; return e; };
  const byId = (id: string) => {
    let e = ids.get(id);
    if (!e) {
      const tag = /^(gr-profile|gr-conn|gr-launch|gr-recv|cmp-with)$/.test(id) ? 'select' : /^(expected|apikey|file|cur-a|cur-b|gr-launch-m|gr-recv-m|t-sor|t-eng|t-ai|gr-ref)$/.test(id) ? 'input' : id === 'note' ? 'textarea' : 'div';
      e = make(tag);
      e.setAttribute('id', id);
      ids.set(id, e);
      if (id === 'gr-launch-mw' || id === 'gr-recv-mw') e.appendChild(make('label'));
    }
    return e;
  };
  for (const u of ['ft', 'm']) byId('u-' + u).setAttribute('data-unit', u);
  const requests: PageRequest[] = [];
  const record = (method: string, url: string, body: unknown): PageRequest => {
    const r: PageRequest = { said: `${method} ${String(url).split('?')[0]}`, method, url, body, status: 0, raw: Buffer.alloc(0) };
    requests.push(r);
    return r;
  };
  const root = make('html');
  const body = make('body');
  const inPage = (el: FakeEl): boolean => {
    let n: FakeEl = el;
    while (n.parentNode) n = n.parentNode;
    return n === body || n === root || ids.get(n.getAttribute('id') ?? '') === n;
  };
  const activeElement = (): FakeEl => (focusState.focused && inPage(focusState.focused) ? focusState.focused : body);
  const document = {
    getElementById: byId,
    createElement: (t: string) => make(t),
    createTextNode: (s: string) => new FakeText(s),
    querySelector: (sel: string) => [...ids.values()].flatMap((e) => [e, ...e.all()]).find((e) => matchSel(e, sel)) ?? null,
    querySelectorAll: (sel: string) => [...ids.values()].flatMap((e) => [e, ...e.all()]).filter((e) => matchSel(e, sel)),
    documentElement: root,
    body,
    get activeElement() { return activeElement(); },
    addEventListener: (t: string, fn: Listener) => { (docListeners[t] ||= []).push(fn); },
  };
  let pending = 0;
  let held = 0;
  const pageOpts = opts;
  const fetch = async (url: string, opts: any = {}) => {
    const method = opts.method || 'GET';
    const rec = record(method, url, typeof opts.body === 'string' ? JSON.parse(opts.body) : opts.body ?? null);
    const link = pageOpts.link?.(method, String(url).split('?')[0]);
    const slow = !!link?.delayMs;
    if (slow) held++; else pending++;
    try {
      if (slow) await new Promise((r) => setTimeout(r, link!.delayMs));
      if (link?.json !== undefined) {
        const status = link.status ?? 200, body = standInStatus(String(url).split('?')[0], JSON.stringify(link.json));
        rec.status = status;
        rec.raw = Buffer.from(body);
        return { ok: status >= 200 && status < 300, status, type: 'basic', headers: { get: () => null }, json: async () => JSON.parse(body), blob: async () => Buffer.from(body) };
      }
      if (link?.status) {
        const body = JSON.stringify({ error: { code: 'test_link', message: `The test link answered ${link.status}.` } });
        rec.status = link.status;
        rec.raw = Buffer.from(body);
        return { ok: false, status: link.status, type: 'basic', headers: { get: () => null }, json: async () => JSON.parse(body), blob: async () => Buffer.from(body) };
      }
      const headers = standInSent({ ...(opts.headers || {}), authorization: `Bearer ${key}` });
      const r = await app.inject({ method, url, headers, payload: opts.body });
      rec.status = r.statusCode;
      rec.raw = r.rawPayload;
      const hdrs = standInTerms(r.headers as Record<string, unknown>);
      const text = standInStatus(String(url).split('?')[0], r.body);
      return {
        ok: r.statusCode >= 200 && r.statusCode < 300, status: r.statusCode, type: 'basic',
        headers: { get: (n: string) => (hdrs[n.toLowerCase()] as string | undefined) ?? null },
        json: async () => JSON.parse(text), blob: async () => r.rawPayload,
      };
    } finally {
      if (slow) held--; else pending--;
    }
  };
  // The stand-in shell carries a stand-in version (TEST_TERMS, or one a test writes) unless a test fills in a version of the
  // served shape (2026-11-27+a1b2c3d4): with a stand-in, the server it stands for reports that same version (X-Terms-Version
  // and /v1/status terms_version), as a real server reports the version its own shell shows. With a served version, what
  // the server (or a test's stubbed status) says is passed on as it is.
  const shellVersion = () => byId('tg-ver').textContent;
  const standIn = () => !/^\d{4}-\d{2}-\d{2}(?:\.\d{1,2})?\+[0-9a-f]{8}$/.test(shellVersion());
  const standInTerms = (h: Record<string, unknown>): Record<string, unknown> => (standIn() && 'x-terms-version' in h ? { ...h, 'x-terms-version': shellVersion() } : h);
  // The other way: the page sends the version its shell shows (X-Terms-Version) and the server refuses a write under another
  // one. A stand-in shell stands for the server's own version, so the header it sends is the server's version: left out
  // here, which the server reads the same (no claim, no check). A served version is sent as it is.
  const standInSent = (h: Record<string, string>): Record<string, string> => {
    if (!standIn() || !('x-terms-version' in h)) return h;
    const { 'x-terms-version': _v, ...rest } = h;
    return rest;
  };
  const standInStatus = (path: string, body: string): string => {
    if (!standIn() || path !== '/v1/status') return body;
    try {
      const j = JSON.parse(body) as Record<string, unknown>;
      return 'terms_version' in j ? JSON.stringify({ ...j, terms_version: shellVersion() }) : body;
    } catch {
      return body;
    }
  };
  const store: Record<string, string> = opts.storage ?? { 'bs-units': 'm', 'bs-terms': TEST_TERMS };
  if (opts.units) store['bs-units'] = opts.units;
  const localStorage = { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => { store[k] = v; }, removeItem: (k: string) => { delete store[k]; } };
  byId('tg-ver').textContent = TEST_TERMS;
  byId('tg-key').hidden = true;
  opts.before?.(byId);
  // The upload goes through XMLHttpRequest (for its progress): a stand-in that records it when sent and sends the file's bytes
  // to the same app. The file is a File (a Blob) or { name, bytes }.
  type UpFile = { name: string; bytes?: unknown; arrayBuffer?: () => Promise<ArrayBuffer> };
  class FormData { file: UpFile | null = null; append(_k: string, f: UpFile) { this.file = f; } }
  class XMLHttpRequest {
    upload: Record<string, (e?: unknown) => void> = {};
    status = 0; responseText = ''; responseURL = ''; timeout = 0;
    onload: (() => void) | null = null; onerror: (() => void) | null = null; onabort: (() => void) | null = null; ontimeout: (() => void) | null = null;
    private method = 'POST'; private url = ''; private hdrs: Record<string, string> = {}; private replyHdrs: Record<string, string> = {};
    open(m: string, url: string) { this.method = m; this.url = url; }
    setRequestHeader(k: string, v: string) { this.hdrs[k.toLowerCase()] = v; }
    getResponseHeader(k: string) { return this.replyHdrs[k.toLowerCase()] ?? null; }
    abort() { this.onabort?.(); }
    send(fd: FormData) {
      const rec = record(this.method, this.url, null);
      pending++;
      const f = fd.file!;
      const url = this.url + (this.url.includes('?') ? '&' : '?') + 'name=' + encodeURIComponent(f.name);
      // The test link answers an upload too (a status, with its json as the error body), without sending it.
      const link = pageOpts.link?.(this.method, String(this.url).split('?')[0]);
      void (async () => {
        try {
          if (link?.status || link?.json !== undefined) {
            const status = link.status ?? 200;
            const body = JSON.stringify(link.json ?? { error: { code: 'test_link', message: `The test link answered ${status}.` } });
            rec.status = status; rec.raw = Buffer.from(body);
            this.status = status; this.responseText = body; this.responseURL = 'http://localhost' + this.url; this.replyHdrs = {};
            this.onload?.();
            return;
          }
          // A Blob has a bytes() method of its own: only the stand-in's own { name, bytes } carries the bytes as data.
          const bytes = f.bytes instanceof Uint8Array ? f.bytes : new Uint8Array(await f.arrayBuffer!());
          const r = await app.inject({ method: this.method, url, headers: standInSent({ ...this.hdrs, authorization: `Bearer ${key}`, 'content-type': 'application/octet-stream' }), payload: Buffer.from(bytes) });
          rec.status = r.statusCode; rec.raw = r.rawPayload;
          this.status = r.statusCode; this.responseText = r.body; this.responseURL = 'http://localhost' + this.url; this.replyHdrs = standInTerms(r.headers as Record<string, unknown>) as Record<string, string>;
          this.upload.onload?.();
          this.onload?.();
        } finally {
          pending--;
        }
      })();
    }
  }
  const winListeners: Record<string, Listener[]> = {};
  const window = {
    matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }), devicePixelRatio: 1,
    addEventListener: (t: string, fn: Listener) => { (winListeners[t] ||= []).push(fn); },
    removeEventListener: (t: string, fn: Listener) => { winListeners[t] = (winListeners[t] ?? []).filter((x) => x !== fn); },
  };
  const getComputedStyle = () => ({ getPropertyValue: () => '' });
  const location = { hash: '', pathname: '/', search: '', href: 'http://localhost/', reload() {} };
  const history = { replaceState() {} };
  new Function('window', 'document', 'fetch', 'localStorage', 'getComputedStyle', 'location', 'history', 'XMLHttpRequest', 'FormData', js)(window, document, fetch, localStorage, getComputedStyle, location, history, XMLHttpRequest, FormData);
  const settle = async (o: { held?: boolean } = {}) => {
    let quiet = 0;
    const busy = () => pending + (o.held === false ? 0 : held);
    for (let i = 0; i < 200 && quiet < 4; i++) { await new Promise((r) => setTimeout(r, 50)); quiet = busy() === 0 ? quiet + 1 : 0; }
  };
  const find = (el: FakeEl, pred: (e: FakeEl) => boolean) => el.all().find(pred) ?? null;
  const cls = (e: FakeEl, c: string) => e.className.split(/\s+/).includes(c);
  const rowOf = (file: string) => byId('session-list').children.find((c) => c instanceof FakeEl && c.textContent.includes(file)) as FakeEl | undefined;
  const badgeOf = (file: string) => { const li = rowOf(file); return li ? find(li, (e) => cls(e, 'badge')) : null; };
  const cableRow = (fiberId?: string) => find(byId('cable-out'), (e) => e.tagName === 'TR' && (fiberId === undefined ? cls(e, 'is-sel') : !!e.children.find((td) => td instanceof FakeEl && cls(td, 'k-f') && td.textContent.replace(/open$/, '') === fiberId)));
  const cableBadgeEl = (fiberId?: string) => {
    const row = cableRow(fiberId);
    const td = row ? find(row, (e) => cls(e, 'k-pf')) : null;
    return td ? find(td, (e) => cls(e, 'badge')) : null;
  };
  return {
    byId, settle, storage: store, requests, active: activeElement, isBody: (el) => el === body,
    dispatchDoc: (type, extra = {}) => {
      const ev = { type, target: document.body, currentTarget: document, key: '', preventDefault() {}, stopPropagation() {}, ...extra };
      for (const fn of docListeners[type] ?? []) fn(ev);
    },
    listBadge: (file) => { const b = badgeOf(file); return b ? b.textContent : '(no row)'; },
    listBadgeClass: (file) => { const b = badgeOf(file); return b ? b.className : '(no row)'; },
    openRow: (file) => {
      const li = rowOf(file);
      const btn = li ? find(li, (e) => e.className.split(/\s+/).includes('trow')) : null;
      if (!btn) throw new Error('no row for ' + file);
      btn.click();
    },
    cableBadge: (fiberId) => { const b = cableBadgeEl(fiberId); return b ? b.textContent : '(no row)'; },
    cableBadgeClass: (fiberId) => { const b = cableBadgeEl(fiberId); return b ? b.className : '(no row)'; },
    cableRowLabel: (fiberId) => cableRow(fiberId)?.getAttribute('aria-label') ?? '(no row)',
    openCableRow: (fiberId) => {
      const row = cableRow(fiberId);
      if (!row) throw new Error('no cable row for ' + fiberId);
      row.click();
    },
    cardVerdict: () => {
      const els = byId('ai-out').all();
      const i = els.findIndex((e) => e.tagName === 'DT' && e.textContent === 'Verdict');
      const dd = i >= 0 ? els.slice(i + 1).find((e) => e.tagName === 'DD') : undefined;
      const b = dd ? find(dd, (e) => cls(e, 'badge')) : null;
      return b ? { text: b.textContent, cls: b.className } : null;
    },
    upload: (name, bytes) => {
      const input = byId('file');
      input.dispatch('change', { target: Object.assign(input, { files: [{ name, size: bytes.length, bytes }] }) });
    },
    setUnit: (u) => byId('u-' + u).click(),
    windowListeners: (type) => (winListeners[type] ?? []).length,
    dispatchWindow: (type) => {
      const ev = { type, defaultPrevented: false, returnValue: undefined as unknown, results: [] as unknown[], preventDefault() { ev.defaultPrevented = true; }, stopPropagation() {} };
      for (const fn of winListeners[type] ?? []) ev.results.push(fn(ev as never));
      return ev;
    },
  };
}
