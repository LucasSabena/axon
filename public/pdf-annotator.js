// PDF annotation editor for AxonDocumentViewer: highlight / underline / strike
// selected text, sticky notes on a point, free text, freehand ink, shapes and
// comments on any annotation. Everything is written into the PDF itself as
// standard annotations (see pdf-annotations.js) with debounced autosave.
import { boundsOf, quadBox, arrowHead, wrapText, hexToRgb, fromPdfJs, widgetOf, NOTE_SIZE } from '/pdf-annotations.js?v=30c4361a6097';

const SVGNS = 'http://www.w3.org/2000/svg';
const COLORS = [['#ffd400', 'Amarillo'], ['#7ee07e', 'Verde'], ['#5cc8ff', 'Celeste'], ['#ff8fc0', 'Rosa'], ['#e5484d', 'Rojo'], ['#2f6fed', 'Azul'], ['#111111', 'Negro']];
const TOOLS = [
  ['select', 'Seleccionar y mover', 'mouse-pointer-2', 'V'],
  ['highlight', 'Resaltar texto', 'highlighter', 'H'],
  ['underline', 'Subrayar texto', 'underline', 'U'],
  ['strike', 'Tachar texto', 'strikethrough', 'K'],
  ['note', 'Nota en un punto', 'message-square-plus', 'N'],
  ['freetext', 'Cuadro de texto', 'type', 'T'],
  ['ink', 'Dibujar a mano alzada', 'pen-line', 'D'],
  ['square', 'Rectángulo', 'square', 'R'],
  ['circle', 'Elipse', 'circle', 'E'],
  ['arrow', 'Flecha', 'move-up-right', 'A'],
  ['signature', 'Firma', 'signature', 'F'],
  ['stamp', 'Sello o imagen', 'stamp', 'S'],
];
const LABEL = { highlight: 'Resaltado', underline: 'Subrayado', strike: 'Tachado', squiggly: 'Ondulado', note: 'Nota', freetext: 'Texto', ink: 'Dibujo', square: 'Rectángulo', circle: 'Elipse', line: 'Línea', arrow: 'Flecha', stamp: 'Sello' };
const ICON = { highlight: 'highlighter', underline: 'underline', strike: 'strikethrough', squiggly: 'underline', note: 'message-square', freetext: 'type', ink: 'pen-line', square: 'square', circle: 'circle', line: 'minus', arrow: 'move-up-right', stamp: 'stamp' };
const TEXT_TOOLS = new Set(['highlight', 'underline', 'strike']);
const DEFAULT_COLOR = { highlight: '#ffd400', underline: '#2f6fed', strike: '#e5484d', note: '#ffd400', freetext: '#111111', ink: '#e5484d', square: '#e5484d', circle: '#e5484d', arrow: '#e5484d' };
const MOVABLE = new Set(['note', 'freetext', 'ink', 'square', 'circle', 'line', 'arrow', 'stamp']);
const RESIZABLE = new Set(['freetext', 'ink', 'square', 'circle', 'line', 'arrow', 'stamp']);
const PLACERS = new Set(['signature', 'stamp']);
const STAMPS = [['APROBADO', '#1f9d55'], ['REVISADO', '#2f6fed'], ['RECHAZADO', '#d93036'], ['BORRADOR', '#6b7280'], ['CONFIDENCIAL', '#d93036'], ['URGENTE', '#e8730c'], ['PAGADO', '#1f9d55'], ['COPIA', '#6b7280']];

