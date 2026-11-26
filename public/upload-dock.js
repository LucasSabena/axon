/* AXON — Cola global de subidas (Archivos + Biblioteca).
   Un solo dock compartido: los archivos nuevos se ENCOLAN aunque ya haya
   una subida en curso, con progreso por archivo, velocidad, ETA, cancelación
   individual/global y reintento. La subida en sí la hace el módulo llamador
   vía run({ signal, onProgress }) — el dock solo orquesta y muestra. */
(() => {
  'use strict';

  if (window.AxonUploadDock) return; // already injected

  const MAX_ACTIVE = 2; // dos archivos a la vez — serial desperdiciaba ancho de banda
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
  const items = [];
  let seq = 0;
  let expanded = false;
  let everShown = false;
  let collapseTimer = 0;
  let hideTimer = 0;
  let rafId = 0;

  // ---------- DOM ----------
  let root, pillEl, pillText, pillSub, pillBarI, panelEl, headTitle, headSub, gbarI,
    listEl, footEl, clearBtn, retryBtn, cancelAllBtn, collapseBtn, closeBtn;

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
      for (const it of [...items]) if (it.state === 'done' || it.state === 'cancel') removeItem(it);
      paint();
    });
    retryBtn.addEventListener('click', () => {
      for (const it of [...items]) if (it.state === 'err' || it.state === 'cancel') retryItem(it);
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
      state: 'queue',
      frac: 0,
      speed: 0,
      _t: 0,
      _sent: 0,
      error: '',
      resolve: null,
      reject: null,
      ctrl: null,
      el: null,
    };
    it.promise = new Promise((res, rej) => { it.resolve = res; it.reject = rej; });
    buildRow(it);
    items.unshift(it); // los más nuevos arriba, como toda la UI
    paint();
    pump();
    return it.promise;
  }

  function wake() {
    clearTimeout(collapseTimer);
    clearTimeout(hideTimer);
    root.hidden = false;
    if (!everShown) { everShown = true; setExpanded(true); }
    if (typeof refreshIcons === 'function') refreshIcons(root);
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
      else if (it.state === 'done') removeItem(it);
    });
    listEl.prepend(row);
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
    if (it.state === 'err') it.ui.stat.textContent = `${fmtSize(it.size)} · ${it.error || 'Error'}`;
    else if (it.state === 'cancel') it.ui.stat.textContent = `${fmtSize(it.size)} · Cancelada`;
    else if (it.state === 'done') it.ui.stat.textContent = `${fmtSize(it.size)} · Completado`;
    else if (it.state === 'queue') it.ui.stat.textContent = `${fmtSize(it.size)} · Esperando turno`;
    else it.ui.stat.textContent = `${fmtSize(it.frac * it.size)} de ${fmtSize(it.size)}${it.speed ? ` · ${fmtSize(it.speed)}/s` : ''}`;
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
      : it.state === 'done' ? 'Quitar de la lista' : 'Cancelar';
    it.ui.act.setAttribute('aria-label', it.ui.act.title);
    if (typeof refreshIcons === 'function') refreshIcons(it.el);
  }

  function removeItem(it) {
    const i = items.indexOf(it);
    if (i >= 0) items.splice(i, 1);
    it.el?.remove();
    if (!items.length) hide(false);
  }

  function retryItem(it) {
    if (it.state !== 'err' && it.state !== 'cancel') return;
    it.state = 'queue';
    it.frac = 0;
    it.speed = 0;
    it.error = '';
    wake();
    paint();
    pump();
  }

  function cancelItem(it) {
    if (it.state === 'queue') {
      it.state = 'cancel';
      const err = new Error('Cancelada'); err.name = 'AbortError'; err.cancelled = true;
      it.reject(err);
      paint();
      pump();
    } else if (it.state === 'up') {
      it.ctrl?.abort(); // el catch marca "cancel"
    }
  }

  function cancelAll() {
    for (const it of [...items]) if (it.state === 'queue' || it.state === 'up') cancelItem(it);
  }

  // ---------- Bomba de la cola ----------
  function pump() {
    while (activeCount() < MAX_ACTIVE) {
      const next = items.find((it) => it.state === 'queue');
      if (!next) break;
      startItem(next);
    }
  }

  const activeCount = () => items.reduce((a, it) => a + (it.state === 'up' ? 1 : 0), 0);

  function startItem(it) {
    it.state = 'up';
    it.ctrl = new AbortController();
    it._t = Date.now();
    it._sent = 0;
    paint();
    const onProgress = (frac) => {
      it.frac = Math.max(0, Math.min(1, Number(frac) || 0));
      const now = Date.now();
      const dt = (now - it._t) / 1000;
      if (dt >= 0.4) { // EMA de velocidad — estable y sin ruido por bloque
        const sent = it.frac * it.size;
        const inst = (sent - it._sent) / dt;
        it.speed = it.speed > 0 ? it.speed * 0.7 + inst * 0.3 : inst;
        it._t = now;
        it._sent = sent;
      }
      render();
    };
    it.run({ signal: it.ctrl.signal, onProgress }).then(
      (result) => {
        it.state = 'done';
        it.frac = 1;
        it.speed = 0;
        it.resolve(result);
        settle();
      },
      (err) => {
        if (it.ctrl?.signal.aborted || err?.name === 'AbortError' || err?.cancelled) {
          it.state = 'cancel';
        } else {
          it.state = 'err';
          it.error = String(err?.message || err || 'Error');
        }
        it.speed = 0;
        it.reject(err);
        settle();
      },
    );
  }

  function settle() {
    paint();
    pump();
    if (activeCount() || items.some((it) => it.state === 'queue')) return;
    // Todo terminó: sin errores, colapsar y auto-ocultar. Con errores queda
    // abierto para que se vean y se puedan reintentar.
    if (!items.some((it) => it.state === 'err')) {
      clearTimeout(collapseTimer);
      clearTimeout(hideTimer);
      collapseTimer = setTimeout(() => setExpanded(false), 1800);
      hideTimer = setTimeout(() => hide(true), 9000); // auto-ocultar limpiando terminadas
    }
  }

  function hide(clear) {
    clearTimeout(collapseTimer);
    clearTimeout(hideTimer);
    if (clear) for (const it of [...items]) if (it.state !== 'queue' && it.state !== 'up') removeItem(it);
    if (!root || activeCount() || items.some((it) => it.state === 'queue' || it.state === 'up')) return;
    root.hidden = true;
    document.documentElement.style.setProperty('--updock-h', '0px');
  }

  // ---------- Render ----------
  function render() {
    if (!rafId) rafId = requestAnimationFrame(() => { rafId = 0; paint(); });
  }

  function paint() {
    if (!root || root.hidden) return;
    const total = items.length;
    if (!total) return;
    const doneCount = items.filter((it) => it.state === 'done').length;
    const errCount = items.filter((it) => it.state === 'err').length;
    const cancelCount = items.filter((it) => it.state === 'cancel').length;
    const busy = items.filter((it) => it.state === 'up' || it.state === 'queue').length;
    const totalBytes = items.reduce((a, it) => a + it.size, 0) || 0;
    const sentBytes = items.reduce((a, it) => a + (it.state === 'done' ? it.size : it.frac * it.size), 0);
    const pct = totalBytes ? Math.min(100, Math.round((sentBytes / totalBytes) * 100)) : 0;
    const speed = items.reduce((a, it) => a + (it.state === 'up' ? it.speed : 0), 0);
    const eta = speed > 0 && busy ? fmtEta((totalBytes - sentBytes) / speed) : '';

    for (const it of items) syncRow(it);

    // Encabezado
    if (!busy) {
      headTitle.textContent = errCount ? `Subida con errores — ${errCount} de ${total}`
        : cancelCount && !doneCount ? 'Subida cancelada' : 'Subida completa';
      headSub.textContent = `${doneCount}/${total} archivo${total === 1 ? '' : 's'}${cancelCount ? ` · ${cancelCount} cancelada${cancelCount === 1 ? '' : 's'}` : ''}`;
      root.classList.toggle('is-done', !errCount && !cancelCount);
      root.classList.toggle('is-err', !!errCount);
    } else {
      headTitle.textContent = `Subiendo ${total - doneCount - errCount - cancelCount} de ${total}`;
      headSub.textContent = `${pct}%${speed ? ` · ${fmtSize(Math.round(speed))}/s${eta ? ` · quedan ${eta}` : ''}` : ''}`;
      root.classList.remove('is-done', 'is-err');
    }
    gbarI.style.width = `${pct}%`;
    gbarI.classList.toggle('err', !!errCount && !busy);

    cancelAllBtn.classList.toggle('hidden', !busy);
    closeBtn.classList.toggle('hidden', !!busy);
    retryBtn.classList.toggle('hidden', !(errCount || cancelCount));
    clearBtn.classList.toggle('hidden', !(doneCount || cancelCount));
    footEl.classList.toggle('hidden', !!busy);

    // Ícono de la pastilla según estado (spinner subiendo / check / alerta)
    const pillState = busy ? 'up' : errCount ? 'err' : 'done';
    if (root.dataset.pill !== pillState) {
      root.dataset.pill = pillState;
      const pillIc = root.querySelector('.upd-pill-ic');
      pillIc.innerHTML = ic(pillState === 'up' ? 'upload' : pillState === 'err' ? 'alert-triangle' : 'check', pillState === 'up' ? 'upd-spin' : '');
      if (typeof refreshIcons === 'function') refreshIcons(root);
    }

    // Pastilla
    pillText.textContent = errCount && !busy
      ? `${errCount} con error`
      : busy ? `Subiendo · ${pct}%`
      : cancelCount && !doneCount ? 'Subida cancelada'
      : `Subida completa · ${pct}%`;
    pillSub.textContent = busy ? (speed ? `${fmtSize(Math.round(speed))}/s${eta ? ` · ${eta}` : ''}` : 'En cola…')
      : errCount ? 'Tocá para ver y reintentar' : `${doneCount} archivo${doneCount === 1 ? '' : 's'}`;
    pillBarI.style.width = `${pct}%`;
  }

  window.AxonUploadDock = { enqueue, cancelAll, activeCount };
})();
