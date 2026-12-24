/* AXON — Cola global de subidas (Archivos + Biblioteca).
   Un solo dock compartido: los archivos nuevos se ENCOLAN aunque ya haya
   una subida en curso, con progreso por archivo, velocidad, ETA, cancelación
   individual/global y reintento. La subida en sí la hace el módulo llamador
   vía run({ signal, onProgress }) — el dock solo orquesta y muestra.

   Un job con `batch` ({ maxFiles, maxBytes, run }) no se sube solo: el dock
   junta los del mismo batch en un paquete y llama a
   batch.run(datos, { signal, onProgress }), que devuelve un resultado
   { ok, value | error } por archivo. Cada archivo conserva su fila y estado.

   Tiene que aguantar carpetas de miles de archivos: encolar es O(1), se pinta
   una vez por frame y sólo existen en el DOM las filas visibles (MAX_ROWS).
   Pintar todo en cada alta congelaba la pestaña y agotaba la memoria. */
(() => {
  'use strict';

  if (window.AxonUploadDock) return; // already injected

  const MAX_ACTIVE = 2; // dos envíos a la vez — serial desperdiciaba ancho de banda
  const MAX_ROWS = 50;
  const TOP_ERRORS = 20; // filas reservadas arriba para los errores
  const MAX_SKIPPED = 200; // cuánto mirar adelante para completar un paquete
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtSize = (n) => {
    if (!Number.isFinite(n) || n <= 0) return '0 B';
    const u = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
    return `${(n / 1024 ** i).toFixed(i ? 1 : 0)} ${u[i]}`;
  };
  const fmtEta = (s) => (!Number.isFinite(s) || s < 0 ? '' : s < 90 ? `${Math.max(1, Math.ceil(s))}s` : `${Math.round(s / 60)}m`);
  const ic = (name, cls = '') => `<i data-lucide="${esc(name)}" class="lucide-icon${cls ? ' ' + cls : ''}"></i>`;

  // ---------- Estado ----------
  let items = []; // orden de llegada
  const queued = new Set(); // FIFO: un Set conserva el orden de alta
  const active = new Set(); // archivos viajando ahora
  const units = new Set(); // envíos en curso: un archivo, o un paquete
  let pumpPending = false;
  const preps = new Set(); // lotes que todavía se están preparando
  let shown = []; // ítems con fila en el DOM
  let seq = 0;
  let expanded = false;
  let everShown = false;
  let collapseTimer = 0;
  let hideTimer = 0;
  let rafId = 0;

  // ---------- DOM ----------
  let root, pillEl, pillText, pillSub, pillBarI, panelEl, headTitle, headSub, gbarI,
    listEl, moreEl, footEl, clearBtn, retryBtn, cancelAllBtn, collapseBtn, closeBtn;

  function build() {
    if (root) return;
    root = document.createElement('div');
    root.id = 'axon-updock';
    root.hidden = true;
    root.innerHTML = `
      <button type="button" class="upd-pill" id="upd-pill" aria-expanded="false" aria-controls="upd-panel">
        <span class="upd-pill-ic">${ic('upload', 'upd-spin')}</span>
        <span class="upd-pill-txt"><b id="upd-pill-text"></b><span id="upd-pill-sub"></span></span>
        <span class="upd-pill-bar"><i id="upd-pill-bar-i"></i></span>
      </button>
      <div class="upd-panel hidden" id="upd-panel" role="region" aria-label="Progreso de subidas">
        <div class="upd-head">
          <div class="upd-head-t">
            <b id="upd-title">Subiendo</b>
            <span id="upd-sub"></span>
          </div>
          <div class="upd-head-actions">
            <button type="button" class="icon-btn" id="upd-collapse" title="Minimizar" aria-label="Minimizar">${ic('chevron-down')}</button>
            <button type="button" class="icon-btn" id="upd-cancel-all" title="Cancelar todo" aria-label="Cancelar todo">${ic('x')}</button>
            <button type="button" class="icon-btn hidden" id="upd-close" title="Cerrar" aria-label="Cerrar">${ic('x')}</button>
          </div>
        </div>
        <div class="upd-gbar"><i id="upd-gbar-i"></i></div>
        <div class="upd-list" id="upd-list"></div>
        <div class="upd-more hidden" id="upd-more"></div>
        <div class="upd-foot hidden" id="upd-foot">
          <button type="button" class="btn-secondary" id="upd-retry">${ic('rotate-ccw')}<span>Reintentar</span></button>
          <button type="button" class="btn-secondary" id="upd-clear">${ic('check')}<span>Limpiar</span></button>
        </div>
      </div>`;
    document.body.appendChild(root);
    pillEl = root.querySelector('#upd-pill');
    pillText = root.querySelector('#upd-pill-text');
    pillSub = root.querySelector('#upd-pill-sub');
    pillBarI = root.querySelector('#upd-pill-bar-i');
    panelEl = root.querySelector('#upd-panel');
    headTitle = root.querySelector('#upd-title');
    headSub = root.querySelector('#upd-sub');
    gbarI = root.querySelector('#upd-gbar-i');
    listEl = root.querySelector('#upd-list');
    moreEl = root.querySelector('#upd-more');
    footEl = root.querySelector('#upd-foot');
    clearBtn = root.querySelector('#upd-clear');
    retryBtn = root.querySelector('#upd-retry');
    cancelAllBtn = root.querySelector('#upd-cancel-all');
    collapseBtn = root.querySelector('#upd-collapse');
    closeBtn = root.querySelector('#upd-close');

    pillEl.addEventListener('click', () => setExpanded(!expanded));
    collapseBtn.addEventListener('click', (e) => { e.stopPropagation(); setExpanded(!expanded); });
    cancelAllBtn.addEventListener('click', () => cancelAll());
    closeBtn.addEventListener('click', () => hide(true));
    clearBtn.addEventListener('click', () => {
      removeWhere((it) => it.state === 'done' || it.state === 'cancel');
      paint();
    });
    retryBtn.addEventListener('click', () => {
      for (const it of items) if (it.state === 'err' || it.state === 'cancel') retryItem(it);
    });

    // Los toasts viven abajo a la derecha: se corren arriba del dock.
    new ResizeObserver(() => {
      document.documentElement.style.setProperty('--updock-h', root.hidden ? '0px' : `${root.offsetHeight + 12}px`);
    }).observe(root);
  }

  function setExpanded(v) {
    expanded = v;
    root.classList.toggle('is-expanded', v);
    pillEl.setAttribute('aria-expanded', String(v));
    panelEl.classList.toggle('hidden', !v);
    collapseBtn.innerHTML = ic(v ? 'chevron-up' : 'chevron-down');
    if (typeof refreshIcons === 'function') refreshIcons(root);
  }

  // ---------- Ítems ----------
  function enqueue(job) {
    build();
    wake();
    const it = {
      id: ++seq,
      group: job.group || '',
      name: job.name || 'archivo',
      size: Number(job.size) || 0,
      run: job.run,
      batch: job.batch || null,
      data: job.data,
      state: 'queue',
      frac: 0,
      error: '',
      resolve: null,
      reject: null,
      unit: null,
      el: null,
      ui: null,
    };
    it.promise = new Promise((res, rej) => { it.resolve = res; it.reject = rej; });
    items.push(it);
    queued.add(it);
    render(); // nunca paint() acá: llegan miles de altas en el mismo tick
    schedulePump();
    return it.promise;
  }

  // Trabajo previo a encolar (leer una carpeta, comparar con el destino). Se
  // muestra al instante, para que soltar algo nunca parezca no hacer nada.
  // Cancelar desde el dock aborta handle.signal; handle.done() lo cierra.
  function prepare(message) {
    build();
    const prep = { message: String(message || ''), ctrl: new AbortController() };
    preps.add(prep);
    wake();
    setExpanded(true);
    paint();
    return {
      signal: prep.ctrl.signal,
      update(text) { prep.message = String(text || ''); render(); },
      done() {
        if (!preps.delete(prep)) return;
        paint();
        idle();
      },
    };
  }

  function wake() {
    clearTimeout(collapseTimer);
    clearTimeout(hideTimer);
    const wasHidden = root.hidden;
    root.hidden = false;
    if (!everShown) { everShown = true; setExpanded(true); }
    else if (wasHidden && typeof refreshIcons === 'function') refreshIcons(root);
  }

  function buildRow(it) {
    const row = document.createElement('div');
    row.className = 'upd-item';
    row.innerHTML = `
      <span class="upd-item-ic">${ic('file')}</span>
      <div class="upd-item-m">
        <span class="upd-item-n"></span>
        <span class="upd-item-s"></span>
        <div class="upd-item-bar"><i></i></div>
      </div>
      <span class="upd-item-chip"></span>
      <button type="button" class="icon-btn upd-item-act" aria-label=""></button>`;
    it.el = row;
    it.ui = {
      icon: row.querySelector('.upd-item-ic'),
      name: row.querySelector('.upd-item-n'),
      stat: row.querySelector('.upd-item-s'),
      bar: row.querySelector('.upd-item-bar i'),
      chip: row.querySelector('.upd-item-chip'),
      act: row.querySelector('.upd-item-act'),
    };
    it.ui.name.textContent = it.name;
    it.ui.name.title = it.name;
    it.ui.act.addEventListener('click', () => {
      if (it.state === 'err' || it.state === 'cancel') retryItem(it);
      else if (it.state === 'queue' || it.state === 'up') cancelItem(it);
      else if (it.state === 'done') { removeItem(it); paint(); }
    });
  }

  function dropRow(it) {
    it.el?.remove();
    it.el = it.ui = null;
  }

  const CHIP = {
    queue: ['En cola', ''],
    up: ['Subiendo', 'up'],
    done: ['Listo', 'ok'],
    err: ['Error', 'err'],
    cancel: ['Cancelada', ''],
  };
  const ROW_ICON = { queue: 'clock', up: 'upload', done: 'check', err: 'alert-triangle', cancel: 'ban' };
  const ACT_ICON = { queue: 'x', up: 'x', done: 'x', err: 'rotate-ccw', cancel: 'rotate-ccw' };

  function syncRow(it) {
    // Progreso: solo texto y barra (barato, corre por frame).
    const stat = it.state === 'err' ? `${fmtSize(it.size)} · ${it.error || 'Error'}`
      : it.state === 'cancel' ? `${fmtSize(it.size)} · Cancelada`
      : it.state === 'done' ? `${fmtSize(it.size)} · Completado`
      : it.state === 'queue' ? `${fmtSize(it.size)} · Esperando turno`
      : `${fmtSize(it.frac * it.size)} de ${fmtSize(it.size)}${it.unit?.items.length === 1 && it.unit.speed ? ` · ${fmtSize(it.unit.speed)}/s` : ''}`;
    if (it.ui.stat.textContent !== stat) { it.ui.stat.textContent = stat; it.ui.stat.title = it.state === 'err' ? stat : ''; }
    it.ui.bar.style.width = `${(it.frac * 100).toFixed(1)}%`;
    // Estado: reconstruir solo si cambió — el ícono se re-convertiría cada frame.
    if (it.el.dataset.state === it.state) return;
    it.el.dataset.state = it.state;
    const [chip, cls] = CHIP[it.state] || CHIP.queue;
    it.el.className = `upd-item is-${it.state}`;
    it.ui.icon.innerHTML = ic(ROW_ICON[it.state] || 'file');
    it.ui.chip.textContent = chip;
    it.ui.chip.dataset.cls = cls;
    it.ui.act.innerHTML = ic(ACT_ICON[it.state] || 'x');
    it.ui.act.title = it.state === 'err' || it.state === 'cancel' ? 'Reintentar'
      : it.state === 'done' ? 'Quitar de la lista'
      : it.unit?.items.length > 1 ? 'Cancelar este paquete' : 'Cancelar';
    it.ui.act.setAttribute('aria-label', it.ui.act.title);
    if (typeof refreshIcons === 'function') refreshIcons(it.el);
  }

  function removeWhere(match) {
    const kept = [];
    for (const it of items) {
      if (match(it)) dropRow(it);
      else kept.push(it);
    }
    items = kept;
    shown = shown.filter((it) => it.el);
    if (!items.length) hide(false);
  }

  function removeItem(it) {
    removeWhere((other) => other === it);
  }

  function retryItem(it) {
    if (it.state !== 'err' && it.state !== 'cancel') return;
    it.state = 'queue';
    it.frac = 0;
    it.error = '';
    queued.add(it);
    wake();
    render();
    schedulePump();
  }

  function cancelItem(it) {
    if (it.state === 'queue') {
      queued.delete(it);
      it.state = 'cancel';
      const err = new Error('Cancelada'); err.name = 'AbortError'; err.cancelled = true;
      it.reject(err);
      render();
      idle();
    } else if (it.state === 'up') {
      it.unit?.ctrl.abort(); // al terminar el envío quedan como canceladas
    }
  }

  function cancelAll() {
    for (const prep of preps) prep.ctrl.abort();
    preps.clear();
    // Primero la cola: así abortar las activas no arranca la siguiente.
    for (const it of [...queued]) cancelItem(it);
    for (const it of [...active]) cancelItem(it);
    paint();
    idle();
  }

  // ---------- Bomba de la cola ----------
  // Las altas llegan en ráfaga: arrancar recién al terminar la tanda permite
  // armar paquetes completos en vez de uno por archivo.
  function schedulePump() {
    if (pumpPending) return;
    pumpPending = true;
    queueMicrotask(() => { pumpPending = false; pump(); });
  }

  function pump() {
    while (units.size < MAX_ACTIVE && queued.size) startUnit(takeNext());
  }

  function takeNext() {
    const first = queued.values().next().value;
    const batch = first.batch;
    if (!batch) return [first];
    const group = [];
    let bytes = 0, skipped = 0;
    for (const it of queued) {
      // Un archivo grande intercalado no corta el paquete: sale en el turno siguiente.
      if (it.batch !== batch) { if (++skipped > MAX_SKIPPED) break; continue; }
      if (group.length >= batch.maxFiles || (group.length && bytes + it.size > batch.maxBytes)) break;
      group.push(it);
      bytes += it.size;
    }
    return group;
  }

  const activeCount = () => units.size;

  function startUnit(group) {
    const unit = {
      items: group,
      ctrl: new AbortController(),
      size: group.reduce((a, it) => a + it.size, 0),
      speed: 0,
      _t: Date.now(),
      _sent: 0,
    };
    units.add(unit);
    for (const it of group) {
      queued.delete(it);
      active.add(it);
      it.unit = unit;
      it.state = 'up';
    }
    render();
    const onProgress = (frac) => {
      const done = Math.max(0, Math.min(1, Number(frac) || 0));
      const sent = done * unit.size;
      // Dentro de un paquete los bytes salen en orden.
      let left = sent;
      for (const it of unit.items) {
        const part = Math.min(it.size, left);
        it.frac = it.size ? part / it.size : done;
        left -= part;
      }
      const now = Date.now();
      const dt = (now - unit._t) / 1000;
      if (dt >= 0.4) { // EMA de velocidad — estable y sin ruido por bloque
        const inst = (sent - unit._sent) / dt;
        unit.speed = unit.speed > 0 ? unit.speed * 0.7 + inst * 0.3 : inst;
        unit._t = now;
        unit._sent = sent;
      }
      render();
    };
    const context = { signal: unit.ctrl.signal, onProgress };
    const { batch } = group[0];
    const work = (async () => batch
      ? batch.run(group.map((it) => it.data), context)
      : [{ ok: true, value: await group[0].run(context) }])();
    work.then(
      (results) => finishUnit(unit, (i) => results?.[i] || { ok: false, error: 'El servidor no confirmó este archivo' }),
      (reason) => finishUnit(unit, () => ({ ok: false, reason })),
    );
  }

  function finishUnit(unit, outcome) {
    units.delete(unit);
    unit.items.forEach((it, i) => {
      const result = outcome(i);
      active.delete(it);
      it.unit = null;
      if (result.ok) {
        it.state = 'done';
        it.frac = 1;
        it.resolve(result.value);
        return;
      }
      const err = result.reason || new Error(result.error || 'Error');
      if (unit.ctrl.signal.aborted || err.name === 'AbortError' || err.cancelled) {
        it.state = 'cancel';
        err.cancelled = true;
      } else {
        it.state = 'err';
        it.error = String(err.message || err);
      }
      it.reject(err);
    });
    settle();
  }

  function settle() {
    render();
    pump();
    idle();
  }

  function idle() {
    if (units.size || queued.size || preps.size) return;
    if (!items.length) return hide(false);
    // Todo terminó: sin errores, colapsar y auto-ocultar. Con errores queda
    // abierto para que se vean y se puedan reintentar.
    clearTimeout(collapseTimer);
    clearTimeout(hideTimer);
    if (!items.some((it) => it.state === 'err')) {
      collapseTimer = setTimeout(() => setExpanded(false), 1800);
      hideTimer = setTimeout(() => hide(true), 9000); // auto-ocultar limpiando terminadas
    }
  }

  function hide(clear) {
    clearTimeout(collapseTimer);
    clearTimeout(hideTimer);
    if (!root || units.size || queued.size || preps.size) return;
    root.hidden = true;
    document.documentElement.style.setProperty('--updock-h', '0px');
    if (clear) removeWhere(() => true);
  }

  // ---------- Render ----------
  function render() {
    if (!rafId) rafId = requestAnimationFrame(() => { rafId = 0; paint(); });
  }

  // Con pocos archivos se ven todos; con muchos, lo que importa: errores, en
  // curso, los próximos de la cola y los últimos terminados.
  function pickRows() {
    const errors = items.filter((it) => it.state === 'err');
    const rows = errors.slice(0, TOP_ERRORS);
    const add = (list) => {
      for (const it of list) {
        if (rows.length >= MAX_ROWS) return;
        rows.push(it);
      }
    };
    add(active);
    add(queued);
    for (let i = items.length - 1; i >= 0 && rows.length < MAX_ROWS; i--) {
      if (items[i].state === 'done' || items[i].state === 'cancel') rows.push(items[i]);
    }
    add(errors.slice(TOP_ERRORS));
    return rows;
  }

  function syncList() {
    const rows = pickRows();
    const keep = new Set(rows);
    for (const it of shown) if (!keep.has(it)) dropRow(it);
    rows.forEach((it, i) => {
      if (!it.el) buildRow(it);
      if (listEl.children[i] !== it.el) listEl.insertBefore(it.el, listEl.children[i] || null);
      syncRow(it);
    });
    shown = rows;
    const hidden = items.length - rows.length;
    moreEl.classList.toggle('hidden', !hidden);
    if (hidden) moreEl.textContent = `y ${hidden} archivo${hidden === 1 ? '' : 's'} más`;
  }

  function paint() {
    if (!root || root.hidden) return;
    const total = items.length;
    const preparing = [...preps].pop() || null;
    if (!total && !preparing) return;
    let doneCount = 0, errCount = 0, cancelCount = 0, totalBytes = 0, sentBytes = 0, speed = 0;
    for (const unit of units) speed += unit.speed;
    for (const it of items) {
      if (it.state === 'done') doneCount++;
      else if (it.state === 'err') errCount++;
      else if (it.state === 'cancel') cancelCount++;
      totalBytes += it.size;
      sentBytes += it.state === 'done' ? it.size : it.frac * it.size;
    }
    const busy = active.size + queued.size;
    const onlyPreparing = !busy && !!preparing;
    const pct = totalBytes ? Math.min(100, Math.round((sentBytes / totalBytes) * 100)) : 0;
    const eta = speed > 0 && busy ? fmtEta((totalBytes - sentBytes) / speed) : '';

    syncList();
    root.classList.toggle('is-preparing', onlyPreparing);

    // Encabezado
    if (onlyPreparing) {
      headTitle.textContent = 'Preparando subida';
      headSub.textContent = preparing.message;
      root.classList.remove('is-done', 'is-err');
    } else if (!busy) {
      headTitle.textContent = errCount ? `Subida con errores — ${errCount} de ${total}`
        : cancelCount ? 'Subida cancelada' : 'Subida completa';
      headSub.textContent = `${doneCount}/${total} archivo${total === 1 ? '' : 's'}${cancelCount ? ` · ${cancelCount} cancelada${cancelCount === 1 ? '' : 's'}` : ''}`;
      root.classList.toggle('is-done', !errCount && !cancelCount);
      root.classList.toggle('is-err', !!errCount);
    } else {
      headTitle.textContent = `Subiendo ${busy} de ${total}`;
      headSub.textContent = `${pct}%${errCount ? ` · ${errCount} con error` : ''}${speed ? ` · ${fmtSize(Math.round(speed))}/s${eta ? ` · quedan ${eta}` : ''}` : ''}${preparing ? ' · preparando más' : ''}`;
      root.classList.remove('is-done', 'is-err');
    }
    const working = !!busy || !!preparing;
    gbarI.style.width = onlyPreparing ? '' : `${pct}%`;
    gbarI.classList.toggle('err', !!errCount && !working);

    cancelAllBtn.classList.toggle('hidden', !working);
    closeBtn.classList.toggle('hidden', working);
    retryBtn.classList.toggle('hidden', !(errCount || cancelCount));
    clearBtn.classList.toggle('hidden', !(doneCount || cancelCount));
    footEl.classList.toggle('hidden', working);

    // Ícono de la pastilla según estado (spinner subiendo / check / alerta)
    const pillState = working ? 'up' : errCount ? 'err' : 'done';
    if (root.dataset.pill !== pillState) {
      root.dataset.pill = pillState;
      const pillIc = root.querySelector('.upd-pill-ic');
      pillIc.innerHTML = ic(pillState === 'up' ? 'upload' : pillState === 'err' ? 'alert-triangle' : 'check', pillState === 'up' ? 'upd-spin' : '');
      if (typeof refreshIcons === 'function') refreshIcons(root);
    }

    // Pastilla
    pillText.textContent = onlyPreparing ? 'Preparando subida…'
      : errCount && !busy ? `${errCount} con error`
      : busy ? `Subiendo · ${pct}%`
      : cancelCount ? 'Subida cancelada'
      : `Subida completa · ${pct}%`;
    pillSub.textContent = onlyPreparing ? preparing.message
      : busy ? (speed ? `${fmtSize(Math.round(speed))}/s${eta ? ` · ${eta}` : ''}` : 'En cola…')
      : errCount ? 'Tocá para ver y reintentar' : `${doneCount} archivo${doneCount === 1 ? '' : 's'}`;
    pillBarI.style.width = `${pct}%`;
  }

  window.AxonUploadDock = { enqueue, prepare, cancelAll, activeCount };
})();
