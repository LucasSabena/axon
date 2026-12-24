// Page organiser for AxonDocumentViewer: delete, rotate, reorder (drag and
// drop or keyboard), merge other PDFs and extract pages to a new file.
import { organizePdf, buildPdf } from '/pdf-annotations.js?v=30c4361a6097';

const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const ico = name => typeof icon === 'function' ? icon(name) : '';

export function openOrganizer(host) {
  const { root, lib } = host;
  const docs = [{ name: host.name, pdf: host.pdf, bytes: null }]; // index 0 = this file; extras follow
  let items = Array.from({ length: host.total }, (_, i) => ({ key: 's' + i, doc: 0, index: i, rotate: 0, size: null }));
  const initial = JSON.stringify(items.map(it => [it.doc, it.index, it.rotate]));
  const selected = new Set(); let anchor = null, busy = false, closed = false;

  const box = el('div', 'axon-org'); box.setAttribute('role', 'dialog'); box.setAttribute('aria-label', 'Organizar páginas');
  const bar = el('div', 'axon-org-bar'), grid = el('div', 'axon-org-grid'), foot = el('div', 'axon-org-foot');
  grid.setAttribute('role', 'listbox'); grid.setAttribute('aria-multiselectable', 'true'); grid.setAttribute('aria-label', 'Páginas');
  const tool = (parent, label, glyph, run, cls = 'btn-secondary') => {
    const b = el('button', cls + ' axon-org-btn'); b.type = 'button'; b.title = label; b.setAttribute('aria-label', label);
    b.innerHTML = ico(glyph) + `<span>${label}</span>`; b.addEventListener('click', run); parent.append(b); return b;
  };
  const title = el('strong', 'axon-org-title', 'Organizar páginas');
  const gSel = el('div', 'axon-doc-group'), gEdit = el('div', 'axon-doc-group'), gAdd = el('div', 'axon-doc-group');
  bar.append(title, gSel, gEdit, gAdd);
  const allBtn = tool(gSel, 'Seleccionar todo', 'check-check', () => { if (selected.size === items.length) selected.clear(); else items.forEach(it => selected.add(it.key)); paintSelection(); });
  const rotL = tool(gEdit, 'Rotar a la izquierda', 'rotate-ccw', () => rotate(-90));
  const rotR = tool(gEdit, 'Rotar a la derecha', 'rotate-cw', () => rotate(90));
  const left = tool(gEdit, 'Mover antes', 'arrow-left', () => shift(-1));
  const right = tool(gEdit, 'Mover después', 'arrow-right', () => shift(1));
  const del = tool(gEdit, 'Eliminar', 'trash-2', () => removeSelected());
  const file = el('input'); file.type = 'file'; file.accept = 'application/pdf,.pdf'; file.multiple = true; file.hidden = true;
  tool(gAdd, 'Agregar PDF…', 'file-plus-2', () => file.click()); gAdd.append(file);
  const extract = tool(gAdd, 'Extraer selección', 'file-output', () => void doExtract());
  file.addEventListener('change', () => { void addFiles([...file.files]); file.value = ''; });
  const info = el('span', 'axon-org-info'); info.setAttribute('role', 'status'); info.setAttribute('aria-live', 'polite');
  const cancel = el('button', 'btn-secondary', 'Cancelar'); cancel.type = 'button'; cancel.addEventListener('click', () => close());
  const download = el('button', 'btn-secondary', 'Descargar copia'); download.type = 'button'; download.addEventListener('click', () => void doDownload());
  const save = el('button', 'btn-primary', 'Guardar cambios'); save.type = 'button'; save.addEventListener('click', () => void doSave()); save.hidden = !host.saveUrl;
  foot.append(info, cancel, download, save);
  box.append(bar, grid, foot); root.append(box);
  if (typeof refreshIcons === 'function') refreshIcons(box);

  // ---- Thumbnails (lazy)
  const io = new IntersectionObserver(entries => { for (const e of entries) if (e.isIntersecting) { io.unobserve(e.target); void thumb(e.target); } }, { root: grid, rootMargin: '300px 0px' });
  async function thumb(card) {
    const it = items.find(x => x.key === card.dataset.key); if (!it) return;
    try {
      const page = await docs[it.doc].pdf.getPage(it.index + 1), base = page.getViewport({ scale: 1 }), vp = page.getViewport({ scale: 220 / Math.max(base.width, base.height) });
      const c = el('canvas'); c.width = Math.ceil(vp.width); c.height = Math.ceil(vp.height);
      await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
      it.size = [vp.width, vp.height]; if (!closed) { card.querySelector('.axon-org-sheet').replaceChildren(c); layoutCard(card, it); }
    } catch {}
  }
  function layoutCard(card, it) {
    const sheet = card.querySelector('.axon-org-sheet'), [w, h] = it.size || [150, 200], turned = Math.abs(it.rotate) % 180 === 90, k = 150 / Math.max(turned ? h : w, turned ? w : h);
    sheet.style.width = w * k + 'px'; sheet.style.height = h * k + 'px'; sheet.style.transform = `rotate(${it.rotate}deg)`;
    card.querySelector('.axon-org-frame').style.height = Math.max(turned ? w * k : h * k, 40) + 'px';
  }
  const labelOf = it => it.doc ? `${docs[it.doc].name} · ${it.index + 1}` : `Página ${it.index + 1}`;
  function render() {
    io.disconnect(); grid.replaceChildren();
    items.forEach((it, n) => {
      const card = el('div', 'axon-org-card'); card.dataset.key = it.key; card.tabIndex = 0; card.draggable = true;
      card.setAttribute('role', 'option'); card.setAttribute('aria-label', `${n + 1}: ${labelOf(it)}${it.rotate ? `, rotada ${it.rotate}°` : ''}`);
      const frame = el('div', 'axon-org-frame'), sheet = el('div', 'axon-org-sheet'); frame.append(sheet);
      if (it.doc) card.classList.add('extra');
      card.append(frame, el('span', 'axon-org-num', String(n + 1)), el('small', 'axon-org-src', labelOf(it)));
      grid.append(card); layoutCard(card, it); io.observe(card);
    });
    paintSelection(); syncInfo();
  }
  function paintSelection() {
    for (const c of grid.children) { const on = selected.has(c.dataset.key); c.classList.toggle('on', on); c.setAttribute('aria-selected', String(on)); }
    const n = selected.size; for (const b of [rotL, rotR, left, right, del, extract]) b.disabled = !n || busy;
    allBtn.querySelector('span').textContent = n === items.length && n ? 'Quitar selección' : 'Seleccionar todo';
    syncInfo();
  }
  const changed = () => JSON.stringify(items.map(it => [it.doc, it.index, it.rotate])) !== initial;
  function syncInfo(text) {
    info.textContent = text ?? `${items.length} páginas${selected.size ? ` · ${selected.size} seleccionadas` : ''}${changed() ? ' · cambios sin guardar' : ''}`;
    save.disabled = busy || !changed() || !items.length; download.disabled = busy || !items.length;
  }
  // ---- Selection: click, Ctrl/⌘ toggles, Shift selects a range.
  grid.addEventListener('click', e => {
    const card = e.target.closest('.axon-org-card'); if (!card) { if (e.target === grid) { selected.clear(); paintSelection(); } return; }
    const key = card.dataset.key, keys = items.map(it => it.key);
    if (e.shiftKey && anchor) { const a = keys.indexOf(anchor), b = keys.indexOf(key); if (!(e.ctrlKey || e.metaKey)) selected.clear(); keys.slice(Math.min(a, b), Math.max(a, b) + 1).forEach(k => selected.add(k)); }
    else if (e.ctrlKey || e.metaKey) { selected.has(key) ? selected.delete(key) : selected.add(key); anchor = key; }
    else { selected.clear(); selected.add(key); anchor = key; }
    paintSelection();
  });
  grid.addEventListener('keydown', e => {
    const card = e.target.closest('.axon-org-card'); if (!card) return;
    const n = [...grid.children].indexOf(card), cols = Math.max(1, Math.round(grid.clientWidth / (card.offsetWidth + 16)));
    const focus = k => { const c = grid.children[Math.max(0, Math.min(items.length - 1, k))]; c?.focus(); return c; };
    if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); card.click(); }
    else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); if (!selected.size) selected.add(card.dataset.key); removeSelected(); }
    else if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) { e.preventDefault(); if (!selected.size) selected.add(card.dataset.key); shift(e.key === 'ArrowLeft' ? -1 : 1); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); focus(n - 1); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); focus(n + 1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); focus(n - cols); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); focus(n + cols); }
    else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') { e.preventDefault(); items.forEach(it => selected.add(it.key)); paintSelection(); }
    e.stopPropagation();
  });
  box.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Escape' && !busy) { e.preventDefault(); close(); } });
  // ---- Drag and drop to reorder; dropping PDF files adds them.
  let dragging = null, marker = null;
  grid.addEventListener('dragstart', e => {
    const card = e.target.closest('.axon-org-card'); if (!card) return;
    if (!selected.has(card.dataset.key)) { selected.clear(); selected.add(card.dataset.key); paintSelection(); }
    dragging = new Set(selected); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', 'axon-pages');
    requestAnimationFrame(() => { for (const c of grid.children) c.classList.toggle('dragging', dragging.has(c.dataset.key)); });
  });
  const clearMarker = () => { marker?.classList.remove('drop-before', 'drop-after'); marker = null; };
  grid.addEventListener('dragover', e => {
    const files = [...e.dataTransfer.types].includes('Files');
    if (!dragging && !files) return; e.preventDefault(); e.dataTransfer.dropEffect = files ? 'copy' : 'move';
    const card = e.target.closest('.axon-org-card'); clearMarker(); if (!card) return;
    const r = card.getBoundingClientRect(); marker = card; card.classList.add(e.clientX < r.left + r.width / 2 ? 'drop-before' : 'drop-after');
  });
  grid.addEventListener('dragleave', e => { if (!grid.contains(e.relatedTarget)) clearMarker(); });
  grid.addEventListener('drop', e => {
    e.preventDefault(); const card = marker, after = card?.classList.contains('drop-after'); clearMarker();
    let at = card ? items.findIndex(it => it.key === card.dataset.key) + (after ? 1 : 0) : items.length;
    if (!dragging) { const pdfs = [...e.dataTransfer.files].filter(f => /\.pdf$/i.test(f.name) || f.type === 'application/pdf'); if (pdfs.length) void addFiles(pdfs, at); return; }
    const moving = items.filter(it => dragging.has(it.key)); at -= items.slice(0, at).filter(it => dragging.has(it.key)).length;
    items = items.filter(it => !dragging.has(it.key)); items.splice(at, 0, ...moving); dragging = null; render();
  });
  grid.addEventListener('dragend', () => { dragging = null; clearMarker(); for (const c of grid.children) c.classList.remove('dragging'); });

  function rotate(d) { for (const it of items) if (selected.has(it.key)) it.rotate = ((it.rotate + d) % 360 + 360) % 360; for (const c of grid.children) { const it = items.find(x => x.key === c.dataset.key); if (selected.has(it.key)) layoutCard(c, it); } syncInfo(); }
  function shift(d) {
    const idx = items.map((it, n) => selected.has(it.key) ? n : -1).filter(n => n >= 0); if (!idx.length) return;
    if (d < 0 && idx[0] === 0 || d > 0 && idx.at(-1) === items.length - 1) return;
    for (const n of d < 0 ? idx : idx.reverse()) [items[n], items[n + d]] = [items[n + d], items[n]];
    const focusKey = document.activeElement?.closest?.('.axon-org-card')?.dataset.key; render(); if (focusKey) grid.querySelector(`[data-key="${focusKey}"]`)?.focus();
  }
  function removeSelected() {
    if (selected.size >= items.length) { syncInfo('No se pueden eliminar todas las páginas.'); return; }
    items = items.filter(it => !selected.has(it.key)); selected.clear(); render();
  }
  async function addFiles(files, at = null) {
    busy = true; paintSelection(); syncInfo('Leyendo PDF…');
    try {
      for (const f of files) {
        const bytes = new Uint8Array(await f.arrayBuffer());
        const pdf = await lib.getDocument({ data: bytes.slice(), isEvalSupported: false, enableXfa: false, cMapUrl: '/vendor/pdf/cmaps/', cMapPacked: true, standardFontDataUrl: '/vendor/pdf/standard_fonts/', wasmUrl: '/vendor/pdf/wasm/' }).promise;
        const doc = docs.push({ name: f.name.replace(/\.pdf$/i, ''), pdf, bytes }) - 1;
        const added = Array.from({ length: pdf.numPages }, (_, i) => ({ key: `d${doc}-${i}`, doc, index: i, rotate: 0, size: null }));
        const pos = at ?? (selected.size ? Math.max(...items.map((it, n) => selected.has(it.key) ? n : -1)) + 1 : items.length);
        items.splice(pos, 0, ...added); if (at != null) at += added.length;
        selected.clear(); added.forEach(it => selected.add(it.key));
      }
    } catch (e) { busy = false; render(); syncInfo(/password/i.test(e?.name || '') ? 'Ese PDF tiene contraseña: no se puede agregar.' : 'No se pudo leer ese PDF.'); return; }
    busy = false; render();
  }
  const plan = list => list.map(it => ({ src: it.doc - 1, index: it.index, rotate: it.rotate }));
  const extrasBytes = () => docs.slice(1).map(d => d.bytes);
  async function sourceBytes() { return host.settle ? host.settle() : { bytes: await host.pdf.getData(), sha: null }; }
  async function run(label, fn) {
    if (busy) return; busy = true; paintSelection(); syncInfo(label);
    let message;
    try { message = await fn(); } catch (e) { message = e?.name === 'TimeoutError' ? 'El servidor no respondió a tiempo. No se guardó nada; probá de nuevo.' : e?.message || 'No se pudo completar.'; }
    finally { busy = false; if (!closed) { paintSelection(); if (message) syncInfo(message); } }
  }
  function downloadBlob(bytes, name) {
    const a = el('a'); a.href = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' })); a.download = name;
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }
  const stem = () => host.name.replace(/\.pdf$/i, '');
  function rangeLabel(list) {
    const own = list.every(it => !it.doc), nums = list.map(it => it.index + 1);
    if (!own) return 'selección';
    const runs = []; for (const n of nums) { const r = runs.at(-1); if (r && n === r[1] + 1) r[1] = n; else runs.push([n, n]); }
    return 'páginas ' + runs.map(([a, b]) => a === b ? a : `${a}-${b}`).join(', ');
  }
  async function doSave() {
    await run('Guardando el PDF…', async () => {
      const { bytes, sha } = await sourceBytes(), out = await organizePdf(bytes, plan(items), extrasBytes());
      const r = await fetch(host.saveUrl + '&mode=full', { method: 'POST', credentials: 'same-origin', signal: AbortSignal.timeout(300000), headers: { 'Content-Type': 'application/pdf', 'X-Axon-Base-Sha': sha }, body: out });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || !data.ok) throw new Error(data.error || 'No se pudo guardar el PDF.');
      closed = true; io.disconnect(); box.remove(); host.onDone?.('Páginas guardadas en el PDF');
    });
  }
  async function doDownload() {
    await run('Preparando la copia…', async () => { const { bytes } = await sourceBytes(); downloadBlob(await organizePdf(bytes, plan(items), extrasBytes()), stem() + ' (organizado).pdf'); return 'Copia descargada.'; });
  }
  async function doExtract() {
    const chosen = items.filter(it => selected.has(it.key)); if (!chosen.length) return;
    await run('Creando el PDF…', async () => {
      const { bytes } = await sourceBytes(), out = await buildPdf(bytes, plan(chosen), extrasBytes()), name = `${stem()} (${rangeLabel(chosen)}).pdf`;
      if (!host.saveUrl || !host.path) { downloadBlob(out, name); return 'PDF descargado.'; }
      const dir = host.path.slice(0, host.path.lastIndexOf('/'));
      for (let n = 1; n < 50; n++) {
        const target = `${dir}/${n === 1 ? name : name.replace(/\.pdf$/, ` ${n}.pdf`)}`;
        const r = await fetch('/api/files/pdf-save?mode=new&path=' + encodeURIComponent(target), { method: 'POST', credentials: 'same-origin', signal: AbortSignal.timeout(300000), headers: { 'Content-Type': 'application/pdf' }, body: out });
        const data = await r.json().catch(() => ({}));
        if (r.ok && data.ok) { host.onCreated?.(target); return `Se creó «${target.split('/').pop()}» en la misma carpeta.`; }
        if (r.status !== 409) throw new Error(data.error || 'No se pudo crear el PDF.');
      }
      throw new Error('Ya existen demasiados archivos con ese nombre.');
    });
  }
  function close() {
    if (busy) return;
    if (changed() && !confirm('¿Descartar los cambios en las páginas?')) return;
    closed = true; io.disconnect(); for (const d of docs.slice(1)) d.pdf.destroy?.(); box.remove(); host.onClose?.();
  }
  render(); requestAnimationFrame(() => grid.querySelector('.axon-org-card')?.focus());
  return { close };
}
