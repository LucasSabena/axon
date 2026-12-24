/* AXON terminal: browser terminal over persistent tmux sessions.
   tmux (socket "axon") only keeps sessions alive; scrollback, selection,
   search, copy and splits live here, in xterm.js. Each pane is its own tmux
   session, so every pane survives reloads and can be reopened by name. */
(() => {
  'use strict';
  const STORE = 'axon.term.v2', PREFS = 'axon.term.prefs', LEGACY = 'pm.termSessions';
  const SHELLS = new Set(['bash', 'sh', 'zsh', 'fish', 'dash', 'tmux', 'login', '']);
  const MAX_PANES = 4;
  const enc = new TextEncoder();
  const $ = (s, r = document) => r.querySelector(s);
  const tabs = []; // [{id, custom, layout, panes:[pane], focus, page, btn, unread}]
  let active = null, seq = 0, built = false, restored = false;
  const prefs = { font: 14, cursor: 'bar', blink: true, notify: true, copyOnSelect: false, gpu: true, ...read(PREFS, {}) };
  prefs.font = clampFont(Number(localStorage.getItem('axon:terminal-font')) || prefs.font);

  function read(key, fallback) { try { return JSON.parse(localStorage.getItem(key) || '') ?? fallback; } catch { return fallback; } }
  function write(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* full or blocked */ } }
  function clampFont(n) { return Math.max(10, Math.min(24, Math.round(n) || 14)); }
  const uid = () => Date.now().toString(36) + (++seq).toString(36);
  const newSession = () => `axon-term-${uid()}`;
  const css = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

  // ---------- theme ----------
  function luminance(hex) {
    const m = /^#?([0-9a-f]{6})/i.exec(hex || ''); if (!m) return 0;
    const [r, g, b] = [0, 2, 4].map(i => parseInt(m[1].slice(i, i + 2), 16) / 255).map(c => c <= .03928 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4);
    return .2126 * r + .7152 * g + .0722 * b;
  }
  function theme() {
    const bg = css('--terminal-bg') || '#0b0e14', fg = css('--terminal-fg') || '#e6e9ef', accent = css('--accent') || '#89dbc3';
    const light = luminance(bg) > .45;
    const hex = v => /^#[0-9a-f]{6}$/i.test(v) ? v : null;
    const base = light ? {
      black: '#2b2f33', red: '#c0392b', green: '#1e7d45', yellow: '#9a6700', blue: '#1f5fbf', magenta: '#8b3fb5', cyan: '#0f7c80', white: '#6e7781',
      brightBlack: '#57606a', brightRed: '#d1453b', brightGreen: '#2a9156', brightYellow: '#b07a00', brightBlue: '#2f6fd6', brightMagenta: '#a04fca', brightCyan: '#178a8e', brightWhite: '#8c959f',
    } : {
      black: '#2a3134', red: hex(css('--danger')) || '#f28b82', green: hex(css('--ok')) || '#8fd6a0', yellow: hex(css('--warn')) || '#e8c07d', blue: hex(css('--info')) || '#86b7ff',
      magenta: '#d7a6f5', cyan: hex(accent) || '#7fd4d0', white: '#c9d1d9',
      brightBlack: '#6b777c', brightRed: '#ffaba3', brightGreen: '#b4ecc2', brightYellow: '#f6d9a0', brightBlue: '#a9cbff', brightMagenta: '#e6c3fa', brightCyan: '#a6e6e2', brightWhite: '#f4f7f8',
    };
    const sel = (hex(accent) || '#5b6cff') + (light ? '40' : '4d');
    return { ...base, background: bg, foreground: fg, cursor: accent, cursorAccent: bg, selectionBackground: sel, selectionInactiveBackground: sel.slice(0, 7) + '26', scrollbarSliderBackground: fg + '22', scrollbarSliderHoverBackground: fg + '44', scrollbarSliderActiveBackground: fg + '66', overviewRulerBorder: bg };
  }
  const fontFamily = () => `${css('--font-mono') || 'ui-monospace'}, 'JetBrains Mono', 'Cascadia Code', Menlo, Consolas, 'DejaVu Sans Mono', monospace, 'Noto Color Emoji', 'Apple Color Emoji', 'Segoe UI Emoji'`;

  // ---------- DOM ----------
  function build() {
    if (built) return; built = true;
    const sec = $('#tab-terminal');
    sec.innerHTML = `
      <div class="tx-bar" role="toolbar" aria-label="Terminal">
        <div class="tx-tabs" role="tablist" aria-label="Pestañas de terminal"></div>
        <button class="tx-icon" data-act="new" title="Nueva pestaña (Ctrl+Shift+T)" aria-label="Nueva pestaña">${icon('plus')}</button>
        <div class="tx-actions">
          <button class="tx-icon" data-act="split-right" title="Dividir a la derecha (Ctrl+Shift+D)" aria-label="Dividir a la derecha">${icon('columns-2')}</button>
          <button class="tx-icon" data-act="split-down" title="Dividir abajo (Ctrl+Shift+E)" aria-label="Dividir abajo">${icon('rows-2')}</button>
          <button class="tx-icon" data-act="search" title="Buscar (Ctrl+Shift+F)" aria-label="Buscar">${icon('search')}</button>
          <button class="tx-icon" data-act="sessions" title="Sesiones abiertas en el servidor" aria-label="Sesiones">${icon('layers')}</button>
          <button class="tx-icon" data-act="menu" title="Más opciones" aria-label="Más opciones">${icon('ellipsis-vertical')}</button>
        </div>
      </div>
      <div class="tx-search" hidden>
        ${icon('search')}<input type="search" placeholder="Buscar en la terminal…" aria-label="Buscar en la terminal" spellcheck="false">
        <span class="tx-search-count" aria-live="polite"></span>
        <label title="Distinguir mayúsculas"><input type="checkbox" data-opt="caseSensitive">Aa</label>
        <label title="Expresión regular"><input type="checkbox" data-opt="regex">.*</label>
        <button class="tx-icon" data-search="prev" title="Anterior (Shift+Enter)" aria-label="Anterior">${icon('chevron-up')}</button>
        <button class="tx-icon" data-search="next" title="Siguiente (Enter)" aria-label="Siguiente">${icon('chevron-down')}</button>
        <button class="tx-icon" data-search="close" title="Cerrar (Esc)" aria-label="Cerrar búsqueda">${icon('x')}</button>
      </div>
      <div class="tx-keys" hidden></div>
      <div class="tx-pages"></div>`;
    sec.querySelector('.tx-bar').addEventListener('click', e => {
      const b = e.target.closest('[data-act]'); if (!b) return;
      const act = b.dataset.act;
      if (act === 'new') openTab();
      else if (act === 'split-right') split('row');
      else if (act === 'split-down') split('col');
      else if (act === 'search') toggleSearch(true);
      else if (act === 'sessions') showSessions(b);
      else if (act === 'menu') showMenu(b);
    });
    wireSearch(sec.querySelector('.tx-search'));
    buildKeys(sec.querySelector('.tx-keys'));
    new ResizeObserver(() => fitActive()).observe(sec.querySelector('.tx-pages'));
    refreshIcons();
  }

  // ---------- panes ----------
  function makePane(tab, opts) {
    const el = document.createElement('div');
    el.className = 'tx-pane';
    el.innerHTML = '<div class="tx-term"></div><div class="tx-overlay" hidden><span></span><button class="btn-secondary" type="button">Reconectar</button></div><div class="tx-notice" role="status" hidden></div>';
    const term = new Terminal({
      fontFamily: fontFamily(), fontSize: prefs.font, lineHeight: 1.15, letterSpacing: 0,
      cursorStyle: prefs.cursor, cursorBlink: prefs.blink, cursorInactiveStyle: 'outline',
      scrollback: 20000, allowProposedApi: true, macOptionIsMeta: true, altClickMovesCursor: false,
      rightClickSelectsWord: false, drawBoldTextInBrightColors: false, smoothScrollDuration: 0,
      fastScrollSensitivity: 5, minimumContrastRatio: 1, theme: theme(), overviewRuler: { width: 10 },
      linkHandler: { activate: (_e, url) => AxonTerminalTools.open(url), allowNonHttpProtocols: false },
    });
    const pane = { tab, el, term, session: opts.session || newSession(), exec: opts.exec || '', label: opts.label || '', cwd: opts.cwd || '', title: '',
      pendingCwd: opts.cwd || '', pendingCommand: opts.command || '', ws: null, retries: 0, timer: 0, resizeTimer: 0, closed: false, ready: false, mods: { ctrl: false, alt: false } };
    pane.fit = new FitAddon.FitAddon(); term.loadAddon(pane.fit);
    pane.search = new SearchAddon.SearchAddon(); term.loadAddon(pane.search);
    try { const u = new Unicode11Addon.Unicode11Addon(); term.loadAddon(u); term.unicode.activeVersion = '11'; } catch { /* older engine */ }
    // OSC 52 from programs (tmux copy, vim, Vibe "copiar"): write only — a
    // program never gets to read the browser clipboard.
    try { term.loadAddon(new ClipboardAddon.ClipboardAddon(undefined, { readText: () => '', writeText: (_s, text) => programCopy(pane, text) })); } catch { /* addon missing */ }
    term.open(el.querySelector('.tx-term'));
    gpu(pane);
    AxonTerminalTools.attach(term, el, {
      shortcut: e => shortcut(e, pane),
      menu: () => [
        { icon: 'search', label: 'Buscar…', run: () => toggleSearch(true) },
        { icon: 'columns-2', label: 'Dividir a la derecha', run: () => split('row', pane) },
        { icon: 'rows-2', label: 'Dividir abajo', run: () => split('col', pane) },
        { icon: 'eraser', label: 'Limpiar pantalla', run: () => clear(pane) },
        { icon: 'x', label: 'Cerrar panel', run: () => closePane(pane) },
      ],
    });
    term.onData(d => send(pane, d));
    term.onBinary(d => { if (pane.ws?.readyState === 1) pane.ws.send(Uint8Array.from(d, c => c.charCodeAt(0) & 255)); });
    term.onResize(({ cols, rows }) => {
      clearTimeout(pane.resizeTimer);
      pane.resizeTimer = setTimeout(() => { if (pane.ws?.readyState === 1) pane.ws.send(JSON.stringify({ t: 'r', c: cols, r: rows })); }, 90);
    });
    term.onTitleChange(t => { pane.title = String(t || '').slice(0, 60); paintTab(pane.tab); });
    term.onBell(() => mark(pane.tab));
    term.onSelectionChange(() => { if (prefs.copyOnSelect && term.hasSelection()) AxonTerminalTools.copy(term.getSelection(), { quiet: true }); });
    term.parser.registerOscHandler(7, data => {
      try { const u = new URL(data); if (u.protocol === 'file:') { pane.cwd = decodeURIComponent(u.pathname); paintTab(pane.tab); } } catch { /* malformed */ }
      return true;
    });
    term.parser.registerOscHandler(777, data => {
      if (data === 'axon-ready') { ready(pane); return true; }
      if (data.startsWith('axon-done;')) { done(pane, data.split(';')); return true; }
      if (data.startsWith('axon-open;')) { programCopy(pane, data.slice(10), { open: true }); return true; }
      return false;
    });
    term.textarea?.addEventListener('focus', () => focusPane(pane, false));
    el.querySelector('.tx-overlay button').addEventListener('click', () => { pane.retries = 0; connect(pane, true); });
    el.addEventListener('mousedown', () => focusPane(pane, false));
    return pane;
  }

  // GPU rendering on desktops; phones and tablets keep the DOM renderer
  // (high-DPR WebGL canvases there can stay blank or get evicted).
  const coarse = () => matchMedia('(pointer: coarse)').matches;
  function gpu(pane) {
    if (pane.gl || !prefs.gpu || coarse()) return;
    try {
      const gl = new WebglAddon.WebglAddon();
      gl.onContextLoss(() => { gl.dispose(); pane.gl = null; }); // falls back to the DOM renderer
      pane.term.loadAddon(gl); pane.gl = gl;
    } catch { pane.gl = null; }
  }
  function setGpu(on) {
    prefs.gpu = on; write(PREFS, prefs);
    for (const t of tabs) for (const p of t.panes) { if (on) gpu(p); else if (p.gl) { p.gl.dispose(); p.gl = null; } }
  }

  function send(pane, d) {
    const m = pane.mods;
    if (m.ctrl || m.alt) {
      if (m.ctrl && d.length === 1) { const c = d.toUpperCase().charCodeAt(0); if (c >= 64 && c < 96) d = String.fromCharCode(c - 64); }
      if (m.alt) d = '\x1b' + d;
      m.ctrl = m.alt = false; paintKeys();
    }
    if (pane.ws?.readyState === 1) pane.ws.send(enc.encode(d));
  }

  function ready(pane) {
    if (pane.ws?.readyState !== 1) return;
    if (pane.pendingCwd) { pane.ws.send(enc.encode(` cd '${pane.pendingCwd.replace(/'/g, `'"'"'`)}' && clear\r`)); pane.pendingCwd = ''; }
    if (pane.pendingCommand) { pane.ws.send(enc.encode(pane.pendingCommand + '\r')); pane.pendingCommand = ''; }
  }

  function done(pane, [, code, secs, ...cmd]) {
    const command = cmd.join(';').trim() || 'El comando';
    const ok = code === '0', dur = Number(secs) >= 60 ? `${Math.round(Number(secs) / 60)} min` : `${secs} s`;
    const visible = !document.hidden && active === pane.tab && activeTabName === 'terminal';
    if (visible) return;
    mark(pane.tab);
    if (!prefs.notify) return;
    const msg = `${ok ? 'Terminó' : 'Falló'} ${command.slice(0, 60)} · ${dur}`;
    toast(msg, ok ? 'ok' : 'warn');
    if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
      try { const n = new Notification(`Terminal · ${tabLabel(pane.tab)}`, { body: msg, tag: 'axon-term-' + pane.session }); n.onclick = () => { window.focus(); goTerminal(); activate(pane.tab); n.close(); }; } catch { /* blocked */ }
    }
  }

  function connect(pane, manual = false) {
    if (pane.closed || pane.ws?.readyState <= 1) return;
    if (!pane.el.offsetWidth) return; // hidden: connect when it becomes visible
    clearTimeout(pane.timer);
    try { pane.fit.fit(); } catch { /* not laid out */ }
    // Reconnecting rebuilds the screen from tmux (history + redraw), so the
    // client buffer starts clean instead of duplicating what was there.
    pane.term.reset();
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const q = pane.exec ? `exec=${encodeURIComponent(pane.exec)}` : `s=${encodeURIComponent(pane.session)}&h=1`;
    const ws = new WebSocket(`${proto}://${location.host}/ws/term?${q}&c=${pane.term.cols}&r=${pane.term.rows}`);
    ws.binaryType = 'arraybuffer';
    const old = pane.ws; pane.ws = ws; if (old) try { old.close(); } catch { /* gone */ }
    overlay(pane, manual || pane.retries ? 'Conectando…' : '', false);
    paintTab(pane.tab);
    ws.onopen = () => { if (pane.ws !== ws) return; pane.retries = 0; overlay(pane, ''); paintTab(pane.tab); };
    ws.onmessage = e => { if (pane.ws === ws) pane.term.write(typeof e.data === 'string' ? e.data : new Uint8Array(e.data)); };
    ws.onclose = () => {
      if (pane.ws !== ws || pane.closed) return;
      paintTab(pane.tab);
      if (pane.exec) { overlay(pane, 'La sesión del contenedor terminó.', false, true); return; }
      const delay = Math.min(30_000, 800 * 2 ** Math.min(pane.retries++, 5));
      overlay(pane, `Sin conexión. Reintentando en ${Math.round(delay / 1000)} s…`, true);
      pane.timer = setTimeout(() => connect(pane), delay);
    };
  }

  function overlay(pane, text, button = false, final = false) {
    const o = pane.el.querySelector('.tx-overlay');
    o.hidden = !text; o.querySelector('span').textContent = text;
    o.querySelector('button').hidden = !button && !final;
    o.querySelector('button').textContent = final ? 'Cerrar panel' : 'Reconectar ahora';
    o.querySelector('button').onclick = final ? () => closePane(pane, true) : () => { pane.retries = 0; connect(pane, true); };
  }

  // A program copied text (OSC 52: Vibe/Claude login links, vim, tmux). The
  // browser often refuses clipboard writes that no click started, so the
  // pane offers buttons — a real click always works — and opens links.
  async function programCopy(pane, text, { open = false } = {}) {
    text = String(text || '').slice(0, 100_000);
    if (!text) return;
    const url = /^https?:\/\/\S+$/.test(text.trim()) ? text.trim() : '';
    if (open && !url) return;
    let copied = false;
    if (!open) try { if (document.hasFocus() && navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); copied = true; } } catch { /* needs a gesture */ }
    if (copied && !url) { toast('Copiado desde la terminal', 'ok', '', 1800); return; }
    const box = pane.el.querySelector('.tx-notice');
    box.innerHTML = `<div><strong>${open ? 'El programa quiere abrir un link' : url ? 'El programa copió un link' : 'El programa quiere copiar texto'}</strong><span>${esc(url || text.slice(0, 160))}</span>${copied ? '<small>Ya está en tu portapapeles.</small>' : ''}</div>
      <span class="tx-notice-actions">${url ? `<button type="button" class="btn-primary" data-n="open">${icon('external-link')} Abrir link</button>` : ''}<button type="button" class="btn-secondary" data-n="copy">${icon('copy')} Copiar</button><button type="button" class="tx-icon" data-n="close" aria-label="Cerrar aviso">${icon('x')}</button></span>`;
    box.hidden = false; refreshIcons();
    clearTimeout(box.timer); box.timer = setTimeout(() => { box.hidden = true; }, 120_000);
    box.onclick = e => {
      const b = e.target.closest('[data-n]'); if (!b) return;
      if (b.dataset.n === 'open') AxonTerminalTools.open(url);
      if (b.dataset.n === 'copy') AxonTerminalTools.copy(text);
      box.hidden = true; pane.term.focus();
    };
  }

  function clear(pane) { pane.term.clear(); send(pane, '\x0c'); }

  // ---------- tabs ----------
  function tabLabel(tab) {
    if (tab.custom) return tab.custom;
    const p = tab.focus || tab.panes[0]; if (!p) return 'Terminal';
    if (p.label) return p.label;
    if (p.title && !SHELLS.has(p.title.split(/[ /]/).pop())) return p.title;
    if (p.cwd) return p.cwd === '/' ? '/' : p.cwd.replace(/\/+$/, '').split('/').pop() || '~';
    return 'Terminal';
  }

  function makeTab(opts = {}) {
    const tab = { id: opts.id || 't-' + uid(), custom: opts.custom || '', layout: opts.layout || 'row', panes: [], focus: null, unread: false };
    tab.page = document.createElement('div'); tab.page.className = 'tx-page'; tab.page.dataset.layout = tab.layout;
    tab.btn = document.createElement('div'); tab.btn.className = 'tx-tab'; tab.btn.setAttribute('role', 'tab');
    tab.btn.innerHTML = `<button type="button" class="tx-tab-main"><span class="tx-dot" aria-hidden="true"></span><span class="tx-tab-label"></span></button><button type="button" class="tx-tab-x" aria-label="Cerrar pestaña">${icon('x')}</button>`;
    tab.btn.querySelector('.tx-tab-main').addEventListener('click', () => activate(tab));
    tab.btn.querySelector('.tx-tab-main').addEventListener('dblclick', () => rename(tab));
    tab.btn.querySelector('.tx-tab-main').addEventListener('auxclick', e => { if (e.button === 1) closeTab(tab); });
    tab.btn.querySelector('.tx-tab-x').addEventListener('click', () => closeTab(tab));
    tab.btn.addEventListener('contextmenu', e => {
      e.preventDefault();
      showCtxMenu([
        { icon: 'pencil', label: 'Renombrar', run: () => rename(tab) },
        { icon: 'copy-plus', label: 'Duplicar en la misma carpeta', run: () => openTab({ cwd: (tab.focus || tab.panes[0])?.cwd }) },
        { icon: 'x', label: 'Cerrar pestaña', run: () => closeTab(tab) },
      ], e.clientX, e.clientY);
    });
    $('#tab-terminal .tx-tabs').append(tab.btn);
    $('#tab-terminal .tx-pages').append(tab.page);
    tabs.push(tab);
    refreshIcons();
    return tab;
  }

  function addPane(tab, opts, after) {
    const pane = makePane(tab, opts);
    const i = after ? tab.panes.indexOf(after) + 1 : tab.panes.length;
    tab.panes.splice(i, 0, pane);
    tab.page.insertBefore(pane.el, tab.page.children[i] || null);
    tab.page.dataset.count = String(tab.panes.length); tab.page.style.setProperty('--n', String(tab.panes.length));
    tab.focus = pane;
    return pane;
  }

  function openTab(opts = {}) {
    build();
    const tab = makeTab({ custom: opts.custom });
    addPane(tab, opts);
    activate(tab);
    save();
    return tab;
  }

  function activate(tab) {
    if (!tab) return;
    active = tab;
    for (const t of tabs) {
      const on = t === tab;
      t.page.classList.toggle('active', on); t.btn.classList.toggle('active', on);
      t.btn.setAttribute('aria-selected', String(on));
    }
    tab.unread = false; paintTab(tab);
    tab.btn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    requestAnimationFrame(() => {
      for (const p of tab.panes) { try { p.fit.fit(); } catch { /* hidden */ } if (!p.ws || p.ws.readyState > 1) connect(p); }
      (tab.focus || tab.panes[0])?.term.focus();
    });
    save();
  }

  function focusPane(pane, focus = true) {
    const tab = pane.tab; tab.focus = pane;
    for (const p of tab.panes) p.el.classList.toggle('focused', p === pane && tab.panes.length > 1);
    paintTab(tab);
    if (focus) pane.term.focus();
  }

  function split(dir, from) {
    const tab = active; if (!tab) return openTab();
    if (tab.panes.length >= MAX_PANES) { toast(`Máximo ${MAX_PANES} paneles por pestaña`, 'warn'); return; }
    if (tab.panes.length === 1) { tab.layout = dir; tab.page.dataset.layout = dir; }
    const base = from || tab.focus || tab.panes[0];
    const pane = addPane(tab, { cwd: base?.cwd }, base);
    requestAnimationFrame(() => { for (const p of tab.panes) { try { p.fit.fit(); } catch { /* */ } } connect(pane); focusPane(pane); });
    save();
  }

  async function closePane(pane, force = false) {
    const tab = pane.tab;
    if (tab.panes.length === 1) return closeTab(tab, force);
    if (!force && busy(pane) && !(await confirmDialog('Cerrar panel', `Hay un programa corriendo (${pane.title}). Se cierra la sesión y el programa termina.`, 'Cerrar panel'))) return;
    dispose(pane, true);
    tab.panes.splice(tab.panes.indexOf(pane), 1);
    tab.page.dataset.count = String(tab.panes.length); tab.page.style.setProperty('--n', String(tab.panes.length));
    focusPane(tab.panes[0]);
    requestAnimationFrame(() => tab.panes.forEach(p => { try { p.fit.fit(); } catch { /* */ } }));
    save();
  }

  const busy = pane => pane.ws?.readyState === 1 && pane.title && !SHELLS.has(pane.title.split(/[ /]/).pop());

  async function closeTab(tab, force = false) {
    const running = tab.panes.filter(busy);
    if (!force && (running.length || tab.panes.some(p => p.exec)) && !(await confirmDialog('Cerrar pestaña', running.length ? `Hay programas corriendo (${running.map(p => p.title).join(', ')}). Se cierran sus sesiones.` : 'Se cierra la sesión del contenedor.', 'Cerrar pestaña'))) return;
    for (const p of tab.panes) dispose(p, true);
    tab.page.remove(); tab.btn.remove();
    const i = tabs.indexOf(tab); tabs.splice(i, 1);
    if (active === tab) { active = null; activate(tabs[Math.min(i, tabs.length - 1)]); }
    if (!tabs.length && activeTabName === 'terminal') openTab();
    save();
  }

  function dispose(pane, kill) {
    pane.closed = true; clearTimeout(pane.timer); clearTimeout(pane.resizeTimer);
    try { pane.ws?.close(); } catch { /* gone */ }
    pane.term.dispose(); pane.el.remove();
    if (kill && !pane.exec) api(`/api/term/${encodeURIComponent(pane.session)}`, { method: 'DELETE' }).catch(() => {});
  }

  function rename(tab) {
    const label = tab.btn.querySelector('.tx-tab-label');
    const input = document.createElement('input');
    input.className = 'tx-rename'; input.value = tabLabel(tab); input.maxLength = 40; input.setAttribute('aria-label', 'Nombre de la pestaña');
    label.replaceWith(input); input.select();
    const finish = keep => { tab.custom = keep ? input.value.trim().slice(0, 40) : tab.custom; input.replaceWith(label); paintTab(tab); save(); };
    input.addEventListener('keydown', e => { if (e.key === 'Enter') finish(true); if (e.key === 'Escape') finish(false); e.stopPropagation(); });
    input.addEventListener('blur', () => finish(true), { once: true });
  }

  function mark(tab) { if (tab !== active || document.hidden || activeTabName !== 'terminal') { tab.unread = true; paintTab(tab); } }

  function paintTab(tab) {
    if (!tab?.btn) return;
    const label = tabLabel(tab), p = tab.focus || tab.panes[0];
    const online = tab.panes.every(x => x.ws?.readyState === 1), connecting = tab.panes.some(x => x.ws?.readyState === 0);
    tab.btn.querySelector('.tx-tab-label').textContent = label;
    tab.btn.querySelector('.tx-dot').dataset.state = tab.unread ? 'unread' : online ? 'ok' : connecting ? 'wait' : 'off';
    tab.btn.title = [label, p?.cwd, p?.exec ? 'Contenedor: ' + p.exec : '', tab.panes.length > 1 ? `${tab.panes.length} paneles` : '', 'Doble clic para renombrar'].filter(Boolean).join('\n');
    if (tab === active) document.title = `${label} · Terminal · AXON`;
  }

  // ---------- persistence ----------
  function save() {
    if (!restored) return;
    write(STORE, { active: active?.id || null, tabs: tabs.filter(t => t.panes.some(p => !p.exec)).map(t => ({ id: t.id, custom: t.custom, layout: t.layout, panes: t.panes.filter(p => !p.exec).map(p => ({ session: p.session, label: p.label, cwd: p.cwd })) })) });
  }

  function restore() {
    if (restored) return; restored = true; build();
    let state = read(STORE, null);
    if (!state?.tabs) {
      const legacy = read(LEGACY, []);
      state = { tabs: (Array.isArray(legacy) ? legacy : []).filter(n => /^[a-zA-Z0-9_-]{1,32}$/.test(n)).map(n => ({ panes: [{ session: n }] })) };
    }
    for (const t of state.tabs.slice(0, 30)) {
      const panes = (t.panes || []).filter(p => /^[a-zA-Z0-9_-]{1,32}$/.test(p.session || '')).slice(0, MAX_PANES);
      if (!panes.length) continue;
      const tab = makeTab(t);
      for (const p of panes) addPane(tab, { session: p.session, label: p.label, cwd: p.cwd });
      tab.focus = tab.panes[0];
      for (const p of tab.panes) { p.pendingCwd = ''; paintTab(tab); }
    }
    activate(tabs.find(t => t.id === state.active) || tabs[0]);
    if (!tabs.length) openTab();
    save();
  }

  // ---------- search ----------
  function wireSearch(bar) {
    const input = bar.querySelector('input[type=search]'), count = bar.querySelector('.tx-search-count');
    const opts = () => {
      const o = { caseSensitive: bar.querySelector('[data-opt=caseSensitive]').checked, regex: bar.querySelector('[data-opt=regex]').checked, incremental: false };
      const accent = css('--accent') || '#89dbc3';
      o.decorations = { matchBackground: accent + '40', matchBorder: accent + '00', matchOverviewRuler: accent, activeMatchBackground: accent + 'aa', activeMatchBorder: accent, activeMatchColorOverviewRuler: accent };
      return o;
    };
    const run = (back = false, incremental = false) => {
      const pane = active?.focus; if (!pane) return;
      if (!input.value) { pane.search.clearDecorations(); count.textContent = ''; return; }
      try { const o = { ...opts(), incremental }; back ? pane.search.findPrevious(input.value, o) : pane.search.findNext(input.value, o); }
      catch { count.textContent = 'Expresión inválida'; }
    };
    bar.hookCount = pane => pane.search.onDidChangeResults?.(r => {
      if (active?.focus !== pane) return;
      count.textContent = !input.value ? '' : r.resultCount ? `${r.resultIndex + 1} de ${r.resultCount}` : 'Sin resultados';
    });
    input.addEventListener('input', () => run(false, true));
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); run(e.shiftKey); }
      if (e.key === 'Escape') { e.preventDefault(); toggleSearch(false); }
    });
    bar.addEventListener('change', () => run(false, true));
    bar.addEventListener('click', e => {
      const b = e.target.closest('[data-search]'); if (!b) return;
      if (b.dataset.search === 'close') toggleSearch(false); else run(b.dataset.search === 'prev');
    });
  }

  function toggleSearch(open) {
    const bar = $('#tab-terminal .tx-search'), input = bar.querySelector('input[type=search]');
    const pane = active?.focus;
    bar.hidden = !open;
    if (open) {
      if (pane && !pane.searchHooked) { pane.searchHooked = true; bar.hookCount(pane); }
      const sel = pane?.term.getSelection(); if (sel && !sel.includes('\n')) input.value = sel;
      input.focus(); input.select();
    } else { for (const t of tabs) for (const p of t.panes) p.search.clearDecorations(); pane?.term.focus(); }
    fitActive();
  }

  // ---------- shortcuts ----------
  // Return true when AXON handled the key (xterm then ignores it).
  function shortcut(e, pane) {
    if (e.type !== 'keydown') return false;
    const k = e.key.toLowerCase(), cs = e.ctrlKey && e.shiftKey && !e.altKey;
    if (cs && k === 't') { openTab({ cwd: pane?.cwd }); return true; }
    if (cs && k === 'w') { if (pane) closePane(pane); return true; }
    if (cs && k === 'd') { split('row', pane); return true; }
    if (cs && k === 'e') { split('col', pane); return true; }
    if (cs && k === 'f') { toggleSearch(true); return true; }
    if (cs && k === 'k') { if (pane) clear(pane); return true; }
    if (cs && (e.code === 'Equal' || e.code === 'NumpadAdd')) { setFont(prefs.font + 1); return true; }
    if (cs && (e.code === 'Minus' || e.code === 'NumpadSubtract')) { setFont(prefs.font - 1); return true; }
    if (cs && e.code === 'Digit0') { setFont(14); return true; }
    if (e.ctrlKey && !e.shiftKey && (k === 'pageup' || k === 'pagedown')) { const i = tabs.indexOf(active); activate(tabs[(i + (k === 'pageup' ? -1 : 1) + tabs.length) % tabs.length]); return true; }
    if (e.altKey && e.shiftKey && k.startsWith('arrow') && active && active.panes.length > 1) {
      const i = active.panes.indexOf(active.focus), n = active.panes.length;
      focusPane(active.panes[(i + (k === 'arrowleft' || k === 'arrowup' ? -1 : 1) + n) % n]); return true;
    }
    return false;
  }

  function setFont(n) {
    prefs.font = clampFont(n); write(PREFS, prefs);
    try { localStorage.setItem('axon:terminal-font', String(prefs.font)); } catch { /* */ }
    for (const t of tabs) for (const p of t.panes) p.term.options.fontSize = prefs.font;
    fitActive();
    toast(`Tamaño de letra: ${prefs.font}`, 'ok', '', 1500);
  }

  function applyPrefs() {
    for (const t of tabs) for (const p of t.panes) { p.term.options.cursorStyle = prefs.cursor; p.term.options.cursorBlink = prefs.blink; }
    write(PREFS, prefs);
  }

  function fitActive() {
    if (!active || activeTabName !== 'terminal') return;
    for (const p of active.panes) { try { p.fit.fit(); } catch { /* hidden */ } }
  }

  // ---------- menus ----------
  function showMenu(btn) {
    const r = btn.getBoundingClientRect(), p = active?.focus;
    showCtxMenu([
      { icon: 'a-arrow-up', label: `Letra más grande (${prefs.font})`, run: () => setFont(prefs.font + 1) },
      { icon: 'a-arrow-down', label: 'Letra más chica', run: () => setFont(prefs.font - 1) },
      { icon: 'text-cursor', label: `Cursor: ${{ bar: 'barra', block: 'bloque', underline: 'subrayado' }[prefs.cursor]}`, run: () => { prefs.cursor = { bar: 'block', block: 'underline', underline: 'bar' }[prefs.cursor]; applyPrefs(); } },
      { icon: 'toggle-left', checked: prefs.blink, label: 'Cursor parpadeante', run: () => { prefs.blink = !prefs.blink; applyPrefs(); } },
      { icon: 'toggle-left', checked: prefs.copyOnSelect, label: 'Copiar al seleccionar', run: () => { prefs.copyOnSelect = !prefs.copyOnSelect; applyPrefs(); } },
      { icon: 'toggle-left', checked: prefs.notify, label: 'Avisar cuando termina un comando largo', run: async () => {
        prefs.notify = !prefs.notify; applyPrefs();
        if (prefs.notify && 'Notification' in window && Notification.permission === 'default') { try { await Notification.requestPermission(); } catch { /* */ } }
      } },
      { icon: 'toggle-left', checked: prefs.gpu, label: 'Aceleración gráfica (GPU)', hint: 'Más fluida. Desactivala si ves la terminal en blanco o con glitches.', run: () => setGpu(!prefs.gpu) },
      { icon: 'copy', label: 'Copiar todo el historial', disabled: !p, run: () => copyAll(p) },
      { icon: 'clipboard-paste', label: 'Pegar', disabled: !p, run: () => AxonTerminalTools.paste(p.term) },
      { icon: 'eraser', label: 'Limpiar pantalla (Ctrl+Shift+K)', disabled: !p, run: () => clear(p) },
      { icon: 'refresh-cw', label: 'Reconectar', disabled: !p, run: () => { for (const x of active.panes) { x.retries = 0; try { x.ws?.close(); } catch { /* */ } x.ws = null; connect(x, true); } } },
      { icon: 'keyboard', label: 'Atajos de teclado', run: showHelp },
    ], r.left, r.bottom + 4);
  }

  function copyAll(pane) {
    const b = pane.term.buffer.active, lines = [];
    for (let i = 0; i < b.length; i++) lines.push(b.getLine(i)?.translateToString(true) || '');
    while (lines.length && !lines[lines.length - 1]) lines.pop();
    AxonTerminalTools.copy(lines.join('\n'));
  }

  function showHelp() {
    const rows = [['Ctrl+Shift+T', 'Nueva pestaña'], ['Ctrl+Shift+W', 'Cerrar panel'], ['Ctrl+Shift+D / E', 'Dividir a la derecha / abajo'], ['Alt+Shift+Flechas', 'Cambiar de panel'],
      ['Ctrl+RePág / AvPág', 'Pestaña anterior / siguiente'], ['Ctrl+Shift+F', 'Buscar'], ['Ctrl+Shift+C / V', 'Copiar / pegar'], ['Ctrl+C con selección', 'Copiar'],
      ['Ctrl+Shift+K', 'Limpiar pantalla'], ['Ctrl+Shift+ + / − / 0', 'Tamaño de letra'], ['Doble clic en la pestaña', 'Renombrar'], ['Shift+arrastrar', 'Seleccionar en programas que usan el mouse']];
    const d = document.createElement('dialog'); d.className = 'tx-dialog';
    d.innerHTML = `<h3>Atajos de la terminal</h3><dl>${rows.map(([k, v]) => `<dt><kbd>${esc(k)}</kbd></dt><dd>${esc(v)}</dd>`).join('')}</dl><div class="modal-actions"><button class="btn-primary" type="button">Listo</button></div>`;
    d.querySelector('button').onclick = () => d.close(); d.addEventListener('close', () => { d.remove(); active?.focus?.term.focus(); });
    document.body.append(d); d.showModal();
  }

  async function showSessions(btn) {
    let data;
    try { data = await api('/api/term/sessions', { fresh: true }); } catch (err) { errToast(err); return; }
    const open = new Set(tabs.flatMap(t => t.panes.map(p => p.session)));
    const rows = (data.sessions || []).sort((a, b) => b.activity - a.activity);
    const ago = s => { const m = Math.max(0, Math.round((Date.now() / 1000 - s) / 60)); return m < 1 ? 'recién' : m < 60 ? `hace ${m} min` : m < 1440 ? `hace ${Math.round(m / 60)} h` : `hace ${Math.round(m / 1440)} d`; };
    const d = document.createElement('dialog'); d.className = 'tx-dialog tx-sessions';
    d.innerHTML = `<h3>Sesiones en el servidor</h3><p class="listener-note">Siguen vivas aunque cierres el navegador. Podés retomarlas o cerrarlas.</p>
      <div class="tx-session-list">${rows.length ? rows.map(s => `<div class="tx-session" data-name="${esc(s.name)}">
        <div><strong>${esc(s.command && !SHELLS.has(s.command) ? s.command : (s.cwd.split('/').pop() || s.name))}</strong>
        <small>${esc(s.cwd.replace(/^\/home\/[^/]+/, '~'))} · ${esc(ago(s.activity))}${open.has(s.name) ? ' · abierta acá' : s.attached ? ' · abierta en otro lado' : ''}</small></div>
        <span>${open.has(s.name) ? `<button class="btn-secondary" data-go>Ir</button>` : `<button class="btn-secondary" data-open>Abrir</button>`}<button class="btn-secondary" data-kill>Cerrar</button></span></div>`).join('') : '<p class="listener-note">No hay sesiones abiertas.</p>'}</div>
      <div class="modal-actions">${rows.length > 1 ? '<button class="btn-secondary" data-kill-idle>Cerrar las que no están abiertas acá</button>' : ''}<button class="btn-primary" data-close>Listo</button></div>`;
    d.addEventListener('click', async e => {
      const row = e.target.closest('.tx-session'), name = row?.dataset.name;
      if (e.target.closest('[data-close]')) d.close();
      else if (e.target.closest('[data-open]')) { d.close(); openTermTab(name); }
      else if (e.target.closest('[data-go]')) { d.close(); const t = tabs.find(t => t.panes.some(p => p.session === name)); activate(t); }
      else if (e.target.closest('[data-kill]')) {
        const t = tabs.find(t => t.panes.some(p => p.session === name));
        if (t) { const p = t.panes.find(p => p.session === name); await closePane(p); } else await api(`/api/term/${encodeURIComponent(name)}`, { method: 'DELETE' }).catch(errToast);
        row.remove();
      } else if (e.target.closest('[data-kill-idle]')) {
        const idle = rows.filter(s => !open.has(s.name));
        if (!idle.length || !(await confirmDialog('Cerrar sesiones', `Se cierran ${idle.length} sesiones que no están abiertas en este navegador.`, 'Cerrar sesiones'))) return;
        await Promise.all(idle.map(s => api(`/api/term/${encodeURIComponent(s.name)}`, { method: 'DELETE' }).catch(() => {})));
        d.close(); toast(`${idle.length} sesiones cerradas`, 'ok');
      }
    });
    d.addEventListener('close', () => { d.remove(); btn.focus(); });
    document.body.append(d); d.showModal();
  }

  // ---------- touch keys ----------
  const KEYS = [['Esc', '\x1b'], ['Tab', '\t'], ['Ctrl', 'ctrl'], ['Alt', 'alt'], ['←', '\x1b[D'], ['↓', '\x1b[B'], ['↑', '\x1b[A'], ['→', '\x1b[C'],
    ['|', '|'], ['~', '~'], ['/', '/'], ['-', '-'], ['Home', '\x1b[H'], ['End', '\x1b[F'], ['RePág', '\x1b[5~'], ['AvPág', '\x1b[6~'], ['^C', '\x03']];
  function buildKeys(bar) {
    for (const [label, key] of KEYS) {
      const b = document.createElement('button'); b.type = 'button'; b.textContent = label; b.dataset.key = key;
      b.addEventListener('pointerdown', e => e.preventDefault()); // keep the soft keyboard open
      b.addEventListener('click', () => {
        const p = active?.focus; if (!p) return;
        if (key === 'ctrl' || key === 'alt') { p.mods[key] = !p.mods[key]; paintKeys(); }
        else send(p, key);
        p.term.focus();
      });
      bar.append(b);
    }
    const coarse = matchMedia('(pointer: coarse)');
    const sync = () => { bar.hidden = !coarse.matches; fitActive(); };
    coarse.addEventListener('change', sync); sync();
  }
  function paintKeys() {
    const m = active?.focus?.mods || {};
    document.querySelectorAll('#tab-terminal .tx-keys [data-key]').forEach(b => b.classList.toggle('on', !!m[b.dataset.key]));
  }

  // ---------- public API (used across AXON) ----------
  function goTerminal() { document.querySelector('.tab-btn[data-tab="terminal"]')?.click(); }
  function findSession(name) { for (const t of tabs) for (const p of t.panes) if (p.session === name) return p; return null; }

  async function ensure() {
    await Promise.all([AxonAssets.terminal(), window.AxonTerminalTools ? null : AxonAssets.features()]);
    restore();
  }

  window.openTermTab = async (name, cwd, opts = {}) => {
    if (cwd && !opts.exec) { try { await api('/api/files?path=' + encodeURIComponent(cwd)); } catch (e) { errToast(e); return; } }
    try { await ensure(); } catch (err) { errToast(err); return; }
    const existing = name && findSession(name);
    if (existing) { activate(existing.tab); focusPane(existing); return existing; }
    return openTab({ session: name, cwd, label: opts.label, command: opts.command, exec: opts.exec });
  };
  window.openTerm = cwd => { goTerminal(); if (cwd) openTermTab(newSession(), cwd); else ensure().catch(errToast); };
  window.openTermCmd = async (cmd, opts = {}) => {
    goTerminal();
    if (opts.session) return openTermTab(opts.session, null, { label: opts.label });
    return openTermTab(newSession(), null, { ...opts, command: cmd });
  };
  window.openTermExec = async (id, name) => {
    if (!(await confirmDialog('Terminal en contenedor', `Se abre una shell interactiva (docker exec) en ${name || id}.`, 'Abrir terminal'))) return;
    goTerminal();
    const label = (name || id).length > 20 ? `${(name || id).slice(0, 19)}…` : (name || id);
    return openTermTab(`pm-exec-${uid()}`, '', { exec: id, label });
  };
  let flight = null;
  loaders.terminal = () => flight ??= ensure().then(() => { if (!tabs.length) openTab(); else activate(active || tabs[0]); }).catch(errToast).finally(() => { flight = null; });

  document.addEventListener('axon:theme', () => { for (const t of tabs) for (const p of t.panes) { p.term.options.theme = theme(); p.term.options.fontFamily = fontFamily(); } fitActive(); });
  document.addEventListener('axon:terminal-font', e => { prefs.font = clampFont(e.detail); for (const t of tabs) for (const p of t.panes) p.term.options.fontSize = prefs.font; fitActive(); write(PREFS, prefs); });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden || activeTabName !== 'terminal' || !active) return;
    active.unread = false; paintTab(active);
    for (const p of active.panes) if (!p.ws || p.ws.readyState > 1) { p.retries = 0; connect(p); }
  });
  document.addEventListener('axon:section', e => { if (e.detail === 'terminal' && active) requestAnimationFrame(() => activate(active)); });
  $('#term-btn')?.addEventListener('click', () => openTerm());

  window.AxonTerminal = { tabs, open: openTab, split, theme, prefs };
})();
