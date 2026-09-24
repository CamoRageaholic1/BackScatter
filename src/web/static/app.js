/* backscatter-api web page. Plain ES2020, no dependencies, no storage: the API key lives in a variable. */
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
    busy: false
  };

  var LAMBDA_INK = { 1310: '#58A6FF', 1550: '#FF8C42', 1625: '#4CD18C', 1650: '#C79BFF' };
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
    return v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
  }
  function kmOrM(m) { return Math.abs(m) >= 10000 ? fmt(m / 1000, 3) + ' km' : fmt(m, 1) + ' m'; }

  function api(path, opts) {
    opts = opts || {};
    var headers = { 'accept': 'application/json' };
    if (state.key) headers['authorization'] = 'Bearer ' + state.key;
    var body;
    if (opts.form) body = opts.form;
    else if (opts.json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(opts.json); }
    // same-origin credentials: behind a sign-in gate the gate's session cookie must reach it. A redirect
    // here means the gate's session ended and it is sending the browser to the sign-in page.
    return fetch(path, { method: opts.method || (body ? 'POST' : 'GET'), headers: headers, body: body, credentials: 'same-origin', redirect: 'manual', cache: 'no-store' })
      .then(function (res) {
        if (res.type === 'opaqueredirect' || res.status === 0) {
          var r = new Error('Your sign-in has ended. Reload the page to sign in again.');
          r.status = 401;
          r.code = 'signin_required';
          throw r;
        }
        if (res.status === 204) return null;
        return res.json().catch(function () { return {}; }).then(function (data) {
          if (!res.ok) {
            var e = new Error((data && data.error && data.error.message) || ('HTTP ' + res.status));
            e.status = res.status;
            e.code = data && data.error && data.error.code;
            throw e;
          }
          return data;
        });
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
    var chips = $('chips');
    if (chips.querySelector('.signout')) return;
    chips.insertBefore(h('button', { class: 'chip bad signout', type: 'button', text: 'Signed out: reload', title: msg || 'Reload the page to sign in again.', onclick: function () { location.reload(); } }), chips.firstChild);
  }
  function authChip(a) {
    if (a.mode === 'proxy' && a.via === 'gate') return h('span', { class: 'chip ok user', text: a.user || 'signed in', title: 'Signed in' + (a.name ? ' as ' + a.name : '') + ' through ' + ({ alb: 'the AWS load balancer', cloudflare: 'Cloudflare Access', iap: 'Google IAP', oidc: 'the sign-in proxy' }[a.gate] || 'the sign-in gate') });
    if (a.mode === 'local') return h('span', { class: 'chip', text: 'this computer', title: 'No sign-in: this server only answers to this computer (AUTH_MODE=local)' });
    if (a.mode === 'disabled') return h('span', { class: 'chip warn', text: 'auth off' });
    return h('span', { class: 'chip ok', text: 'key ok', title: 'API key ' + a.key_id });
  }

  // ───────────────────────── status ─────────────────────────
  function loadStatus() {
    var chips = clear($('chips'));
    return api('/v1/status').then(function (s) {
      state.status = s;
      $('apikey').classList.remove('need');
      // The key box only where a key is how you get in.
      $('keyform').hidden = !(s.auth.mode === 'apikey' || s.auth.via === 'key');
      $('ver').textContent = 'v' + s.version;
      chips.appendChild(authChip(s.auth));
      var ai = s.ai.provider === 'off' ? 'AI off' : 'AI ' + String(s.ai.model || '').replace(/^openai\./, '');
      chips.appendChild(h('span', { class: 'chip ' + (s.ai.provider === 'off' ? '' : 'ok'), text: ai, title: s.ai.provider === 'off' ? 'Answers are deterministic' : 'Model: ' + s.ai.model }));
      (s.providers || []).forEach(function (p) {
        chips.appendChild(h('span', { class: 'chip ' + (p.ready ? 'ok' : 'warn'), text: p.name + (p.ready ? '' : ' (not ready)'), title: p.status }));
      });
      $('ai-hint').textContent = s.ai.provider === 'off' ? 'deterministic' : String(s.ai.model || '');
      $('file-hint').textContent = 'max ' + s.limits.max_upload_mb + ' MB';
      if (s.drive && s.drive.mode !== 'off') chips.appendChild(h('span', { class: 'chip ' + (s.drive.ready ? 'ok' : ''), text: s.drive.ready ? 'drive' : 'drive off', title: s.drive.status }));
      driveInit(s);
    }).catch(function (err) {
      var t = err.code === 'signin_required' ? 'signed out' : err.status === 401 ? 'API key needed' : err.code === 'account_not_allowed' ? 'not allowed' : err.status === 503 ? 'sign-in unavailable' : 'offline';
      if (err.code !== 'signin_required') chips.appendChild(h('span', { class: 'chip bad', text: t, title: err.message }));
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
  function setDropBusy(on, text) {
    drop.classList.toggle('busy', !!on);
    $('drop-sub').textContent = text || 'or press to choose one. The trace stays in memory on the server and expires.';
  }
  function upload(file) {
    if (!file) return;
    var maxMb = state.status && state.status.limits ? state.status.limits.max_upload_mb : 20;
    if (file.size > maxMb * 1024 * 1024) { showFileError('That file is ' + fmt(file.size / 1048576, 1) + ' MB; the limit is ' + maxMb + ' MB.'); return; }
    var fd = new FormData();
    fd.append('file', file, file.name);
    setDropBusy(true, 'Reading ' + file.name);
    api('/v1/traces', { form: fd }).then(traceLoaded).catch(function (err) {
      setDropBusy(false);
      if (!needKey(err)) showFileError(err.message);
    });
  }
  // A trace from an upload or from Google Drive: the same view from here on.
  function traceLoaded(r) {
    setDropBusy(false);
    drop.classList.add('compact');
    drop.querySelector('strong').textContent = 'Load another .sor';
    $('drop-sub').textContent = '';
    state.source = r.drive ? 'Google Drive' + (r.drive.modified_time ? ', modified ' + String(r.drive.modified_time).slice(0, 16).replace('T', ' ') : '') : null;
    state.traceId = r.id;
    document.body.classList.add('has-trace');
    state.trace = r.trace;
    state.fault = r.fault;
    state.routeId = null;
    state.selEvent = null;
    state.candidates = [];
    $('ask').disabled = false;
    renderFile();
    renderEvents();
    clear($('ai-out'));
    return Promise.all([loadSamples(), locateFault()]);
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
    ul.appendChild(h('li', { class: 'muted', text: 'Loading' }));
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
      if (!needKey(err)) ul.appendChild(h('li', null, h('div', { class: 'errbox', role: 'alert', text: err.message })));
    });
  }
  function driveImport(file, name) {
    setDropBusy(true, 'Reading ' + (name || 'the file') + ' from Google Drive');
    return api('/v1/drive/import', { json: { file: file } }).then(traceLoaded).catch(function (err) {
      setDropBusy(false);
      if (!needKey(err)) showFileError(err.message);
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
  function showFileError(msg) {
    var m = clear($('file-meta'));
    m.hidden = false;
    m.appendChild(h('div', { class: 'errbox', role: 'alert', text: msg }));
  }
  function refreshTrace() {
    api('/v1/traces/' + state.traceId).then(function (r) {
      state.trace = r.trace; state.fault = r.fault; renderFile(); renderEvents(); loadSamples();
    }).catch(function () { /* expired; the user uploads again */ });
  }

  $('file').addEventListener('change', function (e) { upload(e.target.files && e.target.files[0]); e.target.value = ''; });
  ['dragenter', 'dragover'].forEach(function (t) {
    document.addEventListener(t, function (e) { e.preventDefault(); drop.classList.add('over'); });
  });
  ['dragleave', 'dragend'].forEach(function (t) {
    document.addEventListener(t, function (e) { if (!e.relatedTarget) drop.classList.remove('over'); });
  });
  document.addEventListener('drop', function (e) {
    e.preventDefault();
    drop.classList.remove('over');
    var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    upload(f);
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
    if (t.warnings && t.warnings.length) {
      var ul = h('ul', { class: 'warnings' });
      t.warnings.slice(0, 4).forEach(function (w) { ul.appendChild(h('li', { text: w })); });
      box.appendChild(ul);
    }
    var ink = LAMBDA_INK[m.wavelengthNm] || '#FF8C42';
    $('lg-trace').style.color = ink;
    $('lg-trace').textContent = m.wavelengthNm + ' nm';
    $('screen').setAttribute('aria-label', 'OTDR trace at ' + m.wavelengthNm + ' nm, ' + (t.events || []).length + ' events, end at ' + (t.endM !== null ? fmt(t.endM, 1) + ' m' : 'unknown') + '. The event table below lists the same events.');
  }

  // ───────────────────────── events table ─────────────────────────
  function renderEvents() {
    var tb = clear($('ev-body'));
    var evs = (state.trace && state.trace.events) || [];
    var fid = state.fault && state.fault.event ? state.fault.event.id : null;
    if (!evs.length) { tb.appendChild(h('tr', null, h('td', { class: 'l muted', colspan: '7', text: 'No events.' }))); return; }
    $('ev-hint').textContent = evs.length + ' events. Select a row to locate it';
    evs.forEach(function (e) {
      var tr = h('tr', { tabindex: '0', 'data-id': e.id, class: (e.id === fid ? 'is-fault ' : '') + (e.id === state.selEvent ? 'is-sel' : ''), 'aria-label': 'Event ' + e.id + ', ' + e.type + ' at ' + fmt(e.xM, 1) + ' meters' + (e.id === fid ? ', suggested fault' : '') },
        h('td', { class: 'l' }, e.id, e.id === fid ? h('span', { class: 'tag', text: 'FAULT' }) : null),
        h('td', { class: 'l' }, h('span', { class: 'src ' + e.source, text: e.source === 'sor' ? 'OTDR' : 'engine' })),
        h('td', { class: 'l', text: e.type + (e.saturated ? ' (sat)' : '') }),
        h('td', { text: fmt(e.xM, 1) }),
        h('td', { text: e.lossDb === null ? '-' : fmt(e.lossDb, 2) }),
        h('td', { text: e.reflDb === null ? '-' : fmt(e.reflDb, 1) }),
        h('td', { class: 'l flag', text: (e.flags || []).join(', ') })
      );
      tr.addEventListener('click', function () { pickEvent(e); });
      tr.addEventListener('keydown', function (k) { if (k.key === 'Enter' || k.key === ' ') { k.preventDefault(); pickEvent(e); } });
      tb.appendChild(tr);
    });
  }
  function pickEvent(e) {
    state.selEvent = e.id;
    renderEvents();
    focusOn(e.xM);
    if (!state.routeId) { renderLocatedError('Choose a route first, then select the event again.'); return; }
    locateEvent(e.id);
  }

  // ───────────────────────── locate ─────────────────────────
  function locateFault(routeId) {
    var body = { trace_id: state.traceId };
    if (routeId) body.route_id = routeId;
    setLocBusy(true);
    return api('/v1/locate-fault', { json: body }).then(function (r) {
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
      setLocBusy(false);
      if (needKey(err)) return;
      renderLocatedError(err.message);
      if (err.code === 'no_route_match' || err.code === 'no_route_hint') searchRoutes('');
    });
  }
  function locateEvent(eventId) {
    setLocBusy(true);
    return api('/v1/locate', { json: { trace_id: state.traceId, route_id: state.routeId, event_id: eventId } }).then(function (r) {
      renderLocated(r, 'event');
      draw();
    }).catch(function (err) { setLocBusy(false); if (!needKey(err)) renderLocatedError(err.message); });
  }
  function setLocBusy(on) { $('loc-hint').textContent = on ? 'working' : ''; $('loc-hint').classList.toggle('busy', !!on); }
  function renderLocatedError(msg) {
    var box = clear($('located'));
    box.appendChild(h('div', { class: 'errbox', role: 'alert', text: msg }));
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
    if (warns.length) {
      var ul = h('ul', { class: 'warnings' });
      warns.forEach(function (x) { ul.appendChild(h('li', { text: x })); });
      box.appendChild(ul);
    }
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
  $('ask').addEventListener('click', function () {
    if (!state.traceId || state.busy) return;
    state.busy = true;
    var btn = $('ask');
    btn.disabled = true;
    btn.classList.add('busy');
    var out = clear($('ai-out'));
    out.appendChild(h('p', { class: 'muted busy', text: 'Working' }));
    var body = { trace_id: state.traceId, note: $('note').value };
    if (state.routeId) body.route_id = state.routeId;
    api('/v1/ask', { json: body }).then(renderAsk).catch(function (err) {
      if (!needKey(err)) { clear(out).appendChild(h('div', { class: 'errbox', role: 'alert', text: err.message })); }
    }).then(function () { state.busy = false; btn.disabled = false; btn.classList.remove('busy'); });
  });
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
    if (warns.length) {
      var ul = h('ul', { class: 'warnings' });
      warns.forEach(function (w) { ul.appendChild(h('li', { text: w })); });
      box.appendChild(ul);
    }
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

  // ───────────────────────── trace plot ─────────────────────────
  var screen = $('screen'), cv = $('plot'), g = cv.getContext('2d');
  var M = { l: 48, r: 10, t: 18, b: 24 };

  function loadSamples() {
    var n = state.trace ? state.trace.meta.n : 0;
    var max = Math.max(500, Math.min(16000, n || 4000));
    return api('/v1/traces/' + state.traceId + '/samples?max=' + max).then(function (s) {
      state.samples = s;
      state.view = { x0: 0, x1: s.n * s.spacing_m };
      $('plot-empty').hidden = true;
      draw();
    }).catch(function (err) { needKey(err); });
  }
  function maxX() { var s = state.samples; return s ? s.n * s.spacing_m : 1; }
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

  function draw() {
    var dpr = window.devicePixelRatio || 1;
    var W = screen.clientWidth, H = screen.clientHeight;
    if (!W || !H) return;
    if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = '#071116';
    g.fillRect(0, 0, W, H);
    var s = state.samples, v = state.view;
    var pw = W - M.l - M.r, ph = H - M.t - M.b;
    // grid frame
    g.strokeStyle = '#14252D';
    g.lineWidth = 1;
    if (!s || !v) {
      for (var gi = 0; gi <= 10; gi++) { var gx = M.l + pw * gi / 10; g.beginPath(); g.moveTo(gx + .5, M.t); g.lineTo(gx + .5, M.t + ph); g.stroke(); }
      for (var gj = 0; gj <= 8; gj++) { var gy = M.t + ph * gj / 8; g.beginPath(); g.moveTo(M.l, gy + .5); g.lineTo(M.l + pw, gy + .5); g.stroke(); }
      return;
    }
    var bm = s.bin_m, i0 = Math.max(0, Math.floor(v.x0 / bm)), i1 = Math.min(s.min.length - 1, Math.ceil(v.x1 / bm));
    var lo = Infinity, hi = -Infinity;
    for (var i = i0; i <= i1; i++) { if (s.min[i] < lo) lo = s.min[i]; if (s.max[i] > hi) hi = s.max[i]; }
    if (!isFinite(lo)) { lo = -40; hi = 0; }
    var padY = Math.max(1, (hi - lo) * 0.06); lo -= padY; hi += padY;
    if (hi - lo < 3) { var mid = (hi + lo) / 2; lo = mid - 1.5; hi = mid + 1.5; }
    var X = function (x) { return M.l + (x - v.x0) / (v.x1 - v.x0) * pw; };
    var Y = function (d) { return M.t + (hi - d) / (hi - lo) * ph; };
    state.proj = { X: X, Y: Y, lo: lo, hi: hi, pw: pw, ph: ph };

    // grid + ticks
    g.font = '10px ui-monospace, Menlo, Consolas, monospace';
    g.fillStyle = '#5E7880';
    var xs = niceStep(v.x1 - v.x0, Math.max(3, Math.floor(pw / 110)));
    g.textAlign = 'center'; g.textBaseline = 'top';
    for (var tx = Math.ceil(v.x0 / xs) * xs; tx <= v.x1 + 1e-9; tx += xs) {
      var px = Math.round(X(tx)) + .5;
      g.strokeStyle = '#14252D'; g.beginPath(); g.moveTo(px, M.t); g.lineTo(px, M.t + ph); g.stroke();
      g.fillText(xs >= 1000 ? fmt(tx / 1000, xs >= 10000 ? 0 : 1) + ' km' : fmt(tx, 0) + ' m', px, M.t + ph + 6);
    }
    var ys = niceStep(hi - lo, Math.max(3, Math.floor(ph / 45)));
    g.textAlign = 'right'; g.textBaseline = 'middle';
    for (var ty = Math.ceil(lo / ys) * ys; ty <= hi + 1e-9; ty += ys) {
      var py = Math.round(Y(ty)) + .5;
      g.strokeStyle = '#14252D'; g.beginPath(); g.moveTo(M.l, py); g.lineTo(M.l + pw, py); g.stroke();
      g.fillText(fmt(ty, ys < 1 ? 1 : 0), M.l - 6, py);
    }
    g.save();
    g.translate(12, M.t + ph / 2); g.rotate(-Math.PI / 2); g.textAlign = 'center'; g.fillText('dB', 0, 0);
    g.restore();

    // trace: per-column min/max envelope
    g.save();
    g.beginPath(); g.rect(M.l, M.t, pw, ph); g.clip();
    var ink = LAMBDA_INK[state.trace.meta.wavelengthNm] || '#FF8C42';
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

    // events
    var t = state.trace, fid = state.fault && state.fault.event ? state.fault.event.id : null;
    function vline(x, color, dash) { g.strokeStyle = color; g.setLineDash(dash || []); g.beginPath(); g.moveTo(Math.round(X(x)) + .5, M.t); g.lineTo(Math.round(X(x)) + .5, M.t + ph); g.stroke(); g.setLineDash([]); }
    if (state.showSor) (t.sorEvents || []).forEach(function (e) {
      if (e.xM < v.x0 || e.xM > v.x1) return;
      vline(e.xM, 'rgba(111,224,232,.45)', [3, 3]);
      var ex = X(e.xM); g.fillStyle = '#6FE0E8'; g.beginPath(); g.moveTo(ex - 5, M.t); g.lineTo(ex + 5, M.t); g.lineTo(ex, M.t + 8); g.closePath(); g.fill();
    });
    if (state.showEng) (t.engineEvents || []).forEach(function (e) {
      if (e.xM < v.x0 || e.xM > v.x1) return;
      vline(e.xM, 'rgba(244,211,94,.35)', [1, 3]);
      var ex = X(e.xM), ey = M.t + ph - 6; g.fillStyle = '#F4D35E'; g.beginPath(); g.moveTo(ex, ey - 5); g.lineTo(ex + 5, ey); g.lineTo(ex, ey + 5); g.lineTo(ex - 5, ey); g.closePath(); g.fill();
    });
    var all = (t.events || []);
    [fid, state.selEvent].forEach(function (id, k) {
      if (!id || (k === 1 && id === fid)) return;
      var e = k === 0 && state.fault ? state.fault.event : all.filter(function (x) { return x.id === id; })[0];
      if (!e || e.xM < v.x0 || e.xM > v.x1) return;
      g.lineWidth = k === 0 ? 2 : 1.5;
      vline(e.xM, k === 0 ? '#FF7536' : '#F4D35E', k === 0 ? [] : [6, 3]);
      g.lineWidth = 1;
      g.font = 'bold 11px ui-monospace, Menlo, Consolas, monospace';
      var lx = X(e.xM) + 6, label = (k === 0 ? 'FAULT ' : '') + e.id + ' ' + fmt(e.xM, 1) + ' m';
      var tw = g.measureText(label).width;
      if (lx + tw > M.l + pw) lx = X(e.xM) - 6 - tw;
      g.fillStyle = 'rgba(7,17,22,.85)'; g.fillRect(lx - 3, M.t + 12 + k * 18, tw + 6, 15);
      g.fillStyle = k === 0 ? '#FF7536' : '#F4D35E'; g.textAlign = 'left'; g.textBaseline = 'top';
      g.fillText(label, lx, M.t + 14 + k * 18);
    });
    g.restore();
    g.strokeStyle = '#1C323C'; g.strokeRect(M.l + .5, M.t + .5, pw - 1, ph - 1);
  }

  // interaction
  var drag = null;
  screen.addEventListener('wheel', function (e) {
    if (!state.proj) return;
    e.preventDefault();
    var r = screen.getBoundingClientRect(), v = state.view;
    var cx = v.x0 + (e.clientX - r.left - M.l) / state.proj.pw * (v.x1 - v.x0);
    zoom(e.deltaY < 0 ? 1.25 : 0.8, cx);
  }, { passive: false });
  screen.addEventListener('pointerdown', function (e) {
    if (!state.view) return;
    drag = { x: e.clientX, v: { x0: state.view.x0, x1: state.view.x1 } };
    screen.setPointerCapture(e.pointerId);
  });
  screen.addEventListener('pointermove', function (e) {
    if (!state.proj) return;
    var r = screen.getBoundingClientRect(), v = state.view;
    if (drag) {
      var dx = (e.clientX - drag.x) / state.proj.pw * (drag.v.x1 - drag.v.x0);
      clampView(drag.v.x0 - dx, drag.v.x1 - dx);
      draw();
    }
    var x = v.x0 + (e.clientX - r.left - M.l) / state.proj.pw * (v.x1 - v.x0);
    var s = state.samples, bi = Math.max(0, Math.min(s.min.length - 1, Math.floor(x / s.bin_m)));
    var ro = $('readout'); ro.hidden = false;
    ro.textContent = kmOrM(Math.max(0, x)) + '  ' + fmt((s.min[bi] + s.max[bi]) / 2, 2) + ' dB';
  });
  ['pointerup', 'pointercancel'].forEach(function (t) { screen.addEventListener(t, function () { drag = null; }); });
  screen.addEventListener('pointerleave', function () { $('readout').hidden = true; });
  screen.addEventListener('keydown', function (e) {
    var k = e.key;
    if (k === '+' || k === '=') zoom(1.4);
    else if (k === '-' || k === '_') zoom(1 / 1.4);
    else if (k === 'ArrowLeft') pan(-0.1);
    else if (k === 'ArrowRight') pan(0.1);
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
  if (window.ResizeObserver) new ResizeObserver(function () { draw(); }).observe(screen);
  else window.addEventListener('resize', draw);

  draw();
  loadStatus();
})();