const store = {
  get(k, d) { try { const v = localStorage.getItem('axon-pdf-' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('axon-pdf-' + k, JSON.stringify(v)); } catch {} },
};
let mePromise;
const author = () => mePromise ||= fetch('/api/me', { credentials: 'same-origin' }).then(r => r.json()).then(d => d.username || 'AXON').catch(() => 'AXON');
const uid = () => 'axon-' + (crypto.randomUUID?.() || Math.random().toString(36).slice(2) + Date.now().toString(36));
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const svg = (tag, attrs = {}) => { const e = document.createElementNS(SVGNS, tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); return e; };
const clone = v => JSON.parse(JSON.stringify(v));
const fmtDate = t => t ? new Date(t).toLocaleString('es', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
// What changes the drawing (contents only changes the comment, except for text boxes).
const sig = a => JSON.stringify([a.type, a.page, a.color, a.opacity, a.width, a.quads, a.paths, a.rect, a.line, a.fontSize, a.type === 'freetext' ? a.contents : '', a.image || '']);

export function createAnnotator(host) {
  const { root, stage, pdf } = host;
  const canSave = !!host.saveUrl;
  let list = [], tool = 'select', selected = null, panelOn = false, editing = null, destroyed = false;
  const original = new Map(), originPage = new Map(), saved = new Map(), views = new Map(), loaded = new Map();
  const images = new Map(); // image key -> data URL (signatures, stamps)
  const forms = new Map(), savedFields = new Map(); // field name -> { kind, value, widgets }
  let placing = null; // { key, aspect, width } while a signature/stamp waits for a click
  const undo = [], redo = [];
  const colors = store.get('colors', {}), widthPref = store.get('width', 2);
  const colorOf = t => colors[t] || DEFAULT_COLOR[t] || '#e5484d';

  // ---------- Toolbar ----------
  const bar = el('div', 'axon-pdf-bar'); bar.setAttribute('role', 'toolbar'); bar.setAttribute('aria-label', 'Herramientas de anotación');
  const btn = (parent, label, glyph, run, cls = '') => {
    const b = el('button', 'btn-secondary axon-doc-tool ' + cls); b.type = 'button'; b.title = label; b.setAttribute('aria-label', label);
    b.innerHTML = typeof icon === 'function' ? icon(glyph) : ''; if (typeof icon !== 'function') b.textContent = label[0];
    b.addEventListener('click', run); parent.append(b); return b;
  };
  const gTools = el('div', 'axon-doc-group'), gStyle = el('div', 'axon-doc-group'), gHist = el('div', 'axon-doc-group'), gSave = el('div', 'axon-doc-group axon-doc-group-end');
  bar.append(gTools, gStyle, gHist, gSave);
  const toolButtons = new Map();
  for (const [id, label, glyph, key] of TOOLS) {
    const b = btn(gTools, `${label} (${key})`, glyph, () => setTool(tool === id && id !== 'select' ? 'select' : id));
    b.setAttribute('aria-pressed', 'false'); toolButtons.set(id, b);
  }
  const swatches = el('div', 'axon-pdf-swatches'); swatches.setAttribute('role', 'radiogroup'); swatches.setAttribute('aria-label', 'Color');
  for (const [hex, name] of COLORS) {
    const s = el('button', 'axon-pdf-swatch'); s.type = 'button'; s.style.setProperty('--sw', hex); s.title = name; s.setAttribute('aria-label', 'Color ' + name); s.setAttribute('role', 'radio'); s.dataset.color = hex;
    s.addEventListener('click', () => pickColor(hex)); swatches.append(s);
  }
  const widthSel = el('select'); widthSel.setAttribute('aria-label', 'Grosor del trazo'); widthSel.title = 'Grosor del trazo';
  for (const w of [1, 2, 4, 8]) { const o = el('option', '', w + ' pt'); o.value = String(w); widthSel.append(o); }
  widthSel.value = String(widthPref);
  widthSel.addEventListener('change', () => { store.set('width', Number(widthSel.value)); if (selected && ['ink', 'square', 'circle', 'line', 'arrow'].includes(selected.type)) mutate(() => { selected.width = Number(widthSel.value); }); });
  const fontSel = el('select'); fontSel.setAttribute('aria-label', 'Tamaño del texto'); fontSel.title = 'Tamaño del texto';
  for (const f of [9, 11, 12, 14, 18, 24, 32]) { const o = el('option', '', f + ' pt'); o.value = String(f); fontSel.append(o); }
  fontSel.value = String(store.get('font', 12));
  fontSel.addEventListener('change', () => { store.set('font', Number(fontSel.value)); if (selected?.type === 'freetext') mutate(() => { selected.fontSize = Number(fontSel.value); fitText(selected); }); });
  gStyle.append(swatches, widthSel, fontSel);
  const undoBtn = btn(gHist, 'Deshacer (Ctrl+Z)', 'undo-2', () => history(-1));
  const redoBtn = btn(gHist, 'Rehacer (Ctrl+Shift+Z)', 'redo-2', () => history(1));
  const status = el('span', 'axon-pdf-status'); status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
  const saveBtn = btn(gSave, 'Guardar anotaciones en el PDF (Ctrl+S)', 'save', () => void saveNow());
  gSave.prepend(status);
  if (!canSave) { gTools.hidden = gStyle.hidden = gHist.hidden = saveBtn.hidden = true; status.textContent = host.readOnlyReason || 'Sólo lectura: las anotaciones no se pueden guardar en este archivo.'; }
  host.controls.after(bar);
  if (typeof refreshIcons === 'function') refreshIcons(bar);

  // ---------- Comments panel ----------
  const panel = el('aside', 'axon-pdf-panel'); panel.setAttribute('aria-label', 'Comentarios y anotaciones');
  const panelHead = el('div', 'axon-pdf-panel-head'), panelTitle = el('strong', '', 'Comentarios');
  const panelClose = el('button', 'icon-btn'); panelClose.type = 'button'; panelClose.setAttribute('aria-label', 'Cerrar comentarios'); panelClose.innerHTML = typeof icon === 'function' ? icon('x') : '×';
  panelClose.addEventListener('click', () => togglePanel(false));
  const filter = el('input'); filter.type = 'search'; filter.placeholder = 'Filtrar comentarios'; filter.setAttribute('aria-label', 'Filtrar comentarios');
  filter.addEventListener('input', () => renderPanel());
  const exportBtn = el('button', 'icon-btn'); exportBtn.type = 'button'; exportBtn.title = 'Descargar comentarios (.md)'; exportBtn.setAttribute('aria-label', 'Descargar comentarios en Markdown');
  exportBtn.innerHTML = typeof icon === 'function' ? icon('file-down') : '⇩'; exportBtn.addEventListener('click', () => exportComments('download'));
  const copyBtn = el('button', 'icon-btn'); copyBtn.type = 'button'; copyBtn.title = 'Copiar comentarios como texto'; copyBtn.setAttribute('aria-label', 'Copiar comentarios como texto');
  copyBtn.innerHTML = typeof icon === 'function' ? icon('clipboard-copy') : '⧉'; copyBtn.addEventListener('click', () => exportComments('copy'));
  const headTools = el('span', 'axon-pdf-panel-tools'); headTools.append(copyBtn, exportBtn, panelClose);
  panelHead.append(panelTitle, headTools);
  const panelList = el('div', 'axon-pdf-panel-list');
  panel.append(panelHead, filter, panelList); host.body.append(panel);
  if (typeof refreshIcons === 'function') refreshIcons(panelHead);

  // ---------- Floating menus (selection / annotation / comment card) ----------
  root.classList.add('axon-pdf-root');
  const pop = el('div', 'axon-pdf-pop'); pop.hidden = true; pop.setAttribute('role', 'toolbar'); root.append(pop);
  const card = el('div', 'axon-pdf-card'); card.hidden = true; card.setAttribute('role', 'dialog'); card.setAttribute('aria-label', 'Comentario'); root.append(card);
  let popAnchor = null;
  function place(box, rect) {
    const r = root.getBoundingClientRect(), w = box.offsetWidth, h = box.offsetHeight;
    let x = rect.left - r.left + rect.width / 2 - w / 2, y = rect.top - r.top - h - 8;
    if (y < 48) y = rect.bottom - r.top + 8;
    box.style.left = Math.max(6, Math.min(r.width - w - 6, x)) + 'px'; box.style.top = Math.max(6, Math.min(r.height - h - 6, y)) + 'px';
  }
  const closePop = () => { pop.hidden = true; popAnchor = null; };
  function showPop(items, anchor) {
    pop.replaceChildren();
    for (const it of items) {
      if (it === '|') { pop.append(el('span', 'axon-pdf-sep')); continue; }
      if (it.colors) {
        for (const [hex, name] of COLORS) { const s = el('button', 'axon-pdf-swatch'); s.type = 'button'; s.style.setProperty('--sw', hex); s.title = name; s.setAttribute('aria-label', 'Color ' + name); s.classList.toggle('on', hex === it.current); s.addEventListener('click', () => it.colors(hex)); pop.append(s); }
        continue;
      }
      const b = el('button', 'btn-secondary axon-doc-tool'); b.type = 'button'; b.title = it.label; b.setAttribute('aria-label', it.label);
      b.innerHTML = (typeof icon === 'function' ? icon(it.icon) : '') + (it.text ? `<span>${it.text}</span>` : '');
      b.addEventListener('pointerdown', e => e.preventDefault()); // keep the text selection
      b.addEventListener('click', it.run); pop.append(b);
    }
    if (typeof refreshIcons === 'function') refreshIcons(pop);
    pop.hidden = false; popAnchor = anchor; place(pop, anchor());
  }
  stage.addEventListener('scroll', () => { if (!pop.hidden && popAnchor) { const r = popAnchor(); if (r) place(pop, r); else closePop(); } if (!card.hidden && cardAnchor) place(card, cardAnchor()); }, { passive: true });

  let cardAnchor = null, cardFor = null;
  function openCard(a, { fresh = false } = {}) {
    if (!a) return; closePop(); cardFor = a; select(a, false);
    card.replaceChildren();
    const head = el('div', 'axon-pdf-card-head');
    const who = el('span', '', [a.author, fmtDate(a.modified || a.created)].filter(Boolean).join(' · ') || LABEL[a.type]);
    const close = el('button', 'icon-btn'); close.type = 'button'; close.setAttribute('aria-label', 'Cerrar comentario'); close.innerHTML = typeof icon === 'function' ? icon('x') : '×';
    head.append(el('strong', '', a.type === 'note' ? 'Nota' : 'Comentario'), who, close);
    const ta = el('textarea'); ta.rows = 4; ta.value = a.contents || ''; ta.placeholder = a.type === 'note' ? 'Escribí la nota…' : 'Agregá un comentario…';
    ta.setAttribute('aria-label', a.type === 'note' ? 'Texto de la nota' : 'Comentario'); ta.readOnly = !canSave;
    const foot = el('div', 'axon-pdf-card-foot');
    const del = el('button', 'btn-secondary', 'Eliminar'); del.type = 'button'; del.hidden = !canSave;
    const done = el('button', 'btn-primary', 'Listo'); done.type = 'button';
    foot.append(del, done); card.append(head, ta, foot);
    const commit = () => {
      if (cardFor !== a) return; cardFor = null; card.hidden = true; cardAnchor = null;
      const value = ta.value.replace(/\s+$/, '');
      if (!canSave) return;
      if (fresh && a.type === 'note' && !value) { remove(a, true); return; }
      if (fresh || a.draft) { delete a.draft; a.contents = value; a.modified = Date.now(); changed(); return; }
      if (value !== (a.contents || '')) mutate(() => { a.contents = value; a.modified = Date.now(); });
    };
    close.addEventListener('click', commit); done.addEventListener('click', commit);
    del.addEventListener('click', () => { cardFor = null; card.hidden = true; remove(a); });
    ta.addEventListener('keydown', e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); commit(); } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); commit(); } e.stopPropagation(); });
    if (typeof refreshIcons === 'function') refreshIcons(card);
    card.hidden = false; cardAnchor = () => anchorOf(a) || root.getBoundingClientRect(); place(card, cardAnchor());
    card._commit = commit;
    requestAnimationFrame(() => { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); });
  }
  const closeCard = () => { if (!card.hidden) card._commit?.(); };

  // ---------- Model helpers ----------
  const byId = id => list.find(a => a.id === id);
  const canvasDraws = a => original.has(a.id) && original.get(a.id) === sig(a) && a.type !== 'note';
  function snapshot() { undo.push(clone(list)); if (undo.length > 150) undo.shift(); redo.length = 0; syncHistory(); }
  function mutate(fn) { snapshot(); fn(); changed(); }
  function changed(pages) {
    syncHidden(); for (const i of pages || views.keys()) draw(i);
    renderPanel(); markDirty();
    if (selected && !byId(selected.id)) select(null);
  }
  function syncHistory() { undoBtn.disabled = !undo.length; redoBtn.disabled = !redo.length; }
  function history(d) {
    const from = d < 0 ? undo : redo, to = d < 0 ? redo : undo; if (!from.length) return;
    closeCard(); to.push(clone(list)); list = from.pop(); select(null); syncHistory(); changed();
  }
  function remove(a, silent = false) {
    // Silent: drop an empty note/text box that was just created, with its undo step.
    if (silent) { list = list.filter(x => x !== a); undo.pop(); syncHistory(); changed(); }
    else mutate(() => { list = list.filter(x => x !== a); });
    select(null); closePop();
  }
  let hidden = new Set();
  // Annotations the editor redraws are hidden from pdf.js' canvas (noView).
  function syncHidden() {
    const now = new Set(), present = new Set(list.map(a => a.id));
    for (const [id] of original) { const a = byId(id); if (!present.has(id) || !canvasDraws(a)) now.add(id); }
    const pages = new Set();
    for (const id of new Set([...now, ...hidden])) {
      if (now.has(id) === hidden.has(id)) continue;
      pdf.annotationStorage.setValue(id, { noView: now.has(id) }); pages.add(originPage.get(id));
    }
    hidden = now; for (const i of pages) host.rerender(i);
  }

  // ---------- Load annotations already in the PDF ----------
  async function loadPage(i) {
    if (loaded.has(i)) return loaded.get(i);
    const job = (async () => {
      const page = await host.getPage(i), items = await page.getAnnotations({ intent: 'display' });
      let text = null;
      for (const d of items) {
        const w = widgetOf(d, i);
        if (w) {
          const f = forms.get(w.name) || forms.set(w.name, { name: w.name, kind: w.kind, value: w.value, widgets: [] }).get(w.name);
          if (!f.widgets.some(x => x.id === w.id)) { f.widgets.push(w); if (w.kind === 'radio' && w.value) f.value = w.value; }
          if (!savedFields.has(w.name)) savedFields.set(w.name, JSON.stringify(f.value));
          continue;
        }
        const a = fromPdfJs(d, i); if (!a || original.has(a.id)) continue;
        if (a.quads) { text ||= await page.getTextContent().catch(() => ({ items: [] })); a.excerpt = excerpt(text, a.quads); }
        list.push(a); original.set(a.id, sig(a)); originPage.set(a.id, i); saved.set(a.id, { ref: a.id, sig: sig(a), contents: a.contents || '', page: i, original: true });
      }
    })();
    loaded.set(i, job); await job;
  }
  function excerpt(text, quads) {
    const boxes = quads.map(q => { const b = quadBox(q); return [b[0] - 1, b[1] - 1, b[2] + 1, b[3] + 1]; });
    let out = '', lastY = null;
    for (const it of text.items) {
      if (!it.str) continue; const [, , c, d, e, f] = it.transform, h = Math.hypot(c, d) || 10, n = it.str.length;
      for (let k = 0; k < n; k++) {
        const x = e + it.width * (k + 0.5) / n, y = f + h * 0.35;
        if (boxes.some(b => x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3])) { if (lastY != null && Math.abs(lastY - f) > h * 0.5 && !out.endsWith(' ')) out += ' '; out += it.str[k]; lastY = f; }
      }
      if (out && !out.endsWith(' ') && it.hasEOL) out += ' ';
    }
    return out.trim().replace(/\s+/g, ' ').slice(0, 400);
  }
  let allLoaded = false;
  const loadAll = (async () => {
    for (let i = 0; i < host.total && !destroyed; i++) {
      await loadPage(i).catch(() => {});
      if (i % 25 === 24) { syncHidden(); renderPanel(); await new Promise(r => setTimeout(r, 0)); }
    }
    allLoaded = true; if (!destroyed) { syncHidden(); for (const i of views.keys()) draw(i); renderPanel(); }
  })();

  // ---------- Page overlays ----------
  function attach(i, sheet, vp) {
    const layer = el('div', 'axon-pdf-layer'); layer.dataset.page = String(i);
    const g = svg('svg', { class: 'axon-pdf-svg', viewBox: `0 0 ${vp.width} ${vp.height}`, preserveAspectRatio: 'none' });
    layer.append(g); sheet.append(layer);
    views.set(i, { sheet, vp, layer, g });
    layer.classList.toggle('capture', tool !== 'select' && !TEXT_TOOLS.has(tool));
    draw(i); void loadPage(i).then(() => { syncHidden(); draw(i); });
  }
  function detach(i) { views.delete(i); }
  const P = (vp, x, y) => vp.convertToViewportPoint(x, y);
  function draw(i) {
    const v = views.get(i); if (!v || !v.layer.isConnected) { views.delete(i); return; }
    const { vp, layer, g } = v; g.replaceChildren(); for (const n of [...layer.children]) if (n !== g && !n.classList.contains('axon-pdf-field')) n.remove();
    const s = vp.scale;
    for (const a of list) {
      if (a.page !== i) continue;
      const ghost = canvasDraws(a), grp = svg('g', { 'data-id': a.id, class: 'axon-pdf-ann' + (ghost ? ' ghost' : '') + (selected?.id === a.id ? ' selected' : '') });
      const color = a.color, op = a.opacity ?? 1;
      const quadPts = q => [[q[0], q[1]], [q[2], q[3]], [q[6], q[7]], [q[4], q[5]]].map(([x, y]) => P(vp, x, y).join(',')).join(' ');
      if (a.type === 'highlight') for (const q of a.quads) grp.append(svg('polygon', { points: quadPts(q), fill: color, 'fill-opacity': ghost ? 0 : Math.min(1, op), class: 'hl' }));
      else if (['underline', 'strike', 'squiggly'].includes(a.type)) for (const q of a.quads) {
        const [x1, y1, x2, y2] = quadBox(q), h = y2 - y1, y = a.type === 'strike' ? y1 + h * 0.45 : y1 + h * 0.08;
        const p1 = P(vp, x1, y), p2 = P(vp, x2, y);
        grp.append(svg('polygon', { points: quadPts(q), fill: 'transparent', class: 'hit' }));
        if (!ghost) grp.append(svg('line', { x1: p1[0], y1: p1[1], x2: p2[0], y2: p2[1], stroke: color, 'stroke-width': Math.max(1, h / 14 * s), 'stroke-opacity': op, ...(a.type === 'squiggly' ? { 'stroke-dasharray': '3 2' } : {}) }));
      } else if (a.type === 'ink') for (const p of a.paths) {
        const pts = []; for (let k = 0; k < p.length; k += 2) pts.push(P(vp, p[k], p[k + 1]).join(','));
        grp.append(svg('polyline', { points: pts.join(' '), fill: 'none', stroke: 'transparent', 'stroke-width': Math.max(12, a.width * s + 8), class: 'hit', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
        if (!ghost) grp.append(svg('polyline', { points: pts.join(' '), fill: 'none', stroke: color, 'stroke-opacity': op, 'stroke-width': a.width * s, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
      } else if (a.type === 'square' || a.type === 'circle') {
        const c1 = P(vp, a.rect[0], a.rect[1]), c2 = P(vp, a.rect[2], a.rect[3]), x = Math.min(c1[0], c2[0]), y = Math.min(c1[1], c2[1]), w = Math.abs(c2[0] - c1[0]), h = Math.abs(c2[1] - c1[1]), sw = a.width * s;
        const attrs = { fill: 'none', stroke: ghost ? 'transparent' : color, 'stroke-opacity': op, 'stroke-width': ghost ? Math.max(12, sw + 8) : sw };
        const hit = { fill: 'none', stroke: 'transparent', 'stroke-width': Math.max(12, sw + 8), class: 'hit' };
        if (a.type === 'square') { grp.append(svg('rect', { x: x + sw / 2, y: y + sw / 2, width: Math.max(0, w - sw), height: Math.max(0, h - sw), ...hit })); if (!ghost) grp.append(svg('rect', { x: x + sw / 2, y: y + sw / 2, width: Math.max(0, w - sw), height: Math.max(0, h - sw), ...attrs })); }
        else { grp.append(svg('ellipse', { cx: x + w / 2, cy: y + h / 2, rx: Math.max(0, w / 2 - sw / 2), ry: Math.max(0, h / 2 - sw / 2), ...hit })); if (!ghost) grp.append(svg('ellipse', { cx: x + w / 2, cy: y + h / 2, rx: Math.max(0, w / 2 - sw / 2), ry: Math.max(0, h / 2 - sw / 2), ...attrs })); }
      } else if (a.type === 'line' || a.type === 'arrow') {
        const [x1, y1, x2, y2] = a.line, p1 = P(vp, x1, y1), p2 = P(vp, x2, y2), sw = a.width * s;
        grp.append(svg('line', { x1: p1[0], y1: p1[1], x2: p2[0], y2: p2[1], stroke: 'transparent', 'stroke-width': Math.max(12, sw + 8), class: 'hit' }));
        if (!ghost) {
          grp.append(svg('line', { x1: p1[0], y1: p1[1], x2: p2[0], y2: p2[1], stroke: color, 'stroke-opacity': op, 'stroke-width': sw, 'stroke-linecap': 'round' }));
          if (a.type === 'arrow') { const h = arrowHead(x1, y1, x2, y2, a.width); grp.append(svg('polyline', { points: [[h[0], h[1]], [h[2], h[3]], [h[4], h[5]]].map(([x, y]) => P(vp, x, y).join(',')).join(' '), fill: 'none', stroke: color, 'stroke-opacity': op, 'stroke-width': sw, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' })); }
        }
      } else if (a.type === 'freetext') {
        const box = htmlBox(vp, a.rect), div = el('div', 'axon-pdf-text' + (ghost ? ' ghost' : '') + (selected?.id === a.id ? ' selected' : ''));
        Object.assign(div.style, box, { fontSize: (a.fontSize || 12) * s + 'px', color: a.color });
        div.dataset.id = a.id; div.textContent = ghost ? '' : a.contents || '';
        if (editing?.id === a.id) div.style.visibility = 'hidden';
        layer.append(div); if (selected?.id === a.id) drawHandles(i); continue;
      } else if (a.type === 'stamp') {
        const box = htmlBox(vp, a.rect), node = a.image && images.has(a.image) ? el('img', 'axon-pdf-stamp') : el('div', 'axon-pdf-stamp ghost');
        if (node.tagName === 'IMG') { node.src = images.get(a.image); node.alt = a.label || 'Firma o sello'; node.draggable = false; if (ghost) node.style.opacity = '0'; }
        Object.assign(node.style, box); node.dataset.id = a.id; node.classList.toggle('selected', selected?.id === a.id);
        layer.append(node); if (selected?.id === a.id) drawHandles(i); continue;
      } else if (a.type === 'note') {
        const [x, y] = P(vp, a.rect[0], a.rect[3]), b = el('button', 'axon-pdf-note' + (selected?.id === a.id ? ' selected' : ''));
        b.type = 'button'; b.dataset.id = a.id; b.style.left = x + 'px'; b.style.top = y + 'px'; b.style.setProperty('--note', a.color);
        b.setAttribute('aria-label', 'Nota' + (a.contents ? ': ' + a.contents.slice(0, 120) : ' vacía')); b.title = a.contents ? a.contents.slice(0, 300) : 'Nota vacía';
        b.innerHTML = typeof icon === 'function' ? icon('message-square') : '✎';
        layer.append(b); continue;
      }
      if (a.contents && a.type !== 'freetext') {
        // A small comment marker next to annotations that carry a comment.
        const b = boundsOf(a), m = P(vp, b[2], b[3]);
        const dot = el('span', 'axon-pdf-dot'); dot.dataset.id = a.id; dot.style.left = m[0] + 'px'; dot.style.top = m[1] + 'px'; dot.title = a.contents.slice(0, 300); layer.append(dot);
      }
      g.append(grp);
    }
    if (selected && selected.page === i && selected.type !== 'note') {
      const b = boundsOf(selected), c1 = P(vp, b[0], b[1]), c2 = P(vp, b[2], b[3]);
      g.append(svg('rect', { x: Math.min(c1[0], c2[0]) - 3, y: Math.min(c1[1], c2[1]) - 3, width: Math.abs(c2[0] - c1[0]) + 6, height: Math.abs(c2[1] - c1[1]) + 6, class: 'axon-pdf-frame' }));
      if (!['freetext', 'stamp'].includes(selected.type)) drawHandles(i);
    }
    drawFields(i);
    if (typeof refreshIcons === 'function') refreshIcons(layer);
  }
  // Box used for resizing: the geometry itself, without stroke padding.
  function frameOf(a) {
    if (a.type === 'ink') { const xs = a.paths.flatMap(p => p.filter((_, k) => k % 2 === 0)), ys = a.paths.flatMap(p => p.filter((_, k) => k % 2)); return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]; }
    return a.rect.slice();
  }
  const canResize = a => canSave && RESIZABLE.has(a.type) && !(a.type === 'stamp' && !a.image);
  function drawHandles(i) {
    const a = selected, v = views.get(i); if (!a || !v || !canResize(a)) return;
    const pts = a.line ? [['p1', a.line[0], a.line[1]], ['p2', a.line[2], a.line[3]]]
      : (b => [['00', b[0], b[1]], ['10', b[2], b[1]], ['01', b[0], b[3]], ['11', b[2], b[3]]])(frameOf(a));
    for (const [h, x, y] of pts) { const [vx, vy] = P(v.vp, x, y); v.g.append(svg('rect', { x: vx - 5, y: vy - 5, width: 10, height: 10, rx: 2, class: 'axon-pdf-handle', 'data-handle': h, 'data-hid': a.id })); }
  }
  // Form fields: real inputs over the widget, kept across redraws so typing never loses focus.
  function drawFields(i) {
    const v = views.get(i); if (!v || !forms.size) return;
    const present = new Set();
    for (const f of forms.values()) for (const w of f.widgets) {
      if (w.page !== i) continue; present.add(w.id);
      let input = v.layer.querySelector(`.axon-pdf-field[data-wid="${CSS.escape(w.id)}"]`);
      const box = htmlBox(v.vp, w.rect), size = (w.fontSize || (w.multiLine ? 10 : Math.max(6, Math.min(12, Math.abs(w.rect[3] - w.rect[1]) * 0.65)))) * v.vp.scale;
      if (!input) {
        if (f.kind === 'choice') { input = el('select'); for (const o of w.options || []) { const opt = el('option', '', o.displayValue ?? o.exportValue); opt.value = o.exportValue ?? o.displayValue; input.append(opt); } }
        else if (f.kind === 'text' && w.multiLine) input = el('textarea');
        else { input = el('input'); input.type = f.kind === 'checkbox' ? 'checkbox' : f.kind === 'radio' ? 'radio' : 'text'; if (w.maxLen) input.maxLength = w.maxLen; }
        input.classList.add('axon-pdf-field'); input.dataset.wid = w.id; input.dataset.field = f.name;
        input.setAttribute('aria-label', w.label || f.name); input.title = w.label || f.name;
        input.disabled = w.readOnly || !canSave;
        input.addEventListener('keydown', e => e.stopPropagation());
        input.addEventListener(f.kind === 'text' ? 'input' : 'change', () => setField(f, w, input));
        v.layer.append(input);
      }
      Object.assign(input.style, box, { fontSize: size + 'px' });
      if (document.activeElement !== input) {
        if (f.kind === 'checkbox') input.checked = !!f.value;
        else if (f.kind === 'radio') input.checked = !!f.value && f.value === w.onState;
        else input.value = f.value ?? '';
      }
    }
    for (const n of v.layer.querySelectorAll('.axon-pdf-field')) if (!present.has(n.dataset.wid)) n.remove();
  }
  function setField(f, w, input) {
    f.value = f.kind === 'checkbox' ? input.checked : f.kind === 'radio' ? (input.checked ? w.onState : f.value) : input.value;
    for (const n of root.querySelectorAll(`.axon-pdf-field[data-field="${CSS.escape(f.name)}"]`)) {
      if (n === input) continue; const other = f.widgets.find(x => x.id === n.dataset.wid);
      if (f.kind === 'checkbox') n.checked = !!f.value; else if (f.kind === 'radio') n.checked = f.value === other?.onState; else n.value = f.value;
    }
    markDirty();
  }
  function htmlBox(vp, rect) {
    const c1 = P(vp, rect[0], rect[1]), c2 = P(vp, rect[2], rect[3]), s = vp.scale, rot = vp.rotation % 360;
    const w = Math.abs(rect[2] - rect[0]) * s, h = Math.abs(rect[3] - rect[1]) * s, cx = (c1[0] + c2[0]) / 2, cy = (c1[1] + c2[1]) / 2;
    return { left: cx - w / 2 + 'px', top: cy - h / 2 + 'px', width: w + 'px', height: h + 'px', transform: rot ? `rotate(${rot}deg)` : '' };
  }
  function anchorOf(a) {
    const v = views.get(a.page); if (!v) return null;
    const node = v.layer.querySelector(`[data-id="${CSS.escape(a.id)}"]`);
    return node?.getBoundingClientRect() || null;
  }
  // Viewport coordinates of a pointer event on page i, robust to CSS stretch while re-rendering.
  function at(e, i) {
    const v = views.get(i), r = v.sheet.getBoundingClientRect();
    return [(e.clientX - r.left) * v.vp.width / r.width, (e.clientY - r.top) * v.vp.height / r.height];
  }
  const toPdf = (i, [x, y]) => views.get(i).vp.convertToPdfPoint(x, y);

  // ---------- Selection ----------
  function select(a, withPop = true) {
    const before = selected; selected = a || null;
    for (const p of new Set([before?.page, selected?.page])) if (p != null) draw(p);
    for (const n of panelList.querySelectorAll('.axon-pdf-item')) n.classList.toggle('active', n.dataset.id === selected?.id);
    if (!selected) { closePop(); return; }
    if (selected.type === 'freetext') fontSel.value = String(selected.fontSize || 12);
    if (withPop && canSave) annPop(selected); else closePop();
  }
  function annPop(a) {
    const items = a.type === 'stamp' ? [] : [{ colors: hex => mutate(() => { a.color = hex; a.modified = Date.now(); colors[a.type] = hex; store.set('colors', colors); }), current: a.color }, '|'];
    if (a.type === 'freetext') items.push({ label: 'Editar texto', icon: 'pencil', run: () => editText(a) });
    else items.push({ label: a.contents ? 'Editar comentario' : 'Agregar comentario', icon: a.type === 'note' ? 'pencil' : 'message-square-plus', run: () => openCard(a) });
    items.push({ label: 'Eliminar (Supr)', icon: 'trash-2', run: () => remove(a) });
    showPop(items, () => anchorOf(a));
  }

  // ---------- Pointer interaction ----------
  let drag = null, inkGroup = null;
  stage.addEventListener('pointerdown', e => {
    if (e.button !== 0 || !canSave && tool !== 'select') return;
    const layer = e.target.closest?.('.axon-pdf-layer'), sheet = e.target.closest?.('.axon-doc-page');
    if (!sheet) { if (!e.target.closest('.axon-pdf-pop, .axon-pdf-card')) { select(null); } return; }
    const i = Number(sheet.dataset.page) - 1; if (!views.has(i)) return;
    if (e.target.closest?.('.axon-pdf-field')) return;
    const handle = e.target.closest?.('[data-handle]');
    if (handle && selected && canSave && tool === 'select') { e.preventDefault(); closePop(); startResize(e, selected, i, handle.dataset.handle); return; }
    const hitId = e.target.closest?.('[data-id]')?.dataset.id, hit = hitId && byId(hitId);
    if (tool === 'select' || TEXT_TOOLS.has(tool)) {
      if (hit) {
        e.preventDefault(); closeCard();
        if (hit.type === 'note') { select(hit, false); if (MOVABLE.has(hit.type) && canSave) startMove(e, hit, i, () => openCard(hit)); else openCard(hit); return; }
        select(hit);
        if (MOVABLE.has(hit.type) && canSave && !(hit.type === 'stamp' && !hit.image)) startMove(e, hit, i);
        return;
      }
      if (selected) select(null);
      return; // text selection proceeds in the text layer
    }
    if (!layer) return;
    e.preventDefault(); closeCard(); select(null);
    const p0 = at(e, i);
    if (PLACERS.has(tool)) {
      if (!placing) { openPicker(tool); return; }
      const [x, y] = toPdf(i, p0), w = placing.width, h = w / placing.aspect, pick = placing;
      void create(i, { type: 'stamp', rect: [x - w / 2, y - h / 2, x + w / 2, y + h / 2], image: pick.key, label: pick.label || '', aspect: pick.aspect, color: '#000000' })
        .then(a => { setTool('select'); select(a); });
      return;
    }
    if (tool === 'note') { void create(i, { type: 'note', rect: noteRect(toPdf(i, p0)), draft: true }).then(a => openCard(a, { fresh: true })); return; }
    if (tool === 'freetext') { const [x, y] = toPdf(i, p0), fs = Number(fontSel.value); void create(i, { type: 'freetext', rect: [x, y - fs * 1.2 - 4, x + 200, y], fontSize: fs, contents: '', draft: true }).then(a => editText(a, true)); return; }
    layer.setPointerCapture(e.pointerId);
    const v = views.get(i), preview = svg(tool === 'ink' ? 'polyline' : tool === 'square' ? 'rect' : tool === 'circle' ? 'ellipse' : 'line', { fill: 'none', stroke: colorOf(tool), 'stroke-width': Number(widthSel.value) * v.vp.scale, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', class: 'axon-pdf-preview' });
    v.g.append(preview);
    drag = { kind: 'draw', i, p0, pts: [p0], preview, layer, pointer: e.pointerId };
  });
  stage.addEventListener('pointermove', e => {
    if (!drag || e.pointerId !== drag.pointer) return;
    const p = at(e, drag.i);
    if (drag.kind === 'move') { moveTo(p); return; }
    if (drag.kind === 'resize') { resizeTo(p); return; }
    const { preview, p0 } = drag;
    if (tool === 'ink') { const last = drag.pts.at(-1); if (Math.hypot(p[0] - last[0], p[1] - last[1]) < 1.5) return; drag.pts.push(p); preview.setAttribute('points', drag.pts.map(q => q.join(',')).join(' ')); }
    else if (tool === 'square') { Object.entries({ x: Math.min(p0[0], p[0]), y: Math.min(p0[1], p[1]), width: Math.abs(p[0] - p0[0]), height: Math.abs(p[1] - p0[1]) }).forEach(([k, v]) => preview.setAttribute(k, v)); }
    else if (tool === 'circle') { Object.entries({ cx: (p0[0] + p[0]) / 2, cy: (p0[1] + p[1]) / 2, rx: Math.abs(p[0] - p0[0]) / 2, ry: Math.abs(p[1] - p0[1]) / 2 }).forEach(([k, v]) => preview.setAttribute(k, v)); }
    else { Object.entries({ x1: p0[0], y1: p0[1], x2: p[0], y2: p[1] }).forEach(([k, v]) => preview.setAttribute(k, v)); }
    drag.p = p;
  });
  const endDrag = e => {
    if (!drag || e.pointerId !== drag.pointer) return;
    const d = drag; drag = null;
    if (d.kind === 'move' || d.kind === 'resize') { finishMove(d); return; }
    d.preview.remove();
    const i = d.i, w = Number(widthSel.value), p = d.p || d.p0, small = Math.hypot(p[0] - d.p0[0], p[1] - d.p0[1]) < 4;
    if (tool === 'ink') {
      const pts = simplify(d.pts.map(q => toPdf(i, q)), 0.4).flat();
      if (inkGroup && inkGroup.page === i && Date.now() - inkGroup.at < 1500 && byId(inkGroup.id)) {
        const a = byId(inkGroup.id); mutate(() => { a.paths.push(pts); a.modified = Date.now(); }); inkGroup.at = Date.now();
      } else void create(i, { type: 'ink', paths: [pts], width: w }).then(a => { inkGroup = { id: a.id, page: i, at: Date.now() }; });
      return;
    }
    if (small) return;
    const a0 = toPdf(i, d.p0), a1 = toPdf(i, p);
    if (tool === 'square' || tool === 'circle') void create(i, { type: tool, rect: [Math.min(a0[0], a1[0]), Math.min(a0[1], a1[1]), Math.max(a0[0], a1[0]), Math.max(a0[1], a1[1])], width: w });
    else void create(i, { type: tool, line: [...a0, ...a1], width: w });
  };
  stage.addEventListener('pointerup', endDrag); stage.addEventListener('pointercancel', endDrag);
  stage.addEventListener('dblclick', e => {
    const id = e.target.closest?.('[data-id]')?.dataset.id, a = id && byId(id); if (!a) return;
    e.preventDefault(); if (a.type === 'freetext' && canSave) editText(a); else openCard(a);
  });
  function noteRect([x, y]) { return [x - 4, y - NOTE_SIZE + 4, x - 4 + NOTE_SIZE, y + 4]; }
  function startMove(e, a, i, onClick) {
    const layer = views.get(i).layer; try { layer.setPointerCapture(e.pointerId); } catch {}
    drag = { kind: 'move', a, i, start: toPdf(i, at(e, i)), before: clone(a), moved: false, pointer: e.pointerId, onClick };
  }
  function startResize(e, a, i, handle) {
    const layer = views.get(i).layer; try { layer.setPointerCapture(e.pointerId); } catch {}
    drag = { kind: 'resize', a, i, handle, before: clone(a), frame: frameOf(a), moved: false, pointer: e.pointerId };
  }
  function resizeTo(p) {
    const d = drag, a = d.a, b = d.before, [x, y] = toPdf(d.i, p); d.moved = true;
    if (a.line) { if (d.handle === 'p1') a.line = [x, y, b.line[2], b.line[3]]; else a.line = [b.line[0], b.line[1], x, y]; draw(d.i); return; }
    const f = d.frame, fx = d.handle[0] === '0' ? f[2] : f[0], fy = d.handle[1] === '0' ? f[3] : f[1];
    let w = Math.max(6, Math.abs(x - fx)), h = Math.max(6, Math.abs(y - fy));
    if (a.type === 'stamp') { const ratio = (f[2] - f[0]) / (f[3] - f[1] || 1); if (w / h > ratio) w = h * ratio; else h = w / ratio; }
    const nx0 = x < fx ? fx - w : fx, ny0 = y < fy ? fy - h : fy, box = [nx0, ny0, nx0 + w, ny0 + h];
    if (a.type === 'ink') {
      const sx = (box[2] - box[0]) / ((f[2] - f[0]) || 1), sy = (box[3] - box[1]) / ((f[3] - f[1]) || 1);
      a.paths = b.paths.map(pts => pts.map((v, k) => k % 2 ? box[1] + (v - f[1]) * sy : box[0] + (v - f[0]) * sx));
    } else a.rect = box;
    draw(d.i);
  }
  function moveTo(p) {
    const d = drag, [x, y] = toPdf(d.i, p), dx = x - d.start[0], dy = y - d.start[1];
    if (!d.moved && Math.hypot(dx, dy) * views.get(d.i).vp.scale < 3) return;
    if (!d.moved) { d.moved = true; closePop(); }
    const a = d.a, b = d.before;
    if (b.rect) a.rect = [b.rect[0] + dx, b.rect[1] + dy, b.rect[2] + dx, b.rect[3] + dy];
    if (b.line) a.line = [b.line[0] + dx, b.line[1] + dy, b.line[2] + dx, b.line[3] + dy];
    if (b.paths) a.paths = b.paths.map(pts => pts.map((v, k) => v + (k % 2 ? dy : dx)));
    draw(d.i);
  }
  function finishMove(d) {
    if (!d.moved) { d.onClick?.(); return; }
    const after = clone(d.a); Object.assign(d.a, d.before);
    mutate(() => { Object.assign(d.a, after, { modified: Date.now() }); });
    if (d.a.type !== 'note') annPop(d.a);
  }
  // ---------- Signatures and stamps ----------
  const dialog = el('div', 'axon-pdf-dialog'); dialog.hidden = true; dialog.setAttribute('role', 'dialog'); dialog.setAttribute('aria-modal', 'true'); root.append(dialog);
  function closeDialog() { dialog.hidden = true; dialog.replaceChildren(); }
  dialog.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Escape') { e.preventDefault(); closeDialog(); setTool('select'); } });
  dialog.addEventListener('pointerdown', e => { if (e.target === dialog) { closeDialog(); setTool('select'); } });
  const imageKey = dataUrl => { for (const [k, v] of images) if (v === dataUrl) return k; const k = 'img-' + uid(); images.set(k, dataUrl); return k; };
  function usePick(dataUrl, aspect, width, label = '') {
    closeDialog(); placing = { key: imageKey(dataUrl), aspect, width, label };
    setStatusHint('Hacé clic en la página donde va ' + (label ? 'el sello' : 'la imagen') + '.');
  }
  const setStatusHint = text => { status.textContent = text; status.dataset.kind = ''; };
  function trimCanvas(c) {
    const ctx = c.getContext('2d'), { width, height } = c, data = ctx.getImageData(0, 0, width, height).data;
    let x0 = width, y0 = height, x1 = -1, y1 = -1;
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (data[(y * width + x) * 4 + 3] > 8) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    if (x1 < 0) return null;
    const pad = 6, out = document.createElement('canvas'); out.width = x1 - x0 + 1 + pad * 2; out.height = y1 - y0 + 1 + pad * 2;
    out.getContext('2d').drawImage(c, x0 - pad, y0 - pad, out.width, out.height, 0, 0, out.width, out.height); return out;
  }
  async function fileToImage(file, max = 1600) {
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise((ok, bad) => { const im = new Image(); im.onload = () => ok(im); im.onerror = bad; im.src = url; });
      const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight)), c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(img.naturalWidth * k)); c.height = Math.max(1, Math.round(img.naturalHeight * k));
      const ctx = c.getContext('2d'); ctx.drawImage(img, 0, 0, c.width, c.height);
      const png = file.type === 'image/png' || file.type === 'image/svg+xml' || file.type === 'image/webp' || file.type === 'image/gif';
      return { url: c.toDataURL(png ? 'image/png' : 'image/jpeg', 0.9), aspect: c.width / c.height };
    } finally { URL.revokeObjectURL(url); }
  }
  function stampImage(label, color) {
    const c = document.createElement('canvas'), ctx = c.getContext('2d'), font = 'bold 64px Helvetica, Arial, sans-serif';
    ctx.font = font; const w = Math.ceil(ctx.measureText(label).width) + 80, h = 120; c.width = w; c.height = h;
    ctx.font = font; ctx.strokeStyle = color; ctx.fillStyle = color; ctx.lineWidth = 8;
    ctx.beginPath(); ctx.roundRect(6, 6, w - 12, h - 12, 18); ctx.stroke();
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(label, w / 2, h / 2 + 3);
    ctx.font = '600 16px Helvetica, Arial, sans-serif'; ctx.fillText(new Date().toLocaleDateString('es'), w / 2, h - 22);
    return { url: c.toDataURL('image/png'), aspect: w / h };
  }
  function dialogShell(title) {
    dialog.replaceChildren(); const box = el('div', 'axon-pdf-dialog-box'), head = el('div', 'axon-pdf-dialog-head');
    const close = el('button', 'icon-btn'); close.type = 'button'; close.setAttribute('aria-label', 'Cerrar'); close.innerHTML = typeof icon === 'function' ? icon('x') : '×';
    close.addEventListener('click', () => { closeDialog(); setTool('select'); });
    head.append(el('strong', '', title), close); box.append(head); dialog.append(box); dialog.setAttribute('aria-label', title); dialog.hidden = false; return box;
  }
  function openPicker(kind) {
    if (kind === 'signature') return openSignature();
    const box = dialogShell('Sellos e imágenes'), grid = el('div', 'axon-pdf-stamp-grid');
    for (const [label, color] of STAMPS) {
      const b = el('button', 'axon-pdf-stamp-choice', label); b.type = 'button'; b.style.color = color; b.style.borderColor = color;
      b.addEventListener('click', () => { const s = stampImage(label, color); usePick(s.url, s.aspect, 130, label); }); grid.append(b);
    }
    const saved = store.get('images', []);
    const mine = el('div', 'axon-pdf-sig-list');
    saved.forEach((url, k) => mine.append(savedChoice(url, () => { const im = new Image(); im.onload = () => usePick(url, im.naturalWidth / im.naturalHeight, 140); im.src = url; }, () => { saved.splice(k, 1); store.set('images', saved); openPicker('stamp'); })));
    const upload = el('label', 'btn-secondary axon-pdf-upload'); const file = el('input'); file.type = 'file'; file.accept = 'image/png,image/jpeg,image/webp,image/svg+xml'; file.hidden = true;
    upload.append(el('span', '', 'Subir imagen o logo…'), file);
    file.addEventListener('change', async () => { const f = file.files[0]; if (!f) return; const im = await fileToImage(f, 900); const list = store.get('images', []); list.unshift(im.url); store.set('images', list.slice(0, 4)); usePick(im.url, im.aspect, 140); });
    box.append(el('p', 'axon-pdf-dialog-hint', 'Elegí un sello y hacé clic en la página. Después podés moverlo y cambiarle el tamaño.'), grid);
    if (saved.length) box.append(el('h4', '', 'Tus imágenes'), mine);
    box.append(upload); if (typeof refreshIcons === 'function') refreshIcons(dialog);
    grid.querySelector('button')?.focus();
  }
  function savedChoice(url, use, del) {
    const wrap = el('div', 'axon-pdf-sig'), b = el('button', 'axon-pdf-sig-use'); b.type = 'button'; b.setAttribute('aria-label', 'Usar esta imagen');
    const img = el('img'); img.src = url; img.alt = ''; b.append(img); b.addEventListener('click', use);
    const x = el('button', 'icon-btn axon-pdf-sig-del'); x.type = 'button'; x.setAttribute('aria-label', 'Borrar'); x.innerHTML = typeof icon === 'function' ? icon('x') : '×'; x.addEventListener('click', del);
    wrap.append(b, x); return wrap;
  }
  function openSignature() {
    const box = dialogShell('Firma'), sigs = store.get('signatures', []);
    if (sigs.length) {
      const list = el('div', 'axon-pdf-sig-list');
      sigs.forEach((url, k) => list.append(savedChoice(url, () => { const im = new Image(); im.onload = () => usePick(url, im.naturalWidth / im.naturalHeight, 150); im.src = url; }, () => { sigs.splice(k, 1); store.set('signatures', sigs); openSignature(); })));
      box.append(el('h4', '', 'Tus firmas'), list);
    }
    box.append(el('h4', '', 'Nueva firma'));
    const tabs = el('div', 'axon-doc-side-tabs'), pane = el('div', 'axon-pdf-sig-pane'); tabs.setAttribute('role', 'tablist'); box.append(tabs, pane);
    const ink = '#1b2f73'; let current = () => null;
    const tab = (label, build) => { const b = el('button', '', label); b.type = 'button'; b.setAttribute('role', 'tab'); b.addEventListener('click', () => { for (const t of tabs.children) t.setAttribute('aria-selected', String(t === b)); pane.replaceChildren(); current = build(); }); tabs.append(b); return b; };
    const first = tab('Dibujar', () => {
      const c = el('canvas', 'axon-pdf-pad'); c.width = 900; c.height = 300; pane.append(c, el('small', 'axon-pdf-dialog-hint', 'Firmá con el mouse, el dedo o un lápiz.'));
      const ctx = c.getContext('2d'); ctx.lineCap = ctx.lineJoin = 'round'; ctx.strokeStyle = ink; ctx.lineWidth = 5; let down = false, last = null, drawn = false;
      const pos = e => { const r = c.getBoundingClientRect(); return [(e.clientX - r.left) * c.width / r.width, (e.clientY - r.top) * c.height / r.height]; };
      c.addEventListener('pointerdown', e => { down = true; last = pos(e); c.setPointerCapture(e.pointerId); });
      c.addEventListener('pointermove', e => { if (!down) return; const p = pos(e); ctx.beginPath(); ctx.moveTo(...last); ctx.lineTo(...p); ctx.stroke(); last = p; drawn = true; });
      c.addEventListener('pointerup', () => { down = false; });
      return () => drawn ? trimCanvas(c) : null;
    });
    tab('Escribir', () => {
      const input = el('input'); input.type = 'text'; input.placeholder = 'Tu nombre'; input.setAttribute('aria-label', 'Nombre para la firma'); input.className = 'axon-pdf-sig-name';
      const preview = el('div', 'axon-pdf-sig-preview'); pane.append(input, preview); input.addEventListener('input', () => { preview.textContent = input.value; }); requestAnimationFrame(() => input.focus());
      return () => {
        if (!input.value.trim()) return null; const c = document.createElement('canvas'); c.width = 1200; c.height = 260; const ctx = c.getContext('2d');
        ctx.font = 'italic 120px "Segoe Script", "Brush Script MT", "Snell Roundhand", cursive'; ctx.fillStyle = ink; ctx.textBaseline = 'middle'; ctx.fillText(input.value.trim(), 20, 130); return trimCanvas(c);
      };
    });
    tab('Imagen', () => {
      const file = el('input'); file.type = 'file'; file.accept = 'image/png,image/jpeg,image/webp'; file.setAttribute('aria-label', 'Imagen de la firma'); let picked = null;
      const preview = el('img', 'axon-pdf-sig-img'); preview.alt = ''; pane.append(file, preview, el('small', 'axon-pdf-dialog-hint', 'Mejor un PNG con fondo transparente.'));
      file.addEventListener('change', async () => { if (file.files[0]) { picked = await fileToImage(file.files[0], 1200); preview.src = picked.url; } });
      return () => picked;
    });
    const foot = el('div', 'axon-pdf-card-foot'), ok = el('button', 'btn-primary', 'Guardar y usar'); ok.type = 'button'; foot.append(ok); box.append(foot);
    ok.addEventListener('click', () => {
      const r = current(); if (!r) return;
      const url = r.url || r.toDataURL('image/png'), aspect = r.aspect || r.width / r.height;
      const list = store.get('signatures', []); list.unshift(url); store.set('signatures', list.slice(0, 6));
      usePick(url, aspect, 150);
    });
    first.click(); if (typeof refreshIcons === 'function') refreshIcons(dialog);
  }
  // ---------- Export comments ----------
  function exportComments(how) {
    const items = [...list].sort((a, b) => a.page - b.page || boundsOf(b)[3] - boundsOf(a)[3]);
    const lines = [`# Comentarios — ${host.name || 'documento'}`, '', `Exportado el ${new Date().toLocaleString('es')} · ${items.length} anotaciones`, ''];
    let page = -1;
    for (const a of items) {
      if (a.page !== page) { page = a.page; lines.push(`## Página ${page + 1}`, ''); }
      const who = [a.author, fmtDate(a.modified || a.created)].filter(Boolean).join(', ');
      lines.push(`- **${LABEL[a.type] || a.type}**${who ? ` (${who})` : ''}${a.label ? ` — ${a.label}` : ''}`);
      if (a.excerpt) lines.push(`  > ${a.excerpt}`);
      if (a.contents) lines.push(...a.contents.split('\n').map(l => '  ' + l));
    }
    const filled = [...forms.values()].filter(f => f.value && f.value !== 'Off');
    if (filled.length) { lines.push('', '## Formulario', ''); for (const f of filled) lines.push(`- **${f.name}**: ${f.value === true ? 'Sí' : f.value}`); }
    const text = lines.join('\n') + '\n';
    if (how === 'copy') { navigator.clipboard?.writeText(text).then(() => setStatusHint('Comentarios copiados.'), () => setStatusHint('No se pudo copiar.')); return; }
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
    a.download = (host.name || 'documento').replace(/\.pdf$/i, '') + ' - comentarios.md'; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  function simplify(pts, eps) {
    if (pts.length < 3) return pts;
    const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1; const stack = [[0, pts.length - 1]];
    while (stack.length) {
      const [s, e] = stack.pop(); let max = 0, idx = -1; const [x1, y1] = pts[s], [x2, y2] = pts[e], len = Math.hypot(x2 - x1, y2 - y1) || 1;
      for (let k = s + 1; k < e; k++) { const dd = Math.abs((y2 - y1) * pts[k][0] - (x2 - x1) * pts[k][1] + x2 * y1 - y2 * x1) / len; if (dd > max) { max = dd; idx = k; } }
      if (max > eps) { keep[idx] = 1; stack.push([s, idx], [idx, e]); }
    }
    return pts.filter((_, k) => keep[k]);
  }
  async function create(i, fields) {
    const name = await author(), now = Date.now();
    const a = { id: uid(), page: i, color: colorOf(fields.type === 'line' ? 'arrow' : fields.type), opacity: fields.type === 'highlight' ? 0.45 : 1, width: 1, author: name, created: now, modified: now, contents: '', ...fields };
    mutate(() => { list.push(a); });
    return a;
  }

  // ---------- Text selection → markup ----------
  function selectionQuads() {
    const sel = getSelection(); if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    const range = sel.getRangeAt(0); if (!stage.contains(range.commonAncestorContainer)) return null;
    const groups = new Map();
    for (const r of range.getClientRects()) {
      if (r.width < 1 || r.height < 1) continue;
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      for (const [i, v] of views) {
        const b = v.sheet.getBoundingClientRect(); if (cx < b.left || cx > b.right || cy < b.top || cy > b.bottom) continue;
        const sx = v.vp.width / b.width, sy = v.vp.height / b.height;
        (groups.get(i) || groups.set(i, []).get(i)).push([(r.left - b.left) * sx, (r.top - b.top) * sy, (r.right - b.left) * sx, (r.bottom - b.top) * sy]);
        break;
      }
    }
    const out = [];
    for (const [i, rects] of groups) {
      // Merge per line: text-layer spans overlap and split words.
      rects.sort((a, b) => a[1] - b[1] || a[0] - b[0]); const lines = [];
      for (const r of rects) {
        const h = r[3] - r[1], line = lines.find(l => Math.min(l[3], r[3]) - Math.max(l[1], r[1]) > Math.min(h, l[3] - l[1]) * 0.5 && r[0] <= l[2] + h * 0.6 && r[2] >= l[0] - h * 0.6);
        if (line) { line[0] = Math.min(line[0], r[0]); line[1] = Math.min(line[1], r[1]); line[2] = Math.max(line[2], r[2]); line[3] = Math.max(line[3], r[3]); } else lines.push([...r]);
      }
      const vp = views.get(i).vp;
      const quads = lines.map(([x1, y1, x2, y2]) => { const tl = vp.convertToPdfPoint(x1, y1), tr = vp.convertToPdfPoint(x2, y1), bl = vp.convertToPdfPoint(x1, y2), br = vp.convertToPdfPoint(x2, y2); return [...tl, ...tr, ...bl, ...br]; });
      if (quads.length) out.push({ page: i, quads });
    }
    return out.length ? { groups: out, text: sel.toString().replace(/\s+/g, ' ').trim().slice(0, 400), range } : null;
  }
  async function markup(type, { comment = false } = {}) {
    const s = selectionQuads(); if (!s) return null;
    getSelection().removeAllRanges(); closePop();
    let first = null;
    for (const g of s.groups) { const a = await create(g.page, { type, quads: g.quads, excerpt: s.text }); first ||= a; }
    if (comment && first) openCard(first, { fresh: false });
    return first;
  }
  stage.addEventListener('pointerup', e => {
    if (drag || e.button !== 0) return;
    setTimeout(() => {
      if (destroyed) return;
      const s = selectionQuads(); if (!s) return;
      if (TEXT_TOOLS.has(tool) && canSave) { void markup(tool); return; }
      const rect = s.range.getBoundingClientRect(), anchor = () => { const sel = getSelection(); return sel.rangeCount && !sel.isCollapsed ? sel.getRangeAt(0).getBoundingClientRect() : null; };
      const items = canSave ? [
        { label: 'Resaltar', icon: 'highlighter', run: () => markup('highlight') },
        { label: 'Subrayar', icon: 'underline', run: () => markup('underline') },
        { label: 'Tachar', icon: 'strikethrough', run: () => markup('strike') },
        { label: 'Comentar', icon: 'message-square-plus', run: () => markup('highlight', { comment: true }) }, '|',
      ] : [];
      items.push({ label: 'Copiar', icon: 'copy', run: () => { navigator.clipboard?.writeText(getSelection().toString()).catch(() => document.execCommand('copy')); closePop(); } });
      if (rect.width || rect.height) showPop(items, anchor);
    }, 0);
  });
  document.addEventListener('selectionchange', onSelection);
  function onSelection() { if (!pop.hidden && popAnchor && !selected) { const sel = getSelection(); if (!sel || sel.isCollapsed) closePop(); } }

  // ---------- Free text editing ----------
  function fitText(a) {
    const size = a.fontSize || 12, lines = wrapText(a.contents || ' ', size, Math.max(10, a.rect[2] - a.rect[0] - 4));
    const h = lines.length * size * 1.2 + 4 + size * 0.25; a.rect = [a.rect[0], a.rect[3] - h, a.rect[2], a.rect[3]];
  }
  function editText(a, fresh = false) {
    const v = views.get(a.page); if (!v) return;
    closePop(); closeCard(); editing = a; draw(a.page);
    const ta = el('textarea', 'axon-pdf-text-edit'); Object.assign(ta.style, htmlBox(v.vp, [a.rect[0], Math.min(a.rect[1], a.rect[3] - 60), a.rect[2], a.rect[3]]), { fontSize: (a.fontSize || 12) * v.vp.scale + 'px', color: a.color });
    ta.value = a.contents || ''; ta.setAttribute('aria-label', 'Texto del cuadro'); v.layer.append(ta);
    const finish = () => {
      if (editing !== a) return; editing = null; ta.remove();
      const value = ta.value.replace(/\s+$/, '');
      if (!value) { if (fresh) remove(a, true); else remove(a); return; }
      if (fresh || a.draft) { delete a.draft; a.contents = value; a.modified = Date.now(); fitText(a); changed(); }
      else if (value !== a.contents) mutate(() => { a.contents = value; a.modified = Date.now(); fitText(a); });
      else draw(a.page);
      select(a);
    };
    ta.addEventListener('blur', finish);
    ta.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Escape' || (e.key === 'Enter' && (e.ctrlKey || e.metaKey))) { e.preventDefault(); ta.blur(); } });
    requestAnimationFrame(() => ta.focus());
  }

  // ---------- Tools ----------
  function setTool(t) {
    tool = t; inkGroup = null; placing = null;
    if (PLACERS.has(t)) openPicker(t); else if (!dialog.hidden) closeDialog();
    for (const [id, b] of toolButtons) { b.classList.toggle('on', id === t); b.setAttribute('aria-pressed', String(id === t)); }
    for (const v of views.values()) v.layer.classList.toggle('capture', t !== 'select' && !TEXT_TOOLS.has(t));
    root.dataset.tool = t;
    for (const s of swatches.children) { const on = s.dataset.color === colorOf(t); s.classList.toggle('on', on); s.setAttribute('aria-checked', String(on)); }
    swatches.hidden = t === 'select' || PLACERS.has(t); widthSel.hidden = !['ink', 'square', 'circle', 'arrow'].includes(t); fontSel.hidden = t !== 'freetext';
    if (t !== 'select') select(null);
    if (TEXT_TOOLS.has(t) && selectionQuads()) void markup(t);
  }
  function pickColor(hex) {
    if (tool === 'select') return; colors[tool] = hex; store.set('colors', colors); setTool(tool);
  }

  // ---------- Comments panel ----------
  function togglePanel(on = !panelOn) {
    panelOn = on; root.classList.toggle('axon-pdf-panel-on', on); host.onPanel?.(on); store.set('panel', on);
    if (on) renderPanel();
  }
  function renderPanel() {
    host.setCount?.(list.length);
    if (!panelOn) return;
    const q = filter.value.trim().toLocaleLowerCase();
    const items = list.filter(a => !q || [a.contents, a.excerpt, a.author, LABEL[a.type]].some(s => String(s || '').toLocaleLowerCase().includes(q)))
      .sort((a, b) => a.page - b.page || boundsOf(b)[3] - boundsOf(a)[3] || boundsOf(a)[0] - boundsOf(b)[0]);
    panelTitle.textContent = `Comentarios (${list.length})`;
    const focused = panelList.contains(document.activeElement) ? document.activeElement.closest('.axon-pdf-item')?.dataset.id : null;
    if (focused) return; // never rebuild under the cursor while typing
    panelList.replaceChildren();
    if (!items.length) {
      panelList.append(el('p', 'axon-pdf-empty', !allLoaded ? 'Buscando anotaciones…' : q ? 'Sin coincidencias.' : canSave ? 'Todavía no hay anotaciones. Seleccioná texto para resaltarlo o usá las herramientas de arriba.' : 'Este PDF no tiene anotaciones.'));
      return;
    }
    let page = -1;
    for (const a of items) {
      if (a.page !== page) { page = a.page; panelList.append(el('h4', 'axon-pdf-page-head', 'Página ' + (page + 1))); }
      const item = el('div', 'axon-pdf-item' + (selected?.id === a.id ? ' active' : '')); item.dataset.id = a.id; item.style.setProperty('--note', a.color);
      const head = el('button', 'axon-pdf-item-head'); head.type = 'button'; head.setAttribute('aria-label', `Ir a ${LABEL[a.type]} en la página ${a.page + 1}`);
      head.innerHTML = `<span class="axon-pdf-kind">${typeof icon === 'function' ? icon(ICON[a.type]) : ''}</span>`;
      const meta = el('span', 'axon-pdf-meta'); meta.append(el('b', '', a.author || LABEL[a.type]), el('small', '', [LABEL[a.type], fmtDate(a.modified || a.created)].filter(Boolean).join(' · ')));
      head.append(meta); head.addEventListener('click', () => reveal(a));
      item.append(head);
      if (a.excerpt) item.append(el('blockquote', '', a.excerpt));
      const ta = el('textarea'); ta.rows = 1; ta.value = a.contents || ''; ta.readOnly = !canSave;
      ta.placeholder = canSave ? (a.type === 'freetext' ? 'Texto del cuadro' : 'Agregar comentario…') : '';
      ta.setAttribute('aria-label', a.type === 'freetext' ? 'Texto del cuadro' : 'Comentario');
      const grow = () => { ta.style.height = 'auto'; ta.style.height = Math.min(220, ta.scrollHeight + 2) + 'px'; };
      ta.addEventListener('input', grow); requestAnimationFrame(grow);
      ta.addEventListener('keydown', e => e.stopPropagation());
      ta.addEventListener('change', () => { const v = ta.value.replace(/\s+$/, ''); if (v !== (a.contents || '')) mutate(() => { a.contents = v; a.modified = Date.now(); if (a.type === 'freetext') fitText(a); }); });
      if (!canSave && !a.contents) ta.hidden = true;
      item.append(ta);
      if (canSave) { const del = el('button', 'icon-btn axon-pdf-del'); del.type = 'button'; del.setAttribute('aria-label', 'Eliminar anotación'); del.title = 'Eliminar'; del.innerHTML = typeof icon === 'function' ? icon('trash-2') : '×'; del.addEventListener('click', () => remove(a)); item.append(del); }
      panelList.append(item);
    }
    if (typeof refreshIcons === 'function') refreshIcons(panelList);
  }
  function reveal(a) {
    host.go(a.page + 1, () => {
      const v = views.get(a.page); if (!v) return;
      const b = boundsOf(a), [, y] = P(v.vp, b[0], b[3]), r = v.sheet.getBoundingClientRect(), sr = stage.getBoundingClientRect();
      stage.scrollTop += r.top - sr.top + y * r.height / v.vp.height - stage.clientHeight / 3;
      select(a, true);
    });
  }

  // ---------- Saving ----------
  let dirty = false, saving = null, timer = 0, writer = null, baseSha = null, failed = false, lastBytes = null, savedOnce = false;
  const setStatus = (text, kind = '') => { status.textContent = text; status.dataset.kind = kind; };
  function markDirty() {
    if (!canSave) return;
    const pending = diff(); dirty = !!(pending.adds.length || pending.updates.length || pending.deletes.length || pending.fields.length);
    saveBtn.classList.toggle('btn-primary', dirty); saveBtn.disabled = !dirty || failed;
    if (failed) return;
    setStatus(dirty ? 'Cambios sin guardar…' : savedOnce ? 'Guardado en el PDF' : 'Se guarda automáticamente en el PDF', dirty ? 'dirty' : savedOnce ? 'ok' : '');
    clearTimeout(timer); if (dirty) timer = setTimeout(() => void saveNow(), 1800);
  }
  function diff() {
    const adds = [], updates = [], deletes = [], seen = new Set();
    for (const a of list) {
      if (a.draft) continue; // still being typed
      const s = saved.get(a.id); seen.add(a.id);
      if (!s) { adds.push(a); continue; }
      const now = sig(a);
      if (now !== s.sig) updates.push({ ref: s.ref, a, mode: 'full' });
      else if ((a.contents || '') !== s.contents) updates.push({ ref: s.ref, a, mode: s.original && original.get(a.id) === now ? 'content' : 'full' });
    }
    for (const [id, s] of saved) if (!seen.has(id)) deletes.push({ ref: s.ref, page: s.page });
    const fields = [...forms.values()].filter(f => JSON.stringify(f.value) !== savedFields.get(f.name)).map(f => ({ name: f.name, kind: f.kind, value: f.value, widgets: f.widgets }));
    const imgs = {}; for (const a of [...adds, ...updates.map(u => u.a)]) if (a.type === 'stamp' && a.image) imgs[a.image] = images.get(a.image);
    return { adds, updates, deletes, fields, images: imgs };
  }
  async function sha256(bytes) {
    if (crypto.subtle) return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(b => b.toString(16).padStart(2, '0')).join('');
    return (await import('/pdf-sha256.js?v=d5f1d310fe06')).sha256(bytes);
  }
  // Every save ends: success, a clear error, or a timeout. A stuck network or
  // server can never leave "Guardando…" on screen.
  const saveTimeout = () => Number(window.AxonPdfSaveTimeout) || 90000;
  const withTimeout = (promise, ms, message) => { let t; return Promise.race([promise, new Promise((_, bad) => { t = setTimeout(() => bad(Object.assign(new Error(message), { timeout: true })), ms); })]).finally(() => clearTimeout(t)); };
  let retries = 0;
  async function saveNow() {
    if (!canSave || failed) return;
    clearTimeout(timer);
    if (saving) { await saving.catch(() => {}); if (dirty) return saveNow(); return; }
    const pending = clone(diff()); if (!pending.adds.length && !pending.updates.length && !pending.deletes.length && !pending.fields.length) return;
    // What this save writes, captured before any await: edits made meanwhile
    // stay dirty and go out in the next save.
    const snapshotSig = new Map(list.map(a => [a.id, { sig: sig(a), contents: a.contents || '', page: a.page }]));
    saving = (async () => {
      setStatus('Guardando…', 'busy');
      if (!writer) {
        const bytes = lastBytes || await pdf.getData();
        baseSha ||= await sha256(bytes);
        const { openWriter } = await import('/pdf-annotations.js?v=30c4361a6097');
        writer = await openWriter(bytes);
      }
      let result;
      try { result = await writer.write(pending); } catch (e) { writer = null; throw e; }
      const bytes = result.bytes;
      // Only the appended update is uploaded; the server checks the base version and size.
      let response;
      try { response = await fetch(host.saveUrl + '&mode=append', { method: 'POST', credentials: 'same-origin', signal: AbortSignal.timeout(saveTimeout()), headers: { 'Content-Type': 'application/octet-stream', 'X-Axon-Base-Sha': baseSha, 'X-Axon-Base-Size': String(result.baseLength) }, body: result.delta }); }
      catch (e) { writer = null; throw new Error(e?.name === 'TimeoutError' ? 'El servidor no respondió a tiempo.' : 'Sin conexión con el servidor.'); }
      const data = await response.json().catch(() => ({ ok: false, error: response.status === 401 ? 'La sesión expiró: volvé a iniciar sesión para guardar.' : 'Respuesta inválida del servidor (' + response.status + ').' }));
      if (!response.ok || !data.ok) { writer = null; const err = new Error(data.error || 'No se pudo guardar el PDF.'); err.conflict = data.conflict || response.status === 409; err.final = response.status >= 400 && response.status < 500; throw err; }
      baseSha = data.sha || await sha256(bytes); lastBytes = bytes; savedOnce = true;
      for (const a of pending.adds) { const s = snapshotSig.get(a.id); if (s) saved.set(a.id, { ref: result.assigned.get(a.id), ...s }); }
      for (const u of pending.updates) { const s = snapshotSig.get(u.a.id); if (s) saved.set(u.a.id, { ...saved.get(u.a.id), ...s, original: saved.get(u.a.id)?.original && u.mode === 'content' }); }
      for (const d of pending.deletes) for (const [id, s] of saved) if (s.ref === d.ref) saved.delete(id);
      for (const f of pending.fields) savedFields.set(f.name, JSON.stringify(f.value));
      host.onSaved?.();
    })();
    try { await withTimeout(saving, saveTimeout() + 30000, 'El guardado tardó demasiado.'); }
    catch (e) {
      if (e.timeout) writer = null; // a late answer must not be trusted; rebuild from the last confirmed bytes
      failed = !!e.conflict || !!e.final || /cifrado|estructura|tabla de objetos/.test(e.message);
      saving = null; saveBtn.disabled = failed;
      if (failed) { setStatus((e.message || 'No se pudo guardar.') + (e.conflict ? '' : ' Los cambios siguen en pantalla.'), 'error'); host.onSaveError?.(e); return; }
      // Transient: retry with backoff (5 s, 10 s, 20 s… up to 60 s) and say so.
      const wait = Math.min(60, 5 * 2 ** Math.min(retries++, 4));
      setStatus(`${e.message || 'No se pudo guardar.'} Reintentando en ${wait} s…`, 'error');
      clearTimeout(timer); timer = setTimeout(() => void saveNow(), wait * 1000);
      return;
    }
    retries = 0; saving = null; markDirty();
  }
  const beforeUnload = e => { if (dirty || saving) { e.preventDefault(); e.returnValue = ''; } };
  addEventListener('beforeunload', beforeUnload);

  // ---------- Keyboard ----------
  function keydown(e) {
    if (/^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName) || e.target.isContentEditable) return false;
    const mod = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
    if (mod && k === 's') { if (canSave) void saveNow(); return true; }
    if (!canSave) return false;
    if (mod && k === 'z') { history(e.shiftKey ? 1 : -1); return true; }
    if (mod && k === 'y') { history(1); return true; }
    if (mod || e.altKey) return false;
    if ((e.key === 'Delete' || e.key === 'Backspace') && selected) { remove(selected); return true; }
    if (e.key === 'Escape' && (selected || tool !== 'select' || !pop.hidden)) { select(null); closePop(); setTool('select'); return true; }
    const t = TOOLS.find(x => x[3].toLowerCase() === k); if (t && host.annotating()) { setTool(t[0]); return true; }
    return false;
  }

  setTool('select'); syncHistory(); markDirty();
  if (store.get('panel', false)) togglePanel(true);
  return {
    attach, detach, keydown, togglePanel, get panelOn() { return panelOn; },
    show(on) { bar.hidden = !on; if (!on) { setTool('select'); closePop(); } },
    get count() { return list.length; },
    flush() { if (dirty) void saveNow(); },
    // For page organisation: wait until everything is in the file, then hand over its bytes and version.
    async settle() { clearTimeout(timer); await saveNow(); if (saving) await saving.catch(() => {}); if (dirty || failed) throw new Error('Primero hay que guardar las anotaciones pendientes.'); const bytes = lastBytes || await pdf.getData(); return { bytes, sha: baseSha || await sha256(bytes) }; },
    get busy() { return dirty || !!saving; },
    destroy() {
      destroyed = true; removeEventListener('beforeunload', beforeUnload); document.removeEventListener('selectionchange', onSelection);
      closeCard(); if (dirty) void saveNow(); pop.remove(); card.remove(); bar.remove(); panel.remove();
    },
    ready: loadAll,
  };
}
