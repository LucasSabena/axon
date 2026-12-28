/* Temporales: transcripción rápida (el audio se borra al terminar, el texto a los
   pocos minutos) y una carpeta cuyos archivos se borran solos a los 30 días. */
(() => {
  'use strict';
  const root = document.getElementById('temp-content');
  if (!root) return;

  const LANGS = [['', 'Detectar automáticamente'], ['es', 'Español'], ['en', 'Inglés'], ['pt', 'Portugués'], ['fr', 'Francés'], ['it', 'Italiano'], ['de', 'Alemán'], ['ca', 'Catalán'], ['ja', 'Japonés'], ['zh', 'Chino'], ['ru', 'Ruso']];
  const STAGES = { queued: 'En cola', starting: 'Iniciando el motor', audio: 'Preparando el audio', loading: 'Cargando el modelo', downloading: 'Descargando el modelo', transcribing: 'Transcribiendo' };
  const fmtSize = (b) => {
    if (!Number.isFinite(b)) return '';
    if (b < 1024) return `${b} B`;
    const u = ['KB', 'MB', 'GB', 'TB'];
    let v = b, i = -1;
    do { v /= 1024; i++; } while (v >= 1024 && i < u.length - 1);
    return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${u[i]}`;
  };
  const clock = (ms) => {
    const s = Math.max(0, Math.round(ms / 1000));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };
  const days = (ms) => {
    const d = Math.ceil(ms / 86_400_000);
    if (ms <= 0) return 'Vence ahora';
    if (d <= 1) return ms < 3_600_000 ? 'Vence en menos de 1 h' : `Vence en ${Math.ceil(ms / 3_600_000)} h`;
    return `Vence en ${d} días`;
  };
  const store = (k, v) => { try { localStorage.setItem('axon:temp:' + k, v); } catch { /* sin storage */ } };
  const stored = (k) => { try { return localStorage.getItem('axon:temp:' + k); } catch { return null; } };

  let data = null;          // último /api/temp
  let skew = 0;             // reloj del servidor - reloj local
  let timer = 0, tick = 0;
  let loading = false;
  const uploading = new Map(); // id local -> {name, pct, area}
  const nowMs = () => Date.now() + skew;

  root.innerHTML = `
    <section class="platform-panel temp-panel" aria-labelledby="temp-tr-h">
      <h3 id="temp-tr-h">${icon('captions')} Transcripción rápida</h3>
      <p class="temp-lead">Subí un audio o un video, elegí el motor y recibí el texto. <strong>El archivo se borra apenas termina</strong> y el texto se borra solo <span data-tr-ttl>10</span> minutos después.</p>
      <div class="temp-opts platform-form">
        <label>Motor<select data-engine></select></label>
        <label>Modelo<select data-model></select></label>
        <label>Idioma<select data-lang>${LANGS.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select></label>
        <label class="temp-check"><input type="checkbox" data-translate> Traducir al inglés <small>(sólo Whisper)</small></label>
      </div>
      <div class="temp-drop" data-drop="transcribe" tabindex="0" role="button" aria-label="Elegir audios o videos para transcribir">
        ${icon('audio-lines')}<strong>Soltá audios o videos acá</strong><span>o hacé clic para elegirlos</span>
        <input type="file" data-pick="transcribe" accept="audio/*,video/*,.mp3,.m4a,.wav,.ogg,.opus,.flac,.aac,.mp4,.mov,.mkv,.webm,.avi,.m4v,.3gp" multiple hidden>
      </div>
      <div class="temp-jobs" data-jobs aria-live="polite"></div>
    </section>

    <section class="platform-panel temp-panel" aria-labelledby="temp-dl-h">
      <h3 id="temp-dl-h">${icon('link-2')} Descargar de un link</h3>
      <p class="temp-lead">Pegá el link de YouTube, X, Instagram, Reddit, Vimeo, TikTok o de cualquier página web. AXON te muestra todo lo que se puede bajar (video, audio, imágenes) y vos elegís. <strong>Se guarda ordenado en Archivos temporales.</strong></p>
      <form class="temp-url" data-url-form>
        <input type="url" data-url placeholder="https://…" autocomplete="off" spellcheck="false" aria-label="Link a analizar" required>
        <button type="submit" class="btn-primary" data-analyze>${icon('search')} Analizar</button>
      </form>
      <p class="settings-help" data-tools-note hidden></p>
      <div data-found></div>
      <div class="temp-jobs" data-dl-jobs aria-live="polite"></div>
    </section>

    <section class="platform-panel temp-panel" aria-labelledby="temp-fi-h">
      <h3 id="temp-fi-h">${icon('timer-reset')} Archivos temporales</h3>
      <p class="temp-lead">Una carpeta de paso para imágenes, videos, audios o lo que sea. <strong>Lo que siga ahí a los <span data-file-ttl>30</span> días se borra solo.</strong> Si lo movés a otra carpeta antes, ya no se toca.</p>
      <div class="temp-drop" data-drop="files" tabindex="0" role="button" aria-label="Elegir archivos para guardar temporalmente">
        ${icon('upload')}<strong>Soltá archivos acá</strong><span>o hacé clic para elegirlos</span>
        <input type="file" data-pick="files" multiple hidden>
      </div>
      <div class="temp-ups" data-ups aria-live="polite"></div>
      <div class="temp-folder"><span class="platform-path" data-files-path></span><a class="btn-secondary" data-open-folder href="#">${icon('folder-open')} Abrir carpeta en Archivos</a></div>
      <div data-files></div>
    </section>

    <section class="platform-panel temp-panel" aria-labelledby="temp-set-h">
      <h3 id="temp-set-h">${icon('hard-drive')} Dónde se guarda</h3>
      <div data-disk class="temp-disk"></div>
      <form class="platform-form temp-settings" data-settings>
        <label>Disco<select data-volume></select></label>
        <label>Carpeta donde se guarda<input type="text" data-custom placeholder="/mnt/DATOS/AXON-Temporales" autocomplete="off" spellcheck="false"></label>
        <div class="temp-two">
          <label>El texto de una transcripción dura (minutos)<input type="number" min="1" max="1440" data-ttl-min></label>
          <label>Los archivos temporales duran (días)<input type="number" min="1" max="365" data-ttl-days></label>
        </div>
        <p class="settings-help">Cambiar la carpeta no mueve lo que ya hay: lo anterior queda donde estaba y deja de vencer.</p>
        <div class="platform-toolbar"><button type="submit" class="btn-primary">Guardar</button><button type="button" class="btn-secondary" data-sweep>Limpiar vencidos ahora</button></div>
      </form>
    </section>`;

  const q = (s) => root.querySelector(s);
  const dlJobsEl = q('[data-dl-jobs]'), foundEl = q('[data-found]');
  const jobsEl = q('[data-jobs]'), filesEl = q('[data-files]'), upsEl = q('[data-ups]');
  const engineSel = q('[data-engine]'), modelSel = q('[data-model]'), langSel = q('[data-lang]'), trSel = q('[data-translate]');

  // ---------- Motor / modelo ----------
  function fillEngines() {
    const engines = data?.asr?.engines || [];
    const prev = engineSel.value || stored('engine') || 'whisper';
    engineSel.innerHTML = engines.map((e) => `<option value="${esc(e.id)}"${e.available ? '' : ' disabled'}>${esc(e.label)} · ${esc(e.note)}</option>`).join('') || '<option value="whisper">Whisper</option>';
    if (engines.some((e) => e.id === prev && e.available)) engineSel.value = prev;
    fillModels();
  }
  function fillModels() {
    const e = (data?.asr?.engines || []).find((x) => x.id === engineSel.value);
    const hints = { turbo: 'rápido y preciso', 'large-v3': 'el más preciso, más lento', medium: 'equilibrado', small: 'liviano', base: 'el más liviano' };
    const prev = modelSel.value || stored('model');
    modelSel.innerHTML = (e?.models || []).map((m) => `<option value="${esc(m)}">${esc(m)}${hints[m] ? ' — ' + hints[m] : ''}</option>`).join('');
    if ((e?.models || []).includes(prev)) modelSel.value = prev;
    trSel.disabled = engineSel.value !== 'whisper';
    if (trSel.disabled) trSel.checked = false;
  }
  engineSel.onchange = () => { store('engine', engineSel.value); modelSel.value = ''; fillModels(); };
  modelSel.onchange = () => store('model', modelSel.value);
  langSel.value = stored('lang') || 'es';
  langSel.onchange = () => store('lang', langSel.value);

  // ---------- Subidas (mismo cargador por bloques que Archivos) ----------
  async function call(url, opts = {}) {
    const res = await fetch(url, { credentials: 'same-origin', ...opts });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.ok !== true) {
      const err = new Error(body.error || `HTTP ${res.status}`);
      err.status = res.status; err.received = body.received;
      throw err;
    }
    return body;
  }
  const json = (method, body) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });

  async function sendFile(file, dir, name, progress) {
    const init = await call('/api/files/upload/init', json('POST', { path: dir, name, size: file.size }));
    const id = init.id;
    let finished = false;
    try {
      let offset = 0;
      while (offset < file.size) {
        const end = Math.min(file.size, offset + init.chunkSize);
        let next;
        for (let attempt = 0; ; attempt++) {
          try { next = (await call(`/api/files/upload/${id}?offset=${offset}`, { method: 'PUT', body: file.slice(offset, end) })).received; break; }
          catch (err) {
            if (err.status === 409 && err.received === end) { next = end; break; }
            if (attempt >= 3 || (err.status && err.status < 500 && err.status !== 409)) throw err;
            await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
          }
        }
        offset = next;
        progress(file.size ? offset / file.size : 1);
      }
      for (let attempt = 0; ; attempt++) {
        try { await call(`/api/files/upload/${id}/finish`, { method: 'POST' }); finished = true; return; }
        catch (err) { if (attempt >= 3 || (err.status && err.status < 500)) throw err; await new Promise((r) => setTimeout(r, 500 * (attempt + 1))); }
      }
    } finally {
      if (!finished) await call(`/api/files/upload/${id}`, { method: 'DELETE' }).catch(() => {});
    }
  }

  async function handleFiles(list, area) {
    const files = [...list];
    if (!files.length) return;
    const opts = { engine: engineSel.value, model: modelSel.value, language: langSel.value, task: trSel.checked ? 'translate' : 'transcribe' };
    for (const file of files) {
      const key = 'u' + Math.random().toString(36).slice(2);
      const row = { name: file.name, pct: 0, area };
      uploading.set(key, row);
      renderUploads();
      let prepared;
      try {
        prepared = await call('/api/temp/prepare', json('POST', { area, name: file.name, size: file.size, ...(area === 'transcribe' ? opts : {}) }));
        await sendFile(file, prepared.dir, prepared.name, (p) => { row.pct = p; renderUploads(); });
        if (area === 'transcribe') await call(`/api/temp/transcriptions/${prepared.id}/start`, json('POST', { name: prepared.name }));
      } catch (err) {
        if (area === 'transcribe' && prepared?.id) await fetch(`/api/temp/transcriptions/${prepared.id}`, { method: 'DELETE', credentials: 'same-origin' }).catch(() => {});
        toast(`No se pudo subir ${file.name}`, 'error', err.message);
      } finally {
        uploading.delete(key);
        renderUploads();
      }
      await refresh();
    }
  }

  function renderUploads() {
    const rows = [...uploading.values()];
    const mk = (r) => `<div class="temp-up"><span class="temp-up-name">${esc(r.name)}</span><span class="temp-bar"><i style="width:${Math.round(r.pct * 100)}%"></i></span><small>${Math.round(r.pct * 100)}%</small></div>`;
    upsEl.innerHTML = rows.filter((r) => r.area === 'files').map(mk).join('');
    // Las de transcripción se muestran dentro de la lista de trabajos.
    renderJobs();
  }

  for (const zone of root.querySelectorAll('[data-drop]')) {
    const area = zone.dataset.drop, input = zone.querySelector('input');
    zone.addEventListener('click', (e) => { if (e.target !== input) input.click(); });
    zone.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } });
    input.addEventListener('change', () => { const l = [...input.files]; input.value = ''; void handleFiles(l, area); });
    zone.addEventListener('dragover', (e) => { e.preventDefault(); zone.classList.add('is-over'); });
    zone.addEventListener('dragleave', () => zone.classList.remove('is-over'));
    zone.addEventListener('drop', (e) => { e.preventDefault(); zone.classList.remove('is-over'); void handleFiles(e.dataTransfer.files, area); });
  }

  // ---------- Transcripciones ----------
  const exp = (id, fmt, dl) => `/api/temp/transcriptions/${encodeURIComponent(id)}/export?fmt=${fmt}${dl ? '&dl=1' : ''}`;

  function jobCard(j) {
    const wrap = document.createElement('article');
    wrap.className = 'temp-job';
    wrap.dataset.id = j.id;
    wrap.innerHTML = `
      <header><span class="temp-job-name"></span><span class="platform-state" data-chip></span></header>
      <div class="temp-job-body" data-body></div>`;
    return wrap;
  }

  function fillJob(el, j) {
    el.querySelector('.temp-job-name').textContent = j.name;
    const chip = el.querySelector('[data-chip]');
    const names = { queued: 'En cola', running: 'Transcribiendo', done: 'Listo', error: 'Falló', cancelled: 'Cancelado', uploading: 'Subiendo' };
    chip.dataset.state = j.state === 'done' ? 'ok' : j.state === 'error' ? 'fail' : 'warn';
    chip.textContent = names[j.state] || j.state;
    const body = el.querySelector('[data-body]');
    const sig = [j.state, j.stage, j.text, j.error, j.note].join('|');
    if (body.dataset.sig !== sig) {
      body.dataset.sig = sig;
      if (j.state === 'done') {
        body.innerHTML = `
          <textarea readonly rows="7" aria-label="Texto de ${esc(j.name)}"></textarea>
          <p class="temp-note">${esc(j.note || '')}${j.model ? ` · ${esc(j.engine === 'parakeet' ? 'Parakeet' : 'Whisper ' + j.model)}` : ''}</p>
          <div class="platform-toolbar">
            <button type="button" class="btn-primary" data-copy>${icon('copy')} Copiar texto</button>
            ${['txt', 'srt', 'vtt', 'md'].map((f) => `<a class="btn-secondary" href="${exp(j.id, f, true)}" download>${f.toUpperCase()}</a>`).join('')}
            <button type="button" class="btn-secondary" data-del>${icon('trash-2')} Borrar ya</button>
            <span class="temp-left" data-left></span>
          </div>`;
        body.querySelector('textarea').value = j.text || '(No se detectó voz en el archivo)';
        body.querySelector('[data-copy]').onclick = async (e) => {
          try { await navigator.clipboard.writeText(body.querySelector('textarea').value); toast('Texto copiado', 'ok'); }
          catch { const t = body.querySelector('textarea'); t.select(); toast('Seleccionado: copialo con Ctrl+C', 'warn'); }
          e.currentTarget.blur();
        };
      } else if (j.state === 'error') {
        body.innerHTML = `<p class="platform-warning" role="alert"></p><div class="platform-toolbar"><button type="button" class="btn-secondary" data-del>Descartar</button></div>`;
        body.querySelector('p').textContent = j.error || 'La transcripción falló.';
      } else {
        body.innerHTML = `<div class="temp-prog"><span class="temp-bar"><i data-bar></i></span><small data-stage></small></div>
          <div class="platform-toolbar"><button type="button" class="btn-secondary" data-del>Cancelar</button></div>`;
      }
      body.querySelector('[data-del]')?.addEventListener('click', async () => {
        await fetch(`/api/temp/transcriptions/${encodeURIComponent(j.id)}`, { method: 'DELETE', credentials: 'same-origin' }).catch(() => {});
        await refresh();
      });
      refreshIcons();
    }
    const bar = body.querySelector('[data-bar]');
    if (bar) { bar.style.width = `${Math.max(3, j.pct || 0)}%`; body.querySelector('[data-stage]').textContent = `${STAGES[j.stage] || 'Trabajando'}${j.pct ? ` · ${j.pct}%` : ''}`; }
    const left = body.querySelector('[data-left]');
    if (left && j.expires) left.textContent = `Se borra en ${clock(j.expires - nowMs())}`;
  }

  function renderJobs() {
    const rows = (data?.transcriptions || []).filter((j) => j.state !== 'uploading');
    const ups = [...uploading.values()].filter((u) => u.area === 'transcribe');
    jobsEl.querySelectorAll('[data-up-id]').forEach((n) => n.remove());
    const seen = new Set();
    for (const j of rows) {
      seen.add(j.id);
      let el = jobsEl.querySelector(`[data-id="${CSS.escape(j.id)}"]`);
      if (!el) { el = jobCard(j); jobsEl.prepend(el); }
      fillJob(el, j);
    }
    jobsEl.querySelectorAll('.temp-job[data-id]').forEach((n) => { if (!seen.has(n.dataset.id)) n.remove(); });
    ups.forEach((u) => {
      const el = document.createElement('article');
      el.className = 'temp-job';
      el.dataset.upId = '1';
      el.innerHTML = `<header><span class="temp-job-name"></span><span class="platform-state" data-state="warn">Subiendo</span></header><div class="temp-prog"><span class="temp-bar"><i style="width:${Math.max(3, Math.round(u.pct * 100))}%"></i></span><small>${Math.round(u.pct * 100)}%</small></div>`;
      el.querySelector('.temp-job-name').textContent = u.name;
      jobsEl.prepend(el);
    });
    if (!rows.length && !ups.length) jobsEl.innerHTML = '<p class="platform-empty">Todavía no hay transcripciones. Las que hagas aparecen acá y se borran solas.</p>';
    else jobsEl.querySelector(':scope > .platform-empty')?.remove();
  }

  // ---------- Archivos ----------
  function renderFiles() {
    const rows = data?.files || [];
    q('[data-files-path]').textContent = data?.filesPath || '';
    const nav = window.AxonNavigation;
    const link = q('[data-open-folder]');
    if (nav && data?.filesPath) link.href = nav.url('files', { path: data.filesPath });
    link.hidden = !data?.filesPath;
    if (!rows.length) { filesEl.innerHTML = '<p class="platform-empty">No hay archivos temporales. Subí alguno o dejalo caer en la carpeta desde Archivos.</p>'; return; }
    const total = rows.reduce((a, r) => a + r.size, 0);
    filesEl.innerHTML = `<p class="temp-note">${rows.length} ${rows.length === 1 ? 'archivo' : 'archivos'} · ${fmtSize(total)}</p>
      <div class="temp-table" role="table" aria-label="Archivos temporales">
        ${rows.map((r) => `<div class="temp-row" role="row" data-rel="${esc(r.rel)}">
          <span class="temp-fname" role="cell" title="${esc(r.rel)}">${esc(r.rel)}</span>
          <span class="temp-fsize" role="cell">${fmtSize(r.size)}</span>
          <span class="temp-fexp${r.keep ? ' is-keep' : (r.expires - nowMs()) < 3 * 86_400_000 ? ' is-soon' : ''}" role="cell" data-exp="${r.expires ?? ''}">${r.keep ? 'Se conserva' : days(r.expires - nowMs())}</span>
          <span class="temp-fact" role="cell">
            <a class="btn-secondary" href="/api/temp/files/download?path=${encodeURIComponent(r.rel)}" download title="Descargar">${icon('download')}</a>
            <button type="button" class="btn-secondary" data-keep="${r.keep ? '0' : '1'}" title="${r.keep ? 'Volver a dejar que venza' : 'Conservar: no se borra'}">${icon(r.keep ? 'pin-off' : 'pin')}</button>
            <button type="button" class="btn-danger" data-rm title="Borrar ahora">${icon('trash-2')}</button>
          </span></div>`).join('')}
      </div>`;
    filesEl.querySelectorAll('.temp-row').forEach((row) => {
      const rel = row.dataset.rel;
      row.querySelector('[data-keep]').onclick = async (e) => {
        try { await call('/api/temp/files/keep', json('POST', { path: rel, keep: e.currentTarget.dataset.keep === '1' })); await refresh(); } catch (err) { toast('No se pudo cambiar', 'error', err.message); }
      };
      row.querySelector('[data-rm]').onclick = async () => {
        if (!(await confirmDialog('Borrar archivo', `Se borra «${rel}» del disco y no se puede recuperar.`, 'Borrar'))) return;
        try { await call('/api/temp/files/delete', json('POST', { paths: [rel] })); await refresh(); } catch (err) { toast('No se pudo borrar', 'error', err.message); }
      };
    });
    refreshIcons();
  }

  // ---------- Ajustes ----------
  const OTHER = '__other__';
  function renderSettings() {
    const s = data?.settings;
    if (!s) return;
    q('[data-tr-ttl]').textContent = s.transcribeTtlMin;
    q('[data-file-ttl]').textContent = s.fileTtlDays;
    const sel = q('[data-volume]'), custom = q('[data-custom]');
    if (document.activeElement !== sel && document.activeElement !== custom && !sel.dataset.touched) {
      const vols = data.volumes || [];
      sel.innerHTML = vols.map((v) => `<option value="${esc(v.path)}">${esc(v.name)} — ${esc(v.path)} (${fmtSize(v.size)}, libres ${fmtSize(v.available ?? 0)})</option>`).join('') + `<option value="${OTHER}">Otra carpeta…</option>`;
      const home = vols.filter((v) => s.dir === v.path || s.dir.startsWith(v.path + '/')).sort((a, b) => b.path.length - a.path.length)[0];
      sel.value = home ? home.path : OTHER;
      custom.value = s.dir;
    }
    const ttlMin = q('[data-ttl-min]'), ttlDays = q('[data-ttl-days]');
    if (document.activeElement !== ttlMin && !ttlMin.dataset.touched) ttlMin.value = s.transcribeTtlMin;
    if (document.activeElement !== ttlDays && !ttlDays.dataset.touched) ttlDays.value = s.fileTtlDays;
    const d = data.disk;
    const pct = d ? Math.round(((d.total - d.free) / d.total) * 100) : 0;
    q('[data-disk]').innerHTML = data.available
      ? `<p>Guardando en <span class="platform-path">${esc(s.dir)}</span>${d?.disk ? ` · disco <strong>${esc(d.disk)}</strong>` : ''}</p>
         ${d ? `<div class="temp-diskbar${pct >= 90 ? ' is-full' : ''}"><i style="width:${pct}%"></i></div><small>${fmtSize(d.free)} libres de ${fmtSize(d.total)}</small>` : ''}`
      : `<p class="platform-warning" role="alert">${esc(data.error || 'La carpeta no está disponible.')} Conectá el disco o elegí otra carpeta abajo.</p><p class="platform-path">${esc(s.dir)}</p>`;
  }
  q('[data-volume]').onchange = (e) => {
    e.currentTarget.dataset.touched = '1';
    if (e.currentTarget.value !== OTHER) q('[data-custom]').value = e.currentTarget.value.replace(/\/$/, '') + '/AXON-Temporales';
    else q('[data-custom]').focus();
  };
  q('[data-custom]').oninput = () => { q('[data-volume]').dataset.touched = '1'; };
  q('[data-ttl-min]').oninput = (e) => { e.currentTarget.dataset.touched = '1'; };
  q('[data-ttl-days]').oninput = (e) => { e.currentTarget.dataset.touched = '1'; };
  q('[data-settings]').onsubmit = async (e) => {
    e.preventDefault();
    const dir = q('[data-custom]').value.trim();
    try {
      await call('/api/temp/settings', json('PUT', { dir, transcribeTtlMin: Number(q('[data-ttl-min]').value), fileTtlDays: Number(q('[data-ttl-days]').value) }));
      for (const n of root.querySelectorAll('[data-touched]')) delete n.dataset.touched;
      toast('Guardado', 'ok');
      await refresh();
    } catch (err) { toast('No se pudo guardar', 'error', err.message); }
  };
  q('[data-sweep]').onclick = async (e) => {
    try { const r = await call('/api/temp/sweep', { method: 'POST' }); toast(`Limpieza hecha: ${r.files} archivos y ${r.transcripts} transcripciones vencidos`, 'ok'); await refresh(); } catch (err) { toast('No se pudo limpiar', 'error', err.message); }
    e.currentTarget.blur();
  };

  // ---------- Descargar de un link ----------
  let insp = null, picked = new Set(), kindFilter = 'all', hideSmall = true, dlJobs = [];
  const KIND = { video: ['Video', 'video'], audio: ['Audio', 'music'], image: ['Imagen', 'image'], file: ['Archivo', 'file'] };
  const dur = (sec) => { sec = Math.round(sec); const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), x = sec % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0'); };
  const SMALL = 30 * 1024;
  const isSmall = (it) => it.kind === 'image' && it.via === 'web' && it.size !== undefined && it.size < SMALL;
  const shown = () => (insp?.items || []).filter((it) => (kindFilter === 'all' || it.kind === kindFilter) && !(hideSmall && isSmall(it)));

  q('[data-url-form]').onsubmit = async (e) => {
    e.preventDefault();
    const btn = q('[data-analyze]'), url = q('[data-url]').value.trim();
    if (!url) return;
    btn.disabled = true; btn.textContent = 'Analizando…';
    foundEl.innerHTML = '<p class="platform-loader" role="status">Buscando qué se puede descargar… puede tardar unos segundos.</p>';
    try {
      const r = await call('/api/temp/links/inspect', json('POST', { url }));
      insp = r.inspection; picked = new Set(); kindFilter = 'all';
      // Una sola cosa para bajar: ya viene marcada.
      if (insp.items.length === 1) picked.add(insp.items[0].id);
      renderFound();
    } catch (err) {
      insp = null;
      foundEl.innerHTML = `<p class="platform-warning" role="alert"></p>`;
      foundEl.firstChild.textContent = err.message;
    } finally { btn.disabled = false; btn.innerHTML = icon('search') + ' Analizar'; refreshIcons(); }
  };

  function renderFound() {
    if (!insp) { foundEl.innerHTML = ''; return; }
    const all = insp.items, list = shown();
    const count = (k) => all.filter((i) => i.kind === k && !(hideSmall && isSmall(i))).length;
    const hasYt = all.some((i) => i.via === 'ytdlp');
    const chips = [['all', 'Todo', all.filter((i) => !(hideSmall && isSmall(i))).length], ['video', 'Videos', count('video')], ['image', 'Imágenes', count('image')], ['audio', 'Audios', count('audio')]].filter(([k, , n]) => k === 'all' || n);
    const sel = all.filter((i) => picked.has(i.id));
    const bytes = sel.reduce((a, i) => a + (i.size || 0), 0);
    foundEl.innerHTML = `
      <div class="temp-found-head">
        <div><strong class="temp-found-title"></strong><small class="temp-found-sub"></small></div>
      </div>
      ${(insp.notes || []).map((n) => `<p class="settings-help">${esc(n)}</p>`).join('')}
      <div class="temp-found-bar">
        <div class="temp-chips" role="group" aria-label="Filtrar por tipo">${chips.map(([k, l, n]) => `<button type="button" class="temp-chip${kindFilter === k ? ' is-on' : ''}" data-kind="${k}" aria-pressed="${kindFilter === k}">${l} <b>${n}</b></button>`).join('')}</div>
        <div class="temp-found-tools">
          <button type="button" class="btn-secondary" data-all>${list.length && list.every((i) => picked.has(i.id)) ? 'Quitar selección' : 'Elegir todo'}</button>
          ${all.some(isSmall) ? `<label class="temp-check"><input type="checkbox" data-small ${hideSmall ? 'checked' : ''}> Ocultar íconos chicos</label>` : ''}
        </div>
      </div>
      <div class="temp-grid" data-grid></div>
      <div class="temp-found-act">
        ${hasYt ? `<label>Videos como <select data-mode>
          <option value="best">Video · mejor calidad</option><option value="2160">Video · hasta 4K</option><option value="1080">Video · hasta 1080p</option><option value="720">Video · hasta 720p</option><option value="480">Video · hasta 480p</option><option value="360">Video · hasta 360p</option><option value="audio">Solo audio · MP3</option></select></label>` : '<span></span>'}
        <button type="button" class="btn-primary" data-go ${sel.length ? '' : 'disabled'}>${icon('download')} Descargar ${sel.length ? sel.length : ''}${bytes ? ` · ${fmtSize(bytes)}` : ''}</button>
      </div>`;
    foundEl.querySelector('.temp-found-title').textContent = insp.title;
    foundEl.querySelector('.temp-found-sub').textContent = ` ${[insp.site, insp.uploader, `${all.length} ${all.length === 1 ? 'elemento' : 'elementos'}`].filter(Boolean).join(' · ')}`;
    const grid = foundEl.querySelector('[data-grid]');
    if (!list.length) grid.innerHTML = '<p class="platform-empty">No hay nada de este tipo.</p>';
    for (const it of list) {
      const [label, ic] = KIND[it.kind] || KIND.file;
      const card = document.createElement('label');
      card.className = 'temp-card' + (picked.has(it.id) ? ' is-picked' : '');
      const meta = [label, it.w && it.h ? `${it.w}×${it.h}` : it.h ? `${it.h}p` : '', it.duration ? dur(it.duration) : '', it.size ? fmtSize(it.size) : ''].filter(Boolean).join(' · ');
      card.innerHTML = `<input type="checkbox" ${picked.has(it.id) ? 'checked' : ''} aria-label="Elegir"><span class="temp-thumb">${it.thumb ? '<img loading="lazy" referrerpolicy="no-referrer" alt="">' : icon(ic)}</span><span class="temp-card-t"></span><small></small>`;
      if (it.thumb) { const img = card.querySelector('img'); img.src = it.thumb; img.onerror = () => { img.replaceWith(Object.assign(document.createElement('span'), { innerHTML: icon(ic) })); refreshIcons(); }; }
      card.querySelector('.temp-card-t').textContent = it.title || (it.url.split('/').pop() || '').split('?')[0] || label;
      card.querySelector('small').textContent = meta;
      card.querySelector('input').onchange = (e) => { e.target.checked ? picked.add(it.id) : picked.delete(it.id); renderFound(); };
      grid.append(card);
    }
    foundEl.querySelectorAll('[data-kind]').forEach((b) => { b.onclick = () => { kindFilter = b.dataset.kind; renderFound(); }; });
    foundEl.querySelector('[data-all]').onclick = () => { const every = list.every((i) => picked.has(i.id)); list.forEach((i) => (every ? picked.delete(i.id) : picked.add(i.id))); renderFound(); };
    foundEl.querySelector('[data-small]')?.addEventListener('change', (e) => { hideSmall = e.target.checked; renderFound(); });
    const mode = foundEl.querySelector('[data-mode]');
    if (mode) { mode.value = stored('mode') || 'best'; mode.onchange = () => store('mode', mode.value); }
    foundEl.querySelector('[data-go]').onclick = async (e) => {
      e.currentTarget.disabled = true;
      try {
        await call('/api/temp/links/download', json('POST', { inspection: insp.id, items: [...picked], mode: mode?.value || 'best' }));
        toast('Descarga en marcha', 'ok');
        picked = new Set(); renderFound();
        await refresh();
      } catch (err) { toast('No se pudo iniciar la descarga', 'error', err.message); renderFound(); }
    };
    refreshIcons();
  }

  function renderDl() {
    dlJobsEl.querySelectorAll('.temp-job').forEach((n) => { if (!dlJobs.some((j) => j.id === n.dataset.id)) n.remove(); });
    for (const j of dlJobs) {
      let el = dlJobsEl.querySelector(`[data-id="${CSS.escape(j.id)}"]`);
      if (!el) {
        el = document.createElement('article'); el.className = 'temp-job'; el.dataset.id = j.id;
        el.innerHTML = '<header><span class="temp-job-name"></span><span class="platform-state" data-chip></span></header><div data-body></div>';
        dlJobsEl.prepend(el);
      }
      el.querySelector('.temp-job-name').textContent = j.title;
      const chip = el.querySelector('[data-chip]');
      const names = { queued: 'En cola', running: 'Descargando', done: 'Listo', error: 'Falló', cancelled: 'Cancelado' };
      chip.dataset.state = j.state === 'done' ? 'ok' : j.state === 'error' ? 'fail' : 'warn';
      chip.textContent = names[j.state] || j.state;
      const body = el.querySelector('[data-body]');
      const active = j.state === 'queued' || j.state === 'running';
      const sig = [j.state, j.done, j.failed, j.current, j.pct, j.errors.length].join('|');
      if (body.dataset.sig === sig) continue;
      body.dataset.sig = sig;
      const where = j.folder ? `${data?.filesPath || ''}/${j.folder}` : '';
      body.innerHTML = `
        ${active ? `<div class="temp-prog"><span class="temp-bar"><i style="width:${Math.max(3, j.pct)}%"></i></span><small>${j.done + j.failed}/${j.total}</small></div><small class="temp-note" data-cur></small>` : `<p class="temp-note">${j.done} de ${j.total} descargados${j.failed ? ` · ${j.failed} con error` : ''}.</p>`}
        ${j.errors.length ? `<ul class="temp-errs">${j.errors.slice(0, 5).map(() => '<li></li>').join('')}</ul>` : ''}
        <div class="platform-toolbar">
          ${!active && j.done && where ? `<a class="btn-secondary" data-open href="#">${icon('folder-open')} Abrir en Archivos</a>` : ''}
          <button type="button" class="btn-secondary" data-x>${active ? 'Cancelar' : 'Quitar de la lista'}</button>
        </div>`;
      const cur = body.querySelector('[data-cur]'); if (cur) cur.textContent = j.current ? `Bajando: ${j.current}` : '';
      body.querySelectorAll('.temp-errs li').forEach((li, i) => { li.textContent = j.errors[i]; });
      const open = body.querySelector('[data-open]');
      if (open && window.AxonNavigation) open.href = window.AxonNavigation.url('files', { path: where });
      body.querySelector('[data-x]').onclick = async () => { await fetch(`/api/temp/links/jobs/${encodeURIComponent(j.id)}`, { method: 'DELETE', credentials: 'same-origin' }).catch(() => {}); await refresh(); };
    }
    refreshIcons();
  }

  window.AxonWhen(['temp'], () => call('/api/temp/links/tools').then((t) => {
    const miss = [!t.ytdlp && 'yt-dlp (videos de plataformas)', !t.gallerydl && 'gallery-dl (carruseles de imágenes)'].filter(Boolean);
    const n = q('[data-tools-note]');
    if (miss.length) { n.textContent = `Falta instalar: ${miss.join(' y ')}. Sin eso, algunos links no funcionan.`; n.hidden = false; }
  }).catch(() => {}));

  // ---------- Ciclo de vida ----------
  const visible = () => root.isConnected && root.getClientRects().length > 0;
  const busy = () => (data?.transcriptions || []).some((j) => j.state === 'queued' || j.state === 'running') || dlJobs.some((j) => j.state === 'queued' || j.state === 'running');

  async function refresh() {
    if (loading) return;
    loading = true;
    try {
      const [d, dl] = await Promise.all([call('/api/temp'), call('/api/temp/links/jobs').catch(() => ({ jobs: dlJobs }))]);
      data = d; dlJobs = dl.jobs;
      skew = (data.now || Date.now()) - Date.now();
      fillEngines(); renderSettings(); renderFiles(); renderJobs(); renderDl();
    } catch (err) {
      if (visible()) jobsEl.innerHTML = `<p class="platform-warning" role="alert">No se pudo consultar: ${esc(err.message)}</p>`;
    } finally {
      loading = false;
      clearTimeout(timer);
      if (visible()) timer = setTimeout(refresh, busy() ? 1500 : 20_000);
    }
  }

  // Cuenta regresiva local: no hace falta pedirle nada al servidor cada segundo.
  function ticker() {
    clearInterval(tick);
    tick = setInterval(() => {
      if (!visible()) return clearInterval(tick);
      const now = nowMs();
      root.querySelectorAll('[data-left]').forEach((n) => {
        const j = data?.transcriptions?.find((x) => x.id === n.closest('.temp-job')?.dataset.id);
        if (j?.expires) {
          const left = j.expires - now;
          n.textContent = `Se borra en ${clock(left)}`;
          if (left <= -2000) void refresh();
        }
      });
    }, 1000);
  }

  document.addEventListener('axon:section', (e) => {
    if (e.detail === 'temp') { void refresh(); ticker(); }
    else { clearTimeout(timer); clearInterval(tick); }
  });
  document.addEventListener('axon:session-expired', () => { clearTimeout(timer); clearInterval(tick); });
  if (document.getElementById('tab-temp')?.classList.contains('active')) { void refresh(); ticker(); }
})();
