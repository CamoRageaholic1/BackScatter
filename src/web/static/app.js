/* backscatter-api web page. Plain JS, no dependencies, no storage: the API key lives in a variable. */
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
    routeId: null,
    candidates: [],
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
    flashEvent: null
  };

  // Chart colors and fonts live in PAL, in the trace plot section below.
  var ROLES = [
    ['launch', 'launch cable end'], ['patch', 'connector / patch'], ['splice', 'splice'], ['splitter', 'splitter'],
    ['bend', 'bend'], ['fault', 'break / fault'], ['end', 'far end'], ['ghost', 'not real (ghost)']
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
  function kmOrM(m) { return Math.abs(m) >= 10000 ? fmt(m / 1000, 3) + ' km' : fmt(m, 1) + ' m'; }
  function mText(x) { return fmt(x, 1) + ' m'; }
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
  function warnList(items) {
    var ul = h('ul', { class: 'warnings' });
    items.forEach(function (w) { ul.appendChild(h('li', { text: w })); });
    return ul;
  }
  function stepList(steps) {
    var ol = h('ol', { class: 'math' });
    (steps || []).forEach(function (s) {
      ol.appendChild(h('li', null, h('strong', { text: s.step }), ': ' + (s.value === null || s.value === undefined ? '-' : stepNum(s.value) + ' ' + (s.unit || '')), s.note ? h('span', { class: 'n', text: ' (' + s.note + ')' }) : null));
    });
    return ol;
  }
  function whereText(w) {
    if (!w) return '';
    if (w.kind === 'span') return w.spanFrom + ' to ' + w.spanTo + ', ' + fmt(w.offsetFt) + ' ft past ' + w.spanFrom;
    if (w.kind === 'structure') return 'at ' + (w.structure || w.spanFrom);
    if (w.kind === 'inside-plant') return 'inside plant, before the cable leaves the building';
    return 'past the end of the route';
  }

  // Requests: the API key when there is one, and same-origin credentials for a sign-in gate. A redirect
  // means the gate's session ended and it is sending the browser to the sign-in page.
  function send(path, opts) {
    opts = opts || {};
    var headers = { 'accept': opts.accept || 'application/json' };
    if (state.key) headers['authorization'] = 'Bearer ' + state.key;
    var body;
    if (opts.form) body = opts.form;
    else if (opts.json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(opts.json); }
    return fetch(path, { method: opts.method || (body ? 'POST' : 'GET'), headers: headers, body: body, credentials: 'same-origin', redirect: 'manual', cache: 'no-store' })
      .then(function (res) {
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

  // A 401 means an API key is needed (AUTH_MODE=apikey), or, behind a sign-in gate, that the sign-in ended.
  function needKey(err) {
    if (!err || err.status !== 401) return false;
    if (err.code === 'signin_required') {
      signedOut(err.message);
      return true;
    }
    $('keyform').hidden = false;
    $('apikey').classList.add('need');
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
  var PROVIDER_LABEL = { backscatter: 'Route data', file: 'Route file', vetro: 'VETRO' };
  function authRow(a) {
    if (a.mode === 'proxy' && a.via === 'gate') {
      var through = { alb: 'the AWS load balancer', cloudflare: 'Cloudflare Access', iap: 'Google IAP', oidc: 'the sign-in proxy' }[a.gate] || 'the sign-in gate';
      return { label: 'Signed in', value: a.user || 'Signed in', level: 'ok', why: 'Signed in' + (a.name ? ' as ' + a.name : '') + ' through ' + through + '.' };
    }
    if (a.mode === 'local') return { label: 'Signed in', value: 'This computer', level: '', why: 'No sign-in: this server only answers to this computer.' };
    if (a.mode === 'disabled') return { label: 'Signed in', value: 'Sign-in off', level: 'warn', why: 'Authentication is turned off (AUTH_MODE=disabled).' };
    return { label: 'Signed in', value: 'API key accepted', level: 'ok', why: a.key_id ? 'API key ' + a.key_id : null };
  }
  function statusRows(s) {
    var rows = [authRow(s.auth)];
    if (s.ai.provider === 'off') rows.push({ label: 'AI', value: 'Off', level: '', why: 'Answers are deterministic.' });
    else {
      var model = String(s.ai.model || '').replace(/^openai\./, '');
      var who = s.ai.provider === 'anthropic' ? 'Claude' : s.ai.provider === 'bedrock_mantle' ? 'Bedrock' : String(s.ai.provider);
      rows.push({ label: 'AI', value: who + (model ? ' (' + model + ')' : ''), level: 'ok' });
    }
    (s.providers || []).forEach(function (p) {
      var name = String(p.name || '');
      rows.push({ label: PROVIDER_LABEL[name] || name.charAt(0).toUpperCase() + name.slice(1), value: p.ready ? 'Ready' : 'Not ready', level: p.ready ? 'ok' : 'warn', why: p.ready ? null : p.status });
    });
    if (s.drive && s.drive.mode !== 'off') rows.push({ label: 'Google Drive', value: s.drive.ready ? 'Ready' : 'Not ready', level: s.drive.ready ? 'ok' : 'warn', why: s.drive.ready ? null : s.drive.status });
    return rows;
  }
  function renderStatus() {
    var v = statusView, panel = clear($('status-panel')), rows = v.rows || [], level, label;
    if (v.signedOut) rows = [{ label: 'Signed in', value: 'Signed out', level: 'bad', why: v.signedOut, reload: true }].concat(rows.filter(function (r) { return r.label !== 'Signed in'; }));
    if (!rows.length) {
      panel.appendChild(h('p', { class: 'st-note', text: 'Checking the server...' }));
    } else {
      panel.appendChild(h('ul', { class: 'st-list' }, rows.map(function (r) {
        return h('li', { class: 'st-row ' + r.level },
          h('span', { class: 'st-k', text: r.label }),
          h('span', { class: 'st-v', text: r.value }),
          r.why ? h('p', { class: 'st-why', text: r.why }) : null,
          r.reload ? h('button', { class: 'btn small st-act', type: 'button', text: 'Reload to sign in', onclick: function () { location.reload(); } }) : null);
      })));
    }
    var bad = rows.filter(function (r) { return r.level === 'bad'; }).length;
    var warn = rows.filter(function (r) { return r.level === 'warn'; }).length;
    if (!rows.length) { level = ''; label = 'checking'; }
    else if (v.failed || bad) { level = 'bad'; label = v.signedOut ? 'signed out' : 'unavailable'; }
    else if (warn) { level = 'warn'; label = warn + (warn === 1 ? ' item not ready' : ' items not ready'); }
    else { level = 'ok'; label = 'all ready'; }
    $('status-dot').className = 'dot ' + level;
    $('status-sr').textContent = ': ' + label;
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
  $('status').addEventListener('focusout', function (e) { if (e.relatedTarget && !$('status').contains(e.relatedTarget)) closeStatus(false); });

  function loadStatus() {
    return api('/v1/status').then(function (s) {
      state.status = s;
      $('apikey').classList.remove('need');
      // The key box only where a key is how you get in.
      $('keyform').hidden = !(s.auth.mode === 'apikey' || s.auth.via === 'key');
      $('ver').textContent = 'v' + s.version;
      statusView.rows = statusRows(s);
      statusView.signedOut = null;
      statusView.failed = false;
      renderStatus();
      $('ai-hint').textContent = s.ai.provider === 'off' ? 'deterministic' : String(s.ai.model || '');
      $('file-hint').textContent = 'max ' + s.limits.max_upload_mb + ' MB';
      driveInit(s);
      loadProfiles();
    }).catch(function (err) {
      var t = err.code === 'signin_required' ? 'Signed out' : err.status === 401 ? 'API key needed' : err.code === 'account_not_allowed' ? 'Not allowed' : err.status === 503 ? 'Sign-in unavailable' : 'Offline';
      statusView.rows = err.code === 'signin_required' ? [] : [{ label: 'Server', value: t, level: 'bad', why: err.message }];
      statusView.failed = true;
      renderStatus();
      driveInit(null, err);
      needKey(err);
    });
  }

  $('keyform').addEventListener('submit', function (e) {
    e.preventDefault();
    state.key = $('apikey').value.trim();
    loadStatus().then(function () { if (state.traceId) refreshTrace(); });
  });

  // ───────────────────────── upload ─────────────────────────
  var drop = $('drop');
  var DROP_SUB = 'or several fibers of one cable, or press to choose. Traces stay in memory on the server and expire.';
  // fetch() reports no upload progress, so the wait is shown as a spinner with what is being read, not a byte count.
  function setDropBusy(on, text) {
    drop.classList.toggle('busy', !!on);
    $('drop-spin').hidden = !on;
    drop.setAttribute('aria-busy', on ? 'true' : 'false');
    $('drop-sub').textContent = text || (drop.classList.contains('compact') ? '' : DROP_SUB);
    if (on && !state.samples) setPlot('busy', text);
    else if (!on && !state.traceId) setPlot('idle');
  }
  function sizeText(n) { return n >= 1048576 ? fmt(n / 1048576, 1) + ' MB' : fmt(Math.max(1, n / 1024), 0) + ' KB'; }
  function maxMb() { return state.status && state.status.limits ? state.status.limits.max_upload_mb : 20; }
  function postFile(file) {
    var fd = new FormData();
    fd.append('file', file, file.name);
    return api('/v1/traces', { form: fd });
  }
  function handleFiles(list) {
    var files = Array.prototype.slice.call(list || []);
    if (!files.length) return;
    if (files.length === 1) upload(files[0]);
    else uploadBatch(files);
  }
  function upload(file) {
    if (!file) return;
    if (file.size > maxMb() * 1024 * 1024) { showFileError('That file is ' + fmt(file.size / 1048576, 1) + ' MB; the limit is ' + maxMb() + ' MB.'); return; }
    setDropBusy(true, 'Uploading ' + file.name + ' (' + sizeText(file.size) + ') and reading it');
    postFile(file).then(traceLoaded).catch(function (err) {
      setDropBusy(false);
      if (!needKey(err)) showFileError(err.message, function () { upload(file); });
    });
  }
  // Several files at once: the fibers of one cable. Upload each, then the whole-cable summary.
  function uploadBatch(files) {
    var ok = [], bad = [], i = 0;
    function next() {
      if (i >= files.length) return Promise.resolve();
      var f = files[i++];
      setDropBusy(true, 'Uploading ' + i + ' of ' + files.length + ': ' + f.name + ' (' + sizeText(f.size) + ')');
      if (f.size > maxMb() * 1024 * 1024) { bad.push(f.name + ': larger than the ' + maxMb() + ' MB limit.'); return next(); }
      return withRetry(function () { return postFile(f); }, 3).then(function (r) {
        ok.push(r);
        addSession(r, null);
      }, function (err) {
        if (err.status === 401) throw err;
        bad.push(f.name + ': ' + err.message);
      }).then(next);
    }
    next().then(function () {
      setDropBusy(false);
      if (!ok.length) { showFileError(bad.join(' ') || 'No file could be read.', function () { uploadBatch(files); }); return null; }
      if (ok.length === 1) {
        if (bad.length) state.cable = { body: null, res: null, err: null, bad: bad, busy: false };
        renderCable();
        return traceLoaded(ok[0]);
      }
      setDropBusy(true, 'Summarizing ' + ok.length + ' fibers');
      return runCable(ok.map(function (r) { return r.id; }), bad).then(function (openId) {
        setDropBusy(false);
        var pick = ok.filter(function (r) { return r.id === openId; })[0] || ok[0];
        return traceLoaded(pick);
      });
    }).catch(function (err) {
      setDropBusy(false);
      if (!needKey(err)) showFileError(err.message, function () { uploadBatch(files); });
    });
  }
  // A trace from an upload or from Google Drive: the same view from here on.
  function traceLoaded(r) {
    setDropBusy(false);
    drop.classList.add('compact');
    drop.querySelector('strong').textContent = 'Load another .sor';
    $('drop-sub').textContent = '';
    var src = r.drive ? 'Google Drive' + (r.drive.modified_time ? ', modified ' + String(r.drive.modified_time).slice(0, 16).replace('T', ' ') : '') : null;
    addSession(r, src);
    return openLoaded(r, src);
  }
  function openLoaded(r, src) {
    state.source = src || null;
    state.traceId = r.id;
    document.body.classList.add('has-trace');
    state.trace = r.trace;
    state.fault = r.fault;
    state.routeId = null;
    state.selEvent = null;
    state.candidates = [];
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
    clear($('located'));
    setPlot('busy', 'Reading the trace');
    draw();
    $('ask').disabled = false;
    if (!state.connTouched) $('gr-conn').value = r.trace.meta.wavelengthNm < 1000 ? 'multimode' : 'upc';
    clear($('ai-out'));
    clear($('ev-msg'));
    clear($('dl-msg'));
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
    return Promise.all([loadSamples(), locateFault(), loadQuality()]);
  }
  // Open a trace already loaded in this tab (session list, cable table).
  function openTrace(id) {
    var ent = sessionEntry(id);
    return api('/v1/traces/' + id).then(function (r) {
      addSession(r, ent ? ent.source : null);
      return openLoaded(r, ent ? ent.source : null);
    }).catch(function (err) {
      if (needKey(err)) return;
      if (err.status === 404) dropSession(id);
      showFileError(err.message, err.status === 404 ? null : function () { openTrace(id); });
    });
  }

  // ───────────────────────── Google Drive ─────────────────────────
  // Read-only, and only the folders the server is configured for. Names are shown with textContent.
  var drive = { crumbs: [] };
  // Always visible: without a key or without Drive set up, the section says what is missing.
  function driveNote(nodes) {
    var n = clear($('drive-note'));
    n.hidden = false;
    $('drive-ui').hidden = true;
    $('drive-hint').textContent = '';
    nodes.forEach(function (x) { n.appendChild(x); });
  }
  function driveInit(s, err) {
    var d = s && s.drive;
    if (!s) {
      var why = !err ? 'The server is not reachable.'
        : err.code === 'signin_required' ? 'Your sign-in has ended. Reload the page to sign in again.'
        : err.status === 401 ? 'Enter the API key at the top right to load files from Google Drive.'
        : err.message || 'The server is not reachable.';
      driveNote([h('p', { text: why })]);
      return;
    }
    if (!d || !d.ready) {
      var code = function (t) { return h('code', { text: t }); };
      if (d && d.mode && d.mode !== 'off') {
        // Credentials are set but something else is missing (usually the folders): the server says what.
        driveNote([h('p', { text: d.status || 'Google Drive is not ready.' }), h('p', null, 'Details: ', code('docs/google-drive.md'), '.')]);
        return;
      }
      driveNote([
        h('p', { text: 'Not set up yet. To load .sor files straight from Drive:' }),
        h('ol', null,
          h('li', null, 'Save a Desktop OAuth client JSON as ', code('secrets/gdrive-client.json'), ' (or a service account key as ', code('secrets/gdrive-sa.json'), ').'),
          h('li', null, 'In ', code('.env'), ' set ', code('GDRIVE_OAUTH_CLIENT_FILE'), ', ', code('GDRIVE_TOKEN_FILE'), ' and ', code('GDRIVE_FOLDER_IDS'), ' (the traces folder link).'),
          h('li', null, 'Sign in once: ', code('docker compose run --rm --service-ports drive-login'), ', then ', code('docker compose up -d'), '.')),
        h('p', null, 'Details: ', code('docs/google-drive.md'), '. Read-only, and only the folders you list.')
      ]);
      return;
    }
    $('drive-note').hidden = true;
    $('drive-ui').hidden = false;
    $('drive-hint').textContent = 'read-only, allowed folders only';
    drive.crumbs = [];
    driveOpen(null, 'Folders');
  }
  function driveOpen(folder, name) {
    if (folder === null) drive.crumbs = [];
    else {
      var at = drive.crumbs.findIndex(function (c) { return c.id === folder; });
      if (at >= 0) drive.crumbs = drive.crumbs.slice(0, at + 1);
      else drive.crumbs.push({ id: folder, name: name });
    }
    renderCrumbs();
    driveLoad('/v1/drive/files' + (folder ? '?folder=' + encodeURIComponent(folder) : ''));
  }
  function renderCrumbs(extra) {
    var nav = clear($('drive-crumbs'));
    nav.appendChild(h('button', { type: 'button', text: 'Folders', onclick: function () { driveOpen(null); } }));
    drive.crumbs.forEach(function (c) {
      nav.appendChild(document.createTextNode(' / '));
      nav.appendChild(h('button', { type: 'button', text: c.name, onclick: function () { driveOpen(c.id, c.name); } }));
    });
    if (extra) { nav.appendChild(document.createTextNode(' / ')); nav.appendChild(h('span', { text: extra })); }
  }
  function driveLoad(path) {
    var ul = clear($('drive-list'));
    ul.appendChild(h('li', null, waitLine('Loading the folder')));
    return api(path).then(function (r) {
      clear(ul);
      (r.items || []).forEach(function (x) {
        var folder = x.kind === 'folder';
        var sub = folder ? '' : [x.size !== null && x.size !== undefined ? fmt(x.size / 1024) + ' KB' : '', x.modified_time ? String(x.modified_time).slice(0, 16).replace('T', ' ') : ''].filter(Boolean).join(' | ');
        var b = h('button', { type: 'button', class: 'route' + (folder ? '' : ' sor') },
          h('span', { class: 'kind', text: folder ? 'folder' : '.sor' }),
          h('div', null, h('div', { class: 'rn', text: x.name }), sub ? h('div', { class: 'rs', text: sub }) : null));
        b.addEventListener('click', function () { if (folder) driveOpen(x.id, x.name); else driveImport(x.id, x.name); });
        ul.appendChild(h('li', null, b));
      });
      if (!(r.items || []).length) ul.appendChild(h('li', { class: 'muted', text: 'No folders or .sor files here.' }));
      if (r.other_files) ul.appendChild(h('li', { class: 'muted', text: r.other_files + ' other file' + (r.other_files === 1 ? '' : 's') + ' not shown.' }));
      if (r.next_page) {
        var more = h('button', { type: 'button', class: 'btn', text: 'More' });
        more.addEventListener('click', function () { driveLoad('/v1/drive/files?folder=' + encodeURIComponent(r.folder.id) + '&page=' + encodeURIComponent(r.next_page)); });
        ul.appendChild(h('li', null, more));
      }
    }).catch(function (err) {
      clear(ul);
      if (!needKey(err)) ul.appendChild(h('li', null, errBox(err.message, function () { driveLoad(path); })));
    });
  }
  function driveImport(file, name) {
    setDropBusy(true, 'Reading ' + (name || 'the file') + ' from Google Drive');
    return api('/v1/drive/import', { json: { file: file } }).then(traceLoaded).catch(function (err) {
      setDropBusy(false);
      if (!needKey(err)) showFileError(err.message, function () { driveImport(file, name); });
    });
  }
  $('drive-link').addEventListener('submit', function (e) {
    e.preventDefault();
    var v = $('dlink').value.trim();
    if (v) driveImport(v, 'the linked file');
  });
  $('drive-search').addEventListener('submit', function (e) {
    e.preventDefault();
    var q = $('dq').value.trim();
    if (!q) { driveOpen(null); return; }
    renderCrumbs('search "' + q + '"');
    driveLoad('/v1/drive/files?q=' + encodeURIComponent(q));
  });
  // An error in the File card. Retry runs the failed action again; the box goes first (the open trace's details return if it works or not).
  function showFileError(msg, retry) {
    var m = clear($('file-meta'));
    m.hidden = false;
    m.appendChild(errBox(msg, retry ? function () {
      if (state.trace) renderFile(); else { clear($('file-meta')); $('file-meta').hidden = true; }
      retry();
    } : null));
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
    document.addEventListener(t, function (e) { e.preventDefault(); drop.classList.add('over'); });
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
    var box = clear($('file-meta'));
    box.hidden = false;
    var dl = h('dl', { class: 'meta' });
    function row(k, v, cls) { dl.appendChild(h('dt', { text: k })); dl.appendChild(h('dd', { class: cls || null, text: v === '' || v === null || v === undefined ? '-' : String(v) })); }
    row('File', t.fileName);
    if (state.source) row('Source', state.source);
    row('Settings', m.wavelengthNm + ' nm, ' + fmt(m.pulseNs) + ' ns, IOR ' + m.ior + ', range ' + kmOrM(m.rangeM));
    row('Cable', m.cableId, 'untrusted');
    row('Fiber', m.fiberId, 'untrusted');
    row('A / B', (m.locationA || '-') + ' / ' + (m.locationB || '-'), 'untrusted');
    if (m.comment) row('Comment', m.comment, 'untrusted');
    row('End', t.endM !== null ? kmOrM(t.endM) : 'not found');
    row('Launch', t.launch && t.launch.detected ? kmOrM(t.launch.xM) : 'none detected');
    var unit = m.mainframe && m.supplier && m.mainframe.indexOf(m.supplier) === 0 ? m.mainframe : [m.supplier, m.mainframe].filter(Boolean).join(' ');
    row('Unit', unit || '-');
    box.appendChild(dl);
    if (t.warnings && t.warnings.length) box.appendChild(warnList(t.warnings.slice(0, 4)));
    renderLegend();
    $('screen').setAttribute('aria-label', 'OTDR trace at ' + m.wavelengthNm + ' nm, ' + (t.events || []).length + ' events, end at ' + (t.endM !== null ? fmt(t.endM, 1) + ' m' : 'unknown') + '. The event table below lists the same events. Click or press A and B to place cursors.');
    renderDownloads();
  }

  // ───────────────────────── this tab's traces ─────────────────────────
  function sessionEntry(id) { return state.session.filter(function (x) { return x.id === id; })[0] || null; }
  function addSession(r, source) {
    var t = r.trace, m = t.meta, old = sessionEntry(r.id);
    var ent = { id: r.id, fileName: t.fileName, nm: m.wavelengthNm, n: m.n, cableId: m.cableId, fiberId: m.fiberId, locationA: m.locationA, locationB: m.locationB, source: source || (old && old.source) || null };
    if (old) state.session[state.session.indexOf(old)] = ent;
    else state.session.push(ent);
    renderSession();
    renderCompareForm();
  }
  function dropSession(id) {
    state.session = state.session.filter(function (x) { return x.id !== id; });
    renderSession();
    renderCompareForm();
  }
  function sameFiber(x, y) { return !!x && !!y && norm(x.cableId) !== '' && norm(x.cableId) === norm(y.cableId) && norm(x.fiberId) === norm(y.fiberId); }
  function otherWavelengths() {
    var me = sessionEntry(state.traceId), out = [];
    state.session.forEach(function (x) {
      if (x.id !== state.traceId && sameFiber(x, me) && x.nm !== me.nm && out.indexOf(x.nm) < 0 && x.nm >= 100 && x.nm <= 9999) out.push(x.nm);
    });
    return out.slice(0, 6);
  }
  function renderSession() {
    var box = $('session'), ul = clear($('session-list'));
    box.hidden = !state.session.length;
    $('session-hint').textContent = plural(state.session.length, 'trace') + ', kept until they expire';
    state.session.forEach(function (x) {
      var cur = x.id === state.traceId;
      var sw = h('span', { class: 'swatch', 'aria-hidden': 'true' });
      sw.style.background = inkOf(x.nm);
      var b = h('button', { type: 'button', class: 'route sess', 'aria-current': cur ? 'true' : null },
        sw,
        h('div', null,
          h('div', { class: 'rn', text: x.fileName }),
          h('div', { class: 'rs', text: [x.nm + ' nm', [x.cableId, x.fiberId].filter(Boolean).join(' / '), x.id].filter(Boolean).join(' | ') })),
        cur ? h('span', { class: 'score', text: 'open' }) : null);
      b.addEventListener('click', function () { if (x.id !== state.traceId) openTrace(x.id); });
      ul.appendChild(h('li', null, b));
    });
  }

  // ───────────────────────── downloads for the open trace ─────────────────────────
  function renderDownloads() {
    var t = state.trace;
    $('downloads').hidden = !t;
    if (!t) return;
    var edited = (t.labels && t.labels.length) || (t.events || []).some(function (e) { return e.source === 'manual'; });
    $('dl-sor').hidden = !edited;
  }
  // The report is graded with the settings in the pass / fail panel.
  function reportQuery() {
    var q = [], b = {};
    try { b = gradeBody(); } catch (e) { b = { profile: $('gr-profile').value || undefined, connector_kind: $('gr-conn').value }; }
    if (b.profile) q.push('profile=' + encodeURIComponent(b.profile));
    if (b.connector_kind) q.push('connector_kind=' + encodeURIComponent(b.connector_kind));
    if (b.launch_end !== undefined) q.push('launch_end=' + encodeURIComponent(String(b.launch_end)));
    if (b.receive_start !== undefined) q.push('receive_start=' + encodeURIComponent(String(b.receive_start)));
    if (state.routeId) q.push('route_id=' + encodeURIComponent(state.routeId), 'fault=1');
    return q.length ? '?' + q.join('&') : '';
  }
  function fiberDownload(suffix, btn) {
    if (!state.traceId) return;
    var msg = clear($('dl-msg'));
    btn.disabled = true;
    btn.classList.add('busy');
    download('/v1/traces/' + state.traceId + '/' + suffix + (suffix === 'labeled.sor' ? '' : reportQuery()), {}, suffix)
      .then(function (name) { msg.appendChild(h('span', { class: 'muted', text: 'Saved ' + name })); })
      .catch(function (err) { if (!needKey(err)) msg.appendChild(errBox(err.message, function () { fiberDownload(suffix, btn); })); })
      .then(function () { btn.disabled = false; btn.classList.remove('busy'); });
  }
  $('dl-pdf').addEventListener('click', function () { fiberDownload('report.pdf', this); });
  $('dl-csv').addEventListener('click', function () { fiberDownload('events.csv', this); });
  $('dl-sor').addEventListener('click', function () { fiberDownload('labeled.sor', this); });

  // ───────────────────────── events table ─────────────────────────
  function labelOf(id) {
    var l = (state.trace && state.trace.labels) || [];
    for (var i = 0; i < l.length; i++) if (l[i].eventId === id) return l[i];
    return null;
  }
  function gradeNow() { return state.grade && state.grade.trace_id === state.traceId ? state.grade : null; }
  function gradeMarks() {
    var out = {}, g = gradeNow();
    if (!g) return out;
    (g.grade.events || []).forEach(function (eg) {
      var graded = eg.checks.filter(function (c) { return c.pass !== null; });
      var failed = graded.filter(function (c) { return c.pass === false; });
      out[eg.eventId] = { pass: graded.length ? !failed.length : null, why: (failed.length ? failed : eg.checks).map(function (c) { return c.why; }).join(' '), as: eg.gradedAs };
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
    var fid = state.fault && state.fault.event ? state.fault.event.id : null;
    var labels = (state.trace && state.trace.labels) || [];
    var marks = gradeMarks();
    $('ev-reset').disabled = !labels.length;
    if (!evs.length) {
      var emptyCell = h('td', { class: 'l muted', colspan: '9', role: 'cell' });
      if (state.trace) emptyCell.textContent = 'No events were found on this trace.';
      else emptyCell.textContent = 'No trace loaded. Load a .sor file and its events are listed here.';
      tb.appendChild(h('tr', { role: 'row' }, emptyCell));
      return;
    }
    $('ev-hint').textContent = evs.length + ' events' + (labels.length ? ', ' + labels.length + ' labeled by hand' : '') + '. Select a row to locate it';
    evs.forEach(function (e) {
      var lab = labelOf(e.id), mk = marks[e.id], man = e.source === 'manual';
      var engType = lab ? lab.engineType : e.type;
      var said = e.id + ', ' + (e.role ? ROLE_WORD[e.role] + ' (labeled by hand, engine: ' + engType + ')' : engType) + ' at ' + fmt(e.xM, 1) + ' meters' + (e.id === fid ? ', suggested fault' : '') + (mk && mk.pass !== null ? ', grade ' + (mk.pass ? 'pass' : 'fail') : '');
      var tr = h('tr', { tabindex: '0', 'data-id': e.id, 'data-ev': e.id, 'data-k': 'row', class: [e.id === fid ? 'is-fault' : '', e.id === state.selEvent ? 'is-sel' : '', e.role === 'ghost' ? 'is-ghost' : '', e.id === state.flashEvent ? 'is-new' : ''].join(' ').trim() || null, 'aria-label': said });
      var cellRole = h('td', { class: 'l c-role' });
      if (e.type === 'front' && !lab) cellRole.appendChild(h('span', { class: 'muted', text: 'front panel' }));
      else {
        var sel = h('select', { class: 'field role', 'data-ev': e.id, 'data-k': 'role', 'aria-label': 'What event ' + e.id + ' at ' + fmt(e.xM, 1) + ' m is' });
        sel.appendChild(h('option', { value: '', text: 'engine: ' + engType }));
        ROLES.forEach(function (r) { sel.appendChild(h('option', { value: r[0], text: r[1] })); });
        sel.value = e.role || '';
        sel.addEventListener('change', function () { queueLabel(e.id, sel.value || null); });
        sel.addEventListener('blur', function () { flushLabel(e.id, sel); });
        sel.addEventListener('keydown', function (k) { if (k.key === 'Enter') { k.preventDefault(); flushLabel(e.id, sel); } });
        cellRole.appendChild(h('div', { class: 'rolebox' }, sel, e.role ? h('span', { class: 'tag hand', text: 'by hand', title: 'Labeled by hand. The engine read it as ' + engType + '.' }) : null));
      }
      var cellGrade = h('td', { class: 'l c-grade' });
      if (mk) cellGrade.appendChild(h('span', { class: 'pf ' + (mk.pass === null ? 'ng' : mk.pass ? 'pass' : 'fail'), text: mk.pass === null ? 'n/g' : mk.pass ? 'PASS' : 'FAIL', title: (mk.pass === null ? 'Not graded. ' : '') + mk.why }));
      var cellAct = h('td', { class: 'l c-act' });
      if (man) {
        cellAct.appendChild(h('button', { type: 'button', class: 'btn small', 'data-ev': e.id, 'data-k': 'rm', 'aria-label': 'Remove hand-added event ' + e.id, text: 'Remove', onclick: function () { removeEvent(e.id); } }));
      }
      add(tr, [
        h('td', { class: 'l c-id' }, e.id, e.id === fid ? h('span', { class: 'tag', text: 'FAULT' }) : null),
        h('td', { class: 'l c-src' }, h('span', { class: 'src ' + e.source, text: e.source === 'sor' ? 'OTDR' : man ? 'added' : 'engine' })),
        cellRole,
        h('td', { class: 'c-x', 'data-label': 'at ', text: fmt(e.xM, 1) }),
        h('td', { class: 'c-loss' + (e.lossDb === null ? ' nil' : ''), 'data-label': 'loss ', text: e.lossDb === null ? '-' : fmt(e.lossDb, 2) }),
        h('td', { class: 'c-refl', 'data-label': 'refl ', text: e.reflDb === null ? (e.saturated ? 'sat' : '-') : fmt(e.reflDb, 1) }),
        cellGrade,
        h('td', { class: 'l flag c-flags', text: (e.flags || []).filter(function (f) { return f !== 'user-label'; }).join(', ') }),
        cellAct
      ]);
      Array.prototype.forEach.call(tr.children, function (td) { td.setAttribute('role', 'cell'); });
      tr.setAttribute('role', 'row');
      // The list and the button do their own thing; only the row itself locates.
      tr.addEventListener('click', function (ev) { if (ev.target.closest && ev.target.closest('select, button, input, a')) return; pickEvent(e); });
      tr.addEventListener('keydown', function (k) { if (k.target !== tr) return; if (k.key === 'Enter' || k.key === ' ') { k.preventDefault(); pickEvent(e); } });
      tb.appendChild(tr);
    });
    if (fk && fk.id) {
      var el = tb.querySelector('[data-ev="' + fk.id + '"][data-k="' + fk.k + '"]') || tb.querySelector('tr[data-ev="' + fk.id + '"]');
      if (el) el.focus();
    }
  }
  function pickEvent(e) {
    state.selEvent = e.id;
    renderEvents();
    focusOn(e.xM);
    if (!state.routeId) { renderLocatedError('Choose a route first, then select the event again.'); return; }
    locateEvent(e.id);
  }
  function evNote(msg) { var m = clear($('ev-msg')); m.appendChild(h('p', { class: 'ev-note', role: 'status', text: msg })); }
  function evError(msg, retry) { var m = clear($('ev-msg')); m.appendChild(errBox(msg, retry ? function () { clear($('ev-msg')); retry(); } : null)); }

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
      evNote(role ? evId + ' is now ' + ROLE_WORD[role] + ' (by hand). The grade and the fault pick use it.' : evId + ': label cleared; the engine reading applies again.');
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
      evNote('Removed ' + evId + '.');
    }).catch(function (err) { if (!needKey(err)) evError(err.message, function () { removeEvent(evId); }); });
  }
  // The new trace from a label or event change: redraw, and redo what depends on it.
  function applyTrace(r) {
    if (!r || r.id !== state.traceId) return;
    state.trace = r.trace;
    state.fault = r.fault;
    addSession(r, state.source);
    renderFile();
    renderEvents();
    renderGradeForm();
    draw();
  }
  function afterEdit(r) {
    applyTrace(r);
    measCache = {};
    if (state.cur.a !== null) scheduleMeasure(0);
    locateFault(state.routeId || undefined);
    if (gradeNow()) runGrade();
    loadQuality();
  }

  // ───────────────────────── locate ─────────────────────────
  function locateFault(routeId) {
    var id = state.traceId;
    var body = { trace_id: id };
    if (routeId) body.route_id = routeId;
    setLocBusy(true);
    return api('/v1/locate-fault', { json: body }).then(function (r) {
      if (id !== state.traceId) return;
      state.routeId = r.route_id;
      if (r.fault && r.fault.event) state.fault = r.fault; // the pick refined against the as-built
      state.selEvent = r.fault && r.fault.event ? r.fault.event.id : null;
      if (r.route_choice && r.route_choice.candidates && r.route_choice.candidates.length) state.candidates = r.route_choice.candidates;
      else if (!state.candidates.length) state.candidates = [{ id: r.route_id, name: r.route_name, aEnd: '', bEnd: '', lengthFt: null, structures: null, cableName: '' }];
      renderRoutes();
      renderEvents();
      renderLocated(r, 'fault');
      draw();
    }).catch(function (err) {
      if (id !== state.traceId) return;
      setLocBusy(false);
      if (needKey(err)) return;
      renderLocatedError(err.message, function () { locateFault(routeId); });
      if (err.code === 'no_route_match' || err.code === 'no_route_hint') searchRoutes('');
    });
  }
  function locateEvent(eventId) {
    setLocBusy(true);
    return api('/v1/locate', { json: { trace_id: state.traceId, route_id: state.routeId, event_id: eventId } }).then(function (r) {
      renderLocated(r, 'event');
      draw();
    }).catch(function (err) { setLocBusy(false); if (!needKey(err)) renderLocatedError(err.message, function () { locateEvent(eventId); }); });
  }
  // While locating: the hint blinks, and a first answer gets skeleton bars where it will land.
  function setLocBusy(on) {
    $('loc-hint').textContent = on ? 'working' : '';
    $('loc-hint').classList.toggle('busy', !!on);
    var box = $('located');
    if (!on && box.querySelector('.wait-block')) clear(box).appendChild(h('p', { class: 'muted', text: 'No answer yet. Choose a route or select an event to locate it.' }));
    if (on && !box.querySelector('.big')) {
      clear(box).appendChild(h('div', { class: 'wait-block', role: 'status' }, waitLine('Locating the fault on the route'), h('div', { class: 'skel-lines', 'aria-hidden': 'true' }, h('span', { class: 'skel w60' }), h('span', { class: 'skel w100' }), h('span', { class: 'skel w80' }))));
    }
  }
  function renderLocatedError(msg, retry) {
    var box = clear($('located'));
    box.appendChild(errBox(msg, retry));
  }

  function renderLocated(r, kind) {
    setLocBusy(false);
    var res = r.result, w = res.where;
    var box = clear($('located'));
    var ev = r.fault ? r.fault.event : r.event;
    $('loc-hint').textContent = ev ? (kind === 'fault' ? 'fault ' : 'event ') + ev.id + ' at ' + fmt(ev.xM, 1) + ' m' : fmt(r.display_m, 1) + ' m';
    var head = h('div', null);
    if (r.confidence) head.appendChild(h('span', { class: 'badge ' + r.confidence, text: r.confidence + ' confidence' }));
    head.appendChild(document.createTextNode(' '));
    head.appendChild(h('span', { class: 'badge', text: 'deterministic' }));
    box.appendChild(head);
    var big = h('div', { class: 'big' }), off = h('div', { class: 'off' });
    if (w.kind === 'span') {
      add(big, [w.spanFrom, h('span', { class: 'to', text: 'to' }), w.spanTo]);
      off.textContent = fmt(w.offsetFt) + ' ft past ' + w.spanFrom;
    } else if (w.kind === 'structure') {
      big.textContent = w.structure || w.spanFrom;
      off.textContent = w.inStorageAt ? 'In the stored cable at ' + w.inStorageAt : 'At the structure';
    } else if (w.kind === 'inside-plant') {
      big.textContent = 'Inside plant';
      off.textContent = 'Before the cable leaves the building: FDP, jumpers, inside cable';
    } else {
      big.textContent = 'Past the end';
      off.textContent = 'Beyond the last structure on this route: check the route and launch';
    }
    box.appendChild(big);
    box.appendChild(off);
    var facts = h('div', { class: 'facts' });
    function fact(k, v, sub) { facts.appendChild(h('div', { class: 'fact' }, h('div', { class: 'k', text: k }), h('div', { class: 'v', text: v }), sub ? h('div', { class: 'k', text: sub }) : null)); }
    fact('Ground from A', fmt(res.groundFt) + ' ft');
    var um = res.uncertaintyFt.minus, up = res.uncertaintyFt.plus;
    fact('Uncertainty', (Math.round(um) === 0 && Math.round(up) === 0) ? 'at the structure' : '-' + fmt(um) + ' / +' + fmt(up) + ' ft');
    if (res.searchWindow) fact('Search', res.searchWindow.fromStructure + ' to ' + res.searchWindow.toStructure);
    if (res.nearestMark) fact('Jacket mark', res.nearestMark.expectedMarkAtFault !== null ? 'about ' + fmt(res.nearestMark.expectedMarkAtFault) : '-', 'mark ' + fmt(res.nearestMark.mark) + ' at ' + res.nearestMark.structureId);
    fact('Cable ft', fmt(res.cableFt));
    fact('Fiber m', fmt(res.fiberM, 1));
    box.appendChild(facts);
    if (res.calibration) box.appendChild(h('p', { class: 'muted', text: 'Calibration: ' + (res.calibration.used ? 'helix ' + fmt(res.calibration.helixFactorPct, 2) + '% from ' + res.calibration.matched.length + ' known point(s). ' : '') + (res.calibration.note || '') }));
    var warns = (r.warnings || res.warnings || []);
    if (warns.length) box.appendChild(warnList(warns));
    renderMath(res);
    if (r.alternatives && r.alternatives.length) {
      var ad = h('details', null, h('summary', { text: 'Alternatives (' + r.alternatives.length + ')' }));
      var al = h('ol', { class: 'math' });
      r.alternatives.forEach(function (a) {
        var where = a.result ? (a.result.where.kind === 'span' ? a.result.where.spanFrom + ' to ' + a.result.where.spanTo + ', ' + fmt(a.result.where.offsetFt) + ' ft' : (a.result.where.structure || a.result.where.spanFrom)) : (a.error || '-');
        al.appendChild(h('li', null, a.event.id + ' at ' + fmt(a.event.xM, 1) + ' m: ' + where, h('span', { class: 'n', text: ' (' + a.why + ')' })));
      });
      ad.appendChild(al);
      box.appendChild(ad);
    }
  }

  function renderMath(res) {
    var box = clear($('math'));
    var steps = res.corrections || [];
    $('math-hint').textContent = steps.length ? steps.length + ' steps' : '';
    if (!steps.length) { box.appendChild(h('p', { class: 'muted', text: 'No steps.' })); return; }
    var ol = h('ol', { class: 'math' });
    steps.forEach(function (c) {
      ol.appendChild(h('li', null, h('strong', { text: c.step }), ': ' + fmt(c.value, Math.abs(c.value) >= 100 ? 1 : 3) + ' ' + c.unit, c.note ? h('span', { class: 'n', text: ' (' + c.note + ')' }) : null));
    });
    box.appendChild(ol);
    var u = res.uncertaintyFt;
    if (u && u.sources && u.sources.length) {
      box.appendChild(h('p', { class: 'muted', text: 'Uncertainty -' + fmt(u.minus) + ' / +' + fmt(u.plus) + ' ft from: ' + u.sources.map(function (x) { return x.name + ' ' + fmt(x.ft) + ' ft'; }).join(', ') + '.' }));
    }
  }

  // ───────────────────────── routes ─────────────────────────
  function renderRoutes() {
    var ul = clear($('routes'));
    if (!state.candidates.length) { ul.appendChild(h('li', { class: 'muted', text: 'No routes. Search below.' })); return; }
    $('rt-hint').textContent = state.candidates.length + ' candidate' + (state.candidates.length === 1 ? '' : 's');
    state.candidates.forEach(function (c) {
      var b = h('button', { type: 'button', class: 'route', 'aria-pressed': c.id === state.routeId ? 'true' : 'false' },
        h('div', null,
          h('div', { class: 'rn', text: c.name || c.id }),
          h('div', { class: 'rs', text: [c.id, c.aEnd && c.bEnd ? c.aEnd + ' to ' + c.bEnd : '', c.lengthFt ? fmt(c.lengthFt) + ' ft' : ''].filter(Boolean).join(' | ') }),
          c.matchWhy ? h('div', { class: 'rs', text: c.matchWhy }) : null),
        typeof c.matchScore === 'number' ? h('span', { class: 'score', text: fmt(c.matchScore, 2) }) : null);
      b.addEventListener('click', function () { if (state.traceId) locateFault(c.id); });
      ul.appendChild(h('li', null, b));
    });
  }
  function searchRoutes(q) {
    return api('/v1/routes' + (q ? '?q=' + encodeURIComponent(q) : '')).then(function (r) {
      state.candidates = (r.routes || []).slice(0, 12);
      renderRoutes();
    }).catch(function (err) { needKey(err); });
  }
  $('route-search').addEventListener('submit', function (e) { e.preventDefault(); searchRoutes($('rq').value.trim()); });

  // ───────────────────────── ask ─────────────────────────
  $('ask').addEventListener('click', runAsk);
  function runAsk() {
    if (!state.traceId || state.busy) return;
    state.busy = true;
    var btn = $('ask');
    btn.disabled = true;
    btn.classList.add('busy');
    var out = clear($('ai-out'));
    out.appendChild(waitLine('Asking. This can take a few seconds'));
    var body = { trace_id: state.traceId, note: $('note').value };
    if (state.routeId) body.route_id = state.routeId;
    api('/v1/ask', { json: body }).then(renderAsk).catch(function (err) {
      if (!needKey(err)) { clear(out).appendChild(errBox(err.message, runAsk)); }
    }).then(function () { state.busy = false; btn.disabled = false; btn.classList.remove('busy'); });
  }
  function renderAsk(r) {
    var out = clear($('ai-out'));
    var box = h('div', { class: 'ai-answer' });
    if (r.location) {
      var l = r.location;
      box.appendChild(h('p', null, h('span', { class: 'badge ' + l.confidence, text: l.confidence }), ' ',
        h('strong', { text: l.structure && l.span_from === l.span_to ? 'At ' + l.structure : l.span_from + ' to ' + l.span_to + ', ' + fmt(l.offset_ft) + ' ft from ' + l.span_from }),
        l.ground_ft !== null ? h('span', { class: 'muted', text: ' (' + fmt(l.ground_ft) + ' ft from A)' }) : null));
    }
    box.appendChild(h('p', { text: r.answer }));
    if (r.disagreement && r.alternative) {
      var a = r.alternative;
      box.appendChild(h('div', { class: 'errbox', role: 'note', text: 'The AI picked ' + (a.structure && a.span_from === a.span_to ? a.structure : a.span_from + ' to ' + a.span_to + ', ' + fmt(a.offset_ft) + ' ft') + ' on ' + a.route_id + '. That disagrees with the locator, so the locator answer is shown first. Confirm before dispatching.' }));
    }
    if (r.modelNoteWithheld) {
      box.appendChild(h('p', { class: 'ai-meta', text: "The AI's own note was withheld: its pick disagreed with the locator or it reported a location no tool produced." }));
    } else if (r.modelNote) {
      box.appendChild(h('details', null, h('summary', { text: "AI's own note (not checked)" }), h('p', { class: 'muted', text: r.modelNote })));
    }
    var meta = r.deterministic ? 'Deterministic answer (AI is off on this server).' :
      'Model ' + r.model + ' via ' + r.api + ', ' + r.steps + ' step' + (r.steps === 1 ? '' : 's') + (r.usage ? ', ' + fmt(r.usage.total_tokens) + ' tokens' : '') + ', ' + fmt(r.latencyMs / 1000, 1) + ' s.';
    box.appendChild(h('div', { class: 'ai-meta', text: meta }));
    var warns = (r.warnings || []).filter(function (w) { return r.answer.indexOf(w.slice(0, 60)) < 0; });
    if (warns.length) box.appendChild(warnList(warns));
    if (r.toolTrace && r.toolTrace.length) {
      var det = h('details', null, h('summary', { text: 'Tool calls (' + r.toolTrace.length + ')' }));
      var ol = h('ol', { class: 'trace-list' });
      r.toolTrace.forEach(function (t) {
        ol.appendChild(h('li', { class: t.ok ? null : 'bad' }, t.tool + (t.ok ? '' : ' (error)') + ': ' + (t.ok ? t.summary : (t.error || ''))));
      });
      det.appendChild(ol);
      box.appendChild(det);
    }
    out.appendChild(box);
  }

  // ───────────────────────── shot quality ─────────────────────────
  var SEV_ORDER = { fail: 0, warn: 1, info: 2 };
  function loadQuality() {
    var id = state.traceId;
    if (!id) return Promise.resolve();
    var q = [], other = otherWavelengths();
    if (other.length) q.push('other_wavelengths_nm=' + other.join(','));
    if (state.routeId) q.push('route_id=' + encodeURIComponent(state.routeId));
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
        h('span', { class: 'sev', text: x.severity === 'fail' ? 'FAIL' : x.severity === 'warn' ? 'WARN' : 'INFO' }),
        h('div', null, h('p', { class: 'q-msg', text: x.message }), x.suggestion ? h('p', { class: 'q-fix', text: 'Fix: ' + x.suggestion }) : null)));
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
      renderGradeForm();
    }).catch(function (err) { needKey(err); });
  }
  function fillEndSelect(id, autoText) {
    var sel = $(id), keep = sel.value;
    clear(sel);
    sel.appendChild(h('option', { value: 'auto', text: autoText }));
    ((state.trace && state.trace.events) || []).forEach(function (e) {
      if (e.type === 'front') return;
      sel.appendChild(h('option', { value: e.id, text: e.id + ' at ' + fmt(e.xM, 1) + ' m' + (e.role ? ' (' + ROLE_WORD[e.role] + ')' : '') }));
    });
    sel.appendChild(h('option', { value: 'm', text: 'At a distance (m)' }));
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
      if (!isFinite(n) || n < 0) throw new Error('Enter the ' + what + ' distance in meters, or choose Automatic.');
      return n;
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
    if (state.routeId) b.route_id = state.routeId;
    return b;
  }
  $('grade-form').addEventListener('submit', function (e) { e.preventDefault(); runGrade(); });
  function runGrade() {
    var id = state.traceId;
    if (!id) return;
    var body;
    try { body = gradeBody(); } catch (err) { state.gradeErr = err.message; renderGrade(); return; }
    state.grading = true;
    var btn = $('gr-go');
    btn.disabled = true;
    btn.classList.add('busy');
    $('gr-hint').textContent = 'grading';
    $('gr-hint').className = 'hint busy';
    api('/v1/traces/' + id + '/grade', { json: body }).then(function (r) {
      if (id !== state.traceId) return;
      state.grade = r;
      state.gradeErr = null;
      state.quality = mergeQuality();
    }).catch(function (err) {
      if (id !== state.traceId) return;
      if (needKey(err)) return;
      state.grade = null;
      state.gradeErr = err.message;
    }).then(function () {
      state.grading = false;
      btn.classList.remove('busy');
      btn.disabled = !state.traceId;
      if (id !== state.traceId) return;
      renderGrade();
      renderEvents();
      renderQuality();
      renderLegend();
      draw();
    });
  }
  function cap(s) { s = String(s || ''); return s.charAt(0).toUpperCase() + s.slice(1); }
  function checkLine(c) {
    var where = c.eventId ? c.eventId + ' at ' + mText(c.xM) : c.xM !== undefined && c.xM !== null ? 'at ' + mText(c.xM) : 'span';
    var val = c.value === null ? 'n/a' : fmt(c.value, c.unit === 'm' ? 1 : 2) + ' ' + c.unit;
    var lim = c.limit === null ? '' : ' (limit ' + fmt(c.limit, c.unit === 'm' ? 1 : 2) + ' ' + c.unit + ')';
    return { where: where, val: val, lim: lim };
  }
  function renderGrade() {
    var out = clear($('grade-out'));
    var g = gradeNow();
    $('gr-hint').textContent = g ? (g.grade.pass ? 'PASS' : 'FAIL') : state.gradeErr ? 'error' : 'not graded yet';
    $('gr-hint').className = 'hint' + (g ? (g.grade.pass ? ' pass' : ' fail') : '');
    if (state.gradeErr) { out.appendChild(errBox(state.gradeErr, runGrade)); return; }
    if (!g) {
      out.appendChild(h('p', { class: 'muted', text: state.traceId ? 'Pick the limits and press Grade: every event, section and the span loss against the profile, with the reason for each fail.' : 'Load a trace to grade it.' }));
      return;
    }
    var gr = g.grade, checks = gr.checks || [];
    var graded = checks.filter(function (c) { return c.pass !== null; });
    var failed = graded.filter(function (c) { return c.pass === false; });
    out.appendChild(h('div', { class: 'verdict ' + (gr.pass ? 'pass' : 'fail'), role: 'status' },
      h('span', { class: 'word', text: gr.pass ? 'PASS' : 'FAIL' }),
      h('span', { class: 'vs' },
        h('strong', { text: gr.pass ? 'All ' + graded.length + ' graded checks pass' : failed.length + ' of ' + graded.length + ' checks fail' }),
        h('span', { text: gr.profile.name + ' at ' + gr.wavelengthNm + ' nm, ' + gr.connectorKind.toUpperCase() + ' connectors' }))));
    if (!gr.pass) {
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
      row('Start', mText(sp.start.xM) + (sp.start.eventId ? ' (' + sp.start.eventId + ')' : '') + (sp.start.cable ? ', launch cable end' : ', no launch cable'));
      row('End', mText(sp.end.xM) + (sp.end.eventId ? ' (' + sp.end.eventId + ')' : '') + (sp.end.cable ? ', receive cable start' : ', far end'));
      row('Length', mText(sp.lengthM) + (sp.fiberLengthM ? ' display, ' + mText(sp.fiberLengthM) + ' fiber' : ' display'));
      row('Loss', (loss.levelDb !== null && loss.levelDb !== undefined ? fmt(loss.levelDb, 3) + ' dB level method' : '-') + (loss.sumDb !== null && loss.sumDb !== undefined ? ', ' + fmt(loss.sumDb, 3) + ' dB sum' : ''));
      out.appendChild(dl);
      var sn = [sp.start.note, sp.end.note].filter(Boolean);
      if (sn.length) out.appendChild(h('details', null, h('summary', { text: 'How the span was set' }), warnList(sn)));
    }
    // budget
    if (gr.budget) {
      var bc = checks.filter(function (c) { return c.name === 'span loss vs budget'; })[0];
      out.appendChild(h('h3', { class: 'sub-h', text: 'Loss budget' }));
      var tb = h('tbody');
      gr.budget.steps.forEach(function (s) {
        tb.appendChild(h('tr', { class: s.step === 'Loss budget' ? 'total' : null }, h('td', { class: 'l', text: s.step }), h('td', { text: fmt(s.value, 2) + ' dB' }), h('td', { class: 'l muted', text: s.note })));
      });
      tb.appendChild(h('tr', { class: 'total' }, h('td', { class: 'l', text: 'Span loss' }), h('td', { text: fmt(gr.budget.lossDb, 2) + ' dB' }),
        h('td', { class: 'l' }, bc && bc.pass !== null ? h('span', { class: 'pf ' + (bc.pass ? 'pass' : 'fail'), text: bc.pass ? 'WITHIN' : 'OVER' }) : h('span', { class: 'muted', text: 'not graded' }))));
      out.appendChild(h('div', { class: 'tablewrap' }, h('table', { class: 'budget' }, h('caption', { class: 'sr-only', text: 'Loss budget' }), tb)));
    }
    if (gr.pass && gr.reasons && gr.reasons[0]) out.appendChild(h('p', { class: 'muted', text: gr.reasons[0] }));
    if (gr.notes && gr.notes.length) out.appendChild(h('details', null, h('summary', { text: 'Not graded (' + gr.notes.length + ')' }), warnList(gr.notes)));
    // every check
    var det = h('details', null, h('summary', { text: 'All checks (' + checks.length + ')' }));
    var tbody = h('tbody');
    checks.forEach(function (c) {
      var l = checkLine(c);
      tbody.appendChild(h('tr', { title: c.why }, h('td', { class: 'l', text: cap(c.name) }), h('td', { class: 'l', text: l.where }), h('td', { text: l.val }), h('td', { text: c.limit === null ? '-' : fmt(c.limit, c.unit === 'm' ? 1 : 2) }),
        h('td', { class: 'l' }, h('span', { class: 'pf ' + (c.pass === null ? 'ng' : c.pass ? 'pass' : 'fail'), text: c.pass === null ? 'n/g' : c.pass ? 'PASS' : 'FAIL' }))));
    });
    det.appendChild(h('div', { class: 'tablewrap' }, h('table', { class: 'checks' },
      h('thead', null, h('tr', null, h('th', { class: 'l', scope: 'col', text: 'Check' }), h('th', { class: 'l', scope: 'col', text: 'Where' }), h('th', { scope: 'col', text: 'Value' }), h('th', { scope: 'col', text: 'Limit' }), h('th', { class: 'l', scope: 'col', text: 'Result' }))), tbody)));
    out.appendChild(det);
  }

  // ───────────────────────── cursors ─────────────────────────
  var measTimer = null, measSeq = 0, measCache = {};
  var TOOLS = [['two_point', '2-point loss A to B'], ['section', 'Section A to B (LSA)'], ['splice', 'Splice loss at A (5-point)'], ['reflectance', 'Reflectance at A'], ['orl', 'ORL A to B']];
  function curMax() { var s = state.samples; return s ? Math.max(0, s.n * s.spacing_m - s.spacing_m) : 0; }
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
  function syncCursorInputs() {
    ['a', 'b'].forEach(function (w) {
      var inp = $('cur-' + w);
      if (document.activeElement !== inp) inp.value = state.cur[w] === null ? '' : String(state.cur[w]);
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
      $('cur-' + w).max = has ? String(round1(curMax())) : '';
    });
    syncCursorInputs();
    $('cur-clear').disabled = c.a === null && c.b === null;
    $('cur-add').disabled = c.a === null;
    $('cursors').classList.toggle('idle', c.a === null);
    $('cur-status').textContent = !has ? 'Load a trace to use the cursors.'
      : c.a === null ? 'Click or tap the trace to place cursor A, then B. Drag a cursor to move it.'
      : c.b === null ? 'Cursor A at ' + mText(c.a) + '. Tap the trace again to place cursor B.'
      : 'A at ' + mText(c.a) + ', B at ' + mText(c.b) + ', ' + mText(Math.abs(c.b - c.a)) + ' apart. The next tap moves cursor ' + c.active.toUpperCase() + '.';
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
      var key = id + ' ' + JSON.stringify(j[1]);
      if (measCache[key]) { state.meas[j[0]] = measCache[key]; return; }
      state.meas[j[0]] = { pending: true };
      todo.push({ name: j[0], key: key, body: j[1] });
    });
    if (todo.length) {
      api('/v1/traces/' + id + '/measure', { json: { tools: todo.map(function (x) { return x.body; }) } }).then(function (r) {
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
      box.appendChild(h('div', { class: 'cv' + (cls ? ' ' + cls : '') }, h('dt', { text: k }), h('dd', null, h('span', { class: 'v', text: v }), sub ? h('span', { class: 's', text: sub }) : null)));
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
    val('splice', 'lossDb', 3, ' dB', false, function (r) { return '5-point LSA, +/- ' + fmt(r.lossSeDb, 3) + ' dB'; });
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
      det.appendChild(h('h4', { text: t[1] }));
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
        h('p', null, h('strong', { text: 'Added ' + e.id + ' at ' + mText(e.xM) }), ': ' + (e.lossDb === null ? 'no loss measured' : fmt(e.lossDb, 3) + ' dB') + ', ' + (e.reflDb === null ? 'non-reflective' : 'reflectance ' + fmt(e.reflDb, 1) + ' dB') + '. Say what it is in the event table.'));
      if (ad.warnings && ad.warnings.length) box2.appendChild(warnList(ad.warnings));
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
      renderMeasure();
      evNote('Added ' + (r.event ? r.event.id : 'an event') + ' at ' + mText(r.event ? r.event.xM : x) + '. Choose what it is in its row.');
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
      setCursor(w, n);
      if (state.view && (n < state.view.x0 || n > state.view.x1)) focusOn(n);
    });
  });
  $('cur-clear').addEventListener('click', clearCursors);
  $('cur-add').addEventListener('click', addEventAtA);

  // ───────────────────────── compare ─────────────────────────
  function cmpKind() { var r = document.querySelector('input[name="cmp-kind"]:checked'); return r ? r.value : 'wavelengths'; }
  function setKind(k) { var r = document.querySelector('input[name="cmp-kind"][value="' + k + '"]'); if (r) r.checked = true; syncLocate(); }
  function syncLocate() { var wl = cmpKind() === 'wavelengths'; $('cmp-locate').disabled = wl; $('cmp-locate').parentNode.classList.toggle('off', wl); }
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
    var others = state.session.filter(function (x) { return x.id !== state.traceId; });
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
    syncLocate();
  }
  $('cmp-with').addEventListener('change', suggestKind);
  Array.prototype.forEach.call(document.querySelectorAll('input[name="cmp-kind"]'), function (r) { r.addEventListener('change', syncLocate); });
  $('cmp-form').addEventListener('submit', function (e) { e.preventDefault(); runCompare(); });
  function runCompare() {
    var id = state.traceId, other = $('cmp-with').value;
    if (!id || !other) return;
    var kind = cmpKind(), locate = $('cmp-locate').checked && kind !== 'wavelengths';
    // bidirectional: a = from the A end (this trace); baseline: a = the baseline, b = today (this trace)
    var body = kind === 'baseline' ? { kind: kind, a: other, b: id } : { kind: kind, a: id, b: other };
    if (locate) { body.locate = true; if (state.routeId) body.route_id = state.routeId; }
    var btn = $('cmp-go');
    btn.disabled = true;
    btn.classList.add('busy');
    state.compareErr = null;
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
    var thead = h('thead', { role: 'rowgroup' }, h('tr', { role: 'row' }, cols.map(function (c) { return h('th', { class: c[1] ? 'l' : null, scope: 'col', role: 'columnheader', text: c[0] }); })));
    return h('div', { class: 'tablewrap' }, h('table', { class: cls, role: 'table' }, thead, h('tbody', { role: 'rowgroup' }, rows)));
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
    if (state.compareErr) { out.appendChild(errBox(state.compareErr, runCompare)); return; }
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
      likely.forEach(function (l) { ol.appendChild(h('li', null, h('strong', { text: mText(l.xM) }), ' (' + mText(l.fiberM) + ' from the fiber start): ' + l.note)); });
      box.appendChild(ol);
      out.appendChild(box);
    } else out.appendChild(h('div', { class: 'callout ok', role: 'note', text: 'No bend: every event reads about the same at both wavelengths.' }));
    var rows = (res.events || []).map(function (e) {
      var hot = /bend/.test(e.verdict) && e.verdict !== 'no-bend';
      var tr = h('tr', { class: hot ? 'hot' : null, title: e.work || null },
        h('td', { text: fmt(e.xM, 1) }), h('td', { text: fmt(e.lossShortDb, 2) }), h('td', { text: fmt(e.lossLongDb, 2) }), h('td', { text: fmt(e.diffDb, 2) }),
        h('td', { class: 'l' }, hot ? h('span', { class: 'pf fail', text: 'BEND' }) : null, hot ? h('span', { class: 's', text: BEND_WORD[e.verdict] || e.verdict }) : (BEND_WORD[e.verdict] || e.verdict)));
      jumpRow(tr, e.xM, r.short);
      return tr;
    });
    out.appendChild(table('cmp', [['Distance m'], [wl.short + ' dB'], [wl.long + ' dB'], ['Diff dB'], ['Verdict', 1]], rows));
    var flagged = (res.sections || []).filter(function (s) { return s.flagged; });
    if (flagged.length) out.appendChild(warnList(flagged.map(function (s) { return 'Section ' + mText(s.fromM) + ' to ' + mText(s.toM) + ': ' + fmt(s.excessDbPerKm, 3) + ' dB/km more than expected at ' + wl.long + ' nm (' + s.work + ').'; })));
    if (res.end && res.end.note) out.appendChild(h('p', { class: 'muted', text: res.end.note }));
  }
  function renderBidir(out, r, res) {
    if (r.swap_note) out.appendChild(h('p', { class: 'muted', text: r.swap_note }));
    out.appendChild(h('h3', { class: 'sub-h', text: 'Both ends: ' + (res.valid ? 'average of the two directions (true loss)' : res.averaging === 'multimode-reference-only' ? 'multimode: averages are for reference only' : 'different wavelengths: not averaged') }));
    var L = res.length || {};
    if (L.fromAM !== null && L.fromAM !== undefined) out.appendChild(h('p', { class: 'muted', text: 'Fiber length ' + mText(L.fromAM) + ' from this end, ' + mText(L.fromBM) + ' from the other' + (L.agree === true ? ': they agree' : L.agree === false ? ': they do not agree' : '') + ' (' + fmt(L.differenceM, 1) + ' m apart, tolerance ' + fmt(L.toleranceM, 1) + ' m).' }));
    var rows = (res.events || []).map(function (e) {
      var tr = h('tr', { title: e.work || null },
        h('td', { class: 'l' }, h('strong', { text: fmt(e.fiberM, 1) + ' m' }), h('span', { class: 's', text: (PLACE_WORD[e.place] || e.place) + (e.note ? ': ' + e.note : '') })),
        h('td', { text: fmt(e.lossAbDb, 2) }), h('td', { text: fmt(e.lossBaDb, 2) }),
        h('td', null, h('strong', { text: fmt(e.lossDb, 2) })));
      jumpRow(tr, e.xM, r.a);
      return tr;
    });
    out.appendChild(table('cmp', [['From this end', 1], ['A to B dB'], ['B to A dB'], ['Average dB']], rows));
    var s = res.summary && res.summary.eventLossSumDb;
    if (s) out.appendChild(h('p', { class: 'muted', text: 'Event loss sum: ' + fmt(s.ab, 2) + ' dB from this end, ' + fmt(s.ba, 2) + ' dB from the other' + (s.average !== null ? ', average ' + fmt(s.average, 2) + ' dB.' : '.') }));
    if (res.mfdNotes && res.mfdNotes.length) out.appendChild(warnList(res.mfdNotes));
    var loc = r.locate;
    if (loc) {
      out.appendChild(h('h3', { class: 'sub-h', text: 'On the route, from both ends' }));
      [['This end', r.a, loc.from_a], ['The other end', r.b, loc.from_b]].forEach(function (x) {
        var v = x[2] || {};
        out.appendChild(h('div', { class: 'end-ans' }, h('div', { class: 'k', text: x[0] + ': ' + nameOf(x[1]) }),
          v.error ? h('p', { class: 'errtext', text: v.error }) : h('p', null, h('strong', { text: fmt(v.ground_ft) + ' ft along the route' }), v.event_id ? ' (' + v.event_id + '). ' : '. ', v.summary || '')));
      });
      if (typeof loc.agreement_ft === 'number') out.appendChild(h('div', { class: 'callout ' + (loc.agreement_ft <= 100 ? 'ok' : 'bad'), role: 'note' }, h('strong', { text: fmt(loc.agreement_ft) + ' ft apart' }), h('p', { text: loc.note || '' })));
    }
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
          h('td', { text: String(c.rank) }),
          h('td', { class: 'l' }, c.likelyFault ? h('span', { class: 'pf fail', text: 'LIKELY FAULT' }) : null, c.likelyFault ? ' ' : null, h('strong', { text: CHANGE_WORD[c.kind] || c.kind }), h('span', { class: 's', text: c.note })),
          h('td', { text: fmt(c.xM, 1) }), h('td', { text: c.deltaLossDb === null ? '-' : (c.deltaLossDb > 0 ? '+' : '') + fmt(c.deltaLossDb, 2) }));
        jumpRow(tr, c.xM, r.b);
        return tr;
      });
      out.appendChild(table('cmp', [['#'], ['Change', 1], ['Today m'], ['Loss change dB']], rows));
    }
    out.appendChild(h('p', { class: 'muted', text: [res.end && res.end.note, plural(res.unchanged || 0, 'event') + ' unchanged.'].filter(Boolean).join(' ') }));
    var loc = r.locate;
    if (loc) {
      out.appendChild(h('h3', { class: 'sub-h', text: 'On the route' }));
      out.appendChild(loc.error ? h('p', { class: 'errtext', text: loc.error }) : h('div', { class: 'end-ans' }, h('p', null, h('strong', { text: whereText(loc.where) }), ' (' + fmt(loc.ground_ft) + ' ft along the route). ' + (loc.summary || ''))));
    }
  }

  // ───────────────────────── whole cable ─────────────────────────
  function canLocate() {
    var a = state.status && state.status.auth;
    return !!(a && a.scopes && a.scopes.indexOf('locate') >= 0);
  }
  function runCable(ids, bad) {
    var body = { trace_ids: ids };
    if (canLocate()) body.locate = true;
    var p = $('gr-profile').value;
    if (p) body.profile = p;
    state.cable = { body: body, res: null, err: null, bad: bad || [], busy: true };
    renderCable();
    return withRetry(function () { return api('/v1/cable', { json: body }); }, 2).then(function (r) {
      state.cable.res = r;
      state.cable.busy = false;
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
    var at = 'about ' + fmt(k.fiberM, 0) + ' m from the fiber start';
    var n = 'Several fibers (' + k.fiberCount + ' of ' + total + ')';
    if (k.kind === 'cut') return n + ' end at ' + at + ': likely cable cut there';
    if (k.kind === 'damage') return n + ' lose light at ' + at + ': likely cable damage there';
    return n + ' end or lose light at ' + at + ': likely cable damage or a cut there';
  }
  function renderCable() {
    var card = $('cable-card'), out = clear($('cable-out')), c = state.cable;
    card.hidden = !c;
    document.body.classList.toggle('has-cable', !!c);
    if (!c) return;
    if (c.busy) { $('cable-hint').textContent = 'working'; out.appendChild(waitLine('Grading each fiber and looking for places where several fibers end')); return; }
    if (c.err) out.appendChild(errBox(c.err, c.body && c.body.trace_ids ? function () { runCable(c.body.trace_ids, c.bad); } : null));
    if (c.bad.length) out.appendChild(warnList(c.bad.map(function (b) { return 'Not read: ' + b; })));
    var r = c.res;
    if (!r) { $('cable-hint').textContent = ''; return; }
    var sm = r.summary, rows = sm.rows || [];
    $('cable-hint').textContent = plural(sm.fibers || rows.length, 'fiber') + (sm.cableIds && sm.cableIds.length ? ', cable ' + sm.cableIds.join(', ') : '') + (sm.wavelengthsNm && sm.wavelengthsNm.length ? ', ' + sm.wavelengthsNm.join(' / ') + ' nm' : '');
    var inCluster = {};
    (sm.clusters || []).forEach(function (k, i) {
      k.fibers.forEach(function (f) { inCluster[f.traceId] = k; });
      var loc = (r.locate || []).filter(function (l) { return Math.abs((l.fiber_m || 0) - k.fiberM) < 1; })[0] || (r.locate || [])[i];
      var box = h('div', { class: 'callout bad cluster', role: 'note' },
        h('strong', { class: 'ch', text: clusterHead(k, rows.length) }),
        h('p', { text: k.note }),
        h('p', { class: 'muted', text: 'Fibers: ' + k.fibers.map(function (f) { return f.fiberId; }).join(', ') }));
      if (loc) box.appendChild(loc.error ? h('p', { class: 'errtext', text: 'Not placed on the route: ' + loc.error }) : h('p', { class: 'where' }, h('strong', { text: 'On the route: ' + whereText(loc.where) }), ' (' + fmt(loc.ground_ft) + ' ft along the route). ' + (loc.summary || '')));
      var f0 = k.fibers[0];
      box.appendChild(h('button', { type: 'button', class: 'btn small', text: 'Open ' + f0.fiberId, onclick: function () { openTrace(f0.traceId).then(function () { if (f0.displayM) setTimeout(function () { focusOn(f0.displayM); }, 50); }); } }));
      out.appendChild(box);
    });
    if (!(sm.clusters || []).length) out.appendChild(h('div', { class: 'callout ok', role: 'note', text: 'No place where several fibers end or lose light together.' }));
    var fails = [];
    var trs = rows.map(function (row) {
      var g = r.grades ? r.grades[row.traceId] : null;
      var k = inCluster[row.traceId];
      var pf = !g ? h('span', { class: 'muted', text: '-' }) : g.error ? h('span', { class: 'pf ng', text: 'n/g', title: g.error }) : h('span', { class: 'pf ' + (g.pass ? 'pass' : 'fail'), text: g.pass ? 'PASS' : 'FAIL', title: (g.reasons || []).join(' ') });
      if (g && g.pass === false) fails.push(row.fiberId + ': ' + (g.reasons || []).join(' '));
      var cur = row.traceId === state.traceId;
      var said = 'Fiber ' + row.fiberId + ', ' + row.wavelengthNm + ' nm, ' + (STATUS_WORD[row.status] || row.status) + (k ? ', in the group that ends at about ' + fmt(k.fiberM, 0) + ' m' : '') + (g && !g.error ? ', ' + (g.pass ? 'pass' : 'fail') : '') + '. Press Enter to open it.';
      var tr = h('tr', { tabindex: '0', class: [k ? 'in-cluster' : '', cur ? 'is-sel' : ''].join(' ').trim() || null, 'aria-label': said, 'aria-current': cur ? 'true' : null },
        h('td', { class: 'l k-f' }, row.fiberId, cur ? h('span', { class: 'tag open', text: 'open' }) : null),
        h('td', { class: 'k-nm', 'data-label': 'nm ', text: String(row.wavelengthNm) }),
        h('td', { class: 'k-len' + (row.lengthM === null ? ' nil' : ''), 'data-label': 'length ', text: fmt(row.lengthM, 1) }),
        h('td', { class: 'k-loss' + (row.totalLossDb === null ? ' nil' : ''), 'data-label': 'loss ', text: fmt(row.totalLossDb, 2) }),
        h('td', { class: 'l k-worst', 'data-label': 'worst ', text: row.worstEvent ? fmt(row.worstEvent.lossDb, 2) + ' dB at ' + fmt(row.worstEvent.xM, 0) + ' m' : '-' }),
        h('td', { class: 'l k-end' }, STATUS_WORD[row.status] || row.status, k ? h('span', { class: 'tag cut', text: (k.kind === 'cut' ? 'cut' : 'damage') + ' ~' + fmt(k.fiberM, 0) + ' m' }) : null),
        h('td', { class: 'l k-pf' }, pf));
      tr.setAttribute('role', 'row');
      Array.prototype.forEach.call(tr.children, function (td) { td.setAttribute('role', 'cell'); });
      var open = function () { openTrace(row.traceId); };
      tr.addEventListener('click', open);
      tr.addEventListener('keydown', function (ev) { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); open(); } });
      return tr;
    });
    out.appendChild(table('cable', [['Fiber', 1], ['nm'], ['Length m'], ['Loss dB'], ['Worst event', 1], ['Ends', 1], ['Pass / fail', 1]], trs));
    var shortPass = rows.filter(function (row) { var g = r.grades ? r.grades[row.traceId] : null; return row.status === 'short' && g && g.pass === true; });
    if (shortPass.length) out.appendChild(h('p', { class: 'caveat', text: 'Note: ' + shortPass.map(function (x) { return x.fiberId; }).join(', ') + (shortPass.length === 1 ? ' ends' : ' end') + ' short but ' + (shortPass.length === 1 ? 'grades' : 'grade') + ' PASS: without a receive cable a fiber is graded only up to where its trace ends, so the PASS does not clear the break.' }));
    if (fails.length) out.appendChild(h('details', null, h('summary', { text: 'Why fibers fail (' + fails.length + ')' }), warnList(fails)));
    if (sm.outliers && sm.outliers.length) out.appendChild(h('details', null, h('summary', { text: 'Stand-out fibers (' + sm.outliers.length + ')' }), warnList(sm.outliers.map(function (o) { return o.fiberId + ': ' + o.note; }))));
    if (sm.warnings && sm.warnings.length) out.appendChild(warnList(sm.warnings));
    var msg = h('div', { class: 'dl-msg', role: 'status' });
    var dl = h('div', { class: 'dl cable-dl' }, h('span', { class: 'dl-h', text: 'Download' }));
    [['Cable PDF', 'report.pdf'], ['Cable CSV', 'report.csv']].forEach(function (x) {
      var b = h('button', { type: 'button', class: 'btn', text: x[0] });
      b.addEventListener('click', function () {
        clear(msg);
        b.disabled = true;
        b.classList.add('busy');
        download('/v1/cable/' + x[1], { json: c.body }, 'cable-' + x[1]).then(function (name) { msg.appendChild(h('span', { class: 'muted', text: 'Saved ' + name })); })
          .catch(function (err) { if (!needKey(err)) msg.appendChild(errBox(err.message, function () { b.click(); })); })
          .then(function () { b.disabled = false; b.classList.remove('busy'); });
      });
      dl.appendChild(b);
    });
    dl.appendChild(msg);
    out.appendChild(dl);
  }
  $('cable-close').addEventListener('click', function () { state.cable = null; renderCable(); });

  // ───────────────────────── trace plot ─────────────────────────
  var screen = $('screen'), cv = $('plot'), g = cv.getContext('2d');
  // Every canvas color and font in one place. Contrast on PAL.bg: axis 10.0:1, axis titles 12.6:1, labels 12.9:1.
  var PAL = {
    lambda: { 850: '#E879F9', 1300: '#A3E635', 1310: '#58A6FF', 1550: '#FF8C42', 1625: '#4CD18C', 1650: '#C79BFF' },
    trace: '#FF8C42',
    bg: '#071116',
    grid: '#14252D',
    frame: '#1C323C',
    axis: '#A9C0C7',
    axisTitle: '#C9D9DE',
    labelBg: 'rgba(7,17,22,.88)',
    labelInk: '#DCE7EA',
    sor: '#6FE0E8', sorLine: 'rgba(111,224,232,.45)',
    eng: '#F4D35E', engLine: 'rgba(244,211,94,.4)',
    manual: '#FF9ED2', manualLine: 'rgba(255,158,210,.6)',
    fault: '#FF7536',
    selected: '#F4D35E',
    span: '#5CCB8E', spanShade: 'rgba(0,0,0,.42)',
    cursor: '#F2F5F6', cursorBand: 'rgba(242,245,246,.06)',
    overlay: '#C9D4D8'
  };
  var MONO = 'ui-monospace, Menlo, Consolas, monospace';
  var FONT = {
    tick: '12px ' + MONO, title: 'bold 12px ' + MONO,
    label: '12px ' + MONO, labelBold: 'bold 12px ' + MONO,
    small: 'bold 11px ' + MONO
  };
  // room for the axis numbers and titles: left for dB, bottom for metres
  var M = { l: 64, r: 12, t: 22, b: 44 };
  // O1 for OTDR event sor-1, E1 for engine event eng-1, M1 for hand-added man-1; other ids as they are
  function shortId(e) {
    var m = /^(sor|eng|man)-(\d+)$/.exec(e.id || '');
    return m ? { sor: 'O', eng: 'E', man: 'M' }[m[1]] + m[2] : String(e.id || '').slice(0, 5);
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
      state.view = { x0: 0, x1: firstViewEnd(s) };
      setPlot('off');
      renderCursors();
      draw();
    }).catch(function (err) {
      if (id !== state.traceId || needKey(err)) return;
      setPlot('fail', 'The trace data could not be loaded: ' + err.message, function () { setPlot('busy', 'Reading the trace'); loadSamples(); });
    });
  }
  function maxX() { var s = state.samples; return s ? s.n * s.spacing_m : 1; }
  // Open on the fiber (its end plus a margin) when the record runs far past it; Full shows the whole record.
  function firstViewEnd(s) {
    var full = s.n * s.spacing_m, end = state.trace && state.trace.endM;
    var x1 = typeof end === 'number' && end > 0 ? Math.max(1000, end * 1.2 + 200) : full;
    return x1 < full * 0.85 ? x1 : full;
  }
  function clampView(x0, x1) {
    var mx = maxX(), minSpan = Math.max(5, (state.samples ? state.samples.bin_m : 1) * 8);
    var span = Math.max(minSpan, Math.min(mx, x1 - x0));
    x0 = Math.max(0, Math.min(mx - span, x0));
    state.view = { x0: x0, x1: x0 + span };
  }
  function zoom(f, cx) {
    if (!state.view) return;
    var v = state.view, c = cx === undefined ? (v.x0 + v.x1) / 2 : cx;
    clampView(c - (c - v.x0) / f, c + (v.x1 - c) / f);
    draw();
  }
  function pan(frac) { if (!state.view) return; var v = state.view, d = (v.x1 - v.x0) * frac; clampView(v.x0 + d, v.x1 + d); draw(); }
  function fit() { if (!state.samples) return; state.view = { x0: 0, x1: maxX() }; draw(); }
  function focusOn(x) {
    if (!state.samples) return;
    var span = Math.min(maxX(), Math.max(600, maxX() / 12));
    clampView(x - span / 2, x + span / 2);
    draw();
  }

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
    var s = o.samples, bm = s.bin_m, a = o.toOther(xa), b = o.toOther(xb);
    if (a > b) { var t = a; a = b; b = t; }
    var ia = Math.floor(a / bm), ib = Math.max(ia, Math.floor(b / bm));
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
    var bm = s.bin_m, i0 = Math.max(0, Math.floor(v.x0 / bm)), i1 = Math.min(s.min.length - 1, Math.ceil(v.x1 / bm));
    var lo = Infinity, hi = -Infinity;
    for (var i = i0; i <= i1; i++) { if (s.min[i] < lo) lo = s.min[i]; if (s.max[i] > hi) hi = s.max[i]; }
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
    var xs = niceStep(v.x1 - v.x0, Math.max(3, Math.floor(pw / 110)));
    g.textAlign = 'center'; g.textBaseline = 'top';
    for (var tx = Math.ceil(v.x0 / xs) * xs; tx <= v.x1 + 1e-9; tx += xs) {
      var px = Math.round(X(tx)) + .5;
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
    g.fillText('Distance (m)', M.l + pw / 2, H - 4);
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
    var ink = inkOf(state.trace.meta.wavelengthNm);
    var cols = Math.max(1, Math.floor(pw)), top = new Array(cols), bot = new Array(cols);
    for (var c = 0; c < cols; c++) {
      var xa = v.x0 + (v.x1 - v.x0) * c / cols, xb = v.x0 + (v.x1 - v.x0) * (c + 1) / cols;
      var ba = Math.floor(xa / bm), bb = Math.max(ba, Math.floor(xb / bm));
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
    var t = state.trace, fid = state.fault && state.fault.event ? state.fault.event.id : null;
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
        g.fillStyle = PAL.eng; g.beginPath(); g.moveTo(ex, eyc - 6); g.lineTo(ex + 6, eyc); g.lineTo(ex, eyc + 6); g.lineTo(ex - 6, eyc); g.closePath(); g.fill();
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
    function markLabel(m, used, ly, inkc) {
      g.font = FONT.small;
      var txt = shortId(m.e), w = g.measureText(txt).width, ex = X(m.e.xM), tries = [ex + 10, ex - 10 - w];
      for (var ti = 0; ti < tries.length; ti++) {
        var lx = tries[ti];
        if (lx < M.l + 2 || lx + w > M.l + pw - 2 || !slotFree(used, lx - 2, lx + w + 2)) continue;
        used.push([lx - 2, lx + w + 2]);
        g.globalAlpha = m.e.role === 'ghost' ? 0.4 : 1;
        plate(txt, lx, ly, inkc, FONT.small, 14);
        g.globalAlpha = 1;
        return;
      }
    }
    topMarks.forEach(function (m) { markLabel(m, topUsed, M.t + 1, m.kind === 'man' ? PAL.manual : PAL.sor); });
    botMarks.forEach(function (m) { markLabel(m, botUsed, eyc - 7, PAL.eng); });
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
      [[sp.s, 'SPAN START', 1], [sp.e, 'SPAN END', -1]].forEach(function (m) {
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
      var e = k === 0 && state.fault ? state.fault.event : all.filter(function (x) { return x.id === id; })[0];
      if (!e || e.xM < v.x0 || e.xM > v.x1) return;
      g.lineWidth = k === 0 ? 2 : 1.5;
      vline(e.xM, k === 0 ? PAL.fault : PAL.selected, k === 0 ? [] : [6, 3]);
      g.lineWidth = 1;
      g.font = FONT.labelBold;
      var lx = X(e.xM) + 6, label = (k === 0 ? 'FAULT ' : '') + e.id + ' ' + fmt(e.xM, 1) + ' m';
      var tw = g.measureText(label).width;
      if (lx + tw > M.l + pw) lx = X(e.xM) - 6 - tw;
      plate(label, lx, M.t + 54 + k * 20, k === 0 ? PAL.fault : PAL.selected, FONT.labelBold, 17);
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
    // cursor handles above the plot, with their distance
    g.font = FONT.labelBold;
    [['a', ca, cb], ['b', cb, ca]].forEach(function (q) {
      if (q[1] === null || q[1] < v.x0 || q[1] > v.x1) return;
      var x = Math.round(X(q[1])), act = state.cur.active === q[0];
      g.fillStyle = PAL.cursor;
      g.fillRect(x - 8, 1, 16, M.t - 3);
      if (act) { g.strokeStyle = PAL.fault; g.lineWidth = 2; g.strokeRect(x - 9, 0.5, 18, M.t - 2); g.lineWidth = 1; }
      g.fillStyle = PAL.bg; g.textAlign = 'center'; g.textBaseline = 'middle';
      g.fillText(q[0].toUpperCase(), x, M.t / 2);
      var label = fmt(q[1], 1) + ' m', tw = g.measureText(label).width;
      var other = q[2] !== null && q[2] >= v.x0 && q[2] <= v.x1 ? X(q[2]) : null;
      var right = x + 12, left = x - 12 - tw;
      var lx = (other !== null && other > x && other - x < tw + 30) || right + tw > W - 2 ? left : right;
      if (lx < 2) lx = right;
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
    var s = state.samples, bi = Math.max(0, Math.min(s.min.length - 1, Math.floor(x / s.bin_m)));
    var ro = $('readout'); ro.hidden = false;
    ro.textContent = kmOrM(Math.max(0, x)) + '  ' + fmt((s.min[bi] + s.max[bi]) / 2, 2) + ' dB';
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
    else if (k === 'f' && state.fault) focusOn(state.fault.event.xM);
    else return;
    e.preventDefault();
  });
  $('zin').addEventListener('click', function () { zoom(1.6); });
  $('zout').addEventListener('click', function () { zoom(1 / 1.6); });
  $('zfit').addEventListener('click', fit);
  $('zfault').addEventListener('click', function () { if (state.fault) focusOn(state.fault.event.xM); });
  function toggle(id, key) {
    var b = $(id);
    b.addEventListener('click', function () { state[key] = !state[key]; b.setAttribute('aria-pressed', String(state[key])); draw(); });
  }
  toggle('t-sor', 'showSor');
  toggle('t-eng', 'showEng');
  function renderLegend() {
    var t = state.trace, ov = ovNow();
    if (t) { $('lg-trace').style.color = inkOf(t.meta.wavelengthNm); $('lg-trace').textContent = t.meta.wavelengthNm + ' nm'; }
    $('lg-ovl').hidden = !ov;
    if (ov) { $('lg-ovl').style.color = ov.color; $('lg-ovl').textContent = ov.label; $('lg-ovl').classList.toggle('dashed', !!ov.dash); }
    $('lg-man').hidden = !(t && (t.events || []).some(function (e) { return e.source === 'manual'; }));
    $('lg-cur').hidden = state.cur.a === null && state.cur.b === null;
    $('lg-span').hidden = !spanNow();
    $('lg-measure').hidden = $('lg-cur').hidden && $('lg-span').hidden;
  }
  if (window.ResizeObserver) new ResizeObserver(function () { draw(); }).observe(screen);
  else window.addEventListener('resize', draw);

  renderCursors();
  renderGrade();
  draw();
  loadStatus();
})();
