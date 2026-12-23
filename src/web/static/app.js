/* BackScatteR web page. Plain JS, no dependencies. The API key lives in a variable and is never stored; the only things kept
   in localStorage are the terms version agreed to, that the storage notice was closed, and the display unit and theme choice
   (the last two optional), all wrapped in try / catch and listed in the Legal dialog's section 3. */
(function () {
  'use strict';

  var state = {
    key: '',
    status: null,
    traceId: null,
    trace: null,
    fault: null,
    samples: null,
    view: null,
    showSor: true,
    showEng: true,
    selEvent: null,
    busy: false,
    source: null,
    // the OTDR workbench
    session: [],                           // traces loaded in this tab
    profiles: null,
    grade: null,                           // last POST /grade answer for the open trace
    gradeErr: null,
    grading: false,
    quality: null,                         // shot-quality findings shown under the plot
    qualityGet: null,
    cur: { a: null, b: null, active: 'a' }, // cursors, display m
    meas: {},                              // cursor tool -> /measure answer
    added: null,                           // last hand-added event answer
    stepsOpen: false,
    overlay: null,                         // a second trace drawn on the plot
    compare: null,
    compareErr: null,
    cable: null,
    connTouched: false,
    flashEvent: null,
    finding: null,                         // the one fault finding the bar, the card, the table and the plot show
    findingStale: false,                   // labels, events or the expected length changed after it
    gradeStale: false,                     // grade settings changed after the last grade
    forms: {},                             // trace id -> { note, expM }: the tech note and expected length per trace
    expKept: {},                           // trace id -> the expected length (m) the server keeps for it, or null
    expSync: null,                         // { id, m, p }: the write taking an edited box to the server (m: the length sent)
    expDirty: {},                          // trace id -> true while the box holds an edit the server has not confirmed
    expEdits: {},                          // trace id -> how many edits the person made in its box (tells a superseded reply apart)
    expUnsent: {},                         // trace id -> an edited length whose write failed (shown again, sent at the next action)
    restored: {},                          // trace id -> what a re-upload brought back (hand-added events, labels)
    dropped: {},                           // trace id -> labels the server could not keep when the file was stored again
    ask: null,                             // last /v1/ask answer, kept so a unit change can redraw it
    review: null,                          // last AI second opinion for the open trace (advisory; nothing reads it back)
    reviewBusy: false, reviewCtl: null, reviewErr: null, reviewNote: null, reviewGone: false, reviewExpected: undefined,
    reviewPicTry: 0, reviewPicDone: false,
    showAi: true,                          // AI markers on the plot
    askDetUnit: null,                      // the unit its deterministic parts were last written in (after a no-AI re-read)
    askExpected: undefined,                // the expected length (m) that answer was asked with
    evNoteFn: null,                        // builds the note under the Events heading, so a unit change can rewrite it
    rov: null,                             // the event row that is the table's tab stop
    askUnit: null,                         // the unit that answer was written in
    unit: 'ft',                            // display unit: ft | m (everything stays in meters inside)
    theme: 'system'                        // system | light | dark
  };

  // Chart colors and fonts live in PAL, in the trace plot section below.
  var ROLES = [
    ['launch', 'launch cable end'], ['patch', 'connector / patch'], ['splice', 'splice'], ['splitter', 'splitter'],
    ['bend', 'bend'], ['fault', 'break / fault'], ['end', 'far end of the fiber'], ['ghost', 'not real (ghost)']
  ];
  var ROLE_WORD = {};
  ROLES.forEach(function (r) { ROLE_WORD[r[0]] = r[1]; });
  var $ = function (id) { return document.getElementById(id); };

  // ───────────────────────── helpers ─────────────────────────
  function h(tag, props) {
    var el = document.createElement(tag);
    if (props) {
      for (var k in props) {
        if (!Object.prototype.hasOwnProperty.call(props, k)) continue;
        var v = props[k];
        if (v === null || v === undefined || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'text') el.textContent = v;
        else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), v);
        else el.setAttribute(k, v === true ? '' : String(v));
      }
    }
    for (var i = 2; i < arguments.length; i++) add(el, arguments[i]);
    return el;
  }
  function add(el, c) {
    if (c === null || c === undefined || c === false) return;
    if (Array.isArray(c)) { c.forEach(function (x) { add(el, x); }); return; }
    el.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
  }
  function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); return el; }
  function fmt(v, d) {
    if (v === null || v === undefined || typeof v !== 'number' || !isFinite(v)) return '-';
    d = d || 0;
    if (Math.abs(v) < 0.5 * Math.pow(10, -d)) v = 0;
    return v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
  }
  // <format>
  // Distances. Everything inside the page is meters; these turn meters into the chosen display unit and back.
  // Feet: 0 decimals with thousands separators, 1 decimal under 100 ft, "(x.xx mi)" appended at 1 mile or more when asked.
  // Meters: 1 decimal, kilometers with 3 decimals from 10 km.
  var M_PER_FT = 0.3048, FT_PER_MI = 5280;
  function fixedNum(v, d) {
    var s = v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
    return /^-0(\.0+)?$/.test(s) ? s.slice(1) : s;
  }
  function formatDistance(m, unit, withMiles) {
    if (typeof m !== 'number' || !isFinite(m)) return '-';
    if (unit === 'm') return Math.abs(m) >= 10000 ? fixedNum(m / 1000, 3) + ' km' : fixedNum(m, 1) + ' m';
    var ft = m / M_PER_FT, a = Math.abs(ft);
    var s = (Math.round(a * 10) / 10 < 100 ? fixedNum(ft, 1) : fixedNum(ft, 0)) + ' ft';
    if (withMiles && a >= FT_PER_MI) s += ' (' + fixedNum(ft / FT_PER_MI, 2) + ' mi)';
    return s;
  }
  function toDisplay(m, unit) { return unit === 'ft' ? m / M_PER_FT : m; }
  function fromDisplay(v, unit) { return unit === 'ft' ? v * M_PER_FT : v; }
  // The number for an input box: one decimal at most, no trailing zeros.
  function inputValue(m, unit) { return String(Math.round(toDisplay(m, unit) * 10) / 10); }
  // </format>
  // <convert>
  // Text the server wrote in one unit ("1,234 ft (0.23 mi)", "1,234.5 m", "12.346 km") written in another. Only a number followed by
  // ft, m or km is touched, so dB/km, nm and ns stay. Used for text kept on screen across a unit change.
  var UNIT_TEXT = /((?:-|(?<!\d)(?<!\d,+))\d[\d,]*(?:\.\d+)?) (km|m|ft)\b( \([\d,.]+ mi\))?(?![/\w-])/g;
  function convertText(text, from, to) {
    if (!from || from === to || typeof text !== 'string') return text;
    return text.replace(UNIT_TEXT, function (all, num, unit, mi) {
      var v = Number(num.replace(/,/g, ''));
      if (!isFinite(v)) return all;
      if (unit === 'km') v *= 1000;
      else if (unit === 'ft') v *= M_PER_FT;
      return formatDistance(v, to, !!mi);
    });
  }
  // </convert>
  // <ids>
  // One display ID per event, the same on the chart, its legend, the events table, the result area and the fault card: O3 for the
  // OTDR's own event sor-3 (its number on the instrument), E2 for the engine's eng-2, M1 for a hand-added man-1. The API id stays in
  // the data attributes and the requests. Server sentences name events by API id, so idText rewrites those tokens for display.
  function dispId(id) {
    var m = /^(sor|eng|man)-(\d+)$/.exec(String(id || ''));
    return m ? { sor: 'O', eng: 'E', man: 'M' }[m[1]] + m[2] : String(id || '');
  }
  function idText(text) {
    return typeof text === 'string' ? text.replace(/\b(sor|eng|man)-(\d+)\b/g, function (all) { return dispId(all); }) : text;
  }
  // </ids>
  function D(m) { return formatDistance(m, state.unit, false); }
  function DM(m) { return formatDistance(m, state.unit, true); }
  // <basis>
  // Which scale a distance is on. The chart, its axis and the cursors use the OTDR's own scale (from the OTDR port, as on the
  // instrument). A sentence gives the distance past the launch cable, and says what the OTDR reads when it also shows that.
  // With no detected launch cable the two are the same, so a plain number is enough.
  function launchOffsetM(t) { return t && t.launch && t.launch.detected && typeof t.launch.xM === 'number' && t.launch.xM > 0 ? t.launch.xM : 0; }
  function basisPos(m, launchM) {
    if (!(launchM > 0)) return D(m);
    return D(Math.max(0, m - launchM)) + ' past the launch cable (the OTDR reads ' + D(m) + ')';
  }
  // The Traces list row: the far end past the launch cable when the server's length is shorter than the end, else the end.
  function traceRowEnds(endM, lengthM) {
    if (typeof endM !== 'number') return '';
    if (typeof lengthM === 'number' && endM - lengthM > 0.05) return 'ends at ' + D(lengthM) + ' past the launch cable';
    return 'ends at ' + D(endM);
  }
  // </basis>
  function toDisp(m) { return toDisplay(m, state.unit); }
  function fromDisp(v) { return fromDisplay(v, state.unit); }
  function unitWord() { return state.unit === 'ft' ? 'feet' : 'meters'; }
  var mText = D;
  // A pass / fail / not graded badge.
  function pfBadge(pass, wordNg) { return h('span', { class: 'badge ' + (pass === null ? 'b-neutral' : pass ? 'b-ok' : 'b-bad'), text: pass === null ? (wordNg || 'Not graded') : pass ? 'Pass' : 'Fail' }); }
  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : (many || one + 's')); }
  function round1(x) { return Math.round(x * 10) / 10; }
  function inkOf(nm) { return PAL.lambda[nm] || PAL.trace; }
  function stepNum(v) {
    if (typeof v !== 'number' || !isFinite(v)) return '-';
    var a = Math.abs(v);
    return fmt(v, a >= 100 ? 1 : a >= 1 ? 3 : a >= 0.001 || a === 0 ? 4 : 6);
  }
  function norm(s) { return String(s || '').trim().toLowerCase(); }
  function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  // An error box. With a retry function it gets a Retry button that runs the failed action again.
  function errBox(msg, retry) {
    var box = h('div', { class: 'errbox', role: 'alert' }, h('span', { class: 'errmsg', text: msg }));
    if (typeof retry === 'function') box.appendChild(h('button', { type: 'button', class: 'btn small', text: 'Retry', onclick: function () { retry(); } }));
    return box;
  }
  // A small "working" line with a spinner, for lists and table bodies.
  function waitLine(text) { return h('span', { class: 'loading-row', role: 'status' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), text); }
  // LSA, ORL and FDP are explained where they appear (hover or long-press the dotted word) and in the cursor panel.
  var TERMS = {
    LSA: 'Least-squares approximation: a straight line fitted to the trace, used to read loss per km and the loss of a splice.',
    ORL: 'Optical return loss: how much of the light comes back to the OTDR. A bigger number means less comes back.',
    FDP: 'Fiber distribution point: the patch panel where the fiber under test starts, just past the launch cable.'
  };
  function termify(text) {
    var out = [];
    idText(String(text === null || text === undefined ? '' : text)).split(/\b(LSA|ORL|FDP)\b/).forEach(function (part, i) {
      if (i % 2) out.push(h('abbr', { class: 'term', title: TERMS[part], text: part }));
      else if (part) out.push(part);
    });
    return out;
  }
  // One line per term used in these texts, spelled out, for readers who cannot hover.
  function termNote(texts) {
    var all = texts.join(' '), found = ['LSA', 'ORL', 'FDP'].filter(function (t) { return new RegExp('\\b' + t + '\\b').test(all); });
    if (!found.length) return null;
    return h('p', { class: 'ai-meta' }, found.map(function (t, i) { return (i ? ' ' : '') + t + ' means ' + TERMS[t].charAt(0).toLowerCase() + TERMS[t].slice(1); }).join(''));
  }
  function warnList(items) {
    var ul = h('ul', { class: 'warnings' });
    items.forEach(function (w) { ul.appendChild(h('li', null, termify(w))); });
    return ul;
  }
  function stepList(steps) {
    var ol = h('ol', { class: 'math' });
    (steps || []).forEach(function (s) {
      var val = s.value === null || s.value === undefined ? '-' : s.unit === 'm' ? D(s.value) : stepNum(s.value) + ' ' + (s.unit || '');
      ol.appendChild(h('li', null, h('strong', { text: s.step }), ': ' + val, s.note ? h('span', { class: 'n', text: ' (' + s.note + ')' }) : null));
    });
    return ol;
  }

  // Requests: the API key when there is one, and same-origin credentials for a sign-in gate. A redirect
  // means the gate's session ended and it is sending the browser to the sign-in page.
  // Every API call says which unit the person chose, so the words and files the server writes (answers, next
  // steps, grading, comparisons, CSV, PDF) use it too. Numbers in the JSON stay in meters.
  function withUnit(path) {
    return /^\/v1\//.test(path) ? path + (path.indexOf('?') >= 0 ? '&' : '?') + 'units=' + state.unit : path;
  }
  function send(path, opts) {
    opts = opts || {};
    var method = opts.method || (opts.form || opts.json !== undefined ? 'POST' : 'GET');
    if (termsHold(method, path)) return Promise.reject(termsError());
    var headers = { 'accept': opts.accept || 'application/json' };
    if (state.key) headers['authorization'] = 'Bearer ' + state.key;
    // The terms this page shows and the person agreed to: the server refuses a write made under other terms (409
    // terms_outdated), and its answer's X-Terms-Version then asks again (noteTermsOnServer).
    if (termsVersion()) headers['x-terms-version'] = termsVersion();
    var body;
    if (opts.form) body = opts.form;
    else if (opts.json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(opts.json); }
    return fetch(withUnit(path), { method: opts.method || (body ? 'POST' : 'GET'), headers: headers, body: body, credentials: 'same-origin', redirect: 'manual', cache: 'no-store', signal: opts.signal })
      .then(function (res) {
        if (res.headers && res.headers.get) noteTermsOnServer(res.headers.get('x-terms-version'));
        if (res.type === 'opaqueredirect' || res.status === 0) {
          var r = new Error('Your sign-in has ended. Reload the page to sign in again.');
          r.status = 401;
          r.code = 'signin_required';
          throw r;
        }
        if (res.ok) return res;
        return res.json().catch(function () { return {}; }).then(function (data) {
          var e = new Error((data && data.error && data.error.message) || ('HTTP ' + res.status));
          e.status = res.status;
          e.code = data && data.error && data.error.code;
          var ra = Number(res.headers.get('retry-after'));
          if (ra > 0) e.retryAfter = ra;
          if (e.code === 'trace_not_found') noteGone(e, path);
          throw e;
        });
      });
  }
  function api(path, opts) {
    return send(path, opts).then(function (res) {
      if (res.status === 204) return null;
      return res.json().catch(function () { return {}; });
    });
  }
  // A file from the API (PDF, CSV, .sor): fetched with the same auth as api(), then saved from a blob,
  // because a plain link cannot send an API key.
  function download(path, opts, fallbackName) {
    opts = opts || {};
    opts.accept = '*/*';
    return send(path, opts).then(function (res) {
      if (opts.onReply) opts.onReply(res);
      var cd = res.headers.get('content-disposition') || '';
      var m = /filename="?([^";]+)"?/i.exec(cd);
      var name = String(m ? m[1] : fallbackName).replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 120) || fallbackName;
      return res.blob().then(function (blob) { saveBlob(blob, name); return name; });
    });
  }
  function saveBlob(blob, name) {
    var url = URL.createObjectURL(blob);
    var a = h('a', { href: url, download: name, hidden: true });
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(url); if (a.parentNode) a.parentNode.removeChild(a); }, 4000);
  }
  // Retry once or twice when the rate limit says to wait (batch uploads).
  function withRetry(fn, tries) {
    return fn().catch(function (err) {
      if (err.status === 429 && tries > 0) return wait(Math.min(30, err.retryAfter || 2) * 1000).then(function () { return withRetry(fn, tries - 1); });
      throw err;
    });
  }

  // A 404 trace_not_found: the server no longer holds the trace (it expired, or the oldest were removed at the cap). Say which file,
  // in plain words, instead of the raw id, and mark its row so the list offers to upload it again or remove it.
  function goneText(name) {
    var st = state.status || {}, ttl = st.store && st.store.ttl_min ? st.store.ttl_min : 60, cap = st.limits && st.limits.trace_max_per_key ? st.limits.trace_max_per_key : 200;
    if (inDatabase(st)) return (name ? name : 'This trace') + ' is no longer on the server. Traces are kept ' + keptDays(st) + ' after their last upload, unless they are deleted sooner.';
    return (name ? name : 'This trace') + ' is no longer on the server. Traces expire after ' + ttl + ' minutes, and the oldest are removed when you reach ' + cap + '.';
  }
  // With a database (store.persist "database") traces are kept a number of days, and at the per-person limit a new upload
  // is refused (409 quota_exceeded), never made room for. Without one they expire after minutes and the oldest is dropped.
  function inDatabase(st) { return !!(st && st.store && st.store.persist === 'database'); }
  function onDisk(st) { return !!(st && st.store && st.store.persist === 'disk'); }
  function keptDays(st) {
    var d = Math.round((st && st.store && st.store.ttl_min ? st.store.ttl_min : 525600) / 1440);
    return d + (d === 1 ? ' day' : ' days');
  }
  function noteGone(e, path) {
    var m = /^\/v1\/traces\/([0-9a-f]{6,})/.exec(path || '') || /\bNo trace ([0-9a-f]{6,})/.exec(e.message || '');
    var ent = m ? sessionEntry(m[1]) : null;
    if (ent && !ent.gone) { ent.gone = true; renderSoon(); }
    e.traceId = m ? m[1] : null;
    e.message = goneText(ent ? ent.fileName : '');
  }

  // A 401 means an API key is needed (the server is in API-key mode), or, behind a sign-in gate, that the sign-in ended.
  function needKey(err) {
    if (!err || err.status !== 401) return false;
    if (err.code === 'signin_required') {
      signedOut(err.message);
      return true;
    }
    $('keyform').hidden = false;
    $('apikey').classList.add('need');
    if (termsGateTakesKey()) return true;
    $('apikey').focus();
    return true;
  }
  function signedOut(msg) {
    statusView.signedOut = msg || 'Reload the page to sign in again.';
    renderStatus();
  }

  // ───────────────────────── header status ─────────────────────────
  // One "Status" dropdown. Each row is { label, value, level: ok | warn | bad | '', why }. The dot shows the worst level.
  var statusView = { rows: null, failed: false, signedOut: null };
  function authRow(a) {
    if (a.mode === 'proxy' && a.via === 'gate') {
      var through = { alb: 'the AWS load balancer', cloudflare: 'Cloudflare Access', iap: 'Google IAP', oidc: 'the sign-in proxy' }[a.gate] || 'the sign-in gate';
      return { label: 'Signed in', value: a.user || 'Signed in', level: 'ok', why: 'Signed in' + (a.name ? ' as ' + a.name : '') + ' through ' + through + '.' };
    }
    if (a.mode === 'local') return { label: 'Signed in', value: 'This computer', level: '', why: 'No sign-in: this server only answers to this computer.' };
    if (a.mode === 'lan') return { label: 'Signed in', value: 'Home network', level: '', why: 'No sign-in: this server answers devices on the home network only.' };
    if (a.mode === 'disabled') return { label: 'Signed in', value: 'Sign-in off', level: 'warn', why: 'Sign-in is turned off on this server.' };
    return { label: 'Signed in', value: 'API key accepted', level: 'ok', why: a.key_id ? 'API key ' + a.key_id : null };
  }
  function statusRows(s) {
    var rows = [authRow(s.auth)];
    if (s.ai.provider === 'off') rows.push({ label: 'AI', value: 'Off', level: '', why: 'Answers come from the trace analysis only.' });
    else {
      var model = String(s.ai.model || '').replace(/^openai\./, '');
      var who = s.ai.provider === 'anthropic' ? 'Claude' : s.ai.provider === 'bedrock_mantle' ? 'Bedrock' : String(s.ai.provider);
      rows.push({ label: 'AI', value: who + (model ? ' (' + model + ')' : ''), level: 'ok' });
    }
    if (s.store && typeof s.store.held === 'number' && s.limits && typeof s.limits.trace_max_per_key === 'number') {
      var full = s.store.held >= s.limits.trace_max_per_key;
      rows.push({ label: 'Your traces', value: s.store.held + ' of ' + s.limits.trace_max_per_key, level: full ? 'warn' : '', why: full ? (inDatabase(s) ? 'At the limit: a new upload is refused until you delete one of your traces.' : 'At the limit: a new upload pushes out your oldest trace.') : '' });
    }
    // With a database the server may also cap the bytes one person keeps (TRACE_BYTES_PER_PERSON; 0 or absent: no cap).
    var capBytes = s.limits ? s.limits.trace_bytes_per_person : undefined;
    if (typeof capBytes === 'number' && isFinite(capBytes) && capBytes > 0) rows.push({ label: 'Storage', value: 'up to ' + bytesText(capBytes), level: '', why: '' });
    return rows;
  }
  function renderStatus() {
    var v = statusView, panel = clear($('status-panel')), rows = v.rows || [], level, label;
    if (v.signedOut) rows = [{ label: 'Signed in', value: 'Signed out', level: 'bad', why: v.signedOut, reload: true }].concat(rows.filter(function (r) { return r.label !== 'Signed in'; }));
    if (!rows.length) {
      panel.appendChild(h('p', { class: 'note-line', text: 'Checking the server...' }));
    } else {
      var dl = h('dl');
      rows.forEach(function (r) {
        dl.appendChild(h('div', { class: 'status-row' },
          h('dt', { text: r.label }),
          h('dd', { class: r.level ? 't-' + r.level : null, text: r.value }),
          r.why ? h('span', { class: 'note', text: r.why }) : null,
          r.reload ? h('button', { class: 'btn small', type: 'button', text: 'Reload to sign in', onclick: function () { location.reload(); } }) : null));
      });
      panel.appendChild(dl);
    }
    var bad = rows.filter(function (r) { return r.level === 'bad'; }).length;
    var warn = rows.filter(function (r) { return r.level === 'warn'; }).length;
    if (!rows.length) { level = ''; label = 'Checking'; }
    else if (v.failed || bad) { level = 'bad'; label = v.signedOut ? 'Signed out' : 'Unavailable'; }
    else if (warn) { level = 'warn'; label = warn + (warn === 1 ? ' item not ready' : ' items not ready'); }
    else { level = 'ok'; label = 'Ready'; }
    var st = $('status-text');
    st.className = 'state' + (level ? ' t-' + level : '');
    st.textContent = label;
  }
  function closeStatus(refocus) {
    var d = $('status');
    if (!d.open) return;
    d.open = false;
    if (refocus) $('status-sum').focus();
  }
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && $('status').open) { e.preventDefault(); closeStatus(true); }
  });
  document.addEventListener('click', function (e) { if (!$('status').contains(e.target)) closeStatus(false); });
  // Settings (phones only; wider windows show units and theme in the bar): a disclosure button for the units and theme panel.
  function setPrefs(open, refocus) {
    $('prefs-btn').setAttribute('aria-expanded', String(open));
    $('prefs').classList.toggle('open', open);
    if (!open && refocus) $('prefs-btn').focus();
  }
  $('prefs-btn').addEventListener('click', function () { setPrefs($('prefs-btn').getAttribute('aria-expanded') !== 'true'); });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && $('prefs').classList.contains('open')) { e.preventDefault(); setPrefs(false, true); }
  });
  document.addEventListener('click', function (e) { if (!$('prefs').contains(e.target) && !$('prefs-btn').contains(e.target)) setPrefs(false, false); });
  $('prefs').addEventListener('focusout', function (e) { if (e.relatedTarget && !$('prefs').contains(e.relatedTarget) && e.relatedTarget !== $('prefs-btn')) setPrefs(false, false); });
  $('status').addEventListener('focusout', function (e) { if (e.relatedTarget && !$('status').contains(e.relatedTarget)) closeStatus(false); });

  function loadStatus() {
    return api('/v1/status').then(function (s) {
      setStatus(s);
      state.reviewGone = false;
      renderReview();
      // With no choice made in this browser, start in the server's unit (DEFAULT_UNITS); the choice is not saved.
      if (!recall('bs-units') && s.config && (s.config.defaultUnits === 'ft' || s.config.defaultUnits === 'm')) setUnit(s.config.defaultUnits, true);
      $('apikey').classList.remove('need');
      // The key box only where a key is how you get in.
      $('keyform').hidden = !(s.auth.mode === 'apikey' || s.auth.via === 'key');
      $('ver').textContent = 'v' + s.version;
      statusView.rows = statusRows(s);
      statusView.signedOut = null;
      statusView.failed = false;
      renderStatus();
      $('ai-hint').textContent = s.ai.provider === 'off' ? '' : 'AI: ' + String(s.ai.model || '').replace(/^openai\./, '');
      // The note about the AI only when there is one.
      $('ask-note').hidden = s.ai.provider === 'off';
      $('file-hint').textContent = 'max ' + s.limits.max_upload_mb + ' MB per file';
      renderDrop();
      loadProfiles();
      restoreTraces();
    }).catch(function (err) {
      var t = err.code === 'signin_required' ? 'Signed out' : err.status === 401 ? 'API key needed' : err.code === 'account_not_allowed' ? 'Not allowed' : err.status === 503 ? 'Sign-in unavailable' : 'Offline';
      statusView.rows = err.code === 'signin_required' ? [] : [{ label: 'Server', value: t, level: 'bad', why: err.message }];
      statusView.failed = true;
      renderStatus();
      needKey(err);
    });
  }

  // After a reload the server still holds this key's traces: list them again (and open the one used last).
  function traceRowEntry(t) {
    return { id: t.id, state: 'ok', fileName: t.file_name, nm: t.wavelength_nm, n: t.points, endM: t.end_m, lengthM: t.length_m, cableId: t.cable_id, fiberId: t.fiber_id, locationA: t.location_a, locationB: t.location_b, source: null, pf: t.graded && !isNotGraded(t.graded) ? !!t.graded.pass : null, gp: t.graded ? !!t.graded.pass : null, ng: isNotGraded(t.graded), brk: false, file: null, gone: false };
  }
  var restoreTried = false;
  function restoreTraces() {
    if (restoreTried || !termsOk) return; // listed once the terms are agreed (the agreement calls loadStatus again)
    restoreTried = true;
    api('/v1/traces').then(function (r) {
      var rows = (r && r.traces) || [], last = null;
      rows.forEach(function (t) {
        if (!last || String(t.last_used_at) > String(last.last_used_at)) last = t;
        if (sessionEntry(t.id)) return;
        state.session.push(traceRowEntry(t));
      });
      if (!rows.length) return;
      renderSession();
      renderCompareForm();
      if (!state.traceId && last) return openTrace(last.id);
    }).catch(function (err) { restoreTried = false; needKey(err); });
  }

  $('keyform').addEventListener('submit', function (e) {
    e.preventDefault();
    state.key = $('apikey').value.trim();
    loadStatus().then(function () { if (state.traceId) refreshTrace(); });
  });

  // ───────────────────────── upload ─────────────────────────
  // <queue>
  // The upload queue. At most opts.max uploads run at once (default 2, under the server's ANALYZE_PER_KEY of 4). Starts are paced:
  // opts.paceMs() is the least time between two starts (0 or no function: none), and opts.paceBurst starts may go at once, so a
  // big batch stays under the server's rate limit instead of running into it. A 429, or a 503 "analyzer busy", still happens
  // now and then (other tabs share the key's limit): it pauses the WHOLE queue for the server's Retry-After, widens the pace, and
  // the file goes again, up to 6 times; a retried 429 is a wait, never a failure. A 408 "body stalled" (the server stopped
  // receiving the file: nothing arrived for a while, or it came too slowly) is a wait too: the line pauses a few seconds and
  // that file goes again, up to opts.maxStalls times (default 2), then it is an error that names the file. Every file keeps its own
  // state: queued, uploading, analyzing, done, error, canceled or skipped. Cancel aborts an upload in flight; Retry puts an error
  // or a canceled file back in the line. No page code in here: opts.send(item, ctx) does the request, opts.setTimer / clearTimer
  // default to the globals, opts.now to Date.now, opts.onChange(items) draws, opts.onIdle(doneItems) runs when the line empties.
  function makeUploadQueue(opts) {
    var max = opts.max || 2, maxTries = opts.maxTries === undefined ? 6 : opts.maxTries;
    var maxStalls = opts.maxStalls === undefined ? 2 : opts.maxStalls, STALL_WAIT_S = 3;
    var setT = opts.setTimer || function (f, ms) { return setTimeout(f, ms); };
    var clearT = opts.clearTimer || function (t) { clearTimeout(t); };
    var nowMs = opts.now || function () { return Date.now(); };
    var items = [], seq = 0, pauseTimer = null, pausedUntil = 0, pauseWhy = '', paceTimer = null, finished = [], idlePending = false;
    var paceTokens = null, paceAt = 0, paceScale = 1;
    function live(it) { return it.state === 'uploading' || it.state === 'analyzing'; }
    function active() { return items.filter(live).length; }
    function waiting() { return items.filter(function (it) { return it.state === 'queued'; }).length; }
    function notify() { if (opts.onChange) opts.onChange(items); }
    function retriable(err) {
      return !!err && (err.status === 429 || (err.status === 503 && (err.code === 'analyzer_busy' || err.code === 'busy' || err.code === 'uploads_busy')));
    }
    function stalled(err) { return !!err && err.status === 408 && err.code === 'body_stalled'; }
    // Pause the whole line until the server's Retry-After has passed; a shorter pause never cuts a longer one short.
    // why: 'limit' (the server's upload limit) or 'stall' (a file goes again after a stall), for the words on the page.
    function pause(ms, why) {
      var until = nowMs() + ms;
      if (pauseTimer !== null) {
        if (until <= pausedUntil) return;
        clearT(pauseTimer);
      }
      pausedUntil = until;
      pauseWhy = why || 'limit';
      pauseTimer = setT(function () {
        pauseTimer = null;
        pausedUntil = 0;
        // After the server's limit its bucket is empty, so no burst; a stall says nothing about the bucket.
        if (pauseWhy === 'limit') { paceTokens = 0; paceAt = nowMs(); }
        pauseWhy = '';
        items.forEach(function (it) { if (it.state === 'queued') it.note = ''; });
        pump();
        notify();
        checkIdle();
      }, ms);
    }
    // Time to wait before the next start, 0 when one may go now (and then it is spent).
    function paceWait() {
      var g = opts.paceMs ? opts.paceMs() * paceScale : 0;
      if (!(g > 0)) return 0;
      var t = nowMs(), burst = (typeof opts.paceBurst === 'function' ? opts.paceBurst() : opts.paceBurst) || 1;
      paceTokens = paceTokens === null ? burst : Math.min(burst, paceTokens + (t - paceAt) / g);
      paceAt = t;
      if (paceTokens >= 1) { paceTokens -= 1; return 0; }
      return Math.max(50, Math.ceil((1 - paceTokens) * g));
    }
    function settle(it) {
      if (it.state === 'done') {
        finished.push(it);
        items.splice(items.indexOf(it), 1);
      }
      pump();
      notify();
      checkIdle();
    }
    function fail(it, err) {
      if (err && err.name === 'AbortError') { it.state = 'canceled'; it.note = ''; it.err = null; return settle(it); }
      if (retriable(err) && it.tries < maxTries) {
        var s = Math.max(1, Math.min(30, Math.ceil(err.retryAfter || 2)));
        it.tries++;
        it.state = 'queued';
        it.progress = 0;
        it.note = 'Waiting ' + s + ' s for the server\'s upload limit, then it goes again.';
        paceScale = Math.min(4, paceScale * 1.5);
        pause(s * 1000, 'limit');
        return settle(it);
      }
      // A stall is not the server's limit, so the pace stays as it is; the wait is short (no Retry-After comes with a 408).
      if (stalled(err) && it.stalls < maxStalls) {
        var w = Math.max(1, Math.min(30, Math.ceil(err.retryAfter || STALL_WAIT_S)));
        it.stalls++;
        it.state = 'queued';
        it.progress = 0;
        it.note = 'The upload stalled; sending it again in ' + w + ' s.';
        pause(w * 1000, 'stall');
        return settle(it);
      }
      it.state = 'error';
      it.note = '';
      it.err = stalled(err)
        ? it.fileName + ' did not upload: it stalled ' + (it.stalls === 0 ? 'once' : (it.stalls + 1) + ' times') + ' on the way to the server. Check the network connection, then press Retry.'
        : (err && err.message) || String(err);
      if (err && err.status === 401) {
        if (opts.onAuthError) opts.onAuthError(err);
        items.forEach(function (o) { if (o.state === 'queued') { o.state = 'error'; o.err = 'Not uploaded: a key or sign-in is needed.'; o.note = ''; } });
      }
      settle(it);
    }
    function start(it) {
      var ctl = opts.makeController ? opts.makeController() : new AbortController();
      it.state = 'uploading';
      it.err = null;
      it.note = '';
      it.progress = 0;
      it.ctl = ctl;
      var ctx = {
        signal: ctl.signal,
        progress: function (f) { if (it.ctl === ctl && it.state === 'uploading') { it.progress = f; notify(); } },
        analyzing: function () { if (it.ctl === ctl && it.state === 'uploading') { it.state = 'analyzing'; it.progress = 1; notify(); } }
      };
      var p;
      try { p = Promise.resolve(opts.send(it, ctx)); } catch (e) { p = Promise.reject(e); }
      p.then(function (r) {
        if (it.ctl !== ctl) return;
        it.ctl = null;
        it.state = 'done';
        it.result = r;
        paceScale = Math.max(1, paceScale * 0.9);
        settle(it);
      }, function (err) {
        if (it.ctl !== ctl) return;
        it.ctl = null;
        fail(it, err);
      });
    }
    function pump() {
      if (pauseTimer !== null) return;
      while (active() < max) {
        var next = null;
        for (var i = 0; i < items.length && !next; i++) if (items[i].state === 'queued') next = items[i];
        if (!next) break;
        var w = paceWait();
        if (w > 0) {
          if (paceTimer === null) paceTimer = setT(function () { paceTimer = null; pump(); notify(); }, w);
          break;
        }
        start(next);
      }
    }
    function checkIdle() {
      if (!idlePending) return;
      if (items.some(function (it) { return it.state === 'queued' || live(it); })) return;
      idlePending = false;
      var d = finished;
      finished = [];
      if (opts.onIdle) opts.onIdle(d);
    }
    return {
      items: items,
      active: active,
      waiting: waiting,
      pending: function () { return active() + waiting(); },
      // Seconds left of a pause the server asked for (a 429), 0 when the line is not paused.
      // True while starts are being spaced out to stay under the server's rate limit.
      pacing: function () { return paceTimer !== null; },
      pausedFor: function () { return pauseTimer !== null ? Math.max(1, Math.ceil((pausedUntil - nowMs()) / 1000)) : 0; },
      // Why the line is paused: 'limit' (the server's upload limit), 'stall' (a stalled file goes again), '' when it is not.
      pausedWhy: function () { return pauseTimer !== null ? pauseWhy : ''; },
      add: function (file) {
        var it = { qid: ++seq, file: file, fileName: file.name, state: 'queued', err: null, note: '', progress: 0, tries: 0, stalls: 0, ctl: null, result: null, final: false, open: false };
        var why = opts.check ? opts.check(file) : null;
        if (why) { it.state = 'skipped'; it.err = why; it.final = true; }
        items.push(it);
        idlePending = true;
        pump();
        notify();
        checkIdle();
        return it;
      },
      cancel: function (it) {
        if (it.state !== 'queued' && !live(it)) return;
        var c = it.ctl;
        it.sent = live(it);
        it.ctl = null;
        it.state = 'canceled';
        it.note = '';
        it.err = null;
        if (c) c.abort();
        pump();
        notify();
        checkIdle();
      },
      cancelAll: function () {
        items.slice().forEach(function (it) { if (it.state === 'queued' || live(it)) { var c = it.ctl; it.sent = live(it); it.ctl = null; it.state = 'canceled'; it.note = ''; if (c) c.abort(); } });
        notify();
        checkIdle();
      },
      retry: function (it) {
        if ((it.state !== 'error' && it.state !== 'canceled') || it.final) return;
        it.state = 'queued';
        it.err = null;
        it.note = '';
        it.tries = 0;
        it.stalls = 0;
        it.progress = 0;
        idlePending = true;
        pump();
        notify();
      },
      remove: function (it) {
        this.cancel(it);
        var i = items.indexOf(it);
        if (i >= 0) items.splice(i, 1);
        notify();
        checkIdle();
      }
    };
  }
  // </queue>

  var drop = $('drop');
  // 2147483648 -> "2 GiB", 536870912 -> "512 MiB": whole or one decimal, in binary units as the setting is
  function bytesText(n) {
    var units = ['bytes', 'KiB', 'MiB', 'GiB', 'TiB'], i = 0;
    while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
    return (Math.round(n * 10) / 10) + ' ' + units[i];
  }
  function setStatus(s) {
    state.status = s;
    noteTermsOnServer(s && s.terms_version);
  }
  function sizeText(n) { return n >= 1048576 ? fmt(n / 1048576, 1) + ' MB' : fmt(Math.max(1, n / 1024), 0) + ' KB'; }
  function maxMb() { return state.status && state.status.limits ? state.status.limits.max_upload_mb : 20; }
  function capInfo() {
    var s = state.status;
    if (!s || !s.limits || typeof s.limits.trace_max_per_key !== 'number' || !s.store || typeof s.store.held !== 'number') return null;
    return { held: s.store.held, cap: s.limits.trace_max_per_key };
  }
  // The text under "Drop several .sor files here": how many are held, or what the queue is doing.
  function dropText() {
    var q = uploadQ, act = q.active(), wt = q.waiting(), pf = q.pausedFor();
    if (pf && (act || wt)) { tickPause(); return 'Waiting ' + pf + (q.pausedWhy() === 'stall' ? ' s, then a stalled upload goes again. ' : ' s for the server\'s upload limit. ') + plural(wt + act, 'file') + ' left.'; }
    if (act || wt) return act + ' uploading or analyzing, ' + wt + ' waiting. ' + (q.pacing() ? 'Paced to stay under the server\'s upload limit.' : 'Two at a time.');
    var c = capInfo();
    return 'or press to choose. Up to ' + maxMb() + ' MB each' + (c ? ', ' + c.held + ' of ' + c.cap + ' traces held' : '') + '. ' + (inDatabase(state.status) ? 'Traces are kept on the server for ' + keptDays(state.status) + '.' : onDisk(state.status) ? 'Traces are kept in memory and on the server\'s disk, and expire.' : 'Traces stay in memory on the server and expire.');
  }
  // While the line waits on the server's limit the seconds count down on the status line.
  var pauseTick = null;
  function tickPause() {
    if (pauseTick !== null) return;
    pauseTick = setTimeout(function () { pauseTick = null; renderDrop(); }, 1000);
  }
  // Least time between two upload starts. The server's limit is a token bucket (rate_limit_per_min tokens a minute) and an upload
  // costs 2 of them (docs/api.md); the status gives the rate, not the burst, so a short burst is assumed and 25% is kept free for
  // the page's own reads. Without the number from the status the pace is off and the server's Retry-After still pauses the line.
  function uploadPaceMs() {
    var per = state.status && state.status.limits ? Number(state.status.limits.rate_limit_per_min) : 0;
    return per > 0 ? Math.ceil(2 * 60000 / per * 1.25) : 0;
  }
  // The burst is not in the status either; the server's default is half a minute of tokens, so start with an eighth of the rate
  // in uploads (at most 8), which is a quarter of that burst.
  function uploadPaceBurst() {
    var per = state.status && state.status.limits ? Number(state.status.limits.rate_limit_per_min) : 0;
    return Math.max(2, Math.min(8, Math.floor(per / 8)));
  }
  // fetch() reports no upload progress, so the upload runs through XMLHttpRequest, which does. The error carries the same
  // status, code and retryAfter as send(), so the queue and needKey() treat both alike.
  // Files the server refused for what they are (not a trace, too big, damaged): sending the same bytes again cannot help, so the
  // list offers no Retry for them. Kept by file object, out of the queue's own state.
  var noRetry = typeof WeakMap === 'function' ? new WeakMap() : null;
  function postFile(file, ctx) {
    return new Promise(function (resolve, reject) {
      function bad(msg, status, code) { var e = new Error(msg); if (status) e.status = status; if (code) e.code = code; return e; }
      if (ctx.signal.aborted) { var a = new Error('Canceled'); a.name = 'AbortError'; reject(a); return; }
      if (termsHold('POST', '/v1/traces')) { reject(termsError()); return; }
      var xhr = new XMLHttpRequest();
      var fd = new FormData();
      fd.append('file', file, file.name);
      xhr.open('POST', withUnit('/v1/traces'));
      xhr.setRequestHeader('accept', 'application/json');
      if (state.key) xhr.setRequestHeader('authorization', 'Bearer ' + state.key);
      if (termsVersion()) xhr.setRequestHeader('x-terms-version', termsVersion());
      xhr.upload.onprogress = function (e) { if (e.lengthComputable && e.total > 0) ctx.progress(e.loaded / e.total); };
      xhr.upload.onload = function () { ctx.analyzing(); };
      xhr.onerror = function () { reject(bad('Could not reach the server. If your sign-in ended, reload the page.')); };
      xhr.onabort = function () { var e = new Error('Canceled'); e.name = 'AbortError'; reject(e); };
      xhr.ontimeout = function () { reject(bad('The upload timed out.')); };
      xhr.onload = function () {
        noteTermsOnServer(xhr.getResponseHeader('x-terms-version'));
        var data = null;
        try { data = JSON.parse(xhr.responseText); } catch (e) { data = null; }
        var path = '';
        try { path = new URL(xhr.responseURL || '', location.href).pathname; } catch (e) { path = ''; }
        if (path && path !== '/v1/traces') { reject(bad('Your sign-in has ended. Reload the page to sign in again.', 401, 'signin_required')); return; }
        // No Retry only when the file itself was refused (unreadable, too big, not a trace): a quota, the terms or the account
        // (409, 403) can change, so the row keeps Retry for after the person deletes some traces or agrees again.
        if ([400, 413, 415, 422].indexOf(xhr.status) >= 0 && noRetry) noRetry.set(file, true);
        if (xhr.status >= 200 && xhr.status < 300 && data) { resolve(data); return; }
        var err = bad((data && data.error && data.error.message) || ('HTTP ' + xhr.status), xhr.status, data && data.error && data.error.code);
        var ra = Number(xhr.getResponseHeader('retry-after'));
        if (ra > 0) err.retryAfter = ra;
        reject(err);
      };
      ctx.signal.addEventListener('abort', function () { xhr.abort(); });
      xhr.send(fd);
    });
  }
  var uploadQ = makeUploadQueue({
    max: 2,
    paceMs: uploadPaceMs,
    paceBurst: uploadPaceBurst,
    check: function (f) {
      if (!/\.sor$/i.test(f.name || '')) return 'Skipped: this is not a .sor file.';
      if (f.size > maxMb() * 1024 * 1024) return 'Skipped: ' + fmt(f.size / 1048576, 1) + ' MB is over the ' + maxMb() + ' MB limit.';
      return null;
    },
    send: function (it, ctx) {
      return postFile(it.file, ctx).then(function (r) {
        addSession(r, null, it);
        // The first trace to arrive opens by itself; a single file always opens.
        if (it.open || !state.traceId) { it.open = false; openLoaded(r, null).catch(function () { /* the panels show their own errors */ }); }
        noteRestored(r);
        noteDropped(r);
        return r;
      });
    },
    onChange: function () { renderSoon(); },
    onAuthError: function (err) { needKey(err); },
    onIdle: batchDone
  });
  // Redraw the list at most every 120 ms: progress events come much faster than that and a list can hold 200 rows.
  var renderTimer = null;
  function renderSoon() {
    if (renderTimer !== null) return;
    renderTimer = setTimeout(function () { renderTimer = null; renderSession(); renderDrop(); }, 120);
  }
  function renderDrop() {
    var busy = uploadQ.pending() > 0;
    drop.classList.toggle('busy', busy);
    $('drop-spin').hidden = !busy;
    drop.setAttribute('aria-busy', busy ? 'true' : 'false');
    $('drop-sub').textContent = dropText();
    if (busy && !state.samples && !state.traceId) setPlot('busy', 'Uploading ' + uploadQ.pending() + (uploadQ.pending() === 1 ? ' file' : ' files'));
    else if (!busy && !state.traceId) setPlot('idle');
  }
  // The files chosen or dropped. Look at the cap first: a key past its trace limit loses its oldest traces to the new ones.
  function handleFiles(list) {
    var files = Array.prototype.slice.call(list || []);
    if (!files.length) return;
    if (!termsOk) { termsSay('Agree to the terms first, then add your files.'); return; }
    clear($('file-msg'));
    api('/v1/status').then(function (s) { setStatus(s); }, function () { /* keep the numbers from the last look */ }).then(function () {
      var c = capInfo();
      var sor = files.filter(function (f) { return /\.sor$/i.test(f.name || ''); });
      var free = c ? Math.max(0, c.cap - c.held - uploadQ.pending()) : Infinity;
      if (c && sor.length > free) { askCap(files, sor, free, c); return; }
      queueFiles(files);
    });
  }
  function queueFiles(files) {
    files.forEach(function (f) {
      var it = uploadQ.add(f);
      it.open = files.length === 1;
      state.session.push(it);
    });
    renderSession();
    renderDrop();
  }
  // Tell the person what the cap means before anything is sent, and let them send only what fits.
  function askCap(files, sor, free, c) {
    var box = clear($('file-msg'));
    var pushed = Math.min(c.held, sor.length - free);
    var actions = h('div', { class: 'btn-row' });
    if (free > 0) {
      actions.appendChild(h('button', { type: 'button', class: 'btn btn-primary small', text: 'Upload only the ' + free + (free === 1 ? ' that fits' : ' that fit'), onclick: function () {
        // The first `free` .sor files go; the others are left out and not listed. Non-.sor files still get their "Skipped" row.
        var keep = 0;
        queueFiles(files.filter(function (f) { if (!/\.sor$/i.test(f.name || '')) return true; return keep++ < free; }));
        clear($('file-msg'));
      } }));
    }
    // With a database the server refuses what does not fit, so there is nothing to upload "anyway".
    var db = inDatabase(state.status);
    if (!db) actions.appendChild(h('button', { type: 'button', class: 'btn small', text: sor.length === 1 ? 'Upload it anyway' : 'Upload all ' + sor.length + ' anyway', onclick: function () { clear($('file-msg')); queueFiles(files); } }));
    actions.appendChild(h('button', { type: 'button', class: 'btn small', text: 'Cancel', onclick: function () { clear($('file-msg')); } }));
    box.appendChild(h('div', { class: 'callout warn', role: 'alert' },
      h('strong', { text: 'This is more than your trace limit' }),
      h('p', { text: 'Your key holds ' + c.held + ' of ' + c.cap + ' traces and you chose ' + sor.length + ' .sor ' + (sor.length === 1 ? 'file' : 'files') + '. ' +
        (db ? (free > 0 ? 'Only ' + free + ' fit: the server refuses the others until you delete some of your traces.' : 'Nothing fits: the server refuses new uploads until you delete some of your traces.')
          : free > 0 ? 'Only ' + free + ' fit. Uploading all of them would drop your ' + pushed + ' oldest ' + (pushed === 1 ? 'trace' : 'traces') + ' without asking.'
          : 'Nothing fits. Uploading would drop your ' + pushed + ' oldest ' + (pushed === 1 ? 'trace' : 'traces') + ' without asking. Traces expire after ' + (state.status && state.status.store ? state.status.store.ttl_min : 60) + ' minutes.') }),
      actions));
  }
  // The line is empty. Open the first trace if none is open, and when two or more of the new fibers share a cable ID, summarize that cable.
  function batchDone(done) {
    renderSession();
    renderDrop();
    if (!done.length) return;
    api('/v1/status').then(function (s) { setStatus(s); renderDrop(); }, function () { });
    var group = cableGroup(done.map(function (it) { return it.result; }).filter(Boolean).map(function (r) { return r.id; }));
    if (group.length < 2) return;
    var autoOpened = state.traceId;
    runCable(group, []).then(function (openId) {
      if (!autoOpened || autoOpened === state.traceId) {
        var ent = sessionEntry(openId);
        if (ent && openId !== state.traceId) return openTrace(openId);
      }
    });
  }
  // The ids, out of `ids`, that share the most common non-empty cable ID (all of them when none is named twice, none when fewer than two).
  // (The cable ID is text from the file: the map has no prototype, so an ID such as "constructor" or "__proto__" is a plain key.)
  // The entries are looked up in one map built here, not with sessionEntry per id: the list is drawn again often and holds up
  // to 200 traces (more with a database), and a search of the whole list per id made each draw cost the square of its rows.
  function cableGroup(ids) {
    var by = Object.create(null), ent = Object.create(null);
    state.session.forEach(function (x) { if (x.id && !(x.id in ent)) ent[x.id] = x; });
    ids.forEach(function (id) {
      var e = ent[id];
      var k = e ? norm(e.cableId) : '';
      if (k !== '') (by[k] = by[k] || []).push(id);
    });
    var best = [];
    Object.keys(by).forEach(function (k) { if (by[k].length > best.length) best = by[k]; });
    return best.length >= 2 ? best : [];
  }
  function openLoaded(r, src) {
    if (state.traceId && state.traceId !== r.id) saveForm(state.traceId);
    var keepForm = state.traceId === r.id;
    state.source = src || null;
    state.traceId = r.id;
    state.trace = r.trace;
    state.selEvent = null;
    state.finding = null;
    state.findingStale = false;
    state.gradeStale = false;
    state.grade = null;
    state.gradeErr = null;
    state.quality = null;
    state.qualityGet = null;
    state.cur = { a: null, b: null, active: 'a' };
    state.meas = {};
    state.added = null;
    state.overlay = null;
    state.compare = null;
    state.compareErr = null;
    state.samples = null;
    setPlot('busy', 'Reading the trace');
    draw();
    $('ask').disabled = false;
    if (!state.connTouched) $('gr-conn').value = r.trace.meta.wavelengthNm < 1000 ? 'multimode' : 'upc';
    var keptBefore = state.expKept[r.id];
    state.expKept[r.id] = typeof r.expected_length_m === 'number' ? r.expected_length_m : null;
    // Changed elsewhere (another tab, a re-upload): what this tab worked out at the old length no longer stands.
    if (keptBefore !== undefined && keptBefore !== state.expKept[r.id]) forgetVerdict(r.id);
    // Every way a trace opens (upload, a re-upload, the list, a reload, the cable table) fills the box for this trace: the
    // length on its way to the server, else one whose write failed (sent again at the next action), else the server's. Never
    // what the box held for another trace.
    if (state.expSync && state.expSync.id === r.id) restoreForm(r.id, state.expSync.m, keepForm);
    else if (r.id in state.expUnsent) restoreForm(r.id, state.expUnsent[r.id], keepForm);
    else { state.expDirty[r.id] = false; restoreForm(r.id, state.expKept[r.id], keepForm); }
    clear($('ai-out')).appendChild(h('p', { class: 'muted', text: 'Press Find the fault for the event, how far past the launch cable it is, the verdict and what to do next.' }));
    clear($('ev-msg'));
    state.evNoteFn = null;
    clear($('dl-msg'));
    clear($('file-msg'));
    state.ask = null;
    clearReview();
    renderFile();
    renderEvents();
    renderSession();
    renderGradeForm();
    renderGrade();
    renderCompareForm();
    renderCompare();
    renderCursors();
    renderQuality();
    if (state.cable) renderCable();
    // A trace graded before is graded again with the current settings, so the bar and the list agree.
    var was = sessionEntry(r.id);
    if (was && was.gp !== null && was.gp !== undefined) runGrade();
    return Promise.all([loadSamples(), autoFind(), loadQuality()]);
  }
  // Open a trace already loaded in this tab (session list, cable table).
  function openTrace(id) {
    var ent = sessionEntry(id);
    return api('/v1/traces/' + id).then(function (r) {
      addSession(r, ent ? ent.source : null);
      return openLoaded(r, ent ? ent.source : null);
    }).catch(function (err) {
      if (needKey(err)) return;
      if (err.code === 'trace_not_found') { showGone(id, err.message); return; }
      showFileError(err.message, function () { openTrace(id); });
    });
  }

  // An error in the Traces panel. Retry runs the failed action again.
  function showFileError(msg, retry) {
    var m = clear($('file-msg'));
    m.appendChild(errBox(msg, retry ? function () { clear($('file-msg')); retry(); } : null));
  }
  // The trace is gone from the server: the message names the file and gives both causes, with the two things to do about it.
  function showGone(id, msg) {
    var ent = sessionEntry(id), box = clear($('file-msg'));
    if (ent) ent.gone = true;
    renderSession();
    box.appendChild(h('div', { class: 'callout warn', role: 'alert' },
      h('p', { text: msg || goneText(ent ? ent.fileName : '') }),
      h('div', { class: 'btn-row' },
        h('button', { type: 'button', class: 'btn btn-primary small', text: 'Upload it again', onclick: function () { uploadAgain(id); } }),
        h('button', { type: 'button', class: 'btn small', text: 'Remove from the list', onclick: function () { removeGone(id); } }))));
  }
  function uploadAgain(id) {
    var ent = sessionEntry(id);
    clear($('file-msg'));
    if (ent && ent.file) { queueFiles([ent.file]); return; }
    $('file-msg').appendChild(h('div', { class: 'callout', role: 'status' }, h('p', { text: 'Choose ' + (ent ? ent.fileName : 'the file') + ' again. This page no longer has the file.' })));
    $('file').click();
  }
  function removeGone(id) {
    clear($('file-msg'));
    dropSession(id);
  }
  // Delete a trace from the server (DELETE /v1/traces/:id, which needs the locate scope): the row's Delete asks first, in the
  // row itself, and only "Delete it" sends the request. Then the row leaves the list, the count of traces kept is read again,
  // and when it was the open trace the next one in the list opens (none left: nothing is open). The keyboard focus follows:
  // on the row being deleted while the request is on its way, then on the next row (the one before, for the last row), or on
  // Add .sor files when no trace is left; never on the page itself or on a row that went away.
  var delAsk = null;
  // Delete is offered only when the server says this credential may delete (the locate scope in /v1/status)
  function mayDelete() {
    var a = state.status && state.status.auth;
    return !!(a && Array.isArray(a.scopes) && a.scopes.indexOf('locate') >= 0);
  }
  // The focus to the row button of trace `id` (else Add .sor files), only when it is in the trace list or was lost with a row
  // the list no longer has (it is then on the page itself): a person who moved on to another control keeps it.
  function focusInList(id) {
    var a = document.activeElement, ul = $('session-list');
    if (a && a !== document.body && !ul.contains(a)) return;
    var b = id ? ul.querySelector('[data-k="t' + id + '"]') : null;
    (b || $('add-files')).focus();
  }
  function askDelete(id) { delAsk = id; renderSession(); }
  function keepTrace() { delAsk = null; renderSession(); }
  function deleteTrace(id) {
    var ent = sessionEntry(id);
    delAsk = null;
    if (!ent || ent.deleting) { renderSession(); return Promise.resolve(); }
    // the name and the place in the list, read now: a 404 marks the row gone (noteGone) before the answer comes back
    var name = ent.fileName, list = realSession(), at = -1;
    for (var i = 0; i < list.length; i++) if (list[i].id === id) at = i;
    ent.deleting = true;
    clear($('file-msg'));
    renderSession();
    focusInList(id);
    return api('/v1/traces/' + id, { method: 'DELETE' }).then(function () { return deleted(id, name, at); }, function (err) {
      ent.deleting = false;
      // already gone from the server: the same end as a delete
      if (err && err.code === 'trace_not_found') return deleted(id, name, at);
      renderSession();
      // a key or a sign-in is needed: asked for as every other action asks
      if (needKey(err)) return;
      showFileError('Not deleted: ' + err.message, function () { deleteTrace(id); });
    });
  }
  // `at`: the row's place in the list before the delete, so the neighbour opens (the row after it, else the one before)
  function deleted(id, name, at) {
    var wasOpen = state.traceId === id;
    if (state.cable && state.cable.body && (state.cable.body.trace_ids || []).indexOf(id) >= 0) { state.cable = null; renderCable(); }
    if (state.overlay && state.overlay.id === id) { state.overlay = null; draw(); }
    // a comparison with the deleted trace, and a re-upload's Restored callout (its Undo would act on a trace that is gone)
    if ((state.compare && state.compare.other === id) || (state.compareErr && state.compareOther === id)) { state.compare = null; state.compareErr = null; state.overlay = null; renderCompare(); renderLegend(); draw(); }
    if (state.restored[id] || state.dropped[id]) { delete state.restored[id]; delete state.dropped[id]; renderRestored(); }
    delete state.forms[id];
    // (its unsent length goes with it, and with it the leave-page prompt when it was the last one)
    setUnsent(id, undefined);
    dropSession(id);
    renderDrop();
    api('/v1/status').then(function (s) { setStatus(s); renderDrop(); }, function () { });
    showDeleted(name);
    var rest = realSession();
    var next = rest.length ? rest[Math.min(Math.max(at, 0), rest.length - 1)] : null;
    focusInList(next ? next.id : null);
    if (!wasOpen) return;
    // nothing of the deleted trace stays on screen, even when the next one fails to open
    closeTrace();
    if (next) return openTrace(next.id).then(function () { showDeleted(name); });
  }
  // Said in the message box, beside whatever else is there (an error opening the next trace stays): once.
  function showDeleted(name) {
    var box = $('file-msg'), text = 'Deleted ' + (name || 'the trace') + ' from the server.';
    var old = box.querySelector('[data-deleted]');
    if (old) old.parentNode.removeChild(old);
    box.appendChild(h('div', { class: 'callout', role: 'status', 'data-deleted': '' }, h('p', { text: text })));
  }
  // The open trace was deleted and no other is left: the page as it starts, with nothing open.
  function closeTrace() {
    state.traceId = null;
    state.trace = null;
    state.source = null;
    state.selEvent = null;
    state.finding = null;
    state.findingStale = false;
    state.gradeStale = false;
    state.grade = null;
    state.gradeErr = null;
    state.quality = null;
    state.qualityGet = null;
    state.cur = { a: null, b: null, active: 'a' };
    state.meas = {};
    state.added = null;
    state.overlay = null;
    state.compare = null;
    state.compareErr = null;
    state.samples = null;
    state.ask = null;
    clearReview();
    $('trace-file').textContent = '';
    clear($('trace-meta'));
    clear($('file-meta'));
    $('file-details').hidden = true;
    $('ask').disabled = true;
    clear($('ai-out')).appendChild(h('p', { class: 'muted', text: 'Load a trace to see where the fault is along the fiber: the event, how far past the launch cable it is, the verdict and what to do next.' }));
    clear($('ev-msg'));
    clear($('dl-msg'));
    // the boxes, the plot's spoken label and the table's hint as the page starts
    $('note').value = '';
    var ex = $('expected');
    ex.value = '';
    delete ex.dataset.m;
    delete ex.dataset.shown;
    $('screen').setAttribute('aria-label', 'OTDR trace plot. Load a .sor file to see it.');
    $('ev-hint').textContent = 'Select a row to zoom to that event';
    setPlot('idle');
    draw();
    renderLegend();
    renderDownloads();
    renderEvents();
    renderSession();
    renderGradeForm();
    renderGrade();
    renderCompareForm();
    renderCompare();
    renderCursors();
    renderMeasure();
    renderQuality();
  }
  function refreshTrace() {
    var id = state.traceId;
    api('/v1/traces/' + id).then(function (r) {
      if (id !== state.traceId) return;
      applyTrace(r);
      loadSamples();
      loadQuality();
    }).catch(function () { /* expired; the user uploads again */ });
  }

  $('file').addEventListener('change', function (e) { handleFiles(e.target.files); e.target.value = ''; });
  ['dragenter', 'dragover'].forEach(function (t) {
    document.addEventListener(t, function (e) {
      e.preventDefault(); // also keeps the browser from opening a dropped file in place of the page
      if (!termsOk) { if (e.dataTransfer) e.dataTransfer.dropEffect = 'none'; return; } // no drop cursor behind the terms dialog
      drop.classList.add('over');
    });
  });
  ['dragleave', 'dragend'].forEach(function (t) {
    document.addEventListener(t, function (e) { if (!e.relatedTarget) drop.classList.remove('over'); });
  });
  document.addEventListener('drop', function (e) {
    e.preventDefault();
    drop.classList.remove('over');
    handleFiles(e.dataTransfer && e.dataTransfer.files);
  });

  function renderFile() {
    var t = state.trace, m = t.meta;
    $('trace-file').textContent = t.fileName;
    var tm = clear($('trace-meta'));
    tm.appendChild(h('span', null, h('b', { text: m.wavelengthNm }), ' nm'));
    tm.appendChild(h('span', null, h('b', { text: fmt(m.pulseNs) }), ' ns pulse'));
    tm.appendChild(h('span', null, 'IOR ', h('b', { text: m.ior })));
    tm.appendChild(h('span', null, 'Range ', h('b', { text: D(m.rangeM) })));
    var box = clear($('file-meta'));
    $('file-details').hidden = false;
    var dl = h('dl', { class: 'meta' });
    function row(k, v, cls) { dl.appendChild(h('dt', { text: k })); dl.appendChild(h('dd', { class: cls || null, text: v === '' || v === null || v === undefined ? '-' : String(v) })); }
    row('File', t.fileName);
    if (state.source) row('Source', state.source);
    row('Cable', m.cableId, 'untrusted');
    row('Fiber', m.fiberId, 'untrusted');
    row('A / B', (m.locationA || '-') + ' / ' + (m.locationB || '-'), 'untrusted');
    if (m.comment) row('Comment', m.comment, 'untrusted');
    row('End, from the OTDR port', t.endM !== null ? D(t.endM) : 'not found');
    row('Launch cable ends, from the OTDR port', t.launch && t.launch.detected ? D(t.launch.xM) : 'none detected');
    var unit = m.mainframe && m.supplier && m.mainframe.indexOf(m.supplier) === 0 ? m.mainframe : [m.supplier, m.mainframe].filter(Boolean).join(' ');
    row('Unit', unit || '-');
    box.appendChild(dl);
    if (t.warnings && t.warnings.length) box.appendChild(warnList(t.warnings.slice(0, 4)));
    renderLegend();
    $('screen').setAttribute('aria-label', 'OTDR trace at ' + m.wavelengthNm + ' nm, ' + (t.events || []).length + ' events, end at ' + (t.endM !== null ? D(t.endM) : 'unknown') + ' from the OTDR port. The event table below lists the same events. Click or press A and B to place cursors.');
    renderDownloads();
  }

  // ───────────────────────── this tab's traces ─────────────────────────
  function sessionEntry(id) { return id ? state.session.filter(function (x) { return x.id === id; })[0] || null : null; }
  function realSession() { return state.session.filter(function (x) { return !!x.id && x.state === 'ok' && !x.gone; }); }
  function addSession(r, source, pending) {
    var t = r.trace, m = t.meta, old = sessionEntry(r.id);
    var ent = { id: r.id, state: 'ok', fileName: t.fileName, nm: m.wavelengthNm, n: m.n, endM: t.endM, lengthM: typeof t.endM === 'number' ? Math.max(0, t.endM - launchOffsetM(t)) : null, cableId: m.cableId, fiberId: m.fiberId, locationA: m.locationA, locationB: m.locationB, source: source || (old && old.source) || null, pf: old ? old.pf : null, gp: old ? old.gp : null, brk: old ? !!old.brk : false, file: (pending && pending.file) || (old && old.file) || null, gone: false };
    var at = pending ? state.session.indexOf(pending) : -1;
    if (at >= 0) { if (old) state.session.splice(state.session.indexOf(old), 1); state.session[state.session.indexOf(pending)] = ent; }
    else if (old) state.session[state.session.indexOf(old)] = ent;
    else state.session.push(ent);
    renderSession();
    renderCompareForm();
  }
  function dropSession(id) {
    state.session = state.session.filter(function (x) { return x.id !== id; });
    renderSession();
    renderCompareForm();
  }
  // <verdict>
  var BREAK_WHY = 'No continuity: the fiber ends before its expected length.';
  // The one decision of pass or fail for a trace, from its grade (true, false or null: not graded) and whether its fault
  // finding is a break (the light ends short of the expected length). A break fails the trace whatever the events grade as,
  // and with no grade at all. Everything on the page that shows pass or fail goes through here: the result bar, the trace
  // list and its tally, the Grade settings hint and the cable rows.
  // notGraded: the grade came back with no graded check at all (no limit applies at this wavelength or profile); it is neither
  // pass nor fail, and a grade that says notGraded carries pass: false that must not be read as Fail. A break still fails.
  // cannotTell: the trace cannot separate a break from a healthy far end (it fades into the noise before an angled far end, or
  // past a splitter). It takes the place of a Pass only: a grade whose checks fail stays Fail (and the page also says the far
  // end is not confirmed); with nothing failing there is no verdict. A break fails above all of it.
  function effectivePass(gradePass, broke, notGraded, cannotTell) {
    if (broke) return false;
    if (gradePass === false && !notGraded) return false;
    if (cannotTell) return null;
    if (notGraded) return null;
    return gradePass === true ? true : gradePass === false ? false : null;
  }
  // The server's not-graded mark on a grade (POST /grade, the trace list's graded value, a cable row); missing means false.
  function isNotGraded(gr) { return !!(gr && gr.notGraded === true); }
  // The server's "cannot tell" on the length (continuity: reaches | break | cannot_tell) on a finding or a grade, and on a cable
  // row its status unknown with the far-end-not-confirmed flag. A missing field means the old behaviour.
  function isCannotTell(x) { return !!(x && x.continuity === 'cannot_tell'); }
  function rowCannotTell(row) { return !!(row && row.status === 'unknown' && Array.isArray(row.flags) && row.flags.indexOf('far-end-not-confirmed') >= 0); }
  // The open trace, as the result bar reads it. A finding that is out of date (labels, events or the expected length changed
  // after it) or belongs to another trace is not a break here; a grade out of date still counts for pass, but the bar shows
  // it as out of date (stale). lenChecked: the fiber's length was checked, by a current finding asked with an expected length
  // or by a grade whose span ends at a receive cable. Without that, a fiber that breaks early can still grade Pass.
  function openVerdict() {
    var g = gradeNow(), f = findingEvent() ? state.finding : null;
    var broke = !!f && f.outcome === 'break' && !state.findingStale;
    var byFinding = !!f && !state.findingStale && f.reaches_expected !== null && f.reaches_expected !== undefined;
    var byGrade = !!(g && g.span && g.span.end && g.span.end.cable);
    var stale = (!!g && state.gradeStale) || (!!f && state.findingStale);
    var ng = !!g && isNotGraded(g.grade);
    var ct = (!!f && !state.findingStale && isCannotTell(f)) || (!!g && isCannotTell(g.grade));
    return { g: g, f: f, broke: broke, pass: effectivePass(g ? !!g.grade.pass : null, broke, ng, ct), notGraded: ng, cannotTell: ct, lenChecked: byFinding || byGrade, stale: stale };
  }
  // The words and the tone for a pass / fail (from effectivePass) that the page can stand behind. A current break is Fail even
  // with a grade out of date; anything else out of date says so instead of a verdict. A pass with the length never checked is
  // not shown as a green Pass. Cannot tell is a caution, never a verdict. Tones: ok (the only green), bad, stale, caution, neutral.
  function verdictLabel(v) {
    if (v.pass === false && v.broke) return { word: 'Fail', tone: 'bad' };
    if (v.stale) return { word: 'Out of date', tone: 'stale' };
    if (v.pass === false && v.cannotTell && !v.notGraded) return { word: 'Fail, far end not confirmed', tone: 'bad' };
    if (v.cannotTell) return { word: 'Cannot tell', tone: 'caution' };
    if (v.notGraded) return { word: 'Not graded', tone: 'neutral' };
    if (v.pass === false) return { word: 'Fail', tone: 'bad' };
    if (v.pass === true) return v.lenChecked ? { word: 'Pass', tone: 'ok' } : { word: 'Pass, length not checked', tone: 'neutral' };
    return { word: 'Not graded', tone: 'neutral' };
  }
  // A list entry ({ pf, brk, lc, stale, ng, ct }) read the same way as the bar.
  function entryLabel(x) { return verdictLabel({ pass: x.pf, broke: !!x.brk, lenChecked: !!x.lc, stale: !!x.stale, notGraded: !!x.ng, cannotTell: !!x.ct }); }
  var TONE_BADGE = { ok: 'b-ok', bad: 'b-bad', stale: 'b-warn', caution: 'b-warn', neutral: 'b-neutral' };
  // The list entry of the open trace follows the bar, so the badge and the tally never say what the bar does not. While the
  // trace is still loading (nothing graded, no finding yet) the entry keeps its last result.
  function syncOpenPf() {
    var ent = sessionEntry(state.traceId);
    if (!ent) return;
    var v = openVerdict();
    if (v.pass === null && !state.gradeErr && !v.notGraded && !v.cannotTell) return;
    var gp = v.g ? !!v.g.grade.pass : ent.gp;
    if (ent.pf === v.pass && ent.gp === gp && ent.brk === v.broke && ent.lc === v.lenChecked && ent.stale === v.stale && ent.ng === v.notGraded && ent.ct === v.cannotTell) return;
    ent.ng = v.notGraded;
    ent.ct = v.cannotTell;
    ent.gp = gp;
    ent.brk = v.broke;
    ent.pf = v.pass;
    ent.lc = v.lenChecked;
    ent.stale = v.stale;
    renderSession();
  }
  // </verdict>
  function sameFiber(x, y) { return !!x && !!y && norm(x.cableId) !== '' && norm(x.cableId) === norm(y.cableId) && norm(x.fiberId) === norm(y.fiberId); }
  function otherWavelengths() {
    var me = sessionEntry(state.traceId), out = [];
    realSession().forEach(function (x) {
      if (x.id !== state.traceId && sameFiber(x, me) && x.nm !== me.nm && out.indexOf(x.nm) < 0 && x.nm >= 100 && x.nm <= 9999) out.push(x.nm);
    });
    return out.slice(0, 6);
  }
  // The trace list: every file in this tab with its own state, in words.
  var listShown = null;      // the trace id the list was last scrolled to
  var PENDING_WORD = { queued: 'Queued', uploading: 'Uploading', analyzing: 'Analyzing', error: 'Error', canceled: 'Canceled', skipped: 'Skipped' };
  function renderSession() {
    var keepFocus = document.activeElement && document.activeElement.getAttribute ? document.activeElement.getAttribute('data-k') : null;
    var ul = $('session-list'), keepTop = ul.scrollTop;
    clear(ul);
    if (!state.session.length) ul.appendChild(h('li', { class: 'tlist-empty muted', text: 'No traces yet. Add .sor files above.' }));
    var n = { pass: 0, unchecked: 0, stale: 0, ct: 0, fail: 0, ok: 0, busy: 0, error: 0, gone: 0 };
    state.session.forEach(function (x) {
      var cur = !!x.id && x.id === state.traceId, pending = !x.id;
      var live = x.state === 'queued' || x.state === 'uploading' || x.state === 'analyzing';
      var stuck = x.state === 'error' || x.state === 'canceled' || x.state === 'skipped';
      var badge, sub, bar = null;
      if (!pending && x.gone) {
        n.gone++;
        badge = h('span', { class: 'badge b-warn', text: 'Gone' });
        sub = 'No longer on the server. Upload it again or remove it.';
      } else if (pending) {
        if (live) n.busy++; else if (x.state === 'error') n.error++;
        badge = h('span', { class: 'badge ' + (x.state === 'error' ? 'b-bad' : x.state === 'skipped' || x.state === 'canceled' ? 'b-warn' : 'b-neutral'), text: PENDING_WORD[x.state] || 'Queued' });
        var size = x.file ? sizeText(x.file.size) : '';
        if (x.state === 'uploading') {
          sub = size + ', ' + Math.round((x.progress || 0) * 100) + '%';
          bar = h('progress', { class: 'prog', max: '100', value: String(Math.round((x.progress || 0) * 100)), 'aria-label': 'Uploading ' + x.fileName });
        } else if (x.state === 'analyzing') {
          sub = size + ', the server is reading it';
          bar = h('span', { class: 'bar', 'aria-hidden': 'true' }, h('i'));
        } else if (x.state === 'queued') sub = x.note || (size + ', waiting its turn');
        else if (x.state === 'canceled') sub = x.sent && cancelBusy ? 'Canceled. Checking whether the server kept it.' : 'Canceled. Nothing was kept.';
        else sub = x.err;
      } else {
        // The same words as the result bar: Pass only when the length was checked, Out of date while it is.
        var vl = entryLabel(x);
        if (vl.tone === 'stale') n.stale++;
        else if (vl.tone === 'caution') n.ct++;
        else if (x.pf === true && vl.tone === 'ok') n.pass++;
        else if (x.pf === true) n.unchecked++;
        else if (x.pf === false) n.fail++;
        else n.ok++;
        badge = h('span', { class: 'badge ' + TONE_BADGE[vl.tone], text: vl.word });
        sub = [x.nm + ' nm', [x.cableId, x.fiberId].filter(Boolean).join(' / '), traceRowEnds(x.endM, x.lengthM)].filter(Boolean).join(', ');
      }
      var unsent = x.id && x.id in state.expUnsent ? state.expUnsent[x.id] : undefined;
      // (data-k: the keyboard focus stays on a row's button when the list is drawn again)
      var b = h('button', { type: 'button', class: 'trow', 'aria-current': cur ? 'true' : null, disabled: pending, 'data-k': pending ? null : 't' + x.id },
        h('span', { class: 'tname', text: x.fileName, title: x.fileName }), badge,
        sub ? h('span', { class: 'tsub' + (x.state === 'error' ? ' t-bad' : ''), text: sub }) : null,
        unsent !== undefined ? h('span', { class: 'tsub t-bad t-unsaved', text: (unsent === null ? 'Length cleared' : 'Length ' + D(unsent)) + ' not saved: sent again before the next action' }) : null,
        bar);
      if (!pending) b.addEventListener('click', function () { if (x.gone) showGone(x.id); else if (x.id !== state.traceId) openTrace(x.id); });
      var li = h('li', null, b);
      if (!pending && x.gone) {
        li.appendChild(h('div', { class: 'tlist-act btn-row' },
          h('button', { type: 'button', class: 'btn small', text: 'Upload it again', 'data-k': 'u' + x.id, 'aria-label': 'Upload ' + x.fileName + ' again', onclick: function () { uploadAgain(x.id); } }),
          h('button', { type: 'button', class: 'btn small', text: 'Remove from the list', 'data-k': 'g' + x.id, 'aria-label': 'Remove ' + x.fileName + ' from the list', onclick: function () { removeGone(x.id); } })));
      }
      // Delete, asked in the row: "Keep it" takes the focus (the Delete button's key), so a second Enter keeps the trace.
      if (!pending && !x.gone && mayDelete()) {
        if (delAsk === x.id) {
          li.appendChild(h('div', { class: 'tlist-act btn-row', role: 'group', 'aria-label': 'Delete ' + x.fileName + '?' },
            h('span', { class: 'tsub t-bad', text: 'Delete it from the server, with its labels, events and length? This cannot be undone.' }),
            h('button', { type: 'button', class: 'btn btn-primary small', text: 'Delete it', 'data-k': 'dy' + x.id, 'aria-label': 'Delete ' + x.fileName + ' now', onclick: function () { deleteTrace(x.id); } }),
            h('button', { type: 'button', class: 'btn small', text: 'Keep it', 'data-k': 'd' + x.id, 'aria-label': 'Keep ' + x.fileName, onclick: keepTrace })));
        } else {
          li.appendChild(h('div', { class: 'tlist-act btn-row' },
            h('button', { type: 'button', class: 'btn small', text: x.deleting ? 'Deleting' : 'Delete', disabled: !!x.deleting, 'data-k': 'd' + x.id, 'aria-label': 'Delete ' + x.fileName + ' from the server', onclick: function () { askDelete(x.id); } })));
        }
      }
      if (pending) {
        li.appendChild(h('div', { class: 'tlist-act btn-row' },
          live ? h('button', { type: 'button', class: 'btn small', text: 'Cancel', 'data-k': 'c' + x.qid, 'aria-label': 'Cancel ' + x.fileName, onclick: function () { cancelRow(x); } }) : null,
          (x.state === 'error' || x.state === 'canceled') && !x.final && !(noRetry && x.file && noRetry.get(x.file)) ? h('button', { type: 'button', class: 'btn small', text: 'Retry', 'data-k': 'r' + x.qid, 'aria-label': 'Retry ' + x.fileName, onclick: function () { uploadQ.retry(x); } }) : null,
          stuck ? h('button', { type: 'button', class: 'btn small', text: 'Remove from the list', 'data-k': 'x' + x.qid, 'aria-label': 'Remove ' + x.fileName + ' from the list', onclick: function () { dropPending(x); } }) : null));
      }
      ul.appendChild(li);
    });
    ul.scrollTop = keepTop;
    // The open trace comes into view in the list's own scroll box (not the page) when it changes.
    if (state.traceId !== listShown) {
      var curRow = ul.querySelector('[aria-current="true"]');
      if (curRow) {
        listShown = state.traceId;
        var li0 = curRow.parentNode;
        if (li0.offsetTop < ul.scrollTop) ul.scrollTop = li0.offsetTop;
        else if (li0.offsetTop + li0.offsetHeight > ul.scrollTop + ul.clientHeight) ul.scrollTop = li0.offsetTop + li0.offsetHeight - ul.clientHeight;
      }
    }
    var tally = clear($('tl-tally'));
    var total = state.session.length;
    if (!total) tally.appendChild(document.createTextNode('No traces'));
    else {
      if (n.pass) tally.appendChild(h('span', null, h('b', { class: 't-ok', text: n.pass }), ' pass'));
      if (n.unchecked) tally.appendChild(h('span', null, h('b', { text: n.unchecked }), ' pass, length not checked'));
      if (n.fail) tally.appendChild(h('span', null, h('b', { class: 't-bad', text: n.fail }), ' fail'));
      if (n.stale) tally.appendChild(h('span', null, h('b', { text: n.stale }), ' out of date'));
      if (n.ct) tally.appendChild(h('span', null, h('b', { text: n.ct }), ' cannot tell'));
      if (n.ok) tally.appendChild(h('span', null, h('b', { text: n.ok }), ' not graded'));
      if (n.busy) tally.appendChild(h('span', null, h('b', { text: n.busy }), ' in progress'));
      if (n.error) tally.appendChild(h('span', null, h('b', { class: 't-bad', text: n.error }), ' with errors'));
      if (n.gone) tally.appendChild(h('span', null, h('b', { class: 't-bad', text: n.gone }), ' gone from the server'));
    }
    $('tl-cancel').hidden = uploadQ.pending() < 2;
    // Summarize cable: only when two or more traces share a cable ID.
    var ids = cableGroup(realSession().map(function (x) { return x.id; }));
    $('tl-cable').hidden = ids.length < 2;
    $('tl-cable').disabled = !!(state.cable && state.cable.busy);
    // (the same control drawn again: no scrolling, the person may have scrolled the page away from it)
    if (keepFocus) {
      var again = ul.querySelector('[data-k="' + keepFocus + '"]');
      if (again) again.focus({ preventScroll: true });
    }
  }
  function dropPending(p) {
    uploadQ.remove(p);
    var i = state.session.indexOf(p);
    if (i >= 0) state.session.splice(i, 1);
    renderSession();
    renderDrop();
  }
  // Cancel stops what this page sends. A file whose bytes had already reached the server is analyzed and kept anyway, so after
  // a cancel the list is read from the server again: those traces appear as rows, and the message says how many.
  var cancelKept = 0, cancelSyncs = 0, cancelBusy = false;
  function cancelRow(x) {
    var sent = x.state === 'uploading' || x.state === 'analyzing';
    uploadQ.cancel(x);
    if (sent) syncAfterCancel(false);
  }
  function syncAfterCancel(all) {
    if (all) cancelKept = 0;
    var round = ++cancelSyncs;
    cancelBusy = true;
    renderSession();
    [1200, 3500, 7000].forEach(function (ms, i) {
      setTimeout(function () {
        if (round !== cancelSyncs) return;
        syncTraces().then(function (added) {
          if (round !== cancelSyncs) return;
          cancelKept += added;
          if (i === 2) cancelBusy = false;
          if (all || cancelKept) showCancelNote(all, i === 2);
          renderSession();
          api('/v1/status').then(function (st) { setStatus(st); renderDrop(); }, function () { /* keep the numbers from the last look */ });
        }).catch(function (err) { if (i === 2 && round === cancelSyncs) { cancelBusy = false; renderSession(); } needKey(err); });
      }, ms);
    });
  }
  function showCancelNote(all, last) {
    var box = clear($('file-msg')), n = cancelKept;
    var text = n ? 'Canceled. ' + (n === 1 ? '1 file had' : n + ' files had') + ' already reached the server and ' + (n === 1 ? 'is' : 'are') + ' in the list.' : last ? 'Canceled. Nothing was kept.' : 'Canceled. Checking what the server received.';
    box.appendChild(h('div', { class: 'callout', role: 'status' }, h('p', { text: text })));
  }
  // Read the key's traces from the server: add rows for the ones this tab does not list (a canceled upload's row becomes the trace's
  // row), and mark the listed ones the server no longer holds. Resolves to how many rows were added.
  function syncTraces() {
    return api('/v1/traces').then(function (r) {
      var rows = (r && r.traces) || [], have = {}, added = 0;
      rows.forEach(function (t) { have[t.id] = true; });
      rows.forEach(function (t) {
        if (sessionEntry(t.id)) return;
        var ent = traceRowEntry(t);
        var at = -1;
        for (var i = 0; i < state.session.length && at < 0; i++) if (!state.session[i].id && state.session[i].state === 'canceled' && state.session[i].fileName === t.file_name) at = i;
        if (at >= 0) state.session[at] = ent; else state.session.push(ent);
        added++;
      });
      state.session.forEach(function (x) { if (x.id && x.state === 'ok' && !have[x.id]) x.gone = true; });
      renderSession();
      renderCompareForm();
      return added;
    });
  }
  $('tl-cancel').addEventListener('click', function () { uploadQ.cancelAll(); syncAfterCancel(true); });
  $('tl-cable').addEventListener('click', function () {
    var ids = cableGroup(realSession().map(function (x) { return x.id; }));
    if (ids.length < 2) return;
    runCable(ids, []).then(function () { $('cable-card').scrollIntoView({ block: 'nearest' }); });
    $('cable-card').scrollIntoView({ block: 'nearest' });
  });
  $('add-files').addEventListener('click', function () { $('file').click(); });

  // ───────────────────────── a re-upload brought back earlier edits ─────────────────────────
  // The same file again is the same trace: the events added by hand and the labels kept on it come back. Say so, with Undo.
  function noteRestored(r) {
    if (!r || !r.reused || !r.trace) return;
    var evs = (r.trace.events || []).filter(function (e) { return e.source === 'manual'; }).map(function (e) { return e.id; });
    var labels = (r.trace.labels || []).length;
    delete state.restored[r.id];
    if (!evs.length && !labels) { renderRestored(); return; }
    state.restored[r.id] = { id: r.id, fileName: r.trace.fileName, events: evs, labels: labels, busy: false, err: null };
    renderRestored();
  }
  function restoredText(x) {
    var parts = [];
    if (x.events.length) parts.push(plural(x.events.length, 'event') + ' you added');
    if (x.labels) parts.push(plural(x.labels, 'label') + ' you set');
    return 'Restored ' + parts.join(' and ') + ' earlier on ' + x.fileName + '.';
  }
  // <carried>
  // What to tell the person when storing a file again could not keep some of their labels: the file, and each label by event id
  // and role. Null when nothing was dropped. Built from ids and role names only (the server's reason text is not shown).
  function carriedNote(r, roleWord) {
    var c = r && r.carried, d = c && Array.isArray(c.labels_dropped) ? c.labels_dropped : [];
    if (!d.length) return null;
    var what = d.slice(0, 20).map(function (x) { return x.event_id + ' (' + ((roleWord && roleWord[x.role]) || x.role) + ')'; }).join(', ');
    return (r.trace && r.trace.fileName ? r.trace.fileName + ': ' : '') + d.length + (d.length === 1 ? ' label was' : ' labels were') + ' not kept when this file was stored again: ' + what + (d.length > 20 ? ', and more' : '') + '. The rest were kept. Set ' + (d.length === 1 ? 'it' : 'them') + ' again if still needed.';
  }
  // </carried>
  function noteDropped(r) {
    if (!r || !r.id) return;
    delete state.dropped[r.id];
    var text = carriedNote(r, ROLE_WORD);
    if (text) state.dropped[r.id] = text;
    renderRestored();
  }
  function renderRestored() {
    var box = clear($('restore-msg'));
    Object.keys(state.dropped).forEach(function (id) {
      box.appendChild(h('div', { class: 'callout warn', role: 'status' },
        h('p', { text: idText(state.dropped[id]) }),
        h('div', { class: 'btn-row' }, h('button', { type: 'button', class: 'btn btn-quiet small', text: 'Dismiss', onclick: function () { delete state.dropped[id]; renderRestored(); } }))));
    });
    Object.keys(state.restored).forEach(function (id) {
      var x = state.restored[id];
      box.appendChild(h('div', { class: 'callout restore', role: 'status' },
        h('p', { text: restoredText(x) }),
        x.err ? h('p', { class: 't-bad', text: x.err }) : null,
        h('div', { class: 'btn-row' },
          h('button', { type: 'button', class: 'btn small', text: x.busy ? 'Undoing' : 'Undo', disabled: x.busy, 'aria-label': 'Undo: remove what came back on ' + x.fileName, onclick: function () { undoRestored(id); } }),
          h('button', { type: 'button', class: 'btn btn-quiet small', text: 'Keep them', disabled: x.busy, onclick: function () { delete state.restored[id]; renderRestored(); } }))));
    });
  }
  function undoRestored(id) {
    var x = state.restored[id];
    if (!x || x.busy) return;
    x.busy = true;
    x.err = null;
    renderRestored();
    var chain = Promise.resolve();
    x.events.forEach(function (evId) { chain = chain.then(function () { return api('/v1/traces/' + id + '/events/' + encodeURIComponent(evId), { method: 'DELETE' }); }); });
    if (x.labels) chain = chain.then(function () { return api('/v1/traces/' + id + '/labels', { method: 'DELETE' }); });
    chain.then(function () { return api('/v1/traces/' + id); }).then(function (r) {
      delete state.restored[id];
      renderRestored();
      if (id === state.traceId) { afterEdit(r); evNote('Removed what came back with the file: it is as the engine read it.'); }
      else addSession(r, null);
    }).catch(function (err) {
      if (needKey(err)) { x.busy = false; renderRestored(); return; }
      x.busy = false;
      x.err = 'Undo did not finish: ' + err.message;
      renderRestored();
    });
  }

  // ───────────────────────── downloads for the open trace ─────────────────────────
  function renderDownloads() {
    var t = state.trace;
    $('dl-pdf').disabled = !t;
    $('dl-csv').disabled = !t;
    if (!t) { $('dl-sor').hidden = true; return; }
    var edited = (t.labels && t.labels.length) || (t.events || []).some(function (e) { return e.source === 'manual'; });
    $('dl-sor').hidden = !edited;
  }
  // The report is graded with the settings in the pass / fail panel.
  // <export>
  // The query of a fiber export (PDF, CSV): the grade settings, and the expected length in meters when the person set one, so the
  // report's verdict (a break when the fiber ends short) is the page's. Empty box: no expected_length_m at all.
  function exportQuery(b, expectedM) {
    var q = [];
    if (b.profile) q.push('profile=' + encodeURIComponent(b.profile));
    if (b.connector_kind) q.push('connector_kind=' + encodeURIComponent(b.connector_kind));
    if (b.launch_end !== undefined) q.push('launch_end=' + encodeURIComponent(String(b.launch_end)));
    if (b.receive_start !== undefined) q.push('receive_start=' + encodeURIComponent(String(b.receive_start)));
    if (typeof expectedM === 'number' && isFinite(expectedM) && expectedM > 0) q.push('expected_length_m=' + encodeURIComponent(String(expectedM)));
    return q.length ? '?' + q.join('&') : '';
  }
  // </export>
  // The files carry a length only for an edit the server does not hold yet (a file is saved after the edit is sent, so in
  // practice none): otherwise the server's length is used, and the file's header says which, so a box that shows a length another
  // tab has since replaced never puts that old length in a file.
  function reportQuery() {
    var b = {}, exp;
    try { b = gradeBody(); } catch (e) { b = { profile: $('gr-profile').value || undefined, connector_kind: $('gr-conn').value }; }
    try { exp = state.expDirty[state.traceId] ? expectedValue() : undefined; } catch (e) { exp = undefined; }
    return exportQuery(b, exp);
  }
  function fiberDownload(suffix, btn) {
    if (!state.traceId) return;
    var msg = clear($('dl-msg'));
    btn.disabled = true;
    btn.classList.add('busy');
    var id = state.traceId;
    var onReply = function (res) {
      var v = res.headers.get('x-expected-length-m');
      if (v !== null && v !== undefined) adoptExpected(id, v === 'none' ? null : Number(v), true);
    };
    syncExpected().then(function () { return download('/v1/traces/' + id + '/' + suffix + (suffix === 'labeled.sor' ? '' : reportQuery()), { onReply: onReply }, suffix); })
      .then(function (name) { msg.appendChild(h('span', { class: 'muted', text: 'Saved ' + name })); })
      .catch(function (err) { if (!needKey(err)) msg.appendChild(errBox(err.message, function () { fiberDownload(suffix, btn); })); })
      .then(function () { btn.disabled = false; btn.classList.remove('busy'); });
  }
  $('dl-pdf').addEventListener('click', function () { fiberDownload('report.pdf', this); });
  $('dl-csv').addEventListener('click', function () { fiberDownload('events.csv', this); });
  $('dl-sor').addEventListener('click', function () { fiberDownload('labeled.sor', this); });

  // ───────────────────────── events table ─────────────────────────
  // What the software detected, in plain words (not the engine's own type names).
  var DETECTED_WORD = { reflective: 'Connector (reflective)', nonreflective: 'Splice or bend (no reflection)', launch: 'Launch-end connector', end: 'End of the light', gain: 'Gain (reads as a gain)', splitter: 'Splitter', front: 'OTDR port', unknown: 'Unknown event' };
  function detectedWord(t) { return DETECTED_WORD[t] || 'Unknown event'; }
  // The analysis flags, in words. Flags that only repeat what the row shows (a label, a hand-added event) are left out; one the
  // page does not know is shown with its dashes as spaces rather than hidden.
  var FLAG_WORD = {
    'confirmed-by-engine': 'engine agrees', 'engine-only': 'engine only', 'not-reproduced': 'engine did not find it',
    'possible-ghost': 'may be a ghost', 'beyond-end': 'past the end of the light', 'past-end': 'past the end of the light',
    'front-panel': 'OTDR port', 'light-continues': 'light continues past it', 'matches-engine-end': 'engine end agrees',
    'end-of-fiber-per-trace': 'end of the light', 'end-of-fiber': 'end of the light', 'otdr-end-marker': 'the OTDR marked the end',
    'loss-measured-on-trace': 'loss read on the trace', 'out-of-range': 'outside the trace', saturated: 'reflection saturated',
    'reflectance-corrected-for-bc': 'reflectance corrected', 'reflectance-not-physical': 'reflectance unreadable',
    'in-noise': 'in the noise', 'near-noise': 'near the noise', 'low-snr': 'noisy here', 'not-checked': 'not checked',
    'coded-non-reflective': 'no reflection', 'reflection-unclear': 'reflection not clear'
  };
  var FLAG_HIDDEN = { 'user-label': 1, 'user-marked': 1, manual: 1 };
  function flagWords(flags) {
    var seen = {}, out = [];
    (flags || []).forEach(function (f) {
      if (FLAG_HIDDEN[f]) return;
      var m = /^(matches|ghost-at) (\S+)$/.exec(f);
      var w = m ? (m[1] === 'matches' ? 'same as ' : 'ghost of ') + dispId(m[2]) : Object.prototype.hasOwnProperty.call(FLAG_WORD, f) ? FLAG_WORD[f] : String(f).replace(/-/g, ' ');
      if (!seen[w]) { seen[w] = 1; out.push(w); }
    });
    return out.join(', ');
  }
  function labelOf(id) {
    var l = (state.trace && state.trace.labels) || [];
    for (var i = 0; i < l.length; i++) if (l[i].eventId === id) return l[i];
    return null;
  }
  function gradeNow() { return state.grade && state.grade.trace_id === state.traceId ? state.grade : null; }
  // What an event row says: PASS only when every check of it was graded and passed; one FAIL makes it FAIL; else not graded.
  // The same rule as rowResult in src/report/row-result.ts (the PDF and the CSV); test/row-result.test.ts holds the two together.
  function rowResult(checks) {
    if (!checks.length) return null;
    if (checks.some(function (c) { return c.pass === false; })) return 'fail';
    return checks.every(function (c) { return c.pass === true; }) ? 'pass' : 'not graded';
  }
  function gradeMarks() {
    var out = {}, g = gradeNow();
    if (!g) return out;
    (g.grade.events || []).forEach(function (eg) {
      var failed = eg.checks.filter(function (c) { return c.pass === false; }), res = rowResult(eg.checks);
      out[eg.eventId] = { pass: res === 'pass' ? true : res === 'fail' ? false : null, why: (failed.length ? failed : eg.checks).map(function (c) { return c.why; }).join(' '), as: eg.gradedAs };
    });
    return out;
  }
  function renderEvents() {
    var tb = $('ev-body');
    // Keep the keyboard where it was across the re-render.
    var act = document.activeElement, fk = null;
    if (act && tb.contains(act)) fk = { id: act.getAttribute('data-ev'), k: act.getAttribute('data-k') };
    clear(tb);
    var evs = (state.trace && state.trace.events) || [];
    var fev = findingEvent(), fid = fev ? fev.id : null;
    var labels = (state.trace && state.trace.labels) || [];
    var marks = gradeMarks();
    // One tab stop for the whole table: the row last used (else the selected one, the fault, the first).
    var rov = [state.rov, state.selEvent, fid].filter(function (id) { return id && evs.some(function (x) { return x.id === id; }); })[0] || (evs[0] && evs[0].id) || null;
    state.rov = rov;
    $('ev-table').classList.toggle('graded', !!gradeNow());
    $('ev-reset').disabled = !labels.length;
    if (!evs.length) {
      var emptyCell = h('td', { class: 'muted', colspan: '9' });
      if (state.trace) emptyCell.textContent = 'No events were found on this trace.';
      else emptyCell.textContent = 'No trace loaded. Load a .sor file and its events are listed here.';
      tb.appendChild(h('tr', null, emptyCell));
      return;
    }
    $('ev-hint').textContent = evs.length + (evs.length === 1 ? ' event' : ' events') + (labels.length ? ', ' + labels.length + ' labeled by hand' : '') + '. Select a row to zoom to it';
    evs.forEach(function (e) {
      var lab = labelOf(e.id), mk = marks[e.id], man = e.source === 'manual';
      var engType = lab ? lab.engineType : e.type;
      var said = dispId(e.id) + ', ' + (e.role ? ROLE_WORD[e.role] + ' (labeled by hand; detected as ' + detectedWord(engType).toLowerCase() + ')' : detectedWord(engType)) + ' at ' + D(e.xM) + ' from the OTDR port' + (e.id === fid ? ', ' + outcomeShort(state.finding).toLowerCase() + ' (the fault finding)' : '') + (mk ? ', result ' + (mk.pass === null ? 'not graded' : mk.pass ? 'pass' : 'fail') : '');
      var rowTab = e.id === rov ? '0' : '-1';
      var tr = h('tr', { tabindex: rowTab, 'data-id': e.id, 'data-ev': e.id, 'data-k': 'row', class: [e.id === fid && isProblem(state.finding) ? 'is-fault' : '', e.id === state.selEvent ? 'is-sel' : '', e.role === 'ghost' ? 'is-ghost' : '', e.id === state.flashEvent ? 'is-new' : ''].join(' ').trim() || null, 'aria-label': said });
      var cellRole = h('td', { class: 'c-role' });
      if (e.type === 'front' && !lab) cellRole.appendChild(h('span', { class: 'muted', text: 'front panel' }));
      else {
        var sel = h('select', { class: 'role', name: 'role-' + e.id, 'data-ev': e.id, 'data-k': 'role', tabindex: rowTab, 'aria-label': 'What event ' + dispId(e.id) + ' at ' + D(e.xM) + ' is' });
        sel.appendChild(h('option', { value: '', text: e.role ? 'Clear the label (detected: ' + detectedWord(engType).toLowerCase() + ')' : detectedWord(engType) }));
        ROLES.forEach(function (r) { sel.appendChild(h('option', { value: r[0], text: cap(r[1]) })); });
        sel.value = e.role || '';
        sel.addEventListener('change', function () { queueLabel(e.id, sel.value || null); });
        sel.addEventListener('blur', function () { flushLabel(e.id, sel); });
        sel.addEventListener('keydown', function (k) { if (k.key === 'Enter') { k.preventDefault(); flushLabel(e.id, sel); } });
        cellRole.appendChild(h('div', { class: 'rolebox' }, sel, e.role ? h('span', { class: 'tag hand', text: 'by hand', title: 'Labeled by hand. It was detected as ' + detectedWord(engType).toLowerCase() + '.' }) : null));
      }
      var cellGrade = h('td', { class: 'c-grade' });
      if (mk) { var pb = pfBadge(mk.pass); pb.title = (mk.pass === null ? 'Not graded. ' : '') + mk.why; cellGrade.appendChild(pb); }
      else cellGrade.appendChild(h('span', { class: 'muted', text: '-' }));
      var cellAct = h('td', { class: 'c-act' });
      if (man) {
        cellAct.appendChild(h('button', { type: 'button', class: 'btn small', 'data-ev': e.id, 'data-k': 'rm', tabindex: rowTab, 'aria-label': 'Remove hand-added event ' + dispId(e.id), text: 'Remove', onclick: function () { removeEvent(e.id); } }));
      }
      add(tr, [
        h('td', { class: 'c-id', title: e.id }, dispId(e.id), e.id === fid ? h('span', { class: 'tag' + (isProblem(state.finding) ? '' : ' calm'), text: outcomeShort(state.finding).toUpperCase() }) : null),
        h('td', { class: 'c-src' }, h('span', { class: 'src ' + e.source, text: e.source === 'sor' ? 'OTDR' : man ? 'added' : 'engine' })),
        cellRole,
        h('td', { class: 'num c-x', 'data-label': 'from port ', text: D(e.xM) }),
        h('td', { class: 'num c-loss' + (e.lossDb === null ? ' nil' : ''), 'data-label': 'loss ', text: e.lossDb === null ? '-' : fmt(e.lossDb, 2) }),
        h('td', { class: 'num c-refl', 'data-label': 'refl ', text: e.reflDb === null ? (e.saturated ? 'sat' : '-') : fmt(e.reflDb, 1) }),
        cellGrade,
        h('td', { class: 'flag c-flags', text: flagWords(e.flags) }),
        cellAct
      ]);
      // The list and the button do their own thing; only the row itself zooms.
      tr.addEventListener('click', function (ev) { if (ev.target.closest && ev.target.closest('select, button, input, a')) return; pickEvent(e); });
      tr.addEventListener('keydown', function (k) {
        if (k.target !== tr) return;
        if (k.key === 'Enter' || k.key === ' ') { k.preventDefault(); pickEvent(e); return; }
        // Arrow keys move between rows (the table is one tab stop).
        var rows = Array.prototype.slice.call($('ev-body').querySelectorAll('tr[data-ev]')), i = rows.indexOf(tr);
        var to = k.key === 'ArrowDown' ? i + 1 : k.key === 'ArrowUp' ? i - 1 : k.key === 'Home' ? 0 : k.key === 'End' ? rows.length - 1 : -1;
        if (to < 0) return;
        k.preventDefault();
        if (rows[to]) rows[to].focus();
      });
      tb.appendChild(tr);
    });
    if (fk && fk.id) {
      var el = tb.querySelector('[data-ev="' + fk.id + '"][data-k="' + fk.k + '"]') || tb.querySelector('tr[data-ev="' + fk.id + '"]');
      if (el) el.focus();
    }
  }
  // Roving tab stop: whichever row (or control in it) has the focus becomes the row the Tab key lands on.
  function setRoving(id) {
    if (state.rov === id) return;
    state.rov = id;
    Array.prototype.forEach.call($('ev-body').querySelectorAll('tr[data-ev]'), function (tr) {
      var on = tr.getAttribute('data-ev') === id;
      tr.tabIndex = on ? 0 : -1;
      Array.prototype.forEach.call(tr.querySelectorAll('select, button'), function (c) { c.tabIndex = on ? 0 : -1; });
    });
  }
  $('ev-body').addEventListener('focusin', function (e) {
    var row = e.target.closest ? e.target.closest('tr[data-ev]') : null;
    if (row) setRoving(row.getAttribute('data-ev'));
  });
  function pickEvent(e) {
    state.selEvent = e.id;
    renderEvents();
    focusOn(e.xM);
  }
  // msg is text, or a function that builds it (so a unit change can write it again in the new unit).
  function evNote(msg) { state.evNoteFn = typeof msg === 'function' ? msg : null; var m = clear($('ev-msg')); m.appendChild(h('p', { class: 'ev-note', role: 'status', text: typeof msg === 'function' ? msg() : msg })); }
  function evError(msg, retry) { state.evNoteFn = null; var m = clear($('ev-msg')); m.appendChild(errBox(msg, retry ? function () { clear($('ev-msg')); retry(); } : null)); }

  // Labels: a person says what an event is. Keyboard arrows on a closed list change it one step at a
  // time, so a label is sent once the choice settles (or at once on Enter / leaving the list).
  // A pending label belongs to the trace it was chosen on, even if another trace is opened meanwhile.
  var labelTimers = {};
  function queueLabel(evId, role) {
    var key = state.traceId + ' ' + evId, tid = state.traceId;
    if (labelTimers[key]) clearTimeout(labelTimers[key].t);
    labelTimers[key] = { t: setTimeout(function () { delete labelTimers[key]; setLabel(evId, role, tid); }, 450) };
  }
  function flushLabel(evId, sel) {
    var key = state.traceId + ' ' + evId;
    if (!labelTimers[key]) return;
    clearTimeout(labelTimers[key].t);
    delete labelTimers[key];
    setLabel(evId, sel.value || null, state.traceId);
  }
  function setLabel(evId, role, tid) {
    var id = tid || state.traceId;
    if (!id) return;
    var cur = id === state.traceId ? labelOf(evId) : undefined;
    if (cur !== undefined && (cur ? cur.role : null) === role) return;
    api('/v1/traces/' + id + '/labels', { json: { event_id: evId, role: role } }).then(function (r) {
      if (id !== state.traceId) return;
      afterEdit(r);
      evNote(role ? dispId(evId) + ' is now ' + ROLE_WORD[role] + ' (by hand). The grade and the fault pick use it.' : dispId(evId) + ': label cleared; the engine reading applies again.');
    }).catch(function (err) {
      if (needKey(err) || id !== state.traceId) return;
      evError(err.message, function () { setLabel(evId, role, id); });
      renderEvents();
    });
  }
  $('ev-reset').addEventListener('click', function () {
    var id = state.traceId;
    if (!id) return;
    api('/v1/traces/' + id + '/labels', { method: 'DELETE' }).then(function () {
      // The stored view (with the events added by hand) is what the page shows.
      return api('/v1/traces/' + id);
    }).then(function (r) {
      if (id !== state.traceId) return;
      afterEdit(r);
      evNote('Labels cleared: every event is what the engine read.');
    }).catch(function (err) { if (!needKey(err)) evError(err.message, function () { $('ev-reset').click(); }); });
  });
  function removeEvent(evId) {
    var id = state.traceId;
    api('/v1/traces/' + id + '/events/' + encodeURIComponent(evId), { method: 'DELETE' }).then(function (r) {
      if (id !== state.traceId) return;
      if (state.added && state.added.event && state.added.event.id === evId) state.added = null;
      afterEdit(r);
      evNote('Removed ' + dispId(evId) + '.');
    }).catch(function (err) { if (!needKey(err)) evError(err.message, function () { removeEvent(evId); }); });
  }
  // The new trace from a label or event change: redraw, and redo what depends on it.
  function applyTrace(r) {
    if (!r || r.id !== state.traceId) return;
    state.trace = r.trace;
    addSession(r, state.source);
    renderFile();
    renderEvents();
    renderGradeForm();
    draw();
  }
  function afterEdit(r) {
    clearReview();
    if (state.finding) state.findingStale = true;
    applyTrace(r);
    measCache = {};
    if (state.cur.a !== null) scheduleMeasure(0);
    if (state.finding || noEventAsk()) autoFind(true);
    if (gradeNow()) runGrade();
    loadQuality();
    renderResult();
    if (state.ask) renderAsk(state.ask, true);
  }

  // ───────────────────────── find the fault (ask) ─────────────────────────
  // POST /v1/ask: the AI when the server has one, else the deterministic finding. Every number shown
  // comes from the tools; the model's own words are only a labelled note.
  $('ask').addEventListener('click', function () { runAsk(); });
  function aiOn() { return !!(state.status && state.status.ai && state.status.ai.provider !== 'off'); }
  function canAsk() { var a = state.status && state.status.auth; return !a || !a.scopes || a.scopes.indexOf('ask') >= 0; }
  // With the AI off the answer is deterministic and quick: find it on load (and again after a label change).
  function autoFind(again) {
    if (!state.traceId || aiOn() || !canAsk()) return Promise.resolve();
    if (again && !state.finding && !noEventAsk()) return Promise.resolve();
    // always deterministic: a find nobody pressed never reaches a model, even when the server turned the AI on since
    // this tab read its status (the Privacy text: data goes to the AI service only when you click Find the fault)
    return runAsk(true, true);
  }
  function expectedValue() {
    var el = $('expected'), v = el.value.trim();
    if (!v) return undefined;
    // Filled from meters (the server's length, or a unit switch) and not edited since: those meters, with no rounding drift.
    if (el.dataset.m && el.dataset.shown === el.value) return Number(el.dataset.m);
    var n = Number(v);
    var m = fromDisp(n);
    if (!isFinite(n) || m < 1 || m > 400000) throw new Error('Fiber length must be ' + D(1) + ' to ' + D(400000) + ', or empty.');
    return Math.round(m * 1000) / 1000;
  }
  // detOnly: the deterministic answer only (a unit change re-reads the wording; it never calls the model).
  function runAsk(quiet, detOnly) {
    if (!state.traceId || state.busy) return Promise.resolve();
    var out = clear($('ai-out'));
    var body = { trace_id: state.traceId, note: $('note').value };
    if (detOnly) body.deterministic_only = true;
    try { var exp = expectedField(state.traceId); if (exp !== undefined) body.expected_length_m = exp; } catch (e) { out.appendChild(errBox(e.message)); return Promise.resolve(); }
    var asked = 'expected_length_m' in body, askEdits = editsOf(state.traceId), askSuperseded = false;
    state.busy = true;
    var id = state.traceId, btn = $('ask'), askedIn = state.unit;
    renderResult();
    btn.disabled = true;
    btn.classList.add('busy');
    $('ai-hint').classList.add('busy');
    out.appendChild(h('div', { class: 'wait-block', role: 'status' }, waitLine(aiOn() ? 'Asking the AI. This can take a few seconds' : 'Finding the fault'), h('div', { class: 'skel-lines', 'aria-hidden': 'true' }, h('span', { class: 'skel w60' }), h('span', { class: 'skel w100' }), h('span', { class: 'skel w80' }))));
    return api('/v1/ask', { json: body }).then(function (r) {
      var used = r.expected_length_m !== undefined ? r.expected_length_m : asked ? body.expected_length_m : undefined;
      if (asked && editsOf(id) === askEdits) { state.expDirty[id] = false; setUnsent(id, undefined); }
      if (id !== state.traceId) { adoptExpected(id, used, false); return; }
      // The person edited the length while the question was on its way: the answer is for inputs no longer on screen. Drop it.
      if (editsOf(id) !== askEdits) { askSuperseded = true; return; }
      adoptExpected(id, used, false);
      state.askUnit = askedIn;
      state.askDetUnit = null;
      state.askExpected = used === null ? undefined : used;
      renderAsk(r, false, !quiet);
    }).catch(function (err) {
      if (id !== state.traceId) return;
      if (needKey(err)) return;
      if (quiet && err.status === 403) { clear(out).appendChild(h('p', { class: 'muted', text: 'This key cannot ask for the fault (it needs the "ask" scope).' })); return; }
      clear(out).appendChild(errBox(err.message, function () { runAsk(); }));
    }).then(function () { state.busy = false; btn.disabled = false; btn.classList.remove('busy'); $('ai-hint').classList.remove('busy'); if (id !== state.traceId) return; if (askSuperseded) { if (!aiOn()) runAsk(true, true); else markFindingStale(); } renderResult(); });
  }
  var TYPE_WORD = { end: 'End of the light', reflective: 'Reflective event', nonreflective: 'Loss (splice or bend)', launch: 'Launch-end connector', gain: 'Gain (gainer)', splitter: 'Splitter', front: 'OTDR port', unknown: 'Event' };
  // How sure the position is, not whether the fiber is good: never green. Low is a caution.
  var CONF_BADGE = { high: 'b-neutral', medium: 'b-neutral', low: 'b-warn' };
  function isGainerWarning(w) { return /^possible gainer/i.test(String(w || '')); }
  // The fault finding, one source for the bar, the card, the events table and the plot. What kind of answer it is
  // comes from the server's outcome: only "break" says break.
  var OUTCOME_TITLE = { 'break': 'Break', end_of_fiber: 'End of the light', reaches_expected: 'No break found', event_of_concern: 'Event of concern', marked_fault: 'Marked fault', no_clear_fault: 'No clear fault' };
  var OUTCOME_SHORT = { 'break': 'Break', end_of_fiber: 'Light ends', reaches_expected: 'No break', event_of_concern: 'Concern', marked_fault: 'Fault', no_clear_fault: 'Largest event' };
  function isMarginal(f) { return !!(f && f.outcome === 'event_of_concern' && f.concern && f.concern.marginal && !f.concern.not_held); }
  // The OTDR marked the end and the trace does not show it: never said as an end that was seen, and its +/- means nothing.
  function markedOnly(f) { return !!f && typeof f.light_seen_to_past_launch_m === 'number'; }
  function outcomeTitle(f) { return !f ? '' : f.outcome === 'end_of_fiber' && markedOnly(f) ? 'End marked by the OTDR' : isMarginal(f) ? 'Marginal event' : f.outcome === 'reaches_expected' && seemsToReach(f) ? 'Seems to reach the expected length' + (f.type === 'end' ? '' : ', largest event') : OUTCOME_TITLE[f.outcome] || 'The pick'; }
  function outcomeShort(f) { return !f ? '' : f.outcome === 'end_of_fiber' && markedOnly(f) ? 'Marked end' : isMarginal(f) ? 'Marginal' : f.outcome === 'reaches_expected' && f.type !== 'end' ? 'Largest event' : f.outcome === 'reaches_expected' ? 'Far end' : OUTCOME_SHORT[f.outcome] || 'Pick'; }
  // A finding that sends someone to look at something (a break, a hand-marked fault, an event over or near a limit).
  function isProblem(f) { return !!f && (f.outcome === 'break' || f.outcome === 'marked_fault' || f.outcome === 'event_of_concern'); }
  // Distances of the finding are past the launch cable everywhere; the OTDR's own reading is shown beside it in the card.
  function basisWord(f) { return f && f.launch_m > 0 ? 'past the launch cable' : 'from the OTDR port'; }
  function findingEvent() {
    var f = state.finding;
    if (!f || !state.trace || f.trace_id !== state.traceId) return null;
    return (state.trace.events || []).filter(function (e) { return e.id === f.event_id; })[0] || null;
  }
  // An answer with nothing to point at: the trace holds no event past the OTDR port.
  function noEventAsk() { var a = state.ask; return a && a.outcome === 'no_event' && a.traceId === state.traceId ? a : null; }
  // What was found, in plain words, for the top of the page. One idea: where it is, how sure, and the readings sit under it.
  function outcomeLine(f, calm) {
    if (f.outcome === 'break') return 'Break: the light ends short of the expected length';
    if (f.outcome === 'end_of_fiber' && markedOnly(f)) return 'The OTDR marks the end here, but this trace shows light only to ' + D(f.light_seen_to_past_launch_m) + '. Without the expected length, that is not proof of a break';
    if (f.outcome === 'end_of_fiber') return 'The light ends here. Without the expected length, that is not proof of a break';
    if (f.outcome === 'reaches_expected' && seemsToReach(f)) return 'The fiber seems to reach its expected length: confirm it from the far end' + (f.type === 'end' ? '' : '. This is its largest event');
    if (f.outcome === 'reaches_expected') return calm ? 'No fault found on this trace' : f.type === 'end' ? 'No break: the fiber reaches its expected length' : 'No break: the fiber reaches its expected length. This is its largest event';
    if (f.outcome === 'event_of_concern') {
      var refl = f.concern && f.concern.check === 'reflectance';
      var where = f.type === 'nonreflective' ? 'a splice or bend' : f.type === 'reflective' ? 'a connector' : 'an event';
      return (isMarginal(f) ? 'Marginal ' + (refl ? 'reflectance' : 'loss') : (refl ? 'Reflectance' : 'Loss') + (!f.concern || !f.concern.not_held ? ' over the limit' : f.concern.not_held.indexOf('not graded') === 0 ? ', not graded,' : ', within the limit used,')) + ' at ' + where;
    }
    if (f.outcome === 'marked_fault') return 'Marked by hand as the fault';
    if (f.outcome === 'no_clear_fault') return 'No clear fault. This is the largest event';
    return 'The event picked';
  }
  // <calm>
  // A healthy fiber: the light reaches its expected length and nothing is of concern. The server then says "no clear fault"
  // in a note (refinePick in src/tools/service.ts: no event reaches 0.15 dB, or none reaches 0.5 dB and the largest is shown)
  // and gives the pick low confidence: low confidence that THIS event is the fault, because there is none to pick. Shown as a
  // warning that reads "low confidence the fiber is fine", the opposite of what is meant. So when every warning is such a note,
  // and nothing else is wrong (no concern, no failed shot, no AI disagreement), the answer is calm: no confidence chip, no
  // alarm box. Any other warning (a possible gainer, a guessed launch cable, the far-end equipment taken as the end, a bad FDP
  // port, a fade into the noise, a grade that names a fault or a doubt: "The grade of this trace is FAIL: ...") is a real
  // caution and keeps the caution style.
  function isNoFaultNote(w) { return /^The fiber reaches the far end and no event reaches 0\.\d+ dB/.test(String(w || '')); }
  // Reaching rests on what looks like the last light, which can also be the instrument recovering from a reflection.
  function seemsToReach(f) { return !!f && f.reaches_expected === true && typeof f.light_shown_to_past_launch_m === 'number'; }
  function isCalm(f, ask) {
    if (!f || f.outcome !== 'reaches_expected' || f.concern || f.continuity === 'cannot_tell' || seemsToReach(f)) return false;
    if (!ask || ask.disagreement) return false;
    if (ask.grade && ask.grade.pass === false) return false; // (the grade fails, for an event the answer does not name)
    var q = ask.fault && ask.fault.worst_quality_finding;
    if (q && q.severity === 'fail') return false;
    return (ask.warnings || []).every(isNoFaultNote);
  }
  // The server's "Low confidence: confirm ..." step means the same thing on a calm answer; the advice stays, in words that
  // do not cast doubt on a healthy fiber.
  var LOW_CONF_STEP = 'Low confidence: confirm from the other end or at another wavelength.';
  function calmSteps(steps) { return steps.map(function (x) { return x === LOW_CONF_STEP ? 'To be sure, shoot it from the other end or at another wavelength.' : x; }); }
  // </calm>
  // The length check in words: the one thing that decides whether a Pass can be trusted.
  function lengthWord(f) {
    if (isCannotTell(f)) return 'cannot tell: the far end is not confirmed';
    if (f.outcome === 'break' || f.reaches_expected === false) return 'ends short of the expected length';
    if (seemsToReach(f)) return 'seems to reach the expected length, to be confirmed from the far end';
    if (f.reaches_expected === true) return 'reaches the expected length';
    return 'not checked: no expected length given';
  }
  var STALE_GRADE = 'Out of date: settings or labels changed. Grade again.';
  var STALE_FIND = 'Out of date: settings or labels changed. Find the fault again.';
  // The verdict in the card: the grade shown in the bar, or the ends-short check of a break. Never one without a basis.
  function cardVerdict(f) {
    var g = gradeNow();
    if (f.outcome === 'break') return h('span', null, pfBadge(false), ' the light ends short of the expected length (no continuity)' + (g && !g.grade.pass ? '; the grade fails too' : ''));
    if (isCannotTell(f) && !state.findingStale && !g) return h('span', null, h('span', { class: 'badge b-warn', text: 'Cannot tell' }), ' ' + CANNOT_TELL_DETAIL);
    if (g) { var vl = verdictLabel(openVerdict()); return h('span', null, h('span', { class: 'badge ' + TONE_BADGE[vl.tone], text: vl.word }), ' ' + g.grade.profile.name); }
    return h('span', null, pfBadge(null), ' press Grade to check it against the limits');
  }
  // A tab seen again (shown, or focused) reads the open trace once more, so a length another tab set is shown before anything is
  // done here. One read at a time; nothing when no trace is open; held back like every request until the terms are agreed.
  // At most one read at a time, and none sooner than REREAD_GAP_MS (3 s) after the last one finished: a burst of focus and
  // visibility events (a window manager, a tab flicked back and forth) costs one rate token, not one per event.
  var REREAD_GAP_MS = 3000, rereading = false, rereadDone = 0;
  function rereadOpen() {
    var id = state.traceId;
    if (!id || rereading || Date.now() - rereadDone < REREAD_GAP_MS) return;
    rereading = true;
    api('/v1/traces/' + id).then(function (r) {
      if (id === state.traceId) adoptExpected(id, typeof r.expected_length_m === 'number' ? r.expected_length_m : null, true);
    }, function (err) { needKey(err); }).then(function () { rereading = false; rereadDone = Date.now(); });
  }
  document.addEventListener('visibilitychange', function () { if (document.visibilityState !== 'hidden') rereadOpen(); });
  window.addEventListener('focus', rereadOpen);
  // The tech note belongs to the trace it was typed for (in this tab); the expected length is the one the server keeps.
  function saveForm(id) {
    if (!id) return;
    state.forms[id] = { note: $('note').value };
  }
  // The box always shows the length the server keeps for the open trace (each change of the box was sent there first).
  function restoreForm(id, keptM, keepNote) {
    if (!keepNote) $('note').value = (state.forms[id] || {}).note || '';
    var el = $('expected');
    if (typeof keptM === 'number') { el.value = inputValue(keptM, state.unit); el.dataset.m = String(keptM); el.dataset.shown = el.value; }
    else { el.value = ''; delete el.dataset.m; delete el.dataset.shown; }
  }
  function markFindingStale() {
    if (!state.finding || state.findingStale) return;
    state.findingStale = true;
    renderResult();
    if (state.ask) renderAsk(state.ask, true);
    draw();
  }
  $('expected').addEventListener('input', markFindingStale);
  $('expected').addEventListener('input', markGradeStale);
  $('expected').addEventListener('input', function () {
    var id = state.traceId;
    if (!id) return;
    state.expDirty[id] = true;
    state.expEdits[id] = editsOf(id) + 1;
  });
  // The grade uses the expected length too: a new one (Enter or leaving the box) grades again.
  $('expected').addEventListener('change', function () {
    syncExpected().then(function () {
      // The same length typed again: a grade marked out of date while typing is graded again all the same.
      if (gradeNow() && state.gradeStale && !state.grading) runGrade();
    }, function (err) { if (!needKey(err)) { $('gr-hint').textContent = err.message; $('gr-hint').className = 'hint bad'; } });
  });
  // An edit the server has not accepted, remembered per trace across trace switches (m: the length, or null for an emptied box;
  // undefined forgets it once the server holds it). The trace's list row says so.
  function setUnsent(id, m) {
    if (m === undefined) { if (!(id in state.expUnsent)) return; delete state.expUnsent[id]; }
    else state.expUnsent[id] = m;
    leaveGuard(Object.keys(state.expUnsent).length > 0);
    renderSession();
  }
  // While a length is not saved, the browser asks before the page is left or reloaded (the length lives only in this page: it
  // is kept in no browser storage, which the Legal dialog lists key by key). The handler is there only while it is needed.
  function askBeforeLeaving(e) { e.preventDefault(); e.returnValue = ''; return ''; }
  var leaveGuarded = false;
  function leaveGuard(on) {
    if (on === leaveGuarded) return;
    leaveGuarded = on;
    if (on) window.addEventListener('beforeunload', askBeforeLeaving);
    else window.removeEventListener('beforeunload', askBeforeLeaving);
  }
  function fileOf(id) { var ent = sessionEntry(id); return ent && ent.fileName ? ent.fileName : 'trace ' + id; }
  // Before an action that reads several traces (the cable summary and its files): every unsent edit of those traces is sent
  // (the open trace's box through syncExpected), so no result leaves out a length the person typed. Resolves to how many
  // lengths of other traces it sent; rejects, naming the traces whose length is still not saved, when one fails, and the
  // action then does not run.
  function flushUnsent(ids) {
    var sent = 0;
    var wait = state.expSync && ids.indexOf(state.expSync.id) >= 0 ? state.expSync.p.catch(function () { /* remembered below */ }) : Promise.resolve();
    return wait.then(function () { return syncExpected().catch(function () { /* named below */ }); }).then(function () {
      var others = ids.filter(function (id) { return id !== state.traceId && id in state.expUnsent; });
      return Promise.all(others.map(function (id) {
        var m = state.expUnsent[id];
        return api('/v1/traces/' + id + '/expected-length', { method: 'PUT', json: { expected_length_m: m } }).then(function (r) {
          state.expDirty[id] = false;
          setUnsent(id, undefined);
          sent++;
          adoptExpected(id, r && r.expected_length_m !== undefined ? r.expected_length_m : m, false);
        }, function (err) { if (needKey(err)) throw err; });
      }));
    }).then(function () {
      var left = ids.filter(function (id) { return id in state.expUnsent || (id === state.traceId && state.expDirty[id]); });
      if (left.length) throw new Error('The expected length of ' + left.map(fileOf).join(', ') + ' is not saved, so the cable is not summarized. Try again when the server answers.');
      return sent;
    });
  }
  // The server forgets the grade made at an old length: the list entry forgets its verdict (and a break found there) too.
  function forgetVerdict(id) {
    var ent = sessionEntry(id);
    if (!ent) return;
    ent.pf = null; ent.gp = null; ent.ng = false; ent.ct = false; ent.brk = false; ent.lc = false; ent.stale = false;
    renderSession();
  }
  // With the AI off the answer is quick and free: a new expected length (Enter or leaving the box) finds the fault again once the
  // server holds it, so the out-of-date state lasts only while the number is being typed (adoptExpected cannot do it while the
  // length is still on its way). With the AI on, Find the fault stays a press of the button.
  $('expected').addEventListener('change', function () { if (state.findingStale) syncExpected().then(function () { return autoFind(true); }, function () { /* the box's message is shown by the handler above */ }); });
  // One expected length per trace, kept by the server: an edit of the box is sent there now, before anything else is computed
  // from the old one. With a grade on screen it is graded again with the new length; otherwise the length alone is written
  // (PUT /v1/traces/:id/expected-length: no grade, no ask, one audit record). Empty means null: the server forgets it. Resolves
  // once the server holds the box's length; rejects on a length out of range (nothing is sent) or a failed request, and the
  // edit is then sent again at the next action.
  function syncExpected() {
    var id = state.traceId;
    if (!id) return Promise.resolve();
    var pending = state.expSync && state.expSync.id === id ? state.expSync.p : Promise.resolve();
    if (!state.expDirty[id]) return pending;
    var m;
    try { m = expectedField(id); } catch (e) { return Promise.reject(e); }
    if (state.expSync && state.expSync.id === id && state.expSync.m === m) return pending;
    if (m === state.expKept[id] && !(state.expSync && state.expSync.id === id)) { state.expDirty[id] = false; setUnsent(id, undefined); return pending; }
    var edits = editsOf(id), mine = { id: id, m: m, p: null };
    var send = gradeNow() ? runGrade() : api('/v1/traces/' + id + '/expected-length', { method: 'PUT', json: { expected_length_m: m } }).then(function (r) {
      if (editsOf(id) === edits) { state.expDirty[id] = false; setUnsent(id, undefined); }
      adoptExpected(id, r && r.expected_length_m !== undefined ? r.expected_length_m : m, false);
    });
    mine.p = send.then(function () {
      if (state.expSync === mine) state.expSync = null;
      if (state.expDirty[id] && editsOf(id) === edits) throw new Error('The new length did not reach the server. It is sent again at your next action.');
      setUnsent(id, undefined);
      // A cable summary on screen was made at the old length: summarize it again.
      if (state.cable && state.cable.res && state.cable.body.trace_ids.indexOf(id) >= 0) return runCable(state.cable.body.trace_ids, state.cable.bad).then(function () {});
    }).catch(function (err) {
      if (state.expSync === mine) state.expSync = null;
      if (state.expDirty[id]) setUnsent(id, m);
      throw err;
    });
    state.expSync = mine;
    return mine.p;
  }
  function markGradeStale() {
    if (!gradeNow() || state.gradeStale) return;
    state.gradeStale = true;
    renderGrade();
    if (state.ask) renderAsk(state.ask, true);
  }
  ['gr-profile', 'gr-conn', 'gr-ref', 'gr-launch', 'gr-recv', 'gr-launch-m', 'gr-recv-m'].forEach(function (id) {
    $(id).addEventListener('change', markGradeStale);
    if (/-m$/.test(id)) $(id).addEventListener('input', markGradeStale);
  });
  // again: a redraw (a unit change, a stale mark), not a new answer, so the plot and the table are left alone.
  function renderAsk(r, again, reveal) {
    var out = clear($('ai-out'));
    var f = r.finding;
    // Words the server wrote in the unit chosen when it was asked are written in the unit chosen now.
    var cv = function (t) { return convertText(t, state.askUnit, state.unit); };                       // the model's words and tool output
    var cvd = function (t) { return convertText(t, state.askDetUnit || state.askUnit, state.unit); };  // the deterministic parts, which can be read again
    state.ask = r;
    if (!again) { state.finding = f || null; state.findingStale = false; }
    if (state.findingStale) out.appendChild(h('div', { class: 'callout warn stale', role: 'status' }, h('strong', { text: 'Out of date' }), h('span', { text: cap(STALE_FIND.replace('Out of date: ', '')) })));
    if (f) {
      var ev = (state.trace && state.trace.events || []).filter(function (e) { return e.id === f.event_id; })[0];
      if (ev && !again) { state.selEvent = ev.id; renderEvents(); draw(); }
      // The answer itself is at the top of the page; here is the long form.
      out.appendChild(h('div', { class: 'finding-head' + (isProblem(f) ? ' is-problem' : '') },
        h('h3', { class: 'sub-h', text: outcomeTitle(f) + ': ' + D(f.past_launch_m) + ' ' + basisWord(f) })));
      if (r.headline) out.appendChild(h('p', { class: 'answer-text' }, termify(cvd(r.headline))));
      var facts = h('dl', { class: 'facts' });
      var fact = function (k, v) { facts.appendChild(h('dt', { text: k })); facts.appendChild(h('dd', null, v)); };
      fact('Event', dispId(f.event_id) + ', ' + (TYPE_WORD[f.type] || f.type));
      if (isCalm(f, r)) fact('Fault', 'none found on this trace');
      else fact('Confidence', h('span', { class: 'badge ' + (CONF_BADGE[f.confidence] || 'b-neutral'), text: cap(f.confidence) }));
      fact('Found by', f.source === 'model' ? 'the AI, checked against the trace analysis' : 'the trace analysis');
      fact('OTDR reads', DM(f.display_m) + (f.launch_m > 0 ? ', launch cable ' + D(f.launch_m) : ', no launch cable'));
      if (f.loss_db !== null) fact('Loss', fmt(f.loss_db, 2) + ' dB' + (f.concern && f.concern.check === 'event loss' ? (f.concern.not_held ? ' (' + f.concern.not_held + ')' : ' (limit ' + fmt(f.concern.limit, 2) + ' dB)') : ''));
      if (f.refl_db !== null) fact('Reflectance', fmt(f.refl_db, 1) + ' dB' + (f.concern && f.concern.check === 'reflectance' ? (f.concern.not_held ? ' (' + f.concern.not_held + ')' : ' (limit ' + fmt(f.concern.limit, 1) + ' dB)') : ''));
      fact('Verdict', cardVerdict(f));
      out.appendChild(facts);
      if (ev) out.appendChild(h('div', { class: 'btn-row' }, h('button', { type: 'button', class: 'btn small', text: 'Show on the trace', onclick: function () { focusOn(ev.xM); } })));
    } else {
      out.appendChild(h('p', { class: 'answer-text' }, termify(cvd(r.answer))));
    }
    // The warnings are with the answer at the top of the page (said once); a finding-less answer keeps them here.
    var warns = f ? [] : (r.warnings || []).filter(function (w) { return (r.headline || r.answer).indexOf(String(w).slice(0, 60)) < 0; });
    // On a calm answer the no-clear-fault note is kept here, as plain words.
    if (f && isCalm(f, r)) (r.warnings || []).filter(isNoFaultNote).forEach(function (w) { out.appendChild(h('p', { class: 'answer-text' }, termify(cvd(w)))); });
    // Each fix is said once: a shot-quality fix is in the Shot quality list under the trace, so it is pointed to, not repeated.
    var ns0 = askSteps(r), steps = f && isCalm(f, r) ? calmSteps(ns0.steps) : ns0.steps, qualityStep = ns0.quality;
    if (steps.length || qualityStep) {
      var nsBox = h('div', null, h('h3', { class: 'sub-h', id: 'ai-steps', tabindex: '-1', text: 'Next steps' }));
      var ns = h('ol', { class: 'steps' });
      steps.forEach(function (x) { ns.appendChild(h('li', null, termify(cvd(x)))); });
      if (qualityStep) ns.appendChild(h('li', { text: 'Fix the shot first: see Shot quality under the trace.' }));
      nsBox.appendChild(ns);
      out.appendChild(nsBox);
    }
    if (r.disagreement && r.alternative) {
      var a = r.alternative;
      out.appendChild(h('div', { class: 'errbox', role: 'note', text: 'The AI picked ' + dispId(a.event_id) + ' (' + (TYPE_WORD[a.type] || a.type) + ') at ' + D(a.past_launch_m) + ' ' + basisWord(a) + '. That disagrees with the deterministic finding, so the deterministic answer is shown first. Confirm before sending a crew.' }));
    }
    var others = warns.filter(function (w) { return !isGainerWarning(w); });
    if (others.length) out.appendChild(warnList(others.map(cvd)));
    var tn = termNote([r.answer].concat(r.nextSteps || [], others));
    if (tn) out.appendChild(tn);
    if (r.modelNoteWithheld) {
      out.appendChild(h('p', { class: 'ai-meta', text: "The AI's own note was withheld: its pick disagreed with the deterministic finding or it reported a finding no tool produced." }));
    } else if (r.modelNote) {
      out.appendChild(h('details', null, h('summary', { text: "AI's own note (not checked)" }), h('p', { class: 'muted', text: idText(cv(r.modelNote)) })));
    }
    var meta = r.deterministic ? 'Found by the trace analysis. ' + (aiOn() ? 'The AI was not asked.' : 'The AI is off on this server.') :
      'Model ' + r.model + ' via ' + r.api + ', ' + r.steps + ' step' + (r.steps === 1 ? '' : 's') + (r.usage ? ', ' + fmt(r.usage.total_tokens) + ' tokens' : '') + ', ' + fmt(r.latencyMs / 1000, 1) + ' s.';
    out.appendChild(h('div', { class: 'ai-line', text: meta }));
    if (r.toolTrace && r.toolTrace.length) {
      var det = h('details', null, h('summary', { text: 'Tool calls (' + r.toolTrace.length + ')' }));
      var ol = h('ol', { class: 'trace-list' });
      r.toolTrace.forEach(function (t) {
        ol.appendChild(h('li', { class: t.ok ? null : 'bad' }, t.tool + (t.ok ? '' : ' (error)') + ': ' + cv(t.ok ? t.summary : (t.error || ''))));
      });
      det.appendChild(ol);
      out.appendChild(det);
    }
    renderResult();
    renderEvents();
    renderLegend();
    draw();
    // Asked by a press of the button: bring the answer into view right under it.
    if (reveal && out.scrollIntoView) {
      var still = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
      out.scrollIntoView({ block: 'nearest', behavior: still ? 'auto' : 'smooth' });
    }
  }

  // ───────────────────────── shot quality ─────────────────────────
  var SEV_ORDER = { fail: 0, warn: 1, info: 2 };
  function loadQuality() {
    var id = state.traceId;
    if (!id) return Promise.resolve();
    var q = [], other = otherWavelengths();
    if (other.length) q.push('other_wavelengths_nm=' + other.join(','));
    return api('/v1/traces/' + id + '/quality' + (q.length ? '?' + q.join('&') : '')).then(function (r) {
      if (id !== state.traceId) return;
      state.qualityGet = { worst: r.worst, findings: r.findings || [], other: other };
      state.quality = mergeQuality();
      renderQuality();
    }).catch(function (err) { needKey(err); });
  }
  // The grade's findings know the span (receive cable); the quality call knows the other wavelengths.
  function mergeQuality() {
    var base = state.qualityGet, g = gradeNow();
    var extra = g && g.quality ? g.quality.findings || [] : [];
    if (!base) return g && g.quality ? { worst: g.quality.worst, findings: extra } : null;
    var seen = {}, out = base.findings.slice();
    out.forEach(function (f) { seen[f.code + '|' + f.message] = true; });
    extra.forEach(function (f) {
      if (seen[f.code + '|' + f.message]) return;
      // the quality call was told about the other wavelengths in this tab; the grade was not
      if (f.code === 'single-wavelength' && base.findings.every(function (x) { return x.code !== 'single-wavelength'; })) return;
      out.push(f);
    });
    var rank = function (x) { return SEV_ORDER[x.severity] !== undefined ? SEV_ORDER[x.severity] : 3; };
    out.sort(function (a, b) { return rank(a) - rank(b); });
    return { worst: out.length ? out[0].severity : 'ok', findings: out };
  }
  function renderQuality() {
    var box = $('quality'), q = state.quality;
    if (!q || !state.traceId) { box.hidden = true; return; }
    box.hidden = false;
    clear(box);
    var f = q.findings || [];
    var n = { fail: 0, warn: 0, info: 0 };
    f.forEach(function (x) { n[x.severity] = (n[x.severity] || 0) + 1; });
    var parts = [];
    if (n.fail) parts.push(plural(n.fail, 'fail'));
    if (n.warn) parts.push(plural(n.warn, 'warning'));
    if (n.info) parts.push(plural(n.info, 'note'));
    box.appendChild(h('div', { class: 'q-head' }, h('h3', { text: 'Shot quality' }), h('span', { class: 'q-sum ' + (n.fail ? 'fail' : n.warn ? 'warn' : 'ok'), text: parts.length ? parts.join(', ') : 'good: nothing to fix' })));
    if (!f.length) return;
    var ul = h('ul', { class: 'q-list' });
    f.forEach(function (x) {
      ul.appendChild(h('li', { class: 'q-item ' + x.severity },
        h('span', { class: 'sev badge ' + (x.severity === 'fail' ? 'b-bad' : x.severity === 'warn' ? 'b-warn' : 'b-neutral'), text: x.severity === 'fail' ? 'Fail' : x.severity === 'warn' ? 'Warning' : 'Note' }),
        h('div', null, h('p', { class: 'q-msg' }, termify(x.message)), x.suggestion ? h('p', { class: 'q-fix' }, termify('Fix: ' + x.suggestion)) : null)));
    });
    box.appendChild(ul);
  }

  // ───────────────────────── pass / fail ─────────────────────────
  function loadProfiles() {
    return api('/v1/profiles').then(function (p) {
      state.profiles = p;
      var sel = $('gr-profile'), keep = sel.value;
      clear(sel);
      (p.profiles || []).forEach(function (x) { sel.appendChild(h('option', { value: x.id, text: x.name, title: x.description })); });
      sel.value = keep && (p.profiles || []).some(function (x) { return x.id === keep; }) ? keep : p.default;
      showProfileName();
      renderGradeForm();
    }).catch(function (err) { needKey(err); });
  }
  // A select cuts a long name short on a narrow screen: the whole name is also written under it.
  function showProfileName() {
    var sel = $('gr-profile'), o = sel.options[sel.selectedIndex];
    $('gr-profile-full').textContent = o && o.value ? o.text : '';
    sel.title = o && o.value ? o.text : '';
  }
  $('gr-profile').addEventListener('change', showProfileName);
  function fillEndSelect(id, autoText) {
    var sel = $(id), keep = sel.value;
    clear(sel);
    sel.appendChild(h('option', { value: 'auto', text: autoText }));
    ((state.trace && state.trace.events) || []).forEach(function (e) {
      if (e.type === 'front') return;
      sel.appendChild(h('option', { value: e.id, text: dispId(e.id) + ' at ' + D(e.xM) + (e.role ? ' (' + ROLE_WORD[e.role] + ')' : '') }));
    });
    sel.appendChild(h('option', { value: 'm', text: 'At a distance (' + state.unit + ')' }));
    var found = false;
    for (var i = 0; i < sel.options.length; i++) if (sel.options[i].value === keep) found = true;
    sel.value = found ? keep : 'auto';
    $(id + '-mw').hidden = sel.value !== 'm';
  }
  function renderGradeForm() {
    fillEndSelect('gr-launch', 'Automatic (labeled or detected)');
    fillEndSelect('gr-recv', 'Automatic (no receive cable)');
    $('gr-go').disabled = !state.traceId || state.grading;
  }
  ['gr-launch', 'gr-recv'].forEach(function (id) {
    $(id).addEventListener('change', function () { $(id + '-mw').hidden = $(id).value !== 'm'; if ($(id).value === 'm') $(id + '-m').focus(); });
  });
  $('gr-conn').addEventListener('change', function () { state.connTouched = true; });
  function endValue(id, what) {
    var v = $(id).value;
    if (v === '' || v === 'auto') return undefined;
    if (v === 'm') {
      var n = parseFloat($(id + '-m').value);
      if (!isFinite(n) || n < 0) throw new Error('Enter the ' + what + ' distance in ' + unitWord() + ', or choose Automatic.');
      return Math.round(fromDisp(n) * 1000) / 1000;
    }
    return v;
  }
  function gradeBody() {
    var b = {};
    var p = $('gr-profile').value;
    if (p) b.profile = p;
    b.connector_kind = $('gr-conn').value;
    var le = endValue('gr-launch', 'launch end');
    if (le !== undefined) b.launch_end = le;
    var rs = endValue('gr-recv', 'receive start');
    if (rs !== undefined) b.receive_start = rs;
    if ($('gr-ref').checked) b.reference_grade_cords = true;
    return b;
  }
  // The expected length a request carries. A box the person has not edited carries none: the server answers at the length it
  // keeps, and the reply's length is shown (so a stored length the person has not seen is never dropped). An edited box carries
  // its number, or null when the person emptied it (the server forgets the length). Throws on a number out of range.
  function expectedField(id) {
    if (!state.expDirty[id]) return undefined;
    var exp = expectedValue();
    return exp === undefined ? null : exp;
  }
  // The box in meters (null when empty, NaN when not a valid length).
  function boxMeters() { try { var v = expectedValue(); return v === undefined ? null : v; } catch (e) { return NaN; } }
  function editsOf(id) { return state.expEdits[id] || 0; }
  // A reply says which expected length it used (m, or null for none; undefined from a server that does not say). The page takes
  // it as the server's: the box shows it unless the person is editing, the list forgets a verdict made at another length, and,
  // when asked to (rerun), a grade or answer on screen made at another length is made again at this one.
  function adoptExpected(id, m, rerun) {
    if (m === undefined || !id) return false;
    var prev = state.expKept[id];
    state.expKept[id] = m;
    var changed = prev !== undefined && prev !== m;
    if (changed) forgetVerdict(id);
    if (id !== state.traceId || state.expDirty[id] || (state.expSync && state.expSync.id === id)) return changed;
    if (boxMeters() !== m) restoreForm(id, m, true);
    if (changed) {
      // A grade on screen made at the old length is made again (unless this reply is that grade); an answer made at the old
      // length is found again when that is quick and free (AI off), and is marked out of date otherwise.
      if (rerun && gradeNow()) { state.grade = null; runGrade(); }
      if (state.finding || noEventAsk()) { if (!aiOn() && canAsk()) autoFind(true); else markFindingStale(); }
      renderResult();
    }
    return changed;
  }
  function gradeRequest() {
    var b = gradeBody(), exp = expectedField(state.traceId);
    if (exp !== undefined) b.expected_length_m = exp;
    return b;
  }
  $('grade-form').addEventListener('submit', function (e) { e.preventDefault(); runGrade(); });
  function runGrade() {
    var id = state.traceId;
    if (!id) return;
    var body;
    try { body = gradeRequest(); } catch (err) { state.gradeErr = err.message; renderGrade(); return Promise.resolve(); }
    state.grading = true;
    var btn = $('gr-go');
    btn.disabled = true;
    btn.classList.add('busy');
    $('gr-hint').textContent = 'Grading';
    $('gr-hint').className = 'hint';
    renderResult();
    var post = function (b) { return api('/v1/traces/' + id + '/grade', { json: b }); };
    var sent = 'expected_length_m' in body, edits = editsOf(id), superseded = false;
    // A server from before the expected length was a grade field answers 400 to it: grade again without it, as before.
    return post(body).catch(function (err) {
      if (err && err.status === 400 && body.expected_length_m !== undefined) { var b2 = {}; Object.keys(body).forEach(function (k) { if (k !== 'expected_length_m') b2[k] = body[k]; }); return post(b2); }
      throw err;
    }).then(function (r) {
      var used = r.expected_length_m !== undefined ? r.expected_length_m : sent ? body.expected_length_m : undefined;
      if (sent && editsOf(id) === edits) { state.expDirty[id] = false; setUnsent(id, undefined); }
      if (id !== state.traceId) { adoptExpected(id, used, false); return; }
      // The person edited the length while this grade was on its way: it answers inputs no longer on screen. Grade again.
      if (editsOf(id) !== edits) { superseded = true; return; }
      adoptExpected(id, used, false);
      state.grade = r;
      state.gradeErr = null;
      state.gradeStale = false;
      state.quality = mergeQuality();
    }).catch(function (err) {
      if (id !== state.traceId) return;
      if (needKey(err)) return;
      state.grade = null;
      state.gradeErr = err.message;
      state.gradeStale = false;
    }).then(function () {
      state.grading = false;
      btn.classList.remove('busy');
      btn.disabled = !state.traceId;
      if (id !== state.traceId) return;
      if (superseded) { runGrade(); return; }
      renderGrade();
      renderEvents();
      renderQuality();
      renderLegend();
      if (state.ask) renderAsk(state.ask, true);
      draw();
    });
  }
  function cap(s) { s = String(s || ''); return s.charAt(0).toUpperCase() + s.slice(1); }
  function checkVal(v, c, d) {
    if (v === null || v === undefined) return 'n/a';
    return c.unit === 'm' ? D(v) : fmt(v, d === undefined ? 2 : d) + ' ' + c.unit;
  }
  function checkLine(c) {
    var where = c.eventId ? dispId(c.eventId) + ' at ' + D(c.xM) : c.xM !== undefined && c.xM !== null ? 'at ' + D(c.xM) : 'span';
    var val = checkVal(c.value, c);
    var lim = c.limit === null ? '' : ' (limit ' + checkVal(c.limit, c) + ')';
    return { where: where, val: val, lim: lim };
  }
  // One failing check as a plain sentence, in the display unit.
  function failSentence(c) {
    if (c.name === 'continuity' && c.value !== null && c.value !== undefined) return 'The fiber ends at ' + D(c.value) + ' from the OTDR port' + (c.limit !== null && c.limit !== undefined ? ', short of the span end at ' + D(c.limit) : '') + '.';
    var l = checkLine(c);
    return cap(c.name) + ' ' + l.where + ': ' + l.val + l.lim + '.';
  }
  // The checks in the bar: one badge per kind of check, with the worst value.
  function groupChecks(checks) {
    var order = [], by = {};
    checks.forEach(function (c) {
      if (!by[c.name]) { by[c.name] = []; order.push(c.name); }
      by[c.name].push(c);
    });
    return order.map(function (name) {
      var list = by[name], failed = list.filter(function (c) { return c.pass === false; }), passed = list.filter(function (c) { return c.pass === true; });
      var skipped = list.length - failed.length - passed.length, label = cap(name), val = '';
      if (failed.length) {
        var c0 = failed[0];
        val = (c0.eventId ? dispId(c0.eventId) + ' ' : '') + checkVal(c0.value, c0) + (failed.length > 1 ? ', ' + failed.length + ' fail' : '');
        return { label: label, status: 'fail', val: val };
      }
      if (passed.length) {
        var nums = passed.filter(function (c) { return typeof c.value === 'number'; });
        if (nums.length) {
          var best = nums.reduce(function (a, b) { return (name === 'event loss' || name === 'reflectance') && b.value > a.value ? b : a; });
          val = (nums.length > 1 && (name === 'event loss' || name === 'reflectance') ? 'max ' : '') + checkVal(best.value, best);
        }
        if (skipped) val += (val ? ', ' : '') + skipped + ' not graded';
        return { label: label, status: 'pass', val: val };
      }
      return { label: label, status: 'check', val: skipped + ' not graded' };
    });
  }
  var GRADE_CHECK_CLASS = { pass: 'b-ok', fail: 'b-bad', check: 'b-warn' };
  var VERDICT_CLASS = { ok: 'v-pass', bad: 'v-fail', stale: 'v-stale', caution: 'v-stale', neutral: 'v-none' };
  // Three states with no pass or fail, three sentences: cannot tell (the trace cannot show whether the fiber reaches its far end),
  // not graded (no check applies) and a pass with no length check (no expected length was given).
  var CANNOT_TELL_DETAIL = 'this trace cannot separate a break from a healthy far end, so there is no pass or fail. Confirm the far end before calling it either.';
  var CANNOT_TELL_WHY = 'Cannot tell: ' + CANNOT_TELL_DETAIL;
  // Said beside a Fail when the trace also cannot show the far end: neither is hidden.
  var FAR_END_WHY = 'The far end is not confirmed: this trace cannot show whether the fiber reaches its expected length.';
  // Why a grade with no graded check is neither pass nor fail, in one sentence.
  var NOT_GRADED_WHY = 'No graded check applies at this wavelength with these limits, so there is no pass or fail.';
  // (the server's own reason, unless it is that no limit applies: a trace with no fiber on it, an end that can be a connector)
  function notGradedWhy(gr) { var r = gr && gr.reasons && gr.reasons[0]; return r && !/^No check could be graded/.test(r) ? r : gr && gr.profile && gr.wavelengthNm ? 'No check in ' + gr.profile.name + ' applies at ' + gr.wavelengthNm + ' nm, so there is no pass or fail.' : NOT_GRADED_WHY; }
  // Text the server wrote for the last answer (its deterministic next steps and warnings, never the model's words), in the unit now.
  function askText(t) { return convertText(t, state.askDetUnit || state.askUnit, state.unit); }
  // The next steps worth showing: a shot-quality fix is listed under the trace, so it is pointed to, not repeated.
  function askSteps(r) {
    var all = (r && r.nextSteps) || [], steps = all.filter(function (x) { return !/^Shot quality \(/.test(x); });
    return { steps: steps, quality: all.length > steps.length };
  }
  // The result area, the top of the page. First the answer: what was found in plain words, where (past the launch cable, with
  // what the OTDR reads), how sure, the first next step and any warning that bears on it. Then the verdict, why, and the grade's
  // checks. Every number is a server field through the page's formatter; every sentence from the server is deterministic text.
  function renderResult() {
    var bar = $('result'), t = state.trace, v = openVerdict(), g = v.g, f = v.f, ask = f ? state.ask : null;
    var word = $('res-word'), h2 = $('result-h'), why = $('res-why'), checks = clear($('res-checks'));
    var broke = v.broke, gr = g ? g.grade : null, cs = gr ? gr.checks || [] : [];
    var graded = cs.filter(function (c) { return c.pass !== null; }), failed = graded.filter(function (c) { return c.pass === false; });
    bar.classList.remove('is-pass', 'is-fail', 'is-stale', 'has-answer');
    $('res-file').textContent = t ? t.fileName : '';
    // The verdict word: what effectivePass decided, in words the page can stand behind (verdictLabel).
    word.hidden = !t;
    if (t && (g || broke || v.stale)) {
      var vl = verdictLabel(v);
      word.textContent = vl.word;
      word.className = 'verdict-word ' + VERDICT_CLASS[vl.tone];
      if (vl.tone === 'ok') bar.classList.add('is-pass');
      else if (vl.tone === 'bad') bar.classList.add('is-fail');
    } else {
      word.textContent = 'Not graded';
      word.className = 'verdict-word v-none';
    }
    // (nothing found on the trace: cannot tell, unless a check on it fails)
    if (t && noEventAsk() && noEventAsk().continuity === 'cannot_tell' && v.pass !== false) { word.textContent = 'Cannot tell'; word.className = 'verdict-word ' + VERDICT_CLASS.caution; }
    // The answer.
    renderAnswer(f, ask);
    if (!t) h2.textContent = 'No trace loaded';
    else if (f && isCannotTell(f) && !state.findingStale && ask && ask.headline) h2.textContent = idText(askText(ask.headline));
    else if (f) h2.textContent = outcomeLine(f, isCalm(f, ask));
    else if (state.busy) h2.textContent = 'Finding the fault';
    else if (noEventAsk()) h2.textContent = idText(askText(noEventAsk().headline));
    else if (g && v.cannotTell && v.pass !== false) h2.textContent = 'Cannot tell whether the fiber reaches its far end';
    else if (g && v.notGraded) h2.textContent = 'Not graded: no graded check applies';
    else if (g) h2.textContent = gr.pass ? 'All ' + graded.length + ' graded checks pass' : failed.length ? failSentence(failed[0]) : 'The trace fails';
    else h2.textContent = canAsk() ? 'Press Find the fault for where the fault is' : 'This trace has not been graded';
    // Why the verdict is what it is.
    if (!t) why.textContent = 'Add a .sor file and the fault position, the verdict and what to do next appear here.';
    else if (state.gradeErr) why.textContent = state.gradeErr;
    else if (noEventAsk() && v.pass !== false) why.textContent = 'First: ' + idText(askText((noEventAsk().nextSteps || [])[0] || ''));
    else if (v.cannotTell && v.pass === false && gr) why.textContent = 'Fail: ' + failed.length + ' of ' + graded.length + ' graded checks fail against ' + gr.profile.name + '.' + (failed.length ? ' ' + failSentence(failed[0]) : '') + ' ' + FAR_END_WHY;
    else if (v.cannotTell) why.textContent = CANNOT_TELL_WHY;
    else if (broke) why.textContent = 'Fail: no continuity, the fiber ends before its expected length. ' + (!g ? 'Grade it for the event checks too.' : failed.length ? failed.length + ' of ' + graded.length + ' graded checks fail too.' : 'The graded checks pass up to where the light ends.');
    else if (!g) why.textContent = 'Not graded yet: grade it to check the events against the limits in Grade settings.';
    else if (v.notGraded) why.textContent = notGradedWhy(gr);
    else if (!gr.pass) why.textContent = 'Fail: ' + failed.length + ' of ' + graded.length + ' graded checks fail against ' + gr.profile.name + '.' + (f && failed.length ? ' ' + failSentence(failed[0]) : '') + ' Grade settings lists every reason.';
    else if (v.lenChecked) why.textContent = 'Pass: all ' + graded.length + ' graded checks pass against ' + gr.profile.name + ' at ' + gr.wavelengthNm + ' nm, ' + gr.connectorKind.toUpperCase() + ' connectors, and the length was checked.';
    else why.textContent = 'All ' + graded.length + ' graded checks pass against ' + gr.profile.name + ', but only up to where the light ends, so a fiber that breaks early can still pass. Enter the expected fiber length to check it.';
    groupChecks(cs).forEach(function (it) {
      checks.appendChild(h('li', null, h('span', { text: it.label }), h('span', { class: 'badge ' + GRADE_CHECK_CLASS[it.status], text: it.status === 'pass' ? 'Pass' : it.status === 'fail' ? 'Fail' : 'Check' }), it.val ? h('span', { class: 'val', text: it.val }) : null));
    });
    // Out of date: the grade (settings changed) or the finding (labels, events or the expected length changed).
    var stale = (g && state.gradeStale) ? STALE_GRADE : (f && state.findingStale) ? STALE_FIND : '';
    $('res-stale').textContent = stale;
    $('res-stale').hidden = !stale;
    if (stale) bar.classList.add('is-stale');
    // What to do from here, in the order a tech would: find, give the length, grade.
    var showFind = !!t && canAsk() && !state.busy && !noEventAsk() && (!f || state.findingStale);
    var showExp = !!f && !state.findingStale && !v.lenChecked && !v.cannotTell && f.outcome !== 'break' && (f.reaches_expected === null || f.reaches_expected === undefined);
    var showGrade = !!t && (!g || state.gradeStale);
    $('res-find').hidden = !showFind;
    $('res-find').textContent = f ? 'Find the fault again' : 'Find the fault';
    $('res-exp').hidden = !showExp;
    $('res-grade').hidden = !showGrade;
    $('res-grade').className = 'btn' + (showFind ? '' : ' btn-primary');
    $('res-grade').textContent = g && state.gradeStale ? 'Grade again' : 'Grade this trace';
    $('res-grade').disabled = state.grading;
    $('res-act').hidden = !(showFind || showExp || showGrade);
    // The measured length and the limits, small, under the answer.
    var len = '-';
    if (g && g.span) len = DM(g.span.lengthM);
    else if (t && typeof t.endM === 'number') len = DM(Math.max(0, t.endM - (t.launch && t.launch.detected ? t.launch.xM : 0)));
    var lenEl = clear($('rf-len')), lenL = launchOffsetM(t);
    lenEl.appendChild(document.createTextNode(len));
    if (lenL > 0 && len !== '-') lenEl.appendChild(h('span', { class: 'rf-basis', text: g && g.span && !g.span.start.cable ? 'from the OTDR port' : 'past the launch cable' }));
    $('rf-prof').textContent = g ? g.grade.profile.name : '-';
    $('zfault').disabled = !findingEvent();
    renderGradeHint();
    syncOpenPf();
    // The open trace's cable row says what the bar says, so it redraws with it (an Out of date cue clears in both at once).
    if (state.cable && state.cable.res && !state.cable.busy && state.cable.body.trace_ids.indexOf(state.traceId) >= 0) renderCable();
  }
  // The answer block: the distance, its frame, how sure, the first next step and the warnings. Hidden until there is a finding.
  function renderAnswer(f, ask) {
    var fig = $('res-fig'), next = $('res-next'), warn = clear($('res-warn')), facts = clear($('res-facts'));
    fig.hidden = !f;
    $('result').classList.toggle('has-answer', !!f);
    if (!f) { next.hidden = true; return; }
    $('res-dist').textContent = D(f.past_launch_m);
    $('res-frame').textContent = basisWord(f);
    var calm = isCalm(f, ask);
    var what = calm ? (f.type === 'end' ? 'The light reaches the far end here. ' : 'The largest event on the trace, not a fault. ') : '';
    $('res-sub').textContent = what + (markedOnly(f) ? 'Where the OTDR put its end marker, not where this trace shows the light ending. ' : 'Plus or minus ' + D(f.plus_minus_m) + '. ') + (f.launch_m > 0 ? 'The OTDR reads ' + DM(f.display_m) + ' at event ' + dispId(f.event_id) + '.' : 'Event ' + dispId(f.event_id) + '. No launch cable was found, so this is also what the OTDR reads.');
    function fact(k, val) { facts.appendChild(h('div', null, h('dt', { text: k }), h('dd', null, val))); }
    // How sure the pick is means nothing when there is no fault to pick: on a calm answer the facts say what is true instead.
    if (calm) fact('Fault', 'none found on this trace');
    else fact('Confidence', h('span', { class: 'badge ' + (CONF_BADGE[f.confidence] || 'b-neutral'), text: cap(f.confidence) }));
    fact('Length', lengthWord(f));
    if (f.concern) {
      var d = f.concern.check === 'reflectance' ? 1 : 2;
      fact(f.concern.check === 'reflectance' ? 'Reflectance' : 'Loss', fmt(f.concern.value, d) + ' dB, ' + (f.concern.not_held || 'limit ' + fmt(f.concern.limit, d) + ' dB'));
    }
    // The first next step, with the rest one press away in Fault finding.
    var ns = askSteps(ask);
    if (calm) ns.steps = calmSteps(ns.steps);
    var first = ns.steps[0] || (ns.quality ? 'Fix the shot first: see Shot quality under the trace.' : '');
    next.hidden = !first;
    $('res-next-h').textContent = calm ? 'If service is still down' : 'Next step';
    clear($('res-step'));
    if (first) add($('res-step'), termify(askText(first)));
    var total = ns.steps.length + (ns.quality ? 1 : 0);
    $('res-steps').hidden = total < 2;
    $('res-steps').textContent = 'All ' + total + ' next steps';
    // Warnings that bear on the answer: a possible gainer, a launch cable that may be missed, an AI pick that disagrees.
    // A no-clear-fault note is said by the headline and the next step on a calm answer (the card keeps it); next to a real
    // caution it is a plain note, never an alarm.
    ((ask && ask.warnings) || []).forEach(function (w) {
      if (isNoFaultNote(w)) {
        if (!calm) warn.appendChild(h('div', { class: 'callout', role: 'note' }, h('strong', { text: 'No clear fault' }), h('span', null, termify(askText(w)))));
        return;
      }
      warn.appendChild(h('div', { class: 'callout warn', role: 'note' }, h('strong', { text: isGainerWarning(w) ? 'Why the confidence is low' : 'Check this' }), h('span', null, termify(askText(w)))));
    });
    if (ask && ask.disagreement && ask.alternative) {
      var a = ask.alternative;
      warn.appendChild(h('div', { class: 'callout warn', role: 'note' }, h('strong', { text: 'The AI picked another event' }),
        h('span', { text: 'It picked ' + dispId(a.event_id) + ' at ' + D(a.past_launch_m) + ' ' + basisWord(a) + '. The answer above is the code\'s. Confirm before sending a crew.' })));
    }
  }
  // Fault finding is where the tech note, the expected length and the full answer live.
  function showFaultTab(focusEl) {
    var tab = $('tab-fault');
    if (tab.getAttribute('aria-selected') !== 'true') selectTab(tab, false);
    if (!focusEl) return;
    focusEl.focus({ preventScroll: true });
    if (focusEl.scrollIntoView) focusEl.scrollIntoView({ block: 'center' });
  }
  $('res-grade').addEventListener('click', function () { runGrade(); });
  $('res-find').addEventListener('click', function () { runAsk(true); });
  $('res-exp').addEventListener('click', function () { showFaultTab($('expected')); });
  $('res-steps').addEventListener('click', function () { var s = $('ai-steps'); showFaultTab(s || $('ai-out')); });
  // The Grade settings hint says what the bar says (a break fails a trace the events grade as passing), so the result bar redraws it too.
  function renderGradeHint() {
    if (state.grading) return;
    var v = openVerdict(), g = v.g, vl = verdictLabel(v);
    $('gr-hint').textContent = g ? (vl.tone !== 'stale' ? vl.word : state.gradeStale ? 'Out of date: grade again' : 'Out of date: find the fault again') : state.gradeErr ? 'Error' : 'Not graded yet';
    $('gr-hint').className = 'hint' + (g ? (vl.tone === 'ok' ? ' t-ok' : vl.tone === 'bad' ? ' t-bad' : '') : state.gradeErr ? ' t-bad' : '');
  }
  function renderGrade() {
    renderResult();
    var out = clear($('grade-out'));
    var g = gradeNow();
    renderGradeHint();
    if (state.gradeErr) { out.appendChild(errBox(state.gradeErr, runGrade)); return; }
    if (!g) {
      out.appendChild(h('p', { class: 'muted', text: state.traceId ? 'Pick the limits and press Grade: every event, section and the span loss against the profile, with the reason for each fail.' : 'Load a trace to grade it.' }));
      return;
    }
    var gr = g.grade, checks = gr.checks || [];
    var graded = checks.filter(function (c) { return c.pass !== null; });
    var failed = graded.filter(function (c) { return c.pass === false; });
    var ng = isNotGraded(gr), ctg = isCannotTell(gr);
    var ctFails = ctg && gr.pass === false && !ng;
    if (ctg && !ctFails) out.appendChild(h('p', { class: 'answer-text', role: 'status' }, h('strong', { text: 'Cannot tell' }), ': ' + CANNOT_TELL_DETAIL));
    else out.appendChild(h('p', { class: 'answer-text', role: 'status' }, h('strong', { text: (ng ? 'Not graded' : gr.pass ? 'Pass: all ' + graded.length + ' graded checks pass' : 'Fail: ' + failed.length + ' of ' + graded.length + ' checks fail') }), ng ? '. ' + notGradedWhy(gr) : ' (' + gr.profile.name + ' at ' + gr.wavelengthNm + ' nm, ' + gr.connectorKind.toUpperCase() + ' connectors)'));
    if (ctFails) out.appendChild(h('p', { class: 'answer-text' }, FAR_END_WHY));
    // (no stretch of fiber was found to grade: said beside Cannot tell too, with what to do about it)
    if (ctg && ng && g.span === null) out.appendChild(h('p', { class: 'answer-text' }, notGradedWhy(gr)));
    if (!gr.pass && !ng && (!ctg || ctFails)) {
      out.appendChild(h('h3', { class: 'sub-h', text: 'Why it fails' }));
      var ol = h('ol', { class: 'fails' });
      failed.forEach(function (c) {
        var l = checkLine(c);
        ol.appendChild(h('li', null, h('strong', { text: cap(c.name) }), ' ' + l.where + ': ' + l.val + l.lim, h('p', { text: c.why })));
      });
      out.appendChild(ol);
    }
    // span
    var sp = g.span;
    if (sp) {
      out.appendChild(h('h3', { class: 'sub-h', text: 'Span' }));
      var loss = sp.loss || {};
      var dl = h('dl', { class: 'meta' });
      var row = function (k, v) { dl.appendChild(h('dt', { text: k })); dl.appendChild(h('dd', { text: v })); };
      row('Start, from the OTDR port', D(sp.start.xM) + (sp.start.eventId ? ' (' + dispId(sp.start.eventId) + ')' : '') + (sp.start.cable ? ', launch cable end' : ', no launch cable'));
      row('End, from the OTDR port', D(sp.end.xM) + (sp.end.eventId ? ' (' + dispId(sp.end.eventId) + ')' : '') + (sp.end.cable ? ', receive cable start' : ', far end'));
      row('Length', DM(sp.lengthM) + (sp.fiberLengthM ? ' display, ' + DM(sp.fiberLengthM) + ' fiber' : ' display'));
      row('Loss', (loss.levelDb !== null && loss.levelDb !== undefined ? fmt(loss.levelDb, 3) + ' dB level method' : '-') + (loss.sumDb !== null && loss.sumDb !== undefined ? ', ' + fmt(loss.sumDb, 3) + ' dB sum' : ''));
      out.appendChild(dl);
      out.appendChild(h('p', { class: 'hint', text: 'Positions in the checks and the span are from the OTDR port. The length is the span itself.' }));
      var sn = [sp.start.note, sp.end.note].filter(Boolean);
      if (sn.length) out.appendChild(h('details', null, h('summary', { text: 'How the span was set' }), warnList(sn)));
    }
    // budget
    if (gr.budget) {
      var bc = checks.filter(function (c) { return c.name === 'span loss vs budget'; })[0];
      out.appendChild(h('h3', { class: 'sub-h', text: 'Loss budget' }));
      var tb = h('tbody');
      gr.budget.steps.forEach(function (s) {
        tb.appendChild(h('tr', { class: s.step === 'Loss budget' ? 'total' : null }, h('td', { text: s.step }), h('td', { class: 'r', text: fmt(s.value, 2) + ' dB' }), h('td', { class: 'muted', text: s.note })));
      });
      tb.appendChild(h('tr', { class: 'total' }, h('td', { text: 'Span loss' }), h('td', { class: 'r', text: fmt(gr.budget.lossDb, 2) + ' dB' }),
        h('td', null, bc && bc.pass !== null ? h('span', { class: 'badge ' + (bc.pass ? 'b-ok' : 'b-bad'), text: bc.pass ? 'Within' : 'Over' }) : h('span', { class: 'muted', text: 'not graded' }))));
      out.appendChild(h('div', { class: 'tablewrap' }, h('table', { class: 'budget' }, h('caption', { class: 'sr-only', text: 'Loss budget' }), tb)));
    }
    if (gr.pass && gr.reasons && gr.reasons[0]) out.appendChild(h('p', { class: 'muted', text: gr.reasons[0] }));
    if (gr.notes && gr.notes.length) out.appendChild(h('details', null, h('summary', { text: 'Not graded (' + gr.notes.length + ')' }), warnList(gr.notes)));
    // every check
    var det = h('details', null, h('summary', { text: 'All checks (' + checks.length + ')' }));
    var tbody = h('tbody');
    checks.forEach(function (c) {
      var l = checkLine(c);
      tbody.appendChild(h('tr', { title: c.why }, h('td', { text: cap(c.name) }), h('td', { text: l.where }), h('td', { class: 'r', text: l.val }), h('td', { class: 'r', text: c.limit === null ? '-' : checkVal(c.limit, c) }),
        h('td', null, pfBadge(c.pass, 'Not graded'))));
    });
    det.appendChild(h('div', { class: 'tablewrap' }, h('table', { class: 'checks' },
      h('thead', null, h('tr', null, h('th', { scope: 'col', text: 'Check' }), h('th', { scope: 'col', text: 'Where' }), h('th', { scope: 'col', class: 'num-h', text: 'Value' }), h('th', { scope: 'col', class: 'num-h', text: 'Limit' }), h('th', { scope: 'col', text: 'Result' }))), tbody)));
    out.appendChild(det);
  }

  // ───────────────────────── cursors ─────────────────────────
  var measTimer = null, measSeq = 0, measCache = {}, measCtl = null;
  var TOOLS = [['two_point', '2-point loss A to B'], ['section', 'Section A to B (LSA)'], ['splice', 'Splice loss at A (5-point)'], ['reflectance', 'Reflectance at A'], ['orl', 'ORL A to B']];
  // <samples>
  // Where the samples sit on the OTDR scale. GET /v1/traces/:id/samples gives offset_m, the distance of sample 0 (negative when the
  // record starts before the port, as on some units); a response without it starts at 0. Sample k is at offset_m + k * spacing_m.
  function sampleOffset(s) { return s && typeof s.offset_m === 'number' && isFinite(s.offset_m) ? s.offset_m : 0; }
  // The page itself does not call sampleX and sampleIndexAt; test/web-samples.test.ts loads and checks them (the sample position rules).
  // eslint-disable-next-line no-unused-vars
  function sampleX(s, k) { return sampleOffset(s) + k * s.spacing_m; }
  // eslint-disable-next-line no-unused-vars
  function sampleIndexAt(s, x) { return Math.round((x - sampleOffset(s)) / s.spacing_m); }
  function binIndexAt(s, x) { return Math.floor((x - sampleOffset(s)) / s.bin_m); }
  function samplesMinX(s) { return Math.min(0, sampleOffset(s)); }
  function samplesMaxX(s) { return sampleOffset(s) + s.n * s.spacing_m; }
  // </samples>
  function curMax() { var s = state.samples; return s ? Math.max(0, samplesMaxX(s) - s.spacing_m) : 0; }
  function viewCenter() { var v = state.view; return v ? (v.x0 + v.x1) / 2 : 0; }
  function setCursor(w, x, opts) {
    if (!state.samples) return;
    opts = opts || {};
    x = Math.max(0, Math.min(curMax(), x));
    state.cur[w] = round1(x);
    state.added = null;
    if (opts.live) { syncCursorInputs(); draw(); return; }
    renderCursors();
    draw();
    scheduleMeasure(opts.delay);
  }
  // A tap places the active cursor; after A, the next tap places B.
  function placeActive(x) {
    var w = state.cur.active;
    var firstA = w === 'a' && state.cur.b === null;
    if (firstA) state.cur.active = 'b';
    setCursor(w, x);
  }
  function pickCursor(w) {
    state.cur.active = w;
    if (state.cur[w] === null && state.samples) setCursor(w, viewCenter());
    else { renderCursors(); draw(); }
  }
  function nudgeStep(coarse) {
    var s = state.samples, v = state.view, pw = state.proj ? state.proj.pw : 600;
    if (!s || !v) return 1;
    var fine = Math.max(s.spacing_m, (v.x1 - v.x0) / Math.max(1, pw));
    return coarse ? fine * 10 : fine;
  }
  function nudge(w, dir, coarse) {
    if (!state.samples) return;
    if (state.cur[w] === null) { setCursor(w, viewCenter(), { delay: 400 }); return; }
    var x = state.cur[w] + dir * nudgeStep(coarse);
    setCursor(w, x, { delay: 400 });
    var v = state.view;
    if (v && (state.cur[w] < v.x0 || state.cur[w] > v.x1)) { var span = v.x1 - v.x0; clampView(state.cur[w] - span / 2, state.cur[w] + span / 2); draw(); }
  }
  function clearCursors() {
    state.cur = { a: null, b: null, active: 'a' };
    state.meas = {};
    state.added = null;
    measSeq++;
    renderCursors();
    draw();
  }
  // The plot is a slider for the active cursor: screen readers hear its position in the unit in use.
  function syncScreenAria() {
    var el = $('screen'), c = state.cur, has = !!(state.traceId && state.samples), w = c.active, v = has ? c[w] : null;
    el.setAttribute('aria-valuemin', '0');
    el.setAttribute('aria-valuemax', has ? String(round1(toDisp(curMax()))) : '0');
    el.setAttribute('aria-valuenow', v === null ? '0' : String(round1(toDisp(v))));
    el.setAttribute('aria-valuetext', !has ? 'No trace loaded' : v === null ? 'No cursor placed. Click the trace, or press A or B.' : 'Cursor ' + w.toUpperCase() + ' at ' + mText(v));
  }
  function syncCursorInputs() {
    syncScreenAria();
    ['a', 'b'].forEach(function (w) {
      var inp = $('cur-' + w);
      if (document.activeElement !== inp) inp.value = state.cur[w] === null ? '' : inputValue(state.cur[w], state.unit);
    });
  }
  function renderCursors() {
    var c = state.cur, has = !!(state.traceId && state.samples);
    ['a', 'b'].forEach(function (w) {
      $('cur-pick-' + w).setAttribute('aria-pressed', String(c.active === w));
      $('cur-pick-' + w).disabled = !has;
      $('cur-' + w).disabled = !has;
      $('cur-' + w + '-dn').disabled = !has;
      $('cur-' + w + '-up').disabled = !has;
      $('cur-' + w).max = has ? String(Math.round(toDisp(curMax()) * 10) / 10) : '';
    });
    syncCursorInputs();
    $('cur-clear').disabled = c.a === null && c.b === null;
    $('cur-add').disabled = c.a === null;
    $('cursors').classList.toggle('idle', c.a === null);
    $('cur-status').textContent = !has ? 'Load a trace to use the cursors.'
      : c.a === null ? 'Click or tap the trace to place cursor A, then B. Drag a cursor to move it.'
      : c.b === null ? 'Cursor A at ' + mText(c.a) + '. Tap the trace again to place cursor B.'
      : 'A at ' + mText(c.a) + ', B at ' + mText(c.b) + ', ' + mText(Math.abs(c.b - c.a)) + ' apart. The next tap moves cursor ' + c.active.toUpperCase() + '.';
    var cb = $('cur-basis'), cl = launchOffsetM(state.trace);
    cb.textContent = has ? 'Cursor distances are on the OTDR scale, from the OTDR port, as on the instrument.' + (cl > 0 ? ' The launch cable ends at ' + D(cl) + '.' : '') : '';
    renderMeasure();
    renderLegend();
  }
  function scheduleMeasure(ms) {
    clearTimeout(measTimer);
    measTimer = setTimeout(runMeasure, ms === undefined ? 300 : ms);
  }
  function runMeasure() {
    var c = state.cur, id = state.traceId;
    if (!id || c.a === null) { state.meas = {}; renderMeasure(); return; }
    var a = round1(c.a);
    var jobs = [['splice', { tool: 'splice', x_m: a }], ['reflectance', { tool: 'reflectance', x_m: a }]];
    if (c.b !== null) {
      var lo = round1(Math.min(c.a, c.b)), hi = round1(Math.max(c.a, c.b));
      if (hi > lo) jobs.push(['two_point', { tool: 'two_point', a_m: lo, b_m: hi }], ['section', { tool: 'section', a_m: lo, b_m: hi }], ['orl', { tool: 'orl', a_m: lo, b_m: hi }]);
    }
    var keep = {};
    jobs.forEach(function (j) { keep[j[0]] = true; });
    Object.keys(state.meas).forEach(function (k) { if (!keep[k]) delete state.meas[k]; });
    if (Object.keys(measCache).length > 400) measCache = {};
    var seq = ++measSeq;
    // One request for everything not cached: the readout is up to five tools.
    var todo = [];
    jobs.forEach(function (j) {
      var key = state.unit + ' ' + id + ' ' + JSON.stringify(j[1]);
      if (measCache[key]) { state.meas[j[0]] = measCache[key]; return; }
      state.meas[j[0]] = { pending: true };
      todo.push({ name: j[0], key: key, body: j[1] });
    });
    // A new readout replaces the one still on its way: cancel it, so the server drops its measurements not yet started.
    if (measCtl) measCtl.abort();
    measCtl = null;
    if (todo.length) {
      measCtl = typeof AbortController === 'function' ? new AbortController() : null;
      api('/v1/traces/' + id + '/measure', { json: { tools: todo.map(function (x) { return x.body; }) }, signal: measCtl ? measCtl.signal : undefined }).then(function (r) {
        (r.results || []).forEach(function (res, i) {
          var t = todo[i];
          if (!t) return;
          if (res && res.error) { if (seq === measSeq) state.meas[t.name] = { error: res.error.message || 'Could not measure.' }; return; }
          measCache[t.key] = res;
          if (seq === measSeq && id === state.traceId) state.meas[t.name] = res;
        });
        if (seq !== measSeq || id !== state.traceId) return;
        renderMeasure();
      }).catch(function (err) {
        if (seq !== measSeq || id !== state.traceId) return;
        if (needKey(err)) return;
        todo.forEach(function (t) {
          state.meas[t.name] = err.status === 429 ? { error: 'Too many requests: measuring again in ' + (err.retryAfter || 5) + ' s.' } : { error: err.message };
        });
        if (err.status === 429) scheduleMeasure((err.retryAfter || 5) * 1000);
        renderMeasure();
      });
    }
    renderMeasure();
  }
  function renderMeasure() {
    var box = clear($('cur-vals')), more = clear($('cur-more')), c = state.cur, m = state.meas;
    if (!state.traceId || c.a === null) return;
    function cell(k, v, sub, cls) {
      box.appendChild(h('div', { class: 'cv' + (cls ? ' ' + cls : '') }, h('dt', null, termify(k)), h('dd', null, h('span', { class: 'v', text: v }), sub ? h('span', { class: 's', text: sub }) : null)));
    }
    // One measured value: the number, or why there is none.
    function val(tool, key, d, unit, needsB, sub) {
      var r = m[tool];
      if (needsB && c.b === null) return cell(labelOf2(tool), '-', 'place cursor B', 'na');
      if (!r) return cell(labelOf2(tool), '-', null, 'na');
      if (r.pending) return cell(labelOf2(tool), '...', 'measuring', 'busyv');
      if (r.error) return cell(labelOf2(tool), 'error', r.error, 'na');
      var v = r[key];
      if (v === null || v === undefined) return cell(labelOf2(tool), 'n/a', r.reason || r.refused || 'not measurable here', 'na');
      return cell(labelOf2(tool), fmt(v, d) + unit, sub ? sub(r) : null);
    }
    cell('Cursor A', mText(c.a), null, 'pos a');
    cell('Cursor B', c.b === null ? '-' : mText(c.b), c.b === null ? 'tap to place' : null, 'pos b');
    cell('A to B', c.b === null ? '-' : mText(Math.abs(c.b - c.a)), c.b !== null && c.b < c.a ? 'B is before A' : null, 'pos');
    val('two_point', 'lossDb', 3, ' dB', true, function (r) { return fmt(r.dbPerKm, 3) + ' dB/km' + (r.eventsBetween ? ', ' + plural(r.eventsBetween, 'event') + ' between' : ''); });
    val('section', 'attenuationDbPerKm', 3, ' dB/km', true, function (r) { return '+/- ' + fmt(r.seDbPerKm, 3) + ', ' + fmt(r.lossDb, 3) + ' dB over ' + mText(r.lengthM); });
    val('splice', 'lossDb', 3, ' dB', false, function (r) { return '5-point fit, +/- ' + fmt(r.lossSeDb, 3) + ' dB'; });
    val('reflectance', 'reflDb', 1, ' dB', false, function (r) { return r.bound === 'lower' || r.saturated ? 'saturated: at least this high' : 'peak at ' + mText(r.peakM); });
    val('orl', 'orlDb', 1, ' dB', true, function (r) { return r.bound === 'upper' ? 'part clipped: at most this' : r.bscAssumed ? 'backscatter coefficient assumed' : 'backscatter ' + fmt(r.bscDb, 1) + ' dB'; });
    // warnings, worked steps, the event just added
    var warns = [];
    TOOLS.forEach(function (t) { var r = m[t[0]]; if (r && r.warnings) r.warnings.forEach(function (w) { warns.push(t[1] + ': ' + w); }); });
    if (warns.length) more.appendChild(warnList(warns));
    var det = h('details', { class: 'steps' }, h('summary', { text: 'Worked steps' }));
    var any = false;
    TOOLS.forEach(function (t) {
      var r = m[t[0]];
      if (!r || !r.steps || !r.steps.length) return;
      any = true;
      det.appendChild(h('h4', null, termify(t[1])));
      det.appendChild(stepList(r.steps));
    });
    if (any) {
      det.open = state.stepsOpen;
      det.addEventListener('toggle', function () { state.stepsOpen = det.open; });
      more.appendChild(det);
    }
    var ad = state.added;
    if (ad && ad.event) {
      var e = ad.event;
      var box2 = h('div', { class: 'added', role: 'status' },
        h('p', null, h('strong', { text: 'Added ' + dispId(e.id) + ' at ' + basisPos(e.xM, launchOffsetM(state.trace)) }), ': ' + (e.lossDb === null ? 'no loss measured' : fmt(e.lossDb, 3) + ' dB') + ', ' + (e.reflDb === null ? 'non-reflective' : 'reflectance ' + fmt(e.reflDb, 1) + ' dB') + '. Say what it is in the event table.'));
      if (ad.warnings && ad.warnings.length) box2.appendChild(warnList(ad.warnings.map(function (w) { return convertText(w, state.addedUnit, state.unit); })));
      if (ad.steps && ad.steps.length) box2.appendChild(h('details', null, h('summary', { text: 'How it was measured' }), stepList(ad.steps)));
      more.appendChild(box2);
    }
  }
  function labelOf2(tool) {
    return { two_point: '2-point loss', section: 'Section (LSA)', splice: 'Splice at A', reflectance: 'Reflectance at A', orl: 'ORL A to B' }[tool];
  }
  function addEventAtA() {
    var id = state.traceId, x = state.cur.a;
    if (!id || x === null) return;
    var btn = $('cur-add');
    btn.disabled = true;
    btn.classList.add('busy');
    api('/v1/traces/' + id + '/events', { json: { x_m: round1(x) } }).then(function (r) {
      if (id !== state.traceId) return;
      state.flashEvent = r.event ? r.event.id : null;
      afterEdit(r);
      state.added = r;
      state.addedUnit = state.unit;
      renderMeasure();
      evNote(function () { return 'Added ' + (r.event ? dispId(r.event.id) : 'an event') + ' at ' + basisPos(r.event ? r.event.xM : x, launchOffsetM(state.trace)) + '. Choose what it is in its row.'; });
    }).catch(function (err) {
      if (needKey(err)) return;
      clear($('cur-more')).appendChild(errBox(err.message, addEventAtA));
    }).then(function () { btn.classList.remove('busy'); btn.disabled = state.cur.a === null; });
  }
  ['a', 'b'].forEach(function (w) {
    $('cur-pick-' + w).addEventListener('click', function () { pickCursor(w); });
    $('cur-' + w + '-dn').addEventListener('click', function () { state.cur.active = w; nudge(w, -1, false); });
    $('cur-' + w + '-up').addEventListener('click', function () { state.cur.active = w; nudge(w, 1, false); });
    $('cur-' + w).addEventListener('change', function () {
      var n = parseFloat($('cur-' + w).value);
      if (!isFinite(n)) { if ($('cur-' + w).value === '') { state.cur[w] = null; renderCursors(); draw(); } return; }
      n = fromDisp(n);
      setCursor(w, n);
      if (state.view && (n < state.view.x0 || n > state.view.x1)) focusOn(n);
    });
  });
  $('cur-clear').addEventListener('click', clearCursors);
  $('cur-add').addEventListener('click', addEventAtA);

  // ───────────────────────── compare ─────────────────────────
  function cmpKind() { var r = document.querySelector('input[name="cmp-kind"]:checked'); return r ? r.value : 'wavelengths'; }
  function setKind(k) { var r = document.querySelector('input[name="cmp-kind"][value="' + k + '"]'); if (r) r.checked = true; }
  function suggestKind() {
    var me = sessionEntry(state.traceId), o = sessionEntry($('cmp-with').value);
    if (!me || !o) return;
    if (o.nm !== me.nm) setKind('wavelengths');
    else if (norm(o.locationA) && norm(o.locationA) === norm(me.locationB)) setKind('bidirectional');
    else setKind('baseline');
  }
  function renderCompareForm() {
    var sel = $('cmp-with'), keep = sel.value;
    clear(sel);
    var me = sessionEntry(state.traceId);
    var others = realSession().filter(function (x) { return x.id !== state.traceId; });
    if (!state.traceId || !others.length) {
      sel.appendChild(h('option', { value: '', text: state.traceId ? 'Load another trace of this fiber' : 'Load a trace first' }));
      sel.disabled = true;
      $('cmp-go').disabled = true;
      $('cmp-hint').textContent = '';
      return;
    }
    // Same fiber first.
    others.sort(function (x, y) { return (sameFiber(y, me) ? 1 : 0) - (sameFiber(x, me) ? 1 : 0); });
    others.forEach(function (o) { sel.appendChild(h('option', { value: o.id, text: o.fileName + ' (' + o.nm + ' nm' + (o.fiberId ? ', ' + o.fiberId : '') + ')' })); });
    sel.disabled = false;
    $('cmp-go').disabled = false;
    $('cmp-hint').textContent = plural(others.length, 'other trace');
    if (keep && others.some(function (o) { return o.id === keep; })) sel.value = keep;
    else { sel.value = others[0].id; suggestKind(); }
  }
  $('cmp-with').addEventListener('change', suggestKind);
  $('cmp-form').addEventListener('submit', function (e) { e.preventDefault(); runCompare(); });
  function runCompare() {
    var id = state.traceId, other = $('cmp-with').value;
    if (!id || !other) return;
    var kind = cmpKind();
    // bidirectional: a = from the A end (this trace); baseline: a = the baseline, b = today (this trace)
    var body = kind === 'baseline' ? { kind: kind, a: other, b: id } : { kind: kind, a: id, b: other };
    var btn = $('cmp-go');
    btn.disabled = true;
    btn.classList.add('busy');
    state.compareErr = null;
    // which trace the shown comparison (or its error) is with
    state.compareOther = other;
    api('/v1/compare', { json: body }).then(function (r) {
      if (id !== state.traceId) return;
      state.compare = { res: r, other: other };
      state.overlay = null;
      renderCompare();
      return loadOverlay(r, other);
    }).catch(function (err) {
      if (id !== state.traceId) return;
      if (needKey(err)) return;
      state.compare = null;
      state.compareErr = err.message;
      state.compareRetry = !(err.status >= 400 && err.status < 500 && err.status !== 429);
      state.overlay = null;
      renderCompare();
      renderLegend();
      draw();
    }).then(function () { btn.disabled = false; btn.classList.remove('busy'); });
  }
  // Same-direction comparisons: the other trace on the plot, moved into this trace's distances with the
  // alignment the comparison found (x in a = k x in b + c).
  function loadOverlay(r, otherId) {
    var al = r.result && r.result.alignment;
    renderLegend();
    draw();
    if (r.kind === 'bidirectional' || !al || al.direction !== 'same') return null;
    var k = al.mapped && al.map && typeof al.map.k === 'number' && al.map.k ? al.map.k : 1;
    var c0 = al.mapped && al.map && typeof al.map.c === 'number' ? al.map.c : 0;
    var openIsA = al.a && al.a.traceId === state.traceId;
    var ent = sessionEntry(otherId), id = state.traceId;
    var n = ent && ent.n ? ent.n : 4000;
    return api('/v1/traces/' + otherId + '/samples?max=' + Math.max(500, Math.min(16000, n))).then(function (s) {
      if (id !== state.traceId) return;
      var sameNm = ent && state.trace && ent.nm === state.trace.meta.wavelengthNm;
      state.overlay = {
        id: otherId,
        samples: s,
        toOther: openIsA ? function (x) { return (x - c0) / k; } : function (x) { return k * x + c0; },
        toOpen: openIsA ? function (x) { return k * x + c0; } : function (x) { return (x - c0) / k; },
        color: sameNm ? PAL.overlay : inkOf(ent ? ent.nm : 0),
        dash: sameNm ? [6, 4] : null,
        label: (ent ? ent.nm + ' nm ' : '') + (r.kind === 'baseline' ? 'baseline' : 'overlay'),
        name: ent ? ent.fileName : otherId,
        hidden: false
      };
      renderLegend();
      renderCompare();
      draw();
    }).catch(function (err) { needKey(err); });
  }
  var BEND_WORD = { macrobend: 'macrobend or crush', 'bend-at-connector': 'bend at a connector', 'bend-possible': 'possible bend', 'no-bend': 'no bend', 'higher-at-short': 'higher at the short wavelength', 'short-only': 'short wavelength only', 'not-comparable': 'not comparable' };
  var CHANGE_WORD = { 'fiber-shorter': 'fiber shorter (break)', 'fiber-longer': 'fiber longer', 'new-event': 'new event', 'gone-event': 'event gone', 'loss-increased': 'more loss', 'loss-decreased': 'less loss', 'reflectance-changed': 'reflectance changed', 'became-reflective': 'became reflective', 'trace-step': 'step in the trace' };
  var PLACE_WORD = { 'a-connector': 'A connector', 'b-connector': 'B connector', event: 'event' };
  function nameOf(id) { var e = sessionEntry(id); return e ? e.fileName : id; }
  function table(cls, cols, rows) {
    var thead = h('thead', null, h('tr', null, cols.map(function (c) { return h('th', { class: c[1] ? null : 'num-h', scope: 'col', text: c[0] }); })));
    return h('div', { class: 'tablewrap' }, h('table', { class: cls }, thead, h('tbody', null, rows)));
  }
  // A distance in the comparison's frame, on the open trace (to jump the plot there).
  function jumpRow(tr, x, frameId) {
    var ov = state.overlay;
    var xo = frameId === state.traceId || !ov ? x : ov.toOpen(x);
    tr.tabIndex = 0;
    tr.classList.add('jump');
    tr.addEventListener('click', function () { focusOn(xo); });
    tr.addEventListener('keydown', function (k) { if (k.key === 'Enter') { k.preventDefault(); focusOn(xo); } });
  }
  function renderCompare() {
    var out = clear($('cmp-out'));
    // A refusal (these are not the same fiber) will not change by asking again; only a failed request gets Retry.
    if (state.compareErr) { out.appendChild(errBox(state.compareErr, state.compareRetry ? runCompare : null)); return; }
    var cp = state.compare;
    if (!cp) return;
    var r = cp.res, res = r.result || {};
    if (r.kind === 'wavelengths') renderBend(out, r, res);
    else if (r.kind === 'bidirectional') renderBidir(out, r, res);
    else renderBaseline(out, r, res);
    if (res.warnings && res.warnings.length) out.appendChild(warnList(res.warnings));
    if (res.steps && res.steps.length) out.appendChild(h('details', null, h('summary', { text: 'Worked steps (' + res.steps.length + ')' }), stepList(res.steps)));
    var ov = state.overlay;
    if (ov) {
      var b = h('button', { type: 'button', class: 'btn small', 'aria-pressed': String(!ov.hidden), text: 'Overlay on the plot' });
      b.addEventListener('click', function () { ov.hidden = !ov.hidden; b.setAttribute('aria-pressed', String(!ov.hidden)); renderLegend(); draw(); });
      var go = h('button', { type: 'button', class: 'btn small', text: 'Show the plot' });
      go.addEventListener('click', function () { screen.scrollIntoView({ block: 'center' }); screen.focus({ preventScroll: true }); });
      out.appendChild(h('div', { class: 'row ovl-row' }, b, go, h('span', { class: 'muted', text: ov.name + ' drawn in ' + (ov.dash ? 'dashed grey' : 'its wavelength color') + ', moved onto this trace\'s distances.' })));
    }
  }
  function renderBend(out, r, res) {
    var wl = res.wavelengthNm || {};
    out.appendChild(h('h3', { class: 'sub-h', text: 'Bend check: ' + wl.short + ' nm and ' + wl.long + ' nm' }));
    if (res.comparable === false) out.appendChild(h('p', { class: 'muted', text: 'These two traces cannot be compared event by event (see the warnings).' }));
    var likely = res.likely || [];
    if (likely.length) {
      var box = h('div', { class: 'callout bad', role: 'note' }, h('strong', { text: likely.length === 1 ? 'Likely bend' : 'Likely bends, most likely first' }));
      var ol = h('ol', null);
      likely.forEach(function (l) { ol.appendChild(h('li', null, h('strong', { text: mText(l.xM) }), ' from the OTDR port (' + mText(l.fiberM) + ' from the fiber start): ' + l.note)); });
      box.appendChild(ol);
      out.appendChild(box);
    } else out.appendChild(h('div', { class: 'callout ok', role: 'note', text: 'No bend: every event reads about the same at both wavelengths.' }));
    var rows = (res.events || []).map(function (e) {
      var hot = /bend/.test(e.verdict) && e.verdict !== 'no-bend';
      var tr = h('tr', { class: hot ? 'hot' : null, title: e.work || null },
        h('td', { class: 'r', text: D(e.xM) }), h('td', { class: 'r', text: fmt(e.lossShortDb, 2) }), h('td', { class: 'r', text: fmt(e.lossLongDb, 2) }), h('td', { class: 'r', text: fmt(e.diffDb, 2) }),
        h('td', null, hot ? h('span', { class: 'badge b-bad', text: 'Bend' }) : null, hot ? h('span', { class: 's', text: BEND_WORD[e.verdict] || e.verdict }) : (BEND_WORD[e.verdict] || e.verdict)));
      jumpRow(tr, e.xM, r.short);
      return tr;
    });
    out.appendChild(table('cmp', [['Distance from the OTDR port', 1], [wl.short + ' dB'], [wl.long + ' dB'], ['Diff dB'], ['Verdict', 1]], rows));
    var flagged = (res.sections || []).filter(function (s) { return s.flagged; });
    if (flagged.length) out.appendChild(warnList(flagged.map(function (s) { return 'Section ' + mText(s.fromM) + ' to ' + mText(s.toM) + ': ' + fmt(s.excessDbPerKm, 3) + ' dB/km more than expected at ' + wl.long + ' nm (' + s.work + ').'; })));
    if (res.end && res.end.note) out.appendChild(h('p', { class: 'muted', text: res.end.note }));
  }
  function renderBidir(out, r, res) {
    if (r.swap_note) out.appendChild(h('p', { class: 'muted', text: r.swap_note }));
    out.appendChild(h('h3', { class: 'sub-h', text: 'Both ends: ' + (res.valid ? 'average of the two directions (true loss)' : res.averaging === 'multimode-reference-only' ? 'multimode: averages are for reference only' : 'different wavelengths: not averaged') }));
    var L = res.length || {};
    if (L.fromAM !== null && L.fromAM !== undefined) out.appendChild(h('p', { class: 'muted', text: 'Fiber length ' + mText(L.fromAM) + ' from this end, ' + mText(L.fromBM) + ' from the other' + (L.agree === true ? ': they agree' : L.agree === false ? ': they do not agree' : '') + ' (' + D(L.differenceM) + ' apart, tolerance ' + D(L.toleranceM) + ').' }));
    var rows = (res.events || []).map(function (e) {
      var tr = h('tr', { title: e.work || null },
        h('td', null, h('strong', { text: D(e.fiberM) }), h('span', { class: 's', text: (PLACE_WORD[e.place] || e.place) + (e.note ? ': ' + e.note : '') })),
        h('td', { class: 'r', text: fmt(e.lossAbDb, 2) }), h('td', { class: 'r', text: fmt(e.lossBaDb, 2) }),
        h('td', { class: 'r' }, h('strong', { text: fmt(e.lossDb, 2) })));
      jumpRow(tr, e.xM, r.a);
      return tr;
    });
    out.appendChild(table('cmp', [['From this end', 1], ['A to B dB'], ['B to A dB'], ['Average dB']], rows));
    var s = res.summary && res.summary.eventLossSumDb;
    if (s) out.appendChild(h('p', { class: 'muted', text: 'Event loss sum: ' + fmt(s.ab, 2) + ' dB from this end, ' + fmt(s.ba, 2) + ' dB from the other' + (s.average !== null ? ', average ' + fmt(s.average, 2) + ' dB.' : '.') }));
    if (res.mfdNotes && res.mfdNotes.length) out.appendChild(warnList(res.mfdNotes));
  }
  function renderBaseline(out, r, res) {
    out.appendChild(h('h3', { class: 'sub-h', text: 'Baseline (' + nameOf(r.a) + ') and today' }));
    if (res.comparable === false) out.appendChild(h('p', { class: 'muted', text: 'Different wavelengths: losses and reflectances are not compared, only positions.' }));
    var top = res.topChange;
    if (top) out.appendChild(h('div', { class: 'callout bad', role: 'note' }, h('strong', { text: (top.likelyFault ? 'Likely fault: ' : 'Biggest change: ') + (CHANGE_WORD[top.kind] || top.kind) + ' at ' + mText(top.xM) }), h('p', { text: top.note })));
    else out.appendChild(h('div', { class: 'callout ok', role: 'note', text: 'No change over the thresholds since the baseline.' }));
    var ch = (res.changes || []).slice().sort(function (x, y) { return (y.likelyFault ? 1 : 0) - (x.likelyFault ? 1 : 0) || x.rank - y.rank; });
    if (ch.length) {
      var rows = ch.map(function (c) {
        var tr = h('tr', { class: c.likelyFault ? 'hot' : null, title: c.work || null },
          h('td', { class: 'r', text: String(c.rank) }),
          h('td', null, c.likelyFault ? h('span', { class: 'badge b-bad', text: 'Likely fault' }) : null, c.likelyFault ? ' ' : null, h('strong', { text: CHANGE_WORD[c.kind] || c.kind }), h('span', { class: 's', text: c.note })),
          h('td', { class: 'r', text: D(c.xM) }), h('td', { class: 'r', text: c.deltaLossDb === null ? '-' : (c.deltaLossDb > 0 ? '+' : '') + fmt(c.deltaLossDb, 2) }));
        jumpRow(tr, c.xM, r.b);
        return tr;
      });
      out.appendChild(table('cmp', [['#'], ['Change', 1], ['Today'], ['Loss change dB']], rows));
    }
    out.appendChild(h('p', { class: 'muted', text: [res.end && res.end.note, plural(res.unchanged || 0, 'event') + ' unchanged.'].filter(Boolean).join(' ') }));
  }

  // ───────────────────────── whole cable ─────────────────────────
  function runCable(ids, bad) {
    return flushUnsent(ids).then(function () { return cableNow(ids, bad); }, function (err) {
      state.cable = { body: { trace_ids: ids }, res: null, err: err.message, bad: bad || [], busy: false };
      renderCable();
      return ids[0];
    });
  }
  function cableNow(ids, bad) {
    var body = { trace_ids: ids };
    var p = $('gr-profile').value;
    if (p) body.profile = p;
    state.cable = { body: body, res: null, err: null, bad: bad || [], busy: true };
    renderCable();
    return withRetry(function () { return api('/v1/cable', { json: body }); }, 2).then(function (r) {
      state.cable.res = r;
      state.cable.busy = false;
      Object.keys(r.grades || {}).forEach(function (tid) { var g = r.grades[tid]; if (g && !g.error) adoptExpected(tid, g.expected_length_m, true); });
      renderCable();
      var c = r.summary && r.summary.clusters && r.summary.clusters[0];
      return c && c.fibers && c.fibers[0] ? c.fibers[0].traceId : ids[0];
    }, function (err) {
      state.cable.busy = false;
      if (!needKey(err)) state.cable.err = err.message;
      renderCable();
      return ids[0];
    });
  }
  var STATUS_WORD = { 'reaches-end': 'reaches the end', short: 'ends short', long: 'longer than expected', 'no-end': 'no end found', unknown: '-' };
  function clusterHead(k, total) {
    var at = 'about ' + D(k.fiberM) + ' from the fiber start';
    var n = 'Several fibers (' + k.fiberCount + ' of ' + total + ')';
    if (k.kind === 'cut') return n + ' end at ' + at + ': likely cable cut there';
    if (k.kind === 'damage') return n + ' lose light at ' + at + ': likely cable damage there';
    return n + ' end or lose light at ' + at + ': likely cable damage or a cut there';
  }
  function renderCable() {
    var card = $('cable-card'), out = clear($('cable-out')), c = state.cable;
    card.hidden = !c;
    renderSession();
    if (!c) return;
    if (c.busy) { $('cable-hint').textContent = 'working'; out.appendChild(waitLine('Grading each fiber and looking for places where several fibers end')); return; }
    if (c.err) out.appendChild(errBox(c.err, c.body && c.body.trace_ids ? function () { runCable(c.body.trace_ids, c.bad); } : null));
    if (c.bad.length) out.appendChild(warnList(c.bad.map(function (b) { return 'Not read: ' + b; })));
    var r = c.res;
    if (!r) { $('cable-hint').textContent = ''; return; }
    var sm = r.summary, rows = sm.rows || [];
    $('cable-hint').textContent = plural(sm.fibers || rows.length, 'fiber') + (sm.cableIds && sm.cableIds.length ? ', cable ' + sm.cableIds.join(', ') : '') + (sm.wavelengthsNm && sm.wavelengthsNm.length ? ', ' + sm.wavelengthsNm.join(' / ') + ' nm' : '');
    var inCluster = {};
    (sm.clusters || []).forEach(function (k) {
      k.fibers.forEach(function (f) { inCluster[f.traceId] = k; });
      var box = h('div', { class: 'callout bad cluster', role: 'note' },
        h('strong', { class: 'ch', text: clusterHead(k, rows.length) }),
        h('p', { text: k.note }),
        h('p', { class: 'muted', text: 'Fibers: ' + k.fibers.map(function (f) { return f.fiberId; }).join(', ') }));
      var f0 = k.fibers[0];
      box.appendChild(h('button', { type: 'button', class: 'btn small', text: 'Open ' + f0.fiberId, onclick: function () { openTrace(f0.traceId).then(function () { if (f0.displayM) setTimeout(function () { focusOn(f0.displayM); }, 50); }); } }));
      out.appendChild(box);
    });
    if (!(sm.clusters || []).length) out.appendChild(h('div', { class: 'callout ok', role: 'note', text: 'No place where several fibers end or lose light together.' }));
    var fails = [];
    var trs = rows.map(function (row) {
      var g = r.grades ? r.grades[row.traceId] : null;
      var k = inCluster[row.traceId];
      // A trace whose fault finding is a break in this tab fails here too (the cable call does not know the expected length).
      // The open trace shows what the result bar shows.
      var ce = g && !g.error && row.traceId ? sessionEntry(row.traceId) : null;
      var ovv = row.traceId === state.traceId ? openVerdict() : null;
      var ov = ovv ? ovv.pass : null;
      // Cannot tell: the batch could not confirm the far end (status unknown, far-end-not-confirmed), or the open trace says so.
      var rct = ovv ? !!ovv.cannotTell : rowCannotTell(row) || isCannotTell(g);
      var rowPass = !g || g.error ? null : ov !== null ? ov : effectivePass(!!g.pass, ce && ce.brk, isNotGraded(g), rct);
      var rowWhy = (g && g.reasons || []).join(' ');
      if (rowPass === false && g.pass) rowWhy = BREAK_WHY + (rowWhy ? ' ' + rowWhy : '');
      // The same words as the bar and the list: a pass whose length was never checked is not a green Pass.
      var rvl = ov !== null ? verdictLabel(ovv) : verdictLabel({ pass: rowPass, broke: !!(ce && ce.brk), lenChecked: !!(ce && ce.lc), stale: !!(ce && ce.stale), cannotTell: rct });
      var pf = rowPass === null && rct ? h('span', { class: 'badge b-warn', text: 'Cannot tell', title: CANNOT_TELL_WHY }) : rowPass === false && rct ? h('span', { class: 'badge b-bad', text: rvl.word, title: FAR_END_WHY }) : rowPass === null ? h('span', { class: 'badge b-neutral', text: 'Not graded', title: g && g.error ? g.error : isNotGraded(g) ? NOT_GRADED_WHY : null }) : h('span', { class: 'badge ' + TONE_BADGE[rvl.tone], text: rvl.word, title: rowWhy });
      if (ce && ov === null) { ce.gp = !!g.pass; ce.pf = rowPass; }
      if (rowPass === false) fails.push(row.fiberId + ': ' + rowWhy);
      if (ce && ov === null) ce.ct = rct;
      var cur = row.traceId === state.traceId;
      var said = 'Fiber ' + row.fiberId + ', ' + row.wavelengthNm + ' nm, ' + (rct ? 'far end not confirmed' : STATUS_WORD[row.status] || row.status) + (k ? ', in the group that ends at about ' + D(k.fiberM) : '') + ', ' + rvl.word.toLowerCase() + '. Press Enter to open it.';
      var tr = h('tr', { tabindex: '0', class: [k ? 'in-cluster' : '', cur ? 'is-sel' : ''].join(' ').trim() || null, 'aria-label': said, 'aria-current': cur ? 'true' : null },
        h('td', { class: 'k-f' }, row.fiberId, cur ? h('span', { class: 'tag open', text: 'open' }) : null),
        h('td', { class: 'num k-nm', 'data-label': 'nm ', text: String(row.wavelengthNm) }),
        h('td', { class: 'num k-len' + (row.lengthM === null ? ' nil' : ''), 'data-label': 'length ', text: row.lengthM === null ? '-' : typeof row.lightToM === 'number' ? D(row.lengthM) + ' marked, light to ' + D(row.lightToM) : D(row.lengthM) }),
        h('td', { class: 'num k-loss' + (row.totalLossDb === null ? ' nil' : ''), 'data-label': 'loss ', text: fmt(row.totalLossDb, 2) }),
        h('td', { class: 'k-worst', 'data-label': 'worst ', text: row.worstEvent ? fmt(row.worstEvent.lossDb, 2) + ' dB at ' + D(row.worstEvent.xM) : '-' }),
        h('td', { class: 'k-end' }, rct ? 'far end not confirmed' : STATUS_WORD[row.status] || row.status, k ? h('span', { class: 'tag cut', text: (k.kind === 'cut' ? 'cut' : 'damage') + ' ~' + D(k.fiberM) }) : null),
        h('td', { class: 'k-pf' }, pf));
      var open = function () { openTrace(row.traceId); };
      tr.addEventListener('click', open);
      tr.addEventListener('keydown', function (ev) { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); open(); } });
      return tr;
    });
    renderSession();
    // The cable graded the open trace: grade it here too, so the bar, the trace list and this table agree.
    var openG = r.grades ? r.grades[state.traceId] : null;
    if (openG && !openG.error && !gradeNow() && !state.grading && !c.graded) { c.graded = true; runGrade(); }
    out.appendChild(table('cable', [['Fiber', 1], ['nm'], ['Length'], ['Loss dB'], ['Worst event', 1], ['Ends', 1], ['Result', 1]], trs));
    var shortPass = rows.filter(function (row) { var g = r.grades ? r.grades[row.traceId] : null; return row.status === 'short' && g && g.pass === true; });
    if (shortPass.length) out.appendChild(h('p', { class: 'caveat', text: 'Note: ' + shortPass.map(function (x) { return x.fiberId; }).join(', ') + (shortPass.length === 1 ? ' ends' : ' end') + ' short but ' + (shortPass.length === 1 ? 'grades' : 'grade') + ' PASS: without a receive cable a fiber is graded only up to where its trace ends, so the PASS does not clear the break.' }));
    if (fails.length) out.appendChild(h('details', null, h('summary', { text: 'Why fibers fail (' + fails.length + ')' }), warnList(fails)));
    if (sm.outliers && sm.outliers.length) out.appendChild(h('details', null, h('summary', { text: 'Stand-out fibers (' + sm.outliers.length + ')' }), warnList(sm.outliers.map(function (o) { return o.fiberId + ': ' + o.note; }))));
    if (sm.warnings && sm.warnings.length) out.appendChild(warnList(sm.warnings));
    var msg = h('div', { class: 'dl-msg', role: 'status' });
    var dl = h('div', { class: 'cable-dl' }, h('span', { class: 'dl-h', text: 'Export' }));
    [['Cable PDF', 'report.pdf'], ['Cable CSV', 'report.csv']].forEach(function (x) {
      var b = h('button', { type: 'button', class: 'btn', text: x[0] });
      b.addEventListener('click', function () {
        clear(msg);
        b.disabled = true;
        b.classList.add('busy');
        // A length sent just now changes the rows on screen too: the summary is made again, so it says what the file says.
        flushUnsent(c.body.trace_ids).then(function (n) { if (n) runCable(c.body.trace_ids, state.cable.bad); return download('/v1/cable/' + x[1], { json: c.body }, 'cable-' + x[1]); }).then(function (name) { msg.appendChild(h('span', { class: 'muted', text: 'Saved ' + name })); })
          .catch(function (err) { if (!needKey(err)) msg.appendChild(errBox(err.message, function () { b.click(); })); })
          .then(function () { b.disabled = false; b.classList.remove('busy'); });
      });
      dl.appendChild(b);
    });
    dl.appendChild(msg);
    out.appendChild(dl);
  }
  $('cable-close').addEventListener('click', function () { state.cable = null; renderCable(); });

  // ───────────────────────── AI second opinion ─────────────────────────
  // POST /v1/traces/:id/review: advisory notes from a vision model on a picture of the trace. It never runs by itself, never changes
  // the fault, the verdict or the next steps, and nothing here feeds back into them. Every word the model wrote goes in with
  // textContent (h() text or text nodes), never as markup. Positions are shown through the page's own distance formatter.
  // <review>
  var REVIEW_KIND = {
    unmarked_event: 'Unmarked event', bend: 'Bend', ghost: 'Ghost', launch_problem: 'Launch problem', receive_problem: 'Receive problem',
    gainer: 'Gainer', noise_floor: 'Noise floor', dynamic_range: 'Dynamic range', suspicious_splice: 'Suspicious splice', other: 'Other'
  };
  var REVIEW_LEVEL = { info: 'Info', check: 'Check', likely: 'Likely', low: 'Low', medium: 'Medium', high: 'High' };
  // The section exists only when the server says the review is on and this key may ask.
  function reviewOffered(s) {
    var rv = s && s.ai && s.ai.review, a = s && s.auth;
    return !!(rv && rv.available === true && (!a || !a.scopes || a.scopes.indexOf('ask') >= 0));
  }
  function reviewKindName(k) { return Object.prototype.hasOwnProperty.call(REVIEW_KIND, k) ? REVIEW_KIND[k] : 'Other'; }
  function reviewLevelName(v) { return Object.prototype.hasOwnProperty.call(REVIEW_LEVEL, v) ? REVIEW_LEVEL[v] : 'Unknown'; }
  // "about 13,615 ft", or "about 13,582 ft to 13,648 ft" when the server says the spot is a stretch (its own text has " to ").
  // With a launch cable (launchM > 0) the place is given past it first, then what the OTDR reads.
  function reviewWhere(o, launchM) {
    var wide = typeof o.display === 'string' && o.display.indexOf(' to ') >= 0 && typeof o.from_m === 'number' && typeof o.to_m === 'number';
    var L = launchM > 0 ? launchM : 0;
    function pl(m) { return Math.max(0, m - L); }
    if (wide) return 'about ' + (L ? D(pl(o.from_m)) + ' to ' + D(pl(o.to_m)) + ' past the launch cable (the OTDR reads ' + D(o.from_m) + ' to ' + D(o.to_m) + ')' : D(o.from_m) + ' to ' + D(o.to_m));
    return 'about ' + (L ? D(pl(o.x_m)) + ' past the launch cable (the OTDR reads ' + D(o.x_m) + ')' : D(o.x_m));
  }
  function reviewWait(sec) {
    var n = Math.max(1, Math.round(sec));
    return n < 90 ? n + (n === 1 ? ' second' : ' seconds') : Math.round(n / 60) + ' minutes';
  }
  function reviewErrorText(err) {
    if (err.status === 429 || err.status === 503) {
      return (err.status === 503 ? 'The server is busy with other requests. ' : 'Too many requests just now. ') +
        (err.retryAfter ? 'Try again in about ' + reviewWait(err.retryAfter) + '.' : 'Try again in a moment.');
    }
    if (err.status === 504) return 'The second opinion took too long and was stopped. Nothing was changed. You can try again.';
    return err.message;
  }
  // </review>
  function reviewObs() {
    var r = state.review;
    return r && r.trace_id === state.traceId && Array.isArray(r.observations) ? r.observations : [];
  }
  function reviewMarks() { return state.showAi ? reviewObs() : []; }
  function clearReview() {
    if (state.reviewCtl) { try { state.reviewCtl.abort(); } catch (e) { /* already done */ } }
    state.reviewCtl = null;
    state.review = null;
    state.reviewBusy = false;
    state.reviewErr = null;
    state.reviewNote = null;
    state.reviewPicTry++;
    var d = $('review-pic');
    d.open = false;
    d.hidden = true;
    clear($('review-pic-body'));
    state.reviewPicDone = false;
    renderReview();
  }
  function renderReview() {
    var show = reviewOffered(state.status) && !state.reviewGone, sec = $('review');
    sec.hidden = !show;
    var obs = reviewObs();
    $('t-ai-wrap').hidden = !(show && obs.length);
    renderLegend();
    if (!show) { clear($('review-out')); return; }
    var rv = state.status.ai.review;
    $('review-model').textContent = rv.model ? 'Model: ' + rv.model : '';
    var go = $('review-go');
    go.disabled = !state.traceId || state.reviewBusy;
    go.classList.toggle('busy', state.reviewBusy);
    var out = clear($('review-out')), r = state.review;
    if (state.reviewBusy) {
      out.appendChild(h('div', { class: 'wait-block' },
        waitLine('Claude is looking at the trace picture. This can take up to a minute.'),
        h('div', { class: 'btn-row' }, h('button', { type: 'button', class: 'btn small', id: 'review-cancel', text: 'Cancel', onclick: cancelReview })),
        h('div', { class: 'skel-lines', 'aria-hidden': 'true' }, h('span', { class: 'skel w60' }), h('span', { class: 'skel w100' }), h('span', { class: 'skel w80' }))));
      return;
    }
    if (state.reviewErr) { out.appendChild(errBox(state.reviewErr, function () { runReview(); })); return; }
    if (state.reviewNote) { out.appendChild(h('p', { class: 'muted', text: state.reviewNote })); return; }
    if (!r || r.trace_id !== state.traceId) {
      out.appendChild(h('p', { class: 'muted', text: state.traceId
        ? 'Optional. Claude looks at a picture of the trace and may point out places worth a second look. Nothing runs until you press the button.'
        : 'Load a trace first.' }));
      return;
    }
    out.appendChild(h('h4', { class: 'rv-title', id: 'review-res-h', tabindex: '-1', text: resultTitle(r, obs) }));
    // The code's own warnings (for example: the trace changed while the review was prepared), never the model's words.
    var rvWarn = Array.isArray(r.warnings) ? r.warnings.filter(function (w) { return typeof w === 'string' && w; }).slice(0, 4) : [];
    if (rvWarn.length) out.appendChild(warnList(rvWarn));
    if (r.status === 'ok' && obs.length) {
      var ol = h('ol', { class: 'rv-list', 'aria-label': 'Second opinion observations' });
      obs.forEach(function (o, i) { ol.appendChild(reviewCard(o, i)); });
      out.appendChild(ol);
    } else if (r.status === 'declined') {
      out.appendChild(h('p', { class: 'rv-text', text: 'Claude declined to comment on this trace. Nothing was changed.' }));
    } else if (r.status === 'invalid_output') {
      out.appendChild(h('div', { class: 'btn-row' }, h('span', { class: 'rv-text', text: 'Claude’s answer could not be used. The fault finding above is unaffected.' }), h('button', { type: 'button', class: 'btn small', text: 'Try again', onclick: function () { runReview(); } })));
    } else {
      out.appendChild(h('p', { class: 'rv-text', text: 'Nothing extra spotted.' }));
    }
    var dropped = r.dropped && typeof r.dropped.count === 'number' ? r.dropped.count : 0;
    var secs = typeof r.latency_ms === 'number' ? Math.max(1, Math.round(r.latency_ms / 1000)) : null;
    var meta = [];
    if (r.model) meta.push('Model: ' + r.model);
    if (secs) meta.push('took ' + secs + ' s');
    if (dropped) meta.push(plural(dropped, 'note') + ' set aside because the code could not check ' + (dropped === 1 ? 'it' : 'them'));
    if (meta.length) out.appendChild(h('p', { class: 'ai-meta', text: meta.join('; ') + '.' }));
  }
  function resultTitle(r, obs) {
    if (r.status === 'ok' && obs.length) return plural(obs.length, 'place') + ' worth a second look';
    if (r.status === 'declined') return 'No opinion given';
    if (r.status === 'invalid_output') return 'No usable answer';
    return 'Second opinion: nothing found';
  }
  function reviewCard(o, i) {
    var n = 'AI-' + (i + 1);
    var near = typeof o.near_event_id === 'string' && o.near_event_id ? shortId({ id: o.near_event_id }) : '';
    var m = o.measured && typeof o.measured.loss_db === 'number' ? o.measured : null;
    return h('li', { class: 'rv-card' },
      h('h5', { class: 'rv-h' }, h('span', { class: 'rv-n', text: n }), reviewKindName(o.kind), h('span', { class: 'badge b-ai', text: 'AI' })),
      h('p', { class: 'rv-pos', text: cap(reviewWhere(o, launchOffsetM(state.trace))) + (near ? ', near event ' + near : '') }),
      h('p', { class: 'rv-badges' },
        h('span', { class: 'badge b-neutral', text: 'Severity: ' + reviewLevelName(o.severity) }),
        h('span', { class: 'badge b-neutral', text: 'Confidence: ' + reviewLevelName(o.confidence) })),
      o.check_next ? h('p', { class: 'rv-text' }, h('b', { text: 'Check next: ' }), String(o.check_next)) : null,
      o.rationale ? h('p', { class: 'rv-text' }, h('b', { text: 'Why: ' }), String(o.rationale)) : null,
      m ? h('p', { class: 'rv-text' }, h('b', { text: 'Measured there: ' }), fmt(m.loss_db, 2) + ' dB loss') : null,
      h('button', { type: 'button', class: 'btn small', text: 'Show on the trace', onclick: function () { showReviewOnTrace(o); } }));
  }
  // Put the chart cursor on the spot and bring the plot into view; the markers come on if they were off.
  function showReviewOnTrace(o) {
    if (!state.samples || typeof o.x_m !== 'number') return;
    state.showAi = true;
    $('t-ai').checked = true;
    state.cur.active = 'a';
    focusOn(o.x_m);
    setCursor('a', o.x_m);
    var sc = $('screen');
    if (sc.scrollIntoView) sc.scrollIntoView({ block: 'nearest' });
    sc.focus({ preventScroll: true });
  }
  function cancelReview() {
    if (!state.reviewBusy) return;
    var ctl = state.reviewCtl;
    state.reviewCtl = null;
    if (ctl) { try { ctl.abort(); } catch (e) { /* done */ } }
    state.reviewBusy = false;
    state.reviewNote = 'Cancelled. Nothing was changed.';
    renderReview();
    $('review-go').focus();
  }
  function runReview() {
    if (!state.traceId || state.reviewBusy) return;
    var id = state.traceId, ctl = typeof AbortController === 'function' ? new AbortController() : null, body = {};
    try { var exp = expectedValue(); if (exp !== undefined) body.expected_length_m = exp; } catch (e) { /* the expected length only places the fault line in the picture */ }
    state.reviewExpected = body.expected_length_m;
    state.review = null;
    state.reviewErr = null;
    state.reviewNote = null;
    state.reviewBusy = true;
    state.reviewCtl = ctl;
    state.reviewPicTry++;
    var pd = $('review-pic');
    pd.open = false;
    pd.hidden = true;
    clear($('review-pic-body'));
    state.reviewPicDone = false;
    renderReview();
    api('/v1/traces/' + id + '/review', { method: 'POST', json: body, signal: ctl ? ctl.signal : undefined }).then(function (r) {
      if (id !== state.traceId || ctl !== state.reviewCtl) return;
      state.reviewBusy = false;
      state.reviewCtl = null;
      state.review = r;
      state.showAi = true;
      $('t-ai').checked = true;
      $('review-pic').hidden = false;
      renderReview();
      draw();
      var hd = $('review-res-h');
      if (hd) hd.focus();
    }).catch(function (err) {
      if (id !== state.traceId || ctl !== state.reviewCtl) return;
      state.reviewBusy = false;
      state.reviewCtl = null;
      if (err && err.name === 'AbortError') { state.reviewNote = 'Cancelled. Nothing was changed.'; renderReview(); return; }
      if (needKey(err)) { renderReview(); return; }
      // 409: this server cannot give a second opinion, so the whole section goes away.
      if (err.status === 409) state.reviewGone = true;
      else state.reviewErr = reviewErrorText(err);
      renderReview();
    });
  }
  $('review-go').addEventListener('click', runReview);
  // The pictures the model saw: shown as data: images (the page's CSP allows only data: images), fetched when the details open.
  function dataUrlOf(blob) {
    return new Promise(function (resolve, reject) {
      var fr = new FileReader();
      fr.onload = function () { resolve(String(fr.result)); };
      fr.onerror = function () { reject(new Error('The picture could not be read.')); };
      fr.readAsDataURL(blob);
    });
  }
  function reviewPicture(view) {
    var r = state.review, im = r && Array.isArray(r.images) ? r.images.filter(function (x) { return x && x.view === view; })[0] : null;
    if (im && typeof im.png_base64 === 'string' && /^[A-Za-z0-9+\/=]+$/.test(im.png_base64)) return Promise.resolve('data:image/png;base64,' + im.png_base64);
    var q = '?view=' + view + (state.reviewExpected !== undefined ? '&expected_length_m=' + state.reviewExpected : '');
    return send('/v1/traces/' + state.traceId + '/plot.png' + q, { accept: 'image/png' }).then(function (res) { return res.blob(); }).then(dataUrlOf);
  }
  function loadReviewPicture() {
    var body = $('review-pic-body'), tryNo = ++state.reviewPicTry, id = state.traceId;
    if (state.reviewPicDone || !state.review) return;
    clear(body).appendChild(waitLine('Loading the picture'));
    var views = [['overview', 'The whole trace, with the event markers the AI saw.'], ['ends', 'The launch end and the far end, zoomed.']];
    Promise.all(views.map(function (v) { return reviewPicture(v[0]); })).then(function (urls) {
      if (tryNo !== state.reviewPicTry || id !== state.traceId) return;
      clear(body);
      views.forEach(function (v, i) {
        body.appendChild(h('figure', null, h('img', { src: urls[i], alt: v[1] + ' Distances on the axis are in meters.', width: 1536, height: i ? 384 : 768 }), h('figcaption', { text: v[1] + ' Distances on its axis are in meters.' })));
      });
      state.reviewPicDone = true;
    }).catch(function (err) {
      if (tryNo !== state.reviewPicTry || id !== state.traceId) return;
      if (needKey(err)) return;
      clear(body).appendChild(errBox(err.message, function () { loadReviewPicture(); }));
    });
  }
  $('review-pic').addEventListener('toggle', function () { if ($('review-pic').open) loadReviewPicture(); });

  // ───────────────────────── trace plot ─────────────────────────
  var screen = $('screen'), cv = $('plot'), g = cv.getContext('2d');
  // Every canvas color comes from the page's CSS tokens (so light and dark follow the theme) and is read again when the theme changes.
  var PAL = {};
  var LAMBDA_LIGHT = { 850: '#A21CAF', 1300: '#4D7C0F', 1310: '#1D4ED8', 1550: '#C2410C', 1625: '#047857', 1650: '#6D28D9' };
  var LAMBDA_DARK = { 850: '#E879F9', 1300: '#A3E635', 1310: '#58A6FF', 1550: '#FF8C42', 1625: '#4CD18C', 1650: '#C79BFF' };
  function themeIsDark() {
    var t = document.documentElement.getAttribute('data-theme');
    return t === 'dark' || (t !== 'light' && !!window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  }
  function rgba(hex, a) {
    var m = /^#([0-9a-f]{6})$/i.exec(String(hex).trim());
    if (!m) return hex;
    var n = parseInt(m[1], 16);
    return 'rgba(' + (n >> 16) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + a + ')';
  }
  function readPalette() {
    var cs = getComputedStyle(document.documentElement);
    var tok = function (n) { return cs.getPropertyValue(n).trim(); };
    var dark = themeIsDark();
    PAL = {
      lambda: dark ? LAMBDA_DARK : LAMBDA_LIGHT,
      trace: tok('--trace'),
      bg: tok('--surface'),
      grid: tok('--grid'),
      frame: tok('--line-strong'),
      axis: tok('--axis'),
      axisTitle: tok('--ink-3'),
      labelBg: rgba(tok('--surface'), 0.9),
      labelInk: tok('--ink'),
      sor: tok('--ink-2'), sorLine: rgba(tok('--ink-2'), 0.5),
      eng: tok('--eng'), engLine: rgba(tok('--eng'), 0.5),
      ai: tok('--ai'), aiLine: rgba(tok('--ai'), 0.85),
      manual: tok('--manual'), manualLine: rgba(tok('--manual'), 0.7),
      fault: tok('--bad'),
      finding: tok('--ink'),
      selected: tok('--ink-2'), gain: tok('--warn'),
      span: tok('--span'), spanShade: dark ? 'rgba(0,0,0,.4)' : 'rgba(23,32,42,.08)',
      cursor: tok('--cursor'), cursorInk: tok('--cursor-ink'), cursorBand: rgba(tok('--cursor'), 0.1),
      overlay: tok('--ink-3')
    };
  }
  readPalette();
  var MONO = '"IBM Plex Mono", ui-monospace, Menlo, Consolas, monospace';
  var FONT = {
    tick: '11px ' + MONO, title: '500 12px ' + MONO,
    label: '11px ' + MONO, labelBold: '500 12px ' + MONO,
    small: '500 11px ' + MONO
  };
  // room for the axis numbers and titles: left for dB, bottom for the distance
  var M = { l: 58, r: 22, t: 24, b: 44 };
  // O1 for OTDR event sor-1, E1 for engine event eng-1, M1 for hand-added man-1; other ids as they are
  function shortId(e) {
    var d = dispId(e.id);
    return /^[OEM]\d+$/.test(d) ? d : d.slice(0, 5);
  }

  // The overlay on the plot: idle (what to do next), busy (spinner), fail (message + Retry), or off (the plot shows).
  function setPlot(mode, text, retry) {
    $('plot-empty').hidden = mode === 'off';
    $('plot-idle').hidden = mode !== 'idle';
    $('plot-busy').hidden = mode !== 'busy';
    var f = clear($('plot-fail'));
    f.hidden = mode !== 'fail';
    if (mode === 'busy') $('plot-busy-text').textContent = text || 'Reading the trace';
    if (mode === 'fail') f.appendChild(errBox(text || 'The trace could not be shown.', retry));
  }
  $('plot-choose').addEventListener('click', function () { $('file').click(); });

  function loadSamples() {
    var id = state.traceId;
    var n = state.trace ? state.trace.meta.n : 0;
    var max = Math.max(500, Math.min(16000, n || 4000));
    return api('/v1/traces/' + id + '/samples?max=' + max).then(function (s) {
      if (id !== state.traceId) return;
      state.samples = s;
      state.view = { x0: samplesMinX(s), x1: firstViewEnd(s) };
      setPlot('off');
      renderCursors();
      draw();
    }).catch(function (err) {
      if (id !== state.traceId || needKey(err)) return;
      setPlot('fail', 'The trace data could not be loaded: ' + err.message, function () { setPlot('busy', 'Reading the trace'); loadSamples(); });
    });
  }
  function maxX() { var s = state.samples; return s ? samplesMaxX(s) : 1; }
  function minX() { var s = state.samples; return s ? samplesMinX(s) : 0; }
  // Open on the fiber (its end plus a margin) when the record runs far past it; Full shows the whole record.
  function firstViewEnd(s) {
    var full = samplesMaxX(s), end = state.trace && state.trace.endM;
    var x1 = typeof end === 'number' && end > 0 ? Math.max(1000, end * 1.2 + 200) : full;
    return x1 < full * 0.85 ? x1 : full;
  }
  function clampView(x0, x1) {
    var mx = maxX(), minSpan = Math.max(5, (state.samples ? state.samples.bin_m : 1) * 8);
    var lo = minX(), span = Math.max(minSpan, Math.min(mx - lo, x1 - x0));
    x0 = Math.max(lo, Math.min(mx - span, x0));
    state.view = { x0: x0, x1: x0 + span };
  }
  function zoom(f, cx) {
    if (!state.view) return;
    var v = state.view, c = cx === undefined ? (v.x0 + v.x1) / 2 : cx;
    clampView(c - (c - v.x0) / f, c + (v.x1 - c) / f);
    draw();
  }
  function pan(frac) { if (!state.view) return; var v = state.view, d = (v.x1 - v.x0) * frac; clampView(v.x0 + d, v.x1 + d); draw(); }
  function fit() { if (!state.samples) return; state.view = { x0: minX(), x1: maxX() }; draw(); }
  function focusOn(x) {
    if (!state.samples) return;
    var all = maxX() - minX(), span = Math.min(all, Math.max(600, all / 12));
    clampView(x - span / 2, x + span / 2);
    draw();
  }

  // <yrange>
  // The level range of the plot, over the bins i0..i1 in view. Past the end of the light the trace falls into the noise floor,
  // often 20 to 30 dB under the fiber, and scaling to it squeezes the fiber into a sliver. So when the view holds the fiber and
  // runs past its end (endIdx, the last bin before the end; null when there is no end), the range covers the fiber plus a band
  // under it for the drop (80% of the fiber's own range, at least 5 dB); the noise below that is cut off at the bottom edge.
  function levelRange(min, max, i0, i1, endIdx) {
    var lo = Infinity, hi = -Infinity, flo = Infinity;
    for (var i = i0; i <= i1; i++) {
      if (min[i] < lo) lo = min[i];
      if (max[i] > hi) hi = max[i];
      if (endIdx !== null && i <= endIdx && min[i] < flo) flo = min[i];
    }
    if (isFinite(flo) && endIdx < i1) lo = Math.max(lo, flo - Math.max(5, (hi - flo) * 0.8));
    return { lo: lo, hi: hi };
  }
  // </yrange>
  function niceStep(range, target) {
    var raw = range / target, p = Math.pow(10, Math.floor(Math.log10(raw))), f = raw / p;
    return (f < 1.5 ? 1 : f < 3 ? 2 : f < 7 ? 5 : 10) * p;
  }
  function spanNow() {
    var gg = gradeNow();
    return gg && gg.span ? { s: gg.span.start.xM, e: gg.span.end.xM } : null;
  }
  function ovNow() { var o = state.overlay; return o && !o.hidden && o.samples ? o : null; }
  // Bins of the overlay under one screen column [xa, xb] (open-trace metres).
  function ovBins(o, xa, xb) {
    var s = o.samples, a = o.toOther(xa), b = o.toOther(xb);
    if (a > b) { var t = a; a = b; b = t; }
    var ia = binIndexAt(s, a), ib = Math.max(ia, binIndexAt(s, b));
    if (ib < 0 || ia > s.min.length - 1) return null;
    ia = Math.max(0, ia); ib = Math.min(s.min.length - 1, ib);
    var mn = Infinity, mx = -Infinity;
    for (var i = ia; i <= ib; i++) { if (s.min[i] < mn) mn = s.min[i]; if (s.max[i] > mx) mx = s.max[i]; }
    return { mn: mn, mx: mx };
  }

  function draw() {
    var dpr = window.devicePixelRatio || 1;
    var W = screen.clientWidth, H = screen.clientHeight;
    if (!W || !H) return;
    if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = PAL.bg;
    g.fillRect(0, 0, W, H);
    var s = state.samples, v = state.view;
    var pw = W - M.l - M.r, ph = H - M.t - M.b;
    // grid frame
    g.strokeStyle = PAL.grid;
    g.lineWidth = 1;
    if (!s || !v || !state.trace) {
      for (var gi = 0; gi <= 10; gi++) { var gx = M.l + pw * gi / 10; g.beginPath(); g.moveTo(gx + .5, M.t); g.lineTo(gx + .5, M.t + ph); g.stroke(); }
      for (var gj = 0; gj <= 8; gj++) { var gy = M.t + ph * gj / 8; g.beginPath(); g.moveTo(M.l, gy + .5); g.lineTo(M.l + pw, gy + .5); g.stroke(); }
      return;
    }
    var i0 = Math.max(0, binIndexAt(s, v.x0)), i1 = Math.min(s.min.length - 1, binIndexAt(s, v.x1) + 1);
    var endX = state.trace && typeof state.trace.endM === 'number' ? state.trace.endM : null;
    var yr = levelRange(s.min, s.max, i0, i1, endX === null ? null : binIndexAt(s, endX) - 1);
    var lo = yr.lo, hi = yr.hi;
    var ov = ovNow();
    if (ov) { var ob = ovBins(ov, v.x0, v.x1); if (ob) { lo = Math.min(lo, ob.mn); hi = Math.max(hi, ob.mx); } }
    if (!isFinite(lo)) { lo = -40; hi = 0; }
    var padY = Math.max(1, (hi - lo) * 0.06); lo -= padY; hi += padY;
    if (hi - lo < 3) { var mid = (hi + lo) / 2; lo = mid - 1.5; hi = mid + 1.5; }
    var X = function (x) { return M.l + (x - v.x0) / (v.x1 - v.x0) * pw; };
    var Y = function (d) { return M.t + (hi - d) / (hi - lo) * ph; };
    state.proj = { X: X, Y: Y, lo: lo, hi: hi, pw: pw, ph: ph };
    // a text plate: dark backing so a label stays readable over the trace
    function plate(text, lx, ly, ink, font, hgt) {
      g.font = font;
      var w = g.measureText(text).width;
      g.fillStyle = PAL.labelBg; g.fillRect(lx - 3, ly - 1, w + 6, hgt);
      g.fillStyle = ink; g.textAlign = 'left'; g.textBaseline = 'top'; g.fillText(text, lx, ly);
    }
    function slotFree(list, a, b) { return list.every(function (r) { return b < r[0] || a > r[1]; }); }

    // grid + ticks (numbers in metres and dB; the axis titles say so)
    g.font = FONT.tick;
    g.fillStyle = PAL.axis;
    var dx0 = toDisp(v.x0), dx1 = toDisp(v.x1);
    var xs = niceStep(dx1 - dx0, Math.max(3, Math.floor(pw / 110)));
    g.textAlign = 'center'; g.textBaseline = 'top';
    for (var tx = Math.ceil(dx0 / xs) * xs; tx <= dx1 + 1e-9; tx += xs) {
      var px = Math.round(X(fromDisp(tx))) + .5;
      g.strokeStyle = PAL.grid; g.beginPath(); g.moveTo(px, M.t); g.lineTo(px, M.t + ph); g.stroke();
      g.fillText(fmt(tx, xs < 1 ? 1 : 0), px, M.t + ph + 6);
    }
    var ys = niceStep(hi - lo, Math.max(3, Math.floor(ph / 45)));
    g.textAlign = 'right'; g.textBaseline = 'middle';
    for (var ty = Math.ceil(lo / ys) * ys; ty <= hi + 1e-9; ty += ys) {
      var py = Math.round(Y(ty)) + .5;
      g.strokeStyle = PAL.grid; g.beginPath(); g.moveTo(M.l, py); g.lineTo(M.l + pw, py); g.stroke();
      g.fillText(fmt(ty, ys < 1 ? 1 : 0), M.l - 6, py);
    }
    // axis titles
    g.font = FONT.title;
    g.fillStyle = PAL.axisTitle;
    g.textAlign = 'center'; g.textBaseline = 'bottom';
    g.fillText('Distance from the OTDR port (' + state.unit + ')', M.l + pw / 2, H - 4);
    g.save();
    g.translate(14, M.t + ph / 2); g.rotate(-Math.PI / 2); g.textBaseline = 'middle'; g.fillText('Level (dB)', 0, 0);
    g.restore();

    g.save();
    g.beginPath(); g.rect(M.l, M.t, pw, ph); g.clip();
    // the graded span: dim what is outside it
    var sp = spanNow();
    if (sp) {
      g.fillStyle = PAL.spanShade;
      if (sp.s > v.x0) g.fillRect(M.l, M.t, Math.max(0, X(sp.s) - M.l), ph);
      if (sp.e < v.x1) g.fillRect(X(sp.e), M.t, Math.max(0, M.l + pw - X(sp.e)), ph);
    }
    // the band between the cursors
    var ca = state.cur.a, cb = state.cur.b;
    if (ca !== null && cb !== null) {
      g.fillStyle = PAL.cursorBand;
      g.fillRect(X(Math.min(ca, cb)), M.t, Math.abs(X(cb) - X(ca)), ph);
    }

    // trace: per-column min/max envelope
    var ink = PAL.trace;
    var cols = Math.max(1, Math.floor(pw)), top = new Array(cols), bot = new Array(cols);
    for (var c = 0; c < cols; c++) {
      var xa = v.x0 + (v.x1 - v.x0) * c / cols, xb = v.x0 + (v.x1 - v.x0) * (c + 1) / cols;
      var ba = binIndexAt(s, xa), bb = Math.max(ba, binIndexAt(s, xb));
      ba = Math.max(0, Math.min(s.min.length - 1, ba)); bb = Math.max(0, Math.min(s.min.length - 1, bb));
      var mn = Infinity, mx = -Infinity;
      for (var b = ba; b <= bb; b++) { if (s.min[b] < mn) mn = s.min[b]; if (s.max[b] > mx) mx = s.max[b]; }
      top[c] = Y(mx); bot[c] = Y(mn);
    }
    g.fillStyle = ink; g.globalAlpha = 0.35;
    g.beginPath(); g.moveTo(M.l, top[0]);
    for (c = 1; c < cols; c++) g.lineTo(M.l + c, top[c]);
    for (c = cols - 1; c >= 0; c--) g.lineTo(M.l + c, bot[c]);
    g.closePath(); g.fill();
    g.globalAlpha = 1; g.strokeStyle = ink; g.lineWidth = 1.2;
    g.beginPath();
    for (c = 0; c < cols; c++) { var yy = (top[c] + bot[c]) / 2; if (c === 0) g.moveTo(M.l, yy); else g.lineTo(M.l + c, yy); }
    g.stroke();

    // a second trace (comparison), in this trace's distances
    if (ov) {
      g.strokeStyle = ov.color; g.lineWidth = 1.3; g.setLineDash(ov.dash || []);
      g.beginPath();
      var on = false;
      for (c = 0; c < cols; c++) {
        var oxa = v.x0 + (v.x1 - v.x0) * c / cols, oxb = v.x0 + (v.x1 - v.x0) * (c + 1) / cols;
        var bins = ovBins(ov, oxa, oxb);
        if (!bins) { on = false; continue; }
        var oy = Y((bins.mn + bins.mx) / 2);
        if (!on) { g.moveTo(M.l + c, oy); on = true; } else g.lineTo(M.l + c, oy);
      }
      g.stroke(); g.setLineDash([]);
    }

    // events. Each kind has its own shape, line style and short label, so color is never the only cue:
    //   OTDR event   triangle at the top, dashed line, O1 O2 ...
    //   engine event diamond at the bottom, dotted line, E1 E2 ...
    //   added event  square at the top, long-dash line, M1 M2 ...
    var t = state.trace, fev = findingEvent(), fid = fev ? fev.id : null, fprob = isProblem(state.finding);
    function vline(x, color, dash) { g.strokeStyle = color; g.setLineDash(dash || []); g.beginPath(); g.moveTo(Math.round(X(x)) + .5, M.t); g.lineTo(Math.round(X(x)) + .5, M.t + ph); g.stroke(); g.setLineDash([]); }
    var all = (t.events || []);
    var inView = function (e) { return e.xM >= v.x0 && e.xM <= v.x1; };
    var topMarks = [], botMarks = [];
    if (state.showSor) (t.sorEvents || []).forEach(function (e) { if (inView(e)) topMarks.push({ e: e, kind: 'sor' }); });
    all.forEach(function (e) { if (e.source === 'manual' && inView(e)) topMarks.push({ e: e, kind: 'man' }); });
    if (state.showEng) (t.engineEvents || []).forEach(function (e) { if (inView(e)) botMarks.push({ e: e, kind: 'eng' }); });
    var eyc = M.t + ph - 9;
    topMarks.concat(botMarks).forEach(function (m) {
      var e = m.e, ex = X(e.xM);
      g.globalAlpha = e.role === 'ghost' ? 0.3 : 1;
      if (m.kind === 'sor') vline(e.xM, PAL.sorLine, [3, 3]);
      else if (m.kind === 'eng') vline(e.xM, PAL.engLine, [1, 3]);
      else vline(e.xM, PAL.manualLine, [8, 3]);
      g.lineWidth = 1;
      if (m.kind === 'sor') {
        g.fillStyle = PAL.sor; g.beginPath(); g.moveTo(ex - 6, M.t); g.lineTo(ex + 6, M.t); g.lineTo(ex, M.t + 10); g.closePath(); g.fill();
      } else if (m.kind === 'eng') {
        g.fillStyle = e.type === 'gain' ? PAL.gain : PAL.eng; g.beginPath(); g.moveTo(ex, eyc - 6); g.lineTo(ex + 6, eyc); g.lineTo(ex, eyc + 6); g.lineTo(ex - 6, eyc); g.closePath(); g.fill();
      } else {
        g.fillStyle = PAL.manual; g.fillRect(ex - 5, M.t, 10, 10);
        g.strokeStyle = PAL.bg; g.strokeRect(ex - 4.5, M.t + .5, 9, 9);
      }
    });
    g.globalAlpha = 1;
    // short labels beside the shapes, only where they fit without covering another shape or label
    var topUsed = [], botUsed = [];
    topMarks.forEach(function (m) { var ex = X(m.e.xM); topUsed.push([ex - 6, ex + 6]); });
    botMarks.forEach(function (m) { var ex = X(m.e.xM); botUsed.push([ex - 6, ex + 6]); });
    // Marks of one kind closer than 14 px read as one label ("O2,O3"), set right of the last or left of the first, so two events
    // a few feet apart at full view do not print over each other; zooming in separates them.
    function markGroups(marks) {
      var out = [];
      marks.slice().sort(function (a, b) { return a.e.xM - b.e.xM; }).forEach(function (m) {
        var last = out[out.length - 1];
        if (last && last.kind === m.kind && X(m.e.xM) - X(last.marks[last.marks.length - 1].e.xM) < 14) last.marks.push(m);
        else out.push({ kind: m.kind, marks: [m] });
      });
      return out;
    }
    function markLabel(grp, used, ly, inkc) {
      g.font = FONT.small;
      var first = grp.marks[0].e, last = grp.marks[grp.marks.length - 1].e;
      var txt = grp.marks.map(function (m) { return shortId(m.e); }).join(','), w = g.measureText(txt).width;
      var tries = [X(last.xM) + 10, X(first.xM) - 10 - w];
      for (var ti = 0; ti < tries.length; ti++) {
        var lx = tries[ti];
        if (lx < M.l + 2 || lx + w > M.l + pw - 2 || !slotFree(used, lx - 2, lx + w + 2)) continue;
        used.push([lx - 2, lx + w + 2]);
        g.globalAlpha = grp.marks.every(function (m) { return m.e.role === 'ghost'; }) ? 0.4 : 1;
        plate(txt, lx, ly, inkc, FONT.small, 14);
        g.globalAlpha = 1;
        return;
      }
    }
    markGroups(topMarks).forEach(function (grp) { markLabel(grp, topUsed, M.t + 1, grp.kind === 'man' ? PAL.manual : PAL.sor); });
    markGroups(botMarks).forEach(function (grp) { markLabel(grp, botUsed, eyc - 7, PAL.eng); });
    // the AI second opinion: a long dash-dot line and a text label (AI-1, AI-2), in the neutral accent; advisory only
    var aiUsed = [];
    reviewMarks().forEach(function (o, i) {
      if (typeof o.x_m !== 'number' || o.x_m < v.x0 || o.x_m > v.x1) return;
      g.lineWidth = 1.5;
      vline(o.x_m, PAL.aiLine, [10, 4, 2, 4]);
      g.lineWidth = 1;
      g.font = FONT.small;
      var atxt = 'AI-' + (i + 1), aw = g.measureText(atxt).width, ax = X(o.x_m), alx = ax + 5;
      if (alx + aw > M.l + pw - 2 || !slotFree(aiUsed, alx - 2, alx + aw + 2)) alx = ax - 5 - aw;
      if (alx < M.l + 2 || !slotFree(aiUsed, alx - 2, alx + aw + 2)) return;
      aiUsed.push([alx - 2, alx + aw + 2]);
      plate(atxt, alx, M.t + ph - 56, PAL.ai, FONT.small, 14);
    });
    // what a person said an event is: left of its line, else right, else a second row, else left out
    var rows = [[], []];
    all.forEach(function (e) {
      if (!e.role || e.xM < v.x0 || e.xM > v.x1) return;
      g.font = FONT.label;
      var word = ROLE_WORD[e.role] || e.role, tw = g.measureText(word).width, ex = X(e.xM);
      var tries = [ex - 6 - tw, ex + 6];
      for (var row = 0; row < rows.length; row++) {
        for (var ti = 0; ti < tries.length; ti++) {
          var lx = tries[ti];
          if (lx < M.l + 2 || lx + tw > M.l + pw - 2 || !slotFree(rows[row], lx - 4, lx + tw + 4)) continue;
          rows[row].push([lx - 4, lx + tw + 4]);
          plate(word, lx, M.t + 17 + row * 17, PAL.labelInk, FONT.label, 16);
          return;
        }
      }
    });
    // span start / end
    if (sp) {
      g.lineWidth = 1.5;
      [[sp.s, 'Span start', 1], [sp.e, 'Span end', -1]].forEach(function (m) {
        if (m[0] < v.x0 || m[0] > v.x1) return;
        vline(m[0], PAL.span);
        g.font = FONT.small;
        var w = g.measureText(m[1]).width, lx = m[2] > 0 ? X(m[0]) + 5 : X(m[0]) - 5 - w;
        if (lx < M.l + 2) lx = X(m[0]) + 5;
        if (lx + w > M.l + pw - 2) lx = X(m[0]) - 5 - w;
        plate(m[1], lx, M.t + ph - 36, PAL.span, FONT.small, 15);
      });
      g.lineWidth = 1;
    }
    [fid, state.selEvent].forEach(function (id, k) {
      if (!id || (k === 1 && id === fid)) return;
      var e = k === 0 ? fev : all.filter(function (x) { return x.id === id; })[0];
      if (!e || e.xM < v.x0 || e.xM > v.x1) return;
      var fcol = fprob ? PAL.fault : PAL.finding;
      g.lineWidth = k === 0 ? 2 : 1.5;
      vline(e.xM, k === 0 ? fcol : PAL.selected, k === 0 ? (state.findingStale ? [2, 3] : []) : [6, 3]);
      g.lineWidth = 1;
      g.font = FONT.labelBold;
      // The finding's label says what it is and where, on the axis's own scale (from the OTDR port), with the table's display ID.
      // The result area gives the same event past the launch cable and says what the OTDR reads, so the two numbers meet there.
      var lx = X(e.xM) + 6, label = k === 0 ? outcomeShort(state.finding) + ' ' + dispId(e.id) + ' at ' + D(e.xM) + (state.findingStale ? ' (out of date)' : '') : dispId(e.id) + ' at ' + D(e.xM);
      var tw = g.measureText(label).width;
      // Too wide for a narrow plot: the ID and the distance are enough (the result area says what it is).
      if (tw > pw - 8) { label = dispId(e.id) + ' ' + D(e.xM); tw = g.measureText(label).width; }
      if (lx + tw > M.l + pw - 2) lx = X(e.xM) - 6 - tw;
      // Never cut off at either edge of the plot.
      lx = Math.max(M.l + 2, Math.min(lx, M.l + pw - 2 - tw));
      plate(label, lx, M.t + 54 + k * 20, k === 0 ? fcol : PAL.selected, FONT.labelBold, 17);
    });
    // cursors: A solid, B dashed
    g.lineWidth = 1.5;
    [['a', ca], ['b', cb]].forEach(function (q) {
      if (q[1] === null || q[1] < v.x0 || q[1] > v.x1) return;
      vline(q[1], PAL.cursor, q[0] === 'b' ? [6, 4] : []);
    });
    g.lineWidth = 1;
    g.restore();
    g.strokeStyle = PAL.frame; g.strokeRect(M.l + .5, M.t + .5, pw - 1, ph - 1);
    // cursor handles above the plot, with their distance. Two handles that would overlap are pushed apart (the lines stay put).
    g.font = FONT.labelBold;
    var hx = {};
    ['a', 'b'].forEach(function (w) { var cw = state.cur[w]; hx[w] = cw === null || cw < v.x0 || cw > v.x1 ? null : Math.round(X(cw)); });
    if (hx.a !== null && hx.b !== null && Math.abs(hx.a - hx.b) < 20) {
      var gap = 20 - Math.abs(hx.a - hx.b), lowW = hx.a <= hx.b ? 'a' : 'b', highW = lowW === 'a' ? 'b' : 'a';
      hx[lowW] -= Math.ceil(gap / 2);
      hx[highW] += Math.floor(gap / 2);
    }
    var lastLabel = null;   // the right end of the previous label: a label that would overlap it moves right, or is left out when it does not fit
    [['a', ca, 'b'], ['b', cb, 'a']].sort(function (p, q) { return (hx[p[0]] === null ? 1e9 : hx[p[0]]) - (hx[q[0]] === null ? 1e9 : hx[q[0]]); }).forEach(function (q) {
      if (q[1] === null || hx[q[0]] === null) return;
      var x = hx[q[0]], act = state.cur.active === q[0];
      g.fillStyle = PAL.cursor;
      g.fillRect(x - 8, 1, 16, M.t - 3);
      if (act) { g.strokeStyle = PAL.labelInk; g.lineWidth = 2; g.strokeRect(x - 9, 0.5, 18, M.t - 2); g.lineWidth = 1; }
      g.fillStyle = PAL.cursorInk; g.textAlign = 'center'; g.textBaseline = 'middle';
      g.fillText(q[0].toUpperCase(), x, M.t / 2);
      var label = D(q[1]), tw = g.measureText(label).width;
      var other = hx[q[2]];
      var right = x + 12, left = x - 12 - tw;
      var crowded = other !== null && other > x && other - x < tw + 30;   // the other handle is just to the right: this label goes left, or is left out
      var lx = crowded || right + tw > W - 2 ? left : right;
      if (lx < 2) { if (crowded) return; lx = right; }
      if (lastLabel !== null && lx < lastLabel + 8) lx = lastLabel + 8;
      if (lx + tw > W - 2) return;
      lastLabel = lx + tw;
      g.fillStyle = PAL.labelInk; g.textAlign = 'left';
      g.fillText(label, lx, M.t / 2);
    });
  }

  // interaction: drag the trace to pan, drag a cursor to move it, tap to place the active cursor
  var drag = null;
  function xAt(clientX) {
    var r = screen.getBoundingClientRect(), v = state.view;
    return v.x0 + (clientX - r.left - M.l) / state.proj.pw * (v.x1 - v.x0);
  }
  function cursorAt(clientX, tol) {
    if (!state.proj || !state.view) return null;
    var r = screen.getBoundingClientRect(), px = clientX - r.left, best = null, bd = tol;
    ['a', 'b'].forEach(function (w) {
      var x = state.cur[w];
      if (x === null || x < state.view.x0 || x > state.view.x1) return;
      var d = Math.abs(state.proj.X(x) - px);
      if (d <= bd) { bd = d; best = w; }
    });
    return best;
  }
  screen.addEventListener('wheel', function (e) {
    if (!state.proj) return;
    e.preventDefault();
    zoom(e.deltaY < 0 ? 1.25 : 0.8, xAt(e.clientX));
  }, { passive: false });
  screen.addEventListener('pointerdown', function (e) {
    if (!state.view || !state.proj) return;
    if (e.button !== undefined && e.button > 0) return;
    drag = { x: e.clientX, y: e.clientY, moved: false, v: { x0: state.view.x0, x1: state.view.x1 }, cursor: cursorAt(e.clientX, e.pointerType === 'touch' ? 24 : 10) };
    screen.setPointerCapture(e.pointerId);
  });
  screen.addEventListener('pointermove', function (e) {
    if (!state.proj || !state.samples) return;
    if (drag) {
      if (!drag.moved && Math.abs(e.clientX - drag.x) + Math.abs(e.clientY - drag.y) > 5) drag.moved = true;
      if (drag.moved) {
        if (drag.cursor) {
          state.cur.active = drag.cursor;
          setCursor(drag.cursor, xAt(e.clientX), { live: true });
        } else {
          var dx = (e.clientX - drag.x) / state.proj.pw * (drag.v.x1 - drag.v.x0);
          clampView(drag.v.x0 - dx, drag.v.x1 - dx);
          draw();
        }
      }
    }
    var x = xAt(e.clientX);
    var s = state.samples, bi = Math.max(0, Math.min(s.min.length - 1, binIndexAt(s, x)));
    var ro = $('readout'); ro.hidden = false;
    ro.textContent = D(x) + '  ' + fmt((s.min[bi] + s.max[bi]) / 2, 2) + ' dB';
    screen.classList.toggle('on-cursor', !!cursorAt(e.clientX, e.pointerType === 'touch' ? 24 : 10) || !!(drag && drag.cursor));
  });
  screen.addEventListener('pointerup', function (e) {
    var d = drag;
    drag = null;
    if (!d || !state.proj) return;
    if (!d.moved) {
      var r = screen.getBoundingClientRect(), px = e.clientX - r.left;
      if (px >= M.l && px <= M.l + state.proj.pw) placeActive(xAt(e.clientX));
    } else if (d.cursor) {
      renderCursors();
      scheduleMeasure(150);
    }
  });
  screen.addEventListener('pointercancel', function () { if (drag && drag.cursor) { renderCursors(); scheduleMeasure(150); } drag = null; });
  screen.addEventListener('pointerleave', function () { $('readout').hidden = true; });
  screen.addEventListener('keydown', function (e) {
    var k = e.key;
    if (!state.samples) return;
    if (k === '+' || k === '=') zoom(1.4);
    else if (k === '-' || k === '_') zoom(1 / 1.4);
    else if (e.shiftKey && k === 'ArrowLeft') nudge(state.cur.active, -1, true);
    else if (e.shiftKey && k === 'ArrowRight') nudge(state.cur.active, 1, true);
    else if (k === 'ArrowLeft') pan(-0.1);
    else if (k === 'ArrowRight') pan(0.1);
    else if (k === '[') nudge(state.cur.active, -1, false);
    else if (k === ']') nudge(state.cur.active, 1, false);
    else if (k === 'a' || k === 'A') pickCursor('a');
    else if (k === 'b' || k === 'B') pickCursor('b');
    else if (k === 'Escape' || k === 'Delete') clearCursors();
    else if (k === '0' || k === 'Home') fit();
    else if (k === 'f' && findingEvent()) focusOn(findingEvent().xM);
    else return;
    e.preventDefault();
  });
  $('zin').addEventListener('click', function () { zoom(1.6); });
  $('zout').addEventListener('click', function () { zoom(1 / 1.6); });
  $('zfit').addEventListener('click', fit);
  $('zfault').addEventListener('click', function () { var e = findingEvent(); if (e) focusOn(e.xM); });
  function toggle(id, key) {
    var b = $(id);
    b.addEventListener('change', function () { state[key] = b.checked; draw(); });
  }
  toggle('t-sor', 'showSor');
  toggle('t-eng', 'showEng');
$('t-ai').addEventListener('change', function () { state.showAi = $('t-ai').checked; renderLegend(); draw(); });
  function renderLegend() {
    var t = state.trace, ov = ovNow();
    $('lg-trace').textContent = t ? t.meta.wavelengthNm + ' nm' : 'Trace';
    $('lg-ovl').hidden = !ov;
    if (ov) { $('lg-ovl').style.color = ov.color; $('lg-ovl').textContent = ov.label; $('lg-ovl').classList.toggle('dashed', !!ov.dash); }
    $('lg-man').hidden = !(t && (t.events || []).some(function (e) { return e.source === 'manual'; }));
    $('lg-cur').hidden = state.cur.a === null && state.cur.b === null;
    $('lg-span').hidden = !spanNow();
    $('lg-ai').hidden = !reviewMarks().length;
    // The finding's line is red only when it is a problem (a break, a marked fault, an event over or near a limit); a far end
    // or an end of the light is drawn in ink, and the legend says which.
    var fe = findingEvent(), lf = $('lg-fault');
    lf.hidden = !fe;
    if (fe) {
      var prob = isProblem(state.finding);
      lf.classList.toggle('calm', !prob);
      lf.textContent = (prob ? 'The fault: ' : 'The finding: ') + outcomeShort(state.finding).toLowerCase() + (state.findingStale ? ' (out of date)' : '');
    }
  }
  if (window.ResizeObserver) new ResizeObserver(function () { draw(); }).observe(screen);
  else window.addEventListener('resize', draw);


  // ───────────────────────── skip links ─────────────────────────
  // Skip to content, the trace, the trace list or the tools: the link moves the focus to its target and scrolls it into view.
  Array.prototype.forEach.call(document.querySelectorAll('a.skip'), function (a) {
    a.addEventListener('click', function (e) {
      var id = String(a.getAttribute('href') || '').slice(1);
      var t = id === 'tools' ? document.querySelector('[role="tab"][aria-selected="true"]') : $(id);
      if (!t) return;
      e.preventDefault();
      if (!t.hasAttribute('tabindex') && !/^(a|button|input|select|textarea)$/i.test(t.tagName)) t.setAttribute('tabindex', '-1');
      t.focus();
      if (t.scrollIntoView) t.scrollIntoView({ block: 'start' });
    });
  });

  // ───────────────────────── tabs ─────────────────────────
  var tabs = Array.prototype.slice.call(document.querySelectorAll('[role="tab"]'));
  function selectTab(tab, focus) {
    tabs.forEach(function (t) {
      var on = t === tab;
      t.setAttribute('aria-selected', String(on));
      t.tabIndex = on ? 0 : -1;
      $(t.getAttribute('aria-controls')).hidden = !on;
    });
    if (focus) tab.focus();
  }
  tabs.forEach(function (t, i) {
    t.addEventListener('click', function () { selectTab(t, false); });
    t.addEventListener('keydown', function (e) {
      var j = e.key === 'ArrowRight' ? (i + 1) % tabs.length : e.key === 'ArrowLeft' ? (i - 1 + tabs.length) % tabs.length : e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : -1;
      if (j >= 0) { e.preventDefault(); selectTab(tabs[j], true); }
    });
  });

  // ───────────────────────── units and theme ─────────────────────────
  function store(key, v) { try { localStorage.setItem(key, v); } catch (e) { /* private window or blocked storage: the choice just is not remembered */ } }
  function recall(key) { try { return localStorage.getItem(key); } catch (e) { return null; } }
  function syncUnitLabels() {
    document.querySelectorAll('.unit-suffix').forEach(function (n) { n.textContent = state.unit; });
    document.querySelectorAll('.unit-name').forEach(function (n) { n.textContent = ' distance in ' + unitWord(); });
    $('gr-launch-mw').querySelector('label').textContent = 'Launch end distance in ' + unitWord();
    $('gr-recv-mw').querySelector('label').textContent = 'Receive cable start distance in ' + unitWord();
    document.querySelectorAll('[data-unit]').forEach(function (b) { b.setAttribute('aria-pressed', String(b.getAttribute('data-unit') === state.unit)); });
  }
  function setUnit(u, notChosen) {
    if (u !== 'ft' && u !== 'm') return;
    if (u === state.unit) { syncUnitLabels(); return; }
    // Typed numbers keep their length: the box shows the same distance in the new unit.
    var typed = {};
    ['expected', 'gr-launch-m', 'gr-recv-m'].forEach(function (id) {
      var el = $(id), n = parseFloat(el.value);
      // The meters this box was filled from, while the person has not changed the text: no rounding drift on a round trip.
      typed[id] = el.dataset.shown === el.value && el.dataset.m ? Number(el.dataset.m) : isFinite(n) ? fromDisp(n) : null;
    });
    state.unit = u;
    if (!notChosen) store('bs-units', u);
    syncUnitLabels();
    Object.keys(typed).forEach(function (id) {
      if (typed[id] === null) return;
      var el = $(id);
      el.value = inputValue(typed[id], u);
      el.dataset.m = String(typed[id]);
      el.dataset.shown = el.value;
    });
    if (state.trace) renderFile();
    renderEvents();
    if (state.evNoteFn) evNote(state.evNoteFn);
    renderSession();
    renderGradeForm();
    renderGrade();
    renderCursors();
    renderCompare();
    renderCable();
    if (state.ask) renderAsk(state.ask, true);
    renderReview();
    renderResult();
    draw();
    refreshServerText();
  }
  // Words and files from the server are written in the unit they were asked for, so ask again in the new one.
  // A model answer costs a call, so only the deterministic answer is refreshed by itself.
  function refreshServerText() {
    if (state.traceId) {
      refreshTrace();
      loadQuality();
      if (state.cur.a !== null) scheduleMeasure(0);
      if (gradeNow()) runGrade();
      if (state.compare) runCompare();
      if (state.ask && state.ask.deterministic && !state.busy) runAsk(true, true);
      else if (state.ask && !state.busy) refreshAskWording();
    }
    if (state.cable && state.cable.body && !state.cable.busy) runCable(state.cable.body.trace_ids, state.cable.bad);
  }
  // A model answer is not asked again for a unit change. Its deterministic parts (the answer, next steps and warnings, which
  // never come from the model) are read again in the new unit with no AI call; until then the old wording is converted for display.
  function refreshAskWording() {
    var id = state.traceId, was = state.ask, unit = state.unit;
    if (!was || !was.finding || (state.askDetUnit || state.askUnit) === unit) return;
    // Only a clean agreement carries nothing but the deterministic wording: after a disagreement, a fallback, a withheld note or a
    // failed cross-check the answer has code-written caveats of its own, so it is only converted for display.
    if (was.disagreement || was.fallback || was.modelNoteWithheld || was.finding.source !== 'model') return;
    // No length is sent: re-reading words must never write one (another tab may have set a newer one).
    var body = { trace_id: id, deterministic_only: true };
    api('/v1/ask', { json: body }).then(function (fresh) {
      if (id !== state.traceId || state.ask !== was || unit !== state.unit) return;
      // The server's length moved since that answer: show it and find the fault again, rather than mix the two.
      var usedNow = fresh.expected_length_m === undefined ? undefined : fresh.expected_length_m === null ? undefined : fresh.expected_length_m;
      if (fresh.expected_length_m !== undefined && usedNow !== state.askExpected) { adoptExpected(id, fresh.expected_length_m, true); return; }
      if (!fresh.finding || fresh.finding.event_id !== was.finding.event_id) return;
      state.askDetUnit = unit;
      var merged = {};
      Object.keys(was).forEach(function (k) { merged[k] = was[k]; });
      merged.answer = fresh.answer;
      merged.headline = fresh.headline;
      merged.nextSteps = fresh.nextSteps;
      merged.warnings = fresh.warnings;
      renderAsk(merged, true);
    }).catch(function (err) { needKey(err); });
  }
  function setTheme(choice, persist) {
    if (choice !== 'light' && choice !== 'dark') choice = 'system';
    state.theme = choice;
    if (choice === 'system') document.documentElement.removeAttribute('data-theme');
    else document.documentElement.setAttribute('data-theme', choice);
    if (persist) store('bs-theme', choice);
    document.querySelectorAll('[data-theme-choice]').forEach(function (b) { b.setAttribute('aria-pressed', String(b.getAttribute('data-theme-choice') === choice)); });
    readPalette();
    draw();
  }
  document.querySelectorAll('[data-unit]').forEach(function (b) { b.addEventListener('click', function () { setUnit(b.getAttribute('data-unit')); }); });
  document.querySelectorAll('[data-theme-choice]').forEach(function (b) { b.addEventListener('click', function () { setTheme(b.getAttribute('data-theme-choice'), true); }); });
  if (window.matchMedia) {
    var mq = window.matchMedia('(prefers-color-scheme: dark)');
    var onScheme = function () { if (state.theme === 'system') { readPalette(); draw(); } };
    if (mq.addEventListener) mq.addEventListener('change', onScheme); else if (mq.addListener) mq.addListener(onScheme);
  }
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(draw);

  var savedUnit = recall('bs-units');
  if (savedUnit === 'm') state.unit = 'm';
  syncUnitLabels();
  var savedTheme = recall('bs-theme');
  setTheme(savedTheme === 'light' || savedTheme === 'dark' ? savedTheme : 'system', false);
  $('result-h').setAttribute('aria-live', 'polite');

  /* Legal: terms, privacy, security, open-source credits and copyright in a modal dialog, from the footer links, #legal or #security. */
  var legal = $('legal');
  var legalFrom = null;
  function openLegal(sectionId) {
    if (!legal.open) {
      legalFrom = document.activeElement;
      legal.showModal();
    }
    var h = sectionId ? $(sectionId) : null;
    var place = function () { if (h) h.scrollIntoView({ block: 'start' }); else legal.scrollTop = 0; };
    place();
    // On a fresh load (/#security) the page fonts may still be loading: the text re-flows when they arrive, so place again.
    if (h && document.fonts && document.fonts.status !== 'loaded') document.fonts.ready.then(function () { if (legal.open) place(); });
  }
  $('legal-open').addEventListener('click', function (e) { e.preventDefault(); openLegal(); });
  $('security-open').addEventListener('click', function (e) { e.preventDefault(); openLegal('legal-security'); });
  $('legal-close').addEventListener('click', function () { legal.close(); });
  legal.addEventListener('click', function (e) { if (e.target === legal) legal.close(); }); // a click on the backdrop
  legal.addEventListener('close', function () {
    if (location.hash === '#legal' || location.hash === '#security') history.replaceState(null, '', location.pathname + location.search);
    if (legalFrom && legalFrom.focus) legalFrom.focus();
    legalFrom = null;
  });
  function legalFromHash() {
    if (location.hash === '#legal') openLegal();
    else if (location.hash === '#security') openLegal('legal-security');
  }
  window.addEventListener('hashchange', legalFromHash);

  /* ───────────── Terms and browser storage: the click to accept the terms, the storage notice, Reset saved choices ─────────────
     Until this browser has agreed to the current terms version (shown in #tg-ver, set from src/web/terms.ts), a modal dialog
     covers the page: the rest is inert, Escape does not close it, and "I agree" records the agreement with POST /v1/terms/accept
     (any credential with the read scope; audited as terms_accept) before bs-terms is saved. Then the storage notice bar shows,
     until "Got it" saves bs-notice. Reset clears bs-units, bs-theme and bs-notice and applies the defaults at once. */
  function forget(key) { try { localStorage.removeItem(key); } catch (e) { /* blocked storage: nothing was kept */ } }
  // Until the terms are agreed, the page sends nothing but these: the status and the limit profiles (reads that draw the page
  // behind the dialog) and the agreement itself. Every request goes through send() or postFile(), and both ask here first, so a
  // file dropped on the dialog, a deep link or a key press cannot upload, ask, grade or export before I agree.
  function termsHold(method, path) {
    var free = { 'GET /v1/status': 1, 'GET /v1/profiles': 1, 'POST /v1/terms/accept': 1 };
    return !termsOk && !free[String(method).toUpperCase() + ' ' + String(path).split('?')[0]];
  }
  function termsError() {
    var e = new Error('Agree to the terms of use first.');
    e.code = 'terms_required';
    return e;
  }
  var termsGate = $('terms-gate');
  var termsOk = false, termsFrom = null, termsBusy = false;
  function termsVersion() { return String($('tg-ver').textContent || '').trim(); }
  // The terms version the server reports (/v1/status terms_version, and the X-Terms-Version header of every answer) against
  // the version this page shows: another one means the server's terms or its Privacy text changed after this page was
  // loaded: the agreement no longer stands, and this page carries the old text, so the person is asked to reload and agree.
  function noteTermsOnServer(v) {
    if (typeof v !== 'string' || !v || !termsVersion() || v === termsVersion() || !termsOk) return;
    termsOk = false;
    showStoreNote();
    termsSay('The terms of use or the privacy text on this server changed while this page was open. Reload the page to read the new terms, then agree again.');
    openTermsGate();
  }
  function openTermsGate() {
    if (termsGate.open) return;
    if (!termsFrom) termsFrom = document.activeElement;
    termsGate.showModal();
    $('tg-h').focus();
  }
  function termsSay(msg) { $('tg-msg').textContent = msg || ''; }
  function termsAskKey(msg, focus) {
    $('tg-key').hidden = false;
    termsSay(msg);
    if (focus) $('tg-apikey').focus();
  }
  // needKey(): while the terms dialog is up, the key is asked for there (the header's key box is behind it).
  function termsGateTakesKey() {
    if (termsOk || !termsGate || !termsGate.open) return false;
    if ($('tg-key').hidden) termsAskKey('', false); // the box's own help line says why; no error before anything went wrong
    return true;
  }
  termsGate.addEventListener('cancel', function (e) { if (!termsOk) e.preventDefault(); });
  termsGate.addEventListener('close', function () {
    // A browser may still close a modal on a second Escape: without an agreement it opens again at once.
    if (!termsOk) { openTermsGate(); return; }
    var back = termsFrom;
    termsFrom = null;
    if (back && back !== document.body && back.focus) back.focus();
  });
  $('tg-read').addEventListener('click', function () { openLegal('legal-terms'); });
  $('tg-form').addEventListener('submit', function (e) {
    e.preventDefault();
    if (termsBusy) return;
    var v = termsVersion(), asking = !$('tg-key').hidden, typed = asking ? $('tg-apikey').value.trim() : '';
    if (asking && !typed) { termsAskKey('Paste your access key, then press I agree.', true); return; }
    if (typed) state.key = typed;
    termsBusy = true;
    $('tg-agree').disabled = true;
    termsSay('');
    api('/v1/terms/accept', { json: { version: v } }).then(function () {
      store('bs-terms', v);
      termsOk = true;
      termsGate.close();
      showStoreNote();
      // Read the status again (it may have needed the key typed here) and list this key's traces, held back until now.
      loadStatus().then(function () { if (state.traceId) refreshTrace(); });
    }, function (err) {
      if (err.code === 'signin_required') termsSay('Your sign-in has ended. Reload the page to sign in again, then agree.');
      else if (err.status === 401) termsAskKey(typed ? 'That key was not accepted. Check it and press I agree again.' : 'This server needs your access key to record your agreement. Paste it and press I agree.', true);
      else if (err.code === 'terms_outdated') termsSay('The terms changed after this page loaded. Reload the page to read the current terms.');
      else termsSay('Your agreement could not be recorded (' + String(err.message || 'no answer').replace(/[.\s]+$/, '') + '). Try again.');
    }).then(function () {
      termsBusy = false;
      $('tg-agree').disabled = false;
    });
  });

  var storeNote = $('store-note');
  function showStoreNote() { storeNote.hidden = !termsOk || recall('bs-notice') === 'seen'; }
  $('store-note-ok').addEventListener('click', function () {
    store('bs-notice', 'seen');
    storeNote.hidden = true;
    // The button is gone: keep the keyboard where it was, on the next thing in the page order.
    $('legal-open').focus({ preventScroll: true });
  });
  $('store-note-details').addEventListener('click', function () { openLegal('legal-storage'); });
  $('reset-choices').addEventListener('click', function () {
    forget('bs-units');
    forget('bs-theme');
    forget('bs-notice');
    var st = state.status, def = st && st.config && st.config.defaultUnits === 'm' ? 'm' : 'ft';
    setUnit(def, true);
    setTheme('system', false);
    showStoreNote();
    $('reset-msg').textContent = 'Saved choices cleared. The unit, the theme and the notice are back to their defaults.';
  });

  termsOk = termsVersion() !== '' && recall('bs-terms') === termsVersion();
  if (!termsOk) openTermsGate();
  showStoreNote();
  /* ───────────── end of terms and browser storage ───────────── */
  legalFromHash();

  renderCursors();
  renderGrade();
  renderSession();
  renderDownloads();
  renderReview();
  draw();
  loadStatus();
})();
