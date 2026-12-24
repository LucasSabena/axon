/* Shared, local viewer. The heavy PDF parser is loaded only on first open. */
(() => {
  const office = new Set('doc docx docm dot dotx odt ott rtf ppt pptx pptm pps ppsx pot potx odp otp xls xlsx xlsm xlt xltx ods ots'.split(' '));
  const ext = name => String(name).split('.').pop().toLowerCase();
  const isMarkdown = name => ['md', 'markdown'].includes(ext(name));
  let pdfFlight;
  function pdfLibrary() {
    return pdfFlight ||= import('/vendor/pdf.js?v=57456c8e0c81').then(pdf => {
      pdf.GlobalWorkerOptions.workerSrc = '/vendor/pdf.worker.js?v=9536359f1b83';
      return pdf;
    }).catch(e => { pdfFlight = null; throw e; });
  }
  const element = (tag, cls, text) => {
    const el = document.createElement(tag); if (cls) el.className = cls; if (text != null) el.textContent = text; return el;
  };
  window.AxonDocumentViewer = {
    isMarkdown,
    supports: name => isMarkdown(name) || office.has(ext(name)) || ['pdf', 'csv', 'tsv'].includes(ext(name)),
    mount(container, options) {
      const root = element('div', 'axon-doc');
      root.setAttribute('aria-label', 'Visor de ' + options.name);
      root.setAttribute('role', 'region'); root.setAttribute('aria-busy', 'true');
      root.tabIndex = 0;
      container.replaceChildren(root);
      const controls = element('div', 'axon-doc-controls');
      const status = element('div', 'axon-doc-status', 'Cargando documento…'); status.setAttribute('role', 'status');
      const stage = element('div', 'axon-doc-stage');
      stage.tabIndex = 0; stage.setAttribute('role', 'group'); stage.setAttribute('aria-label', 'Contenido del documento');
      const footer = element('div', 'axon-doc-footer');
      const note = element('span', '', office.has(ext(options.name)) ? 'Vista de lectura · el original se conserva' : 'Vista de lectura');
      const download = element('a', '', 'Descargar original'); download.href = options.downloadUrl;
      footer.append(note, download); root.append(controls, status, stage, footer);
      const abort = new AbortController();
      let lastSelfSave = 0, keepOnChange = () => false;
      let disposed = false, loading, pdf, renderTask, textLayer, resize, renderVersion = 0, stopExtra = () => {};
      const active = () => !disposed && root.isConnected;
      const button = (label, text, run) => {
        const b = element('button', 'btn-secondary', text); b.type = 'button'; b.title = label; b.setAttribute('aria-label', label);
        b.addEventListener('click', run); controls.append(b); return b;
      };
      const fail = message => {
        if (!active()) return;
        root.removeAttribute('aria-busy'); status.hidden = false; status.textContent = message;
        controls.replaceChildren(); stage.replaceChildren();
        button('Reintentar vista previa', 'Reintentar', () => { stop(); handle.destroy = window.AxonDocumentViewer.mount(container, { ...options, retry: true }).destroy; });
      };
      const request = async (url, method = 'GET') => {
        const r = await fetch(url, { method, signal: abort.signal, credentials: 'same-origin', cache: 'no-store' });
        const data = await r.json(); if (!r.ok || !data.ok) throw new Error(data.error || 'No se pudo preparar el documento.'); return data;
      };
      async function prepare() {
        let url = options.documentUrl;
        if (options.retry) url += (url.includes('?') ? '&' : '?') + 'retry=1';
        let state = await request(url, 'POST');
        const deadline = Date.now() + 180000;
        while (active() && !['done', 'error'].includes(state.state)) {
          status.textContent = state.state === 'queued' ? 'Documento en cola…' : 'Preparando vista previa…';
          await new Promise((resolve, reject) => {
            const done = () => { clearTimeout(timer); abort.signal.removeEventListener('abort', cancel); resolve(); };
            const cancel = () => { clearTimeout(timer); abort.signal.removeEventListener('abort', cancel); reject(new DOMException('Aborted', 'AbortError')); };
            const timer = setTimeout(done, 750); abort.signal.addEventListener('abort', cancel, { once: true });
            if (abort.signal.aborted) cancel();
          });
          if (Date.now() > deadline) throw new Error('La preparación sigue en curso. Podés volver a abrir el archivo en unos segundos.');
          state = await request(options.documentUrl);
          if (state.state === 'none') throw new Error('El documento cambió durante la preparación. Reintentá la vista previa.');
        }
        if (state.state === 'error') throw new Error(state.error);
        return state;
      }
      async function showPdf() {
        root.setAttribute('aria-busy', 'true');
        const native = !office.has(ext(options.name));
        const prepared = native ? { url: options.sourceUrl, kind: 'pdf' } : await prepare();
        if (!active()) return;
        if (prepared.kind === 'table') {
          const r = await fetch(prepared.url, { signal: abort.signal, cache: 'no-store' });
          if (!r.ok) throw new Error('La planilla cambió. Reintentá la vista previa.');
          await showTable(await r.json()); root.removeAttribute('aria-busy'); return;
        }
        const lib = await pdfLibrary(), url = prepared.url;
        if (!active()) return;
        // Annotated PDFs change on disk: always revalidate instead of trusting a long-lived cache entry.
        loading = lib.getDocument({ url, isEvalSupported: false, enableXfa: false, httpHeaders: native ? { 'Cache-Control': 'no-cache' } : undefined,
          cMapUrl: '/vendor/pdf/cmaps/', cMapPacked: true, standardFontDataUrl: '/vendor/pdf/standard_fonts/',
          wasmUrl: '/vendor/pdf/wasm/', iccUrl: '/vendor/pdf/iccs/', disableAutoFetch: true });
        loading.onPassword = (_update, reason) => { fail(reason === 1 ? 'Este PDF está protegido con contraseña. Descargalo para abrirlo.' : 'No se pudo desbloquear el PDF.'); loading.destroy().catch(() => {}); };
        pdf = await loading.promise;
        if (!active()) { await pdf.destroy(); return; }
        const total = pdf.numPages, first = (await pdf.getPage(1)).getViewport({ scale: 1 });
        if (!active()) return;
        status.hidden = true; root.removeAttribute('aria-busy'); root.classList.add('axon-doc-pdf');
        root.dataset.pages = String(total);
        const slides = /\.(pptx?|pptm|ppsx?|potx?|odp|otp)$/i.test(options.name);
        const prefs = (k, d) => { try { return localStorage.getItem('axon-doc-' + k) ?? d; } catch { return d; } };
        const setPref = (k, v) => { try { localStorage.setItem('axon-doc-' + k, v); } catch {} };
        const posKey = 'pos:' + (options.path || options.sourceUrl);
        let number = 1, zoom = slides ? 'fit' : 'width', rotation = 0, scale = 1, quietUntil = 0;
        let layout = total > 1 && !slides ? prefs('layout', 'single') : 'single';
        const sizes = new Array(total).fill(null); sizes[0] = { w: first.width, h: first.height };
        const pages = new Array(total).fill(null);
        const getPage = i => pages[i] ||= pdf.getPage(i + 1);
        const group = () => { const g = element('div', 'axon-doc-group'); controls.append(g); return g; };
        const tool = (parent, label, glyph, fallback, run) => {
          const b = element('button', 'btn-secondary axon-doc-tool'); b.type = 'button'; b.title = label; b.setAttribute('aria-label', label);
          if (typeof icon === 'function') b.innerHTML = icon(glyph); else b.textContent = fallback;
          b.addEventListener('click', run); parent.append(b); return b;
        };
        // ---- Toolbar: thumbnails · pages · zoom/layout · search · annotate · open/fullscreen
        const gSide = group(), gPages = group(), gZoom = group(), gFind = group(), gAnn = group(), gEnd = group();
        gEnd.classList.add('axon-doc-group-end');
        const sideBtn = tool(gSide, 'Miniaturas e índice', 'panel-left', '▤', () => toggleSide());
        const previous = tool(gPages, 'Página anterior', 'chevron-left', '‹', () => step(-1));
        const pageInput = element('input'); pageInput.type = 'number'; pageInput.min = '1'; pageInput.max = String(total); pageInput.value = '1';
        pageInput.setAttribute('aria-label', 'Número de página'); gPages.append(pageInput);
        const count = element('span', 'axon-doc-count', '/ ' + total); gPages.append(count);
        const next = tool(gPages, 'Página siguiente', 'chevron-right', '›', () => step(1));
        tool(gZoom, 'Alejar', 'zoom-out', '−', () => zoomBy(1 / 1.2));
        const select = element('select'); select.setAttribute('aria-label', 'Zoom del documento');
        const custom = element('option', '', ''); custom.value = 'custom'; custom.hidden = true;
        for (const [value, label] of [['width', 'Ajustar al ancho'], ['fit', 'Página completa'], ['0.5', '50 %'], ['0.75', '75 %'], ['1', '100 %'], ['1.25', '125 %'], ['1.5', '150 %'], ['2', '200 %'], ['3', '300 %'], ['4', '400 %']]) {
          const o = element('option', '', label); o.value = value; select.append(o);
        }
        select.append(custom); gZoom.append(select);
        tool(gZoom, 'Acercar', 'zoom-in', '+', () => zoomBy(1.2));
        // Page view menu: one page / two pages, plus "cover apart" for spreads (like a printed book).
        let coverApart = prefs('cover', '1') === '1';
        const viewBtn = tool(gZoom, 'Vista de página', layout === 'single' ? 'file' : 'book-open', '▯', () => toggleViewMenu());
        viewBtn.setAttribute('aria-haspopup', 'true'); viewBtn.setAttribute('aria-expanded', 'false'); viewBtn.disabled = total < 2;
        const viewMenu = element('div', 'axon-doc-menu'); viewMenu.hidden = true; viewMenu.setAttribute('role', 'dialog'); viewMenu.setAttribute('aria-label', 'Vista de página');
        viewMenu.append(element('strong', 'axon-doc-menu-title', 'Vista de página'));
        const choices = element('div', 'axon-doc-menu-choices');
        const choice = (value, label, glyph) => {
          const b = element('button', 'axon-doc-menu-choice'); b.type = 'button'; b.dataset.value = value; b.setAttribute('aria-pressed', 'false');
          const ico = element('span', 'axon-doc-menu-icon'); ico.innerHTML = typeof icon === 'function' ? icon(glyph) : '';
          b.append(ico, element('span', '', label)); b.addEventListener('click', () => setLayout(value === 'single' ? 'single' : coverApart ? 'cover' : 'double')); choices.append(b); return b;
        };
        const oneBtn = choice('single', 'Una página', 'file'), twoBtn = choice('double', 'Dos páginas', 'book-open');
        const coverRow = element('label', 'axon-doc-menu-switch'), coverInput = element('input'); coverInput.type = 'checkbox'; coverInput.setAttribute('role', 'switch'); coverInput.checked = coverApart;
        coverRow.append(element('span', '', 'Mostrar portada por separado'), coverInput);
        coverInput.addEventListener('change', () => { coverApart = coverInput.checked; setPref('cover', coverApart ? '1' : '0'); if (layout !== 'single') setLayout(coverApart ? 'cover' : 'double'); });
        viewMenu.append(choices, element('hr'), coverRow); root.append(viewMenu);
        function syncViewMenu() {
          oneBtn.setAttribute('aria-pressed', String(layout === 'single')); twoBtn.setAttribute('aria-pressed', String(layout !== 'single'));
          coverRow.classList.toggle('disabled', layout === 'single');
          viewBtn.innerHTML = typeof icon === 'function' ? icon(layout === 'single' ? 'file' : 'book-open') : '▯';
          viewBtn.classList.toggle('on', layout !== 'single');
        }
        function setLayout(value) { layout = value; setPref('layout', layout); syncViewMenu(); const keep = number; arrange(); relayout(true); go(keep); }
        function toggleViewMenu(on = viewMenu.hidden) {
          viewMenu.hidden = !on; viewBtn.setAttribute('aria-expanded', String(on));
          if (!on) return;
          if (typeof refreshIcons === 'function') refreshIcons(viewMenu);
          const r = viewBtn.getBoundingClientRect(), rr = root.getBoundingClientRect();
          viewMenu.style.top = r.bottom - rr.top + 6 + 'px';
          viewMenu.style.left = Math.max(6, Math.min(rr.width - viewMenu.offsetWidth - 6, r.right - rr.left - viewMenu.offsetWidth)) + 'px';
          (viewMenu.querySelector('[aria-pressed=true]') || oneBtn).focus();
        }
        const closeViewMenu = e => { if (!viewMenu.hidden && !viewMenu.contains(e.target) && !viewBtn.contains(e.target)) toggleViewMenu(false); };
        document.addEventListener('pointerdown', closeViewMenu, true);
        viewMenu.addEventListener('keydown', e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); toggleViewMenu(false); viewBtn.focus(); } });
        if (layout === 'cover' && !coverApart) layout = 'double'; if (layout === 'double' && coverApart) layout = 'cover';
        syncViewMenu();
        tool(gZoom, 'Rotar páginas', 'rotate-cw', '⟳', () => { rotation = (rotation + 90) % 360; relayout(true); });
        const search = element('input'); search.type = 'search'; search.placeholder = 'Buscar en el PDF'; search.setAttribute('aria-label', 'Buscar en el PDF');
        gFind.append(search);
        const hitPrev = tool(gFind, 'Coincidencia anterior', 'chevron-up', '▲', () => stepHit(-1));
        const hitNext = tool(gFind, 'Coincidencia siguiente', 'chevron-down', '▼', () => stepHit(1));
        const hits = element('span', 'axon-doc-count axon-doc-hits'); gFind.append(hits); hitPrev.disabled = hitNext.disabled = true;
        const annBtn = tool(gAnn, 'Anotar y comentar', 'pen-tool', '✎', () => toggleAnnotate());
        annBtn.append(element('span', 'axon-doc-tool-label', 'Anotar'));
        const commentsBtn = tool(gAnn, 'Comentarios', 'messages-square', '💬', () => annotator?.togglePanel());
        const badge = element('span', 'axon-doc-badge'); badge.hidden = true; commentsBtn.append(badge);
        const organizeBtn = tool(gAnn, 'Organizar páginas: rotar, borrar, reordenar, unir o extraer', 'layout-grid', '▦', () => void openOrganize());
        tool(gEnd, 'Abrir en una pestaña nueva', 'external-link', '↗', () => window.open(url, '_blank', 'noopener'));
        tool(gEnd, 'Pantalla completa', 'maximize', '⛶', () => {
          if (document.fullscreenElement === root) document.exitFullscreen().catch(() => {});
          else root.requestFullscreen?.().catch(() => { note.textContent = 'Este navegador no permite pantalla completa.'; });
        });
        if (typeof refreshIcons === 'function') refreshIcons(controls);
        // ---- Layout: side rail (thumbnails / outline) + continuous pages in rows
        const body = element('div', 'axon-doc-body'), side = element('nav', 'axon-doc-thumbs');
        side.setAttribute('aria-label', 'Miniaturas'); stage.replaceWith(body); body.append(side, stage);
        stage.classList.add('axon-doc-scroll');
        const sideTabs = element('div', 'axon-doc-side-tabs'), thumbList = element('div', 'axon-doc-thumb-list'), outlineBox = element('div', 'axon-doc-outline');
        sideTabs.setAttribute('role', 'tablist'); sideTabs.hidden = true; outlineBox.hidden = true;
        const sideTab = (label, show) => { const b = element('button', '', label); b.type = 'button'; b.setAttribute('role', 'tab'); b.addEventListener('click', () => { for (const t of sideTabs.children) t.setAttribute('aria-selected', String(t === b)); show(); }); sideTabs.append(b); return b; };
        const tabPages = sideTab('Páginas', () => { thumbList.hidden = false; outlineBox.hidden = true; });
        sideTab('Índice', () => { thumbList.hidden = true; outlineBox.hidden = false; });
        tabPages.setAttribute('aria-selected', 'true');
        side.append(sideTabs, thumbList, outlineBox);
        const sheets = [], thumbs = [], painted = new Map(), textLayers = new Map();
        // Scroll only the viewer's own panes — scrollIntoView would also move the page behind it.
        const reveal = (box, el, center = false) => {
          const r = el.getBoundingClientRect(), b = box.getBoundingClientRect();
          if (center) { box.scrollTop += r.top - b.top - (b.height - r.height) / 2; if (r.left < b.left || r.right > b.right) box.scrollLeft += r.left - b.left - (b.width - r.width) / 2; }
          else if (r.top < b.top) box.scrollTop += r.top - b.top - 8; else if (r.bottom > b.bottom) box.scrollTop += r.bottom - b.bottom + 8;
        };
        for (let i = 0; i < total; i++) {
          const sheet = element('div', 'axon-doc-page'); sheet.dataset.page = String(i + 1); sheets.push(sheet);
          const t = element('button', 'axon-doc-thumb'); t.type = 'button'; t.setAttribute('aria-label', 'Ir a la página ' + (i + 1));
          t.append(element('span', 'axon-doc-thumb-sheet'), element('small', '', String(i + 1)));
          t.addEventListener('click', () => go(i + 1)); thumbs.push(t); thumbList.append(t);
        }
        // Rows of one or two pages. "cover" keeps page 1 alone, like a printed book.
        let rows = [];
        function arrange() {
          rows = [];
          for (let i = 0; i < total;) {
            const n = layout === 'single' || (layout === 'cover' && i === 0) ? 1 : 2;
            rows.push(Array.from({ length: Math.min(n, total - i) }, (_, k) => i + k)); i += n;
          }
          stage.replaceChildren(...rows.map(r => { const row = element('div', 'axon-doc-row'); row.append(...r.map(i => sheets[i])); return row; }));
          root.dataset.layout = layout;
        }
        const rowOf = i => rows.findIndex(r => r.includes(i));
        const dims = i => { const s = sizes[i] || sizes[number - 1] || sizes[0]; return rotation % 180 ? { w: s.h, h: s.w } : s; };
        const fitScale = () => {
          const row = rows[rowOf(number - 1)] || [number - 1], ds = row.map(dims), wsum = ds.reduce((s, d) => s + d.w, 0), hmax = Math.max(...ds.map(d => d.h));
          const w = Math.max(80, stage.clientWidth - 32 - (row.length - 1) * 12), h = Math.max(80, stage.clientHeight - 24);
          return zoom === 'fit' ? Math.min(w / wsum, h / hmax, 4) : zoom === 'width' ? Math.min(w / wsum, 4) : Number(zoom);
        };
        function syncZoomControl() {
          if ([...select.options].some(o => o.value === String(zoom) && o !== custom)) { select.value = String(zoom); custom.hidden = true; }
          else { custom.textContent = Math.round(scale * 100) + ' %'; custom.hidden = false; select.value = 'custom'; }
        }
        function sizeSheet(i) {
          const d = dims(i), sheet = sheets[i];
          sheet.style.width = Math.round(d.w * scale) + 'px'; sheet.style.height = Math.round(d.h * scale) + 'px';
          const ts = thumbs[i].firstChild, tw = 104; ts.style.width = tw + 'px'; ts.style.height = Math.round(tw * d.h / d.w) + 'px';
        }
        // Resizes every sheet at once; existing canvases stretch until redrawn so zooming never flashes blank.
        function relayout(force = false, anchor) {
          const before = scale, keep = anchor || { x: stage.clientWidth / 2, y: 0 };
          const ox = stage.scrollLeft + keep.x, oy = stage.scrollTop + keep.y;
          const pageTop = sheets[number - 1].offsetTop;
          scale = fitScale(); syncZoomControl();
          for (let i = 0; i < total; i++) sizeSheet(i);
          if (force) for (const i of [...painted.keys()]) painted.get(i).key = '';
          if (anchor) { const r = scale / before; stage.scrollLeft = ox * r - keep.x; stage.scrollTop = oy * r - keep.y; }
          else if (before !== scale || force) { quietUntil = Date.now() + 250; stage.scrollTop = sheets[number - 1].offsetTop - 8 + (stage.scrollTop - pageTop + 8) * (scale / before); }
          schedule();
        }
        function zoomBy(factor, anchor) { zoom = String(Math.max(0.1, Math.min(6, Math.round(scale * factor * 100) / 100))); relayout(false, anchor); }
        select.addEventListener('change', () => { if (select.value !== 'custom') { zoom = select.value; relayout(); } });
        // ---- Lazy page rendering: only pages near the viewport keep a canvas.
        const near = new Set();
        const io = new IntersectionObserver(entries => {
          for (const e of entries) { const i = Number(e.target.dataset.page) - 1; if (e.isIntersecting) near.add(i); else { near.delete(i); release(i); } }
          schedule();
        }, { root: stage, rootMargin: '120% 0px' });
        sheets.forEach(s => io.observe(s));
        let timer = 0, busy = false;
        function schedule() { clearTimeout(timer); timer = setTimeout(pump, 60); }
        async function pump() {
          if (busy || !active()) return; busy = true;
          try {
            const order = [...near].sort((a, b) => Math.abs(a - (number - 1)) - Math.abs(b - (number - 1)));
            for (const i of order) { if (!active()) return; await paint(i); }
          } finally { busy = false; }
          if ([...near].some(i => painted.get(i)?.key !== scale + '/' + rotation)) schedule();
        }
        function release(i) {
          const p = painted.get(i); if (!p) return;
          p.task?.cancel(); p.text?.cancel(); painted.delete(i); textLayers.delete(i); annotator?.detach(i);
          sheets[i].replaceChildren(); delete sheets[i].dataset.ready;
        }
        async function paint(i) {
          const key = scale + '/' + rotation, prev = painted.get(i);
          if (prev?.key === key) return;
          const page = await getPage(i); if (!active()) return;
          const natural = page.getViewport({ scale: 1 });
          if (!sizes[i] || sizes[i].w !== natural.width || sizes[i].h !== natural.height) { sizes[i] = { w: natural.width, h: natural.height }; sizeSheet(i); }
          const viewport = page.getViewport({ scale, rotation: (page.rotate + rotation) % 360 });
          // Bound canvas memory, including unusually large PDF page boxes.
          const ratio = Math.min(devicePixelRatio || 1, 2, 8192 / viewport.width, 8192 / viewport.height, Math.sqrt(16000000 / (viewport.width * viewport.height)));
          const canvas = element('canvas'); canvas.width = Math.max(1, Math.floor(viewport.width * ratio)); canvas.height = Math.max(1, Math.floor(viewport.height * ratio));
          canvas.setAttribute('aria-label', `Página ${i + 1} de ${total} de ${options.name}`);
          // ENABLE_STORAGE lets the annotation editor hide annotations it redraws itself.
          const entry = { key, task: page.render({ canvasContext: canvas.getContext('2d'), viewport, annotationMode: lib.AnnotationMode.ENABLE_STORAGE, transform: ratio === 1 ? null : [ratio, 0, 0, ratio, 0, 0] }) };
          prev?.task?.cancel(); prev?.text?.cancel(); painted.set(i, entry);
          try { await entry.task.promise; } catch (e) { if (painted.get(i) === entry) painted.delete(i); if (e?.name !== 'RenderingCancelledException') throw e; return; }
          if (!active() || painted.get(i) !== entry) return;
          const text = element('div', 'textLayer'); sheets[i].style.setProperty('--total-scale-factor', scale); sheets[i].style.setProperty('--scale-factor', scale);
          const links = element('div', 'axon-doc-links');
          sheets[i].replaceChildren(canvas, text, links); sheets[i].dataset.ready = 'true';
          annotator?.attach(i, sheets[i], viewport);
          void drawLinks(page, viewport, links);
          if (i === number - 1) { root.dataset.page = String(number); root.dataset.rendered = 'true'; }
          entry.text = new lib.TextLayer({ textContentSource: page.streamTextContent(), container: text, viewport });
          try { await entry.text.render(); } catch { return; }
          if (painted.get(i) !== entry) return;
          textLayers.set(i, text); highlight(i);
          if (thumbsOn && !thumbs[i].dataset.drawn) void drawThumb(i);
        }
        // ---- Links: external URLs open in a new tab, internal ones jump inside the viewer.
        async function drawLinks(page, viewport, box) {
          let items = []; try { items = await page.getAnnotations({ intent: 'display' }); } catch { return; }
          for (const d of items) {
            if (d.subtype !== 'Link' || !d.rect || (!d.url && !d.dest && !d.action)) continue;
            const [x1, y1, x2, y2] = viewport.convertToViewportRectangle(d.rect), a = element('a');
            Object.assign(a.style, { left: Math.min(x1, x2) + 'px', top: Math.min(y1, y2) + 'px', width: Math.abs(x2 - x1) + 'px', height: Math.abs(y2 - y1) + 'px' });
            if (d.url) { a.href = d.url; a.target = '_blank'; a.rel = 'noopener noreferrer'; a.title = d.url; }
            else { a.href = '#'; a.title = 'Ir al destino'; a.addEventListener('click', e => { e.preventDefault(); void goDest(d.dest || null, d.action); }); }
            box.append(a);
          }
        }
        async function goDest(dest, action) {
          try {
            if (!dest && action) { const n = { NextPage: number + 1, PrevPage: number - 1, FirstPage: 1, LastPage: total }[action]; if (n) go(n); return; }
            const explicit = typeof dest === 'string' ? await pdf.getDestination(dest) : dest; if (!Array.isArray(explicit)) return;
            const target = explicit[0], index = typeof target === 'object' && target ? await pdf.getPageIndex(target) : Number(target);
            if (!Number.isInteger(index) || !active()) return;
            go(index + 1, () => {
              const top = explicit[1]?.name === 'XYZ' ? explicit[3] : ['FitH', 'FitBH'].includes(explicit[1]?.name) ? explicit[2] : null;
              if (top == null) return;
              void getPage(index).then(p => { const vp = p.getViewport({ scale, rotation: (p.rotate + rotation) % 360 }); const [, y] = vp.convertToViewportPoint(explicit[2] || 0, top); quietUntil = Date.now() + 400; stage.scrollTop = sheets[index].offsetTop + y - 8; });
            });
          } catch {}
        }
        // ---- Outline (document bookmarks)
        void pdf.getOutline().then(outline => {
          if (!active() || !outline?.length) return;
          const build = items => {
            const ul = element('ul');
            for (const it of items) {
              const li = element('li'), b = element('button', '', it.title || 'Sin título'); b.type = 'button'; b.title = it.title || '';
              if (it.bold) b.style.fontWeight = '600'; if (it.italic) b.style.fontStyle = 'italic';
              b.addEventListener('click', () => { if (it.url) window.open(it.url, '_blank', 'noopener'); else void goDest(it.dest, it.action); });
              li.append(b); if (it.items?.length) li.append(build(it.items)); ul.append(li);
            }
            return ul;
          };
          outlineBox.append(build(outline)); sideTabs.hidden = false;
        }).catch(() => {});
        // ---- Thumbnails
        let thumbsOn = false;
        try { thumbsOn = localStorage.getItem('axon-doc-thumbs') === '1' || (localStorage.getItem('axon-doc-thumbs') == null && total > 1 && root.clientWidth >= 900); } catch {}
        const thumbIo = new IntersectionObserver(entries => { for (const e of entries) if (e.isIntersecting) void drawThumb(thumbs.indexOf(e.target)); }, { root: side, rootMargin: '200px 0px' });
        thumbs.forEach(t => thumbIo.observe(t));
        async function drawThumb(i) {
          const t = thumbs[i]; if (!thumbsOn || !t || t.dataset.drawn) return; t.dataset.drawn = '1';
          try {
            const page = await getPage(i); if (!active()) return;
            const base = page.getViewport({ scale: 1, rotation: (page.rotate + rotation) % 360 }), viewport = page.getViewport({ scale: 208 / base.width, rotation: (page.rotate + rotation) % 360 });
            const c = element('canvas'); c.width = Math.ceil(viewport.width); c.height = Math.ceil(viewport.height);
            await page.render({ canvasContext: c.getContext('2d'), viewport }).promise;
            if (active()) t.firstChild.replaceChildren(c);
          } catch { delete t.dataset.drawn; }
        }
        function toggleSide(on = !thumbsOn) {
          thumbsOn = on; root.classList.toggle('axon-doc-side-on', on); sideBtn.classList.toggle('on', on); sideBtn.setAttribute('aria-pressed', String(on));
          try { localStorage.setItem('axon-doc-thumbs', on ? '1' : '0'); } catch {}
          if (on) { if (thumbs[number - 1]) reveal(side, thumbs[number - 1]); thumbs.forEach(t => { thumbIo.unobserve(t); thumbIo.observe(t); }); }
          if (['fit', 'width'].includes(zoom)) requestAnimationFrame(() => relayout());
        }
        // ---- Current page follows scrolling; buttons, input and keys jump.
        let posTimer = 0;
        function setCurrent(n, fromScroll = false) {
          number = Math.max(1, Math.min(total, n));
          pageInput.value = String(number);
          const r = rowOf(number - 1); previous.disabled = r <= 0; next.disabled = r >= rows.length - 1;
          root.dataset.page = String(number);
          thumbs.forEach((t, i) => t.classList.toggle('active', i === number - 1));
          if (thumbsOn && fromScroll) reveal(side, thumbs[number - 1]);
          clearTimeout(posTimer); posTimer = setTimeout(() => { if (total > 2) setPref(posKey, String(number)); }, 800);
        }
        function go(value, then) {
          const n = Math.max(1, Math.min(total, Number.isFinite(value) ? Math.floor(value) : 1));
          setCurrent(n); quietUntil = Date.now() + 400;
          stage.scrollTop = sheets[n - 1].offsetTop - 8; if (thumbsOn) reveal(side, thumbs[n - 1]);
          schedule(); if (then) requestAnimationFrame(() => setTimeout(then, 90));
        }
        // In spreads, previous/next move a whole row.
        function step(d) { const r = Math.max(0, Math.min(rows.length - 1, rowOf(number - 1) + d)); go(rows[r][0] + 1); }
        stage.addEventListener('scroll', () => {
          if (Date.now() < quietUntil) return;
          const line = stage.scrollTop + stage.clientHeight * 0.35;
          let n = 1; for (let i = 0; i < total; i++) { if (sheets[i].offsetTop <= line) { if (i === 0 || sheets[i].offsetTop > sheets[i - 1].offsetTop) n = i + 1; } else break; }
          if (stage.scrollTop + stage.clientHeight >= stage.scrollHeight - 2) { for (let i = total - 1; i >= 0; i--) if (sheets[i].offsetTop >= stage.scrollTop) n = i + 1; else break; n = rows[rowOf(n - 1)][0] + 1; }
          if (n !== number) setCurrent(n, true);
        }, { passive: true });
        pageInput.addEventListener('change', () => go(Number(pageInput.value)));
        // Ctrl/⌘ + wheel (and trackpad pinch) zooms around the pointer.
        stage.addEventListener('wheel', e => {
          if (!e.ctrlKey && !e.metaKey) return; e.preventDefault();
          const r = stage.getBoundingClientRect();
          zoomBy(Math.exp(-e.deltaY * 0.0025), { x: e.clientX - r.left, y: e.clientY - r.top });
        }, { passive: false });
        root.addEventListener('keydown', e => {
          if (e.target === search) {
            if (e.key === 'Enter') { e.preventDefault(); stepHit(e.shiftKey ? -1 : 1); }
            else if (e.key === 'Escape' && search.value) { e.preventDefault(); e.stopPropagation(); search.value = ''; runSearch(''); }
            return;
          }
          if (annotator?.keydown(e)) { e.preventDefault(); e.stopPropagation(); return; }
          if ((e.ctrlKey || e.metaKey) && ['=', '+', '-', '0', 'f'].includes(e.key.toLowerCase())) {
            e.preventDefault(); e.stopPropagation();
            if (e.key.toLowerCase() === 'f') { search.focus(); search.select(); }
            else if (e.key === '0') { zoom = slides ? 'fit' : 'width'; relayout(); }
            else zoomBy(e.key === '-' ? 1 / 1.2 : 1.2);
            return;
          }
          if (/^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName)) return;
          if (e.key === 'ArrowRight' || e.key === 'PageDown') { e.preventDefault(); e.stopPropagation(); step(1); }
          else if (e.key === 'ArrowLeft' || e.key === 'PageUp') { e.preventDefault(); e.stopPropagation(); step(-1); }
          else if (e.key === 'Home' && e.target !== stage) { e.preventDefault(); go(1); }
          else if (e.key === 'End' && e.target !== stage) { e.preventDefault(); go(total); }
        });
        // ---- Search across every page, with highlights in the text layer.
        const pageText = new Map();
        const textOf = i => { if (!pageText.has(i)) pageText.set(i, getPage(i).then(p => p.getTextContent()).then(c => c.items.map(it => it.str || '').join('').toLocaleLowerCase()).catch(() => '')); return pageText.get(i); };
        let query = '', matches = [], current = -1, searchRun = 0, searchTimer = 0;
        search.addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => runSearch(search.value), 250); });
        async function runSearch(value) {
          const run = ++searchRun; query = value.trim().toLocaleLowerCase(); matches = []; current = -1;
          hitPrev.disabled = hitNext.disabled = true; hits.textContent = query ? 'Buscando…' : '';
          for (const i of textLayers.keys()) highlight(i);
          if (!query) return;
          for (let i = 0; i < total; i++) {
            const str = await textOf(i); if (run !== searchRun || !active()) return;
            for (let at = str.indexOf(query); at !== -1; at = str.indexOf(query, at + query.length)) matches.push({ page: i, at });
            if (current < 0 && matches.length && matches.at(-1).page >= number - 1) { current = matches.findIndex(m => m.page >= number - 1); showHit(); }
            if (i % 20 === 19) hits.textContent = `${matches.length} · buscando…`;
          }
          if (current < 0 && matches.length) { current = 0; showHit(); }
          hits.textContent = matches.length ? `${current + 1} / ${matches.length}` : 'Sin resultados';
          hitPrev.disabled = hitNext.disabled = matches.length < 2;
          for (const i of textLayers.keys()) highlight(i);
        }
        function stepHit(d) { if (!matches.length) return; current = (current + d + matches.length) % matches.length; hits.textContent = `${current + 1} / ${matches.length}`; showHit(); }
        function showHit() {
          const m = matches[current]; if (!m) return;
          if (m.page !== number - 1 || !textLayers.has(m.page)) go(m.page + 1);
          for (const i of textLayers.keys()) highlight(i);
        }
        function highlight(i) {
          const layer = textLayers.get(i); if (!layer) return;
          const spans = [...layer.querySelectorAll('span:not(.markedContent)')].filter(s => !s.querySelector('span'));
          let offset = 0; const runs = spans.map(s => { const text = s.dataset.text ??= s.textContent; const r = { s, text, start: offset }; offset += text.length; return r; });
          for (const r of runs) if (r.s.querySelector('mark')) r.s.textContent = r.text;
          if (!query) return;
          const own = matches.map((m, n) => ({ ...m, n })).filter(m => m.page === i);
          let focus = null;
          for (const r of runs) {
            const cuts = own.filter(m => m.at < r.start + r.text.length && m.at + query.length > r.start);
            if (!cuts.length) continue;
            r.s.replaceChildren(); let pos = 0;
            for (const m of cuts) {
              const a = Math.max(0, m.at - r.start), b = Math.min(r.text.length, m.at + query.length - r.start);
              if (a > pos) r.s.append(r.text.slice(pos, a));
              const mark = element('mark', 'axon-doc-hit' + (m.n === current ? ' current' : ''), r.text.slice(a, b)); r.s.append(mark);
              if (m.n === current && !focus) focus = mark; pos = b;
            }
            if (pos < r.text.length) r.s.append(r.text.slice(pos));
          }
          if (focus) { quietUntil = Date.now() + 400; reveal(stage, focus, true); }
        }
        // ---- Annotations: loaded with the page, written into the PDF itself.
        const saveUrl = native && options.path && !options.readOnly ? '/api/files/pdf-save?path=' + encodeURIComponent(options.path) : '';
        let annotator = null, annotating = false;
        keepOnChange = () => Date.now() - lastSelfSave < 120000 || !!annotator?.busy;
        function toggleAnnotate(on = !annotating) {
          if (!annotator) return;
          annotating = on; annotator.show(on); annBtn.classList.toggle('on', on); annBtn.setAttribute('aria-pressed', String(on)); setPref('annotate', on ? '1' : '0');
          if (['fit', 'width'].includes(zoom)) requestAnimationFrame(() => relayout());
        }
        gAnn.hidden = true;
        try {
          const { createAnnotator } = await import('/pdf-annotator.js?v=fc50caf2b19e');
          if (!active()) return;
          annotator = createAnnotator({
            root, stage, body, controls, pdf, total, getPage, saveUrl, name: options.name,
            readOnlyReason: native ? 'Vista de sólo lectura: las anotaciones no se pueden guardar desde acá.' : 'Documento convertido para lectura: las anotaciones no se guardan en el original.',
            rerender: i => { const p = painted.get(i); if (p) { p.key = ''; schedule(); } },
            go: (n, then) => go(n, then),
            annotating: () => annotating,
            onPanel: on => { commentsBtn.classList.toggle('on', on); commentsBtn.setAttribute('aria-pressed', String(on)); if (['fit', 'width'].includes(zoom)) requestAnimationFrame(() => relayout()); },
            setCount: n => { badge.hidden = !n; badge.textContent = n > 99 ? '99+' : String(n); },
            onSaved: () => { lastSelfSave = Date.now(); note.textContent = 'Anotaciones guardadas dentro del PDF'; },
          });
          gAnn.hidden = false; annBtn.hidden = !saveUrl; organizeBtn.hidden = !native;
          toggleAnnotate(!!saveUrl && prefs('annotate', '0') === '1');
          for (const [i] of painted) { const p = painted.get(i); p.key = ''; } schedule();
        } catch (e) { console.warn('PDF annotations unavailable', e); }
        async function openOrganize() {
          if (root.querySelector('.axon-org')) return;
          organizeBtn.disabled = true;
          try {
            const { openOrganizer } = await import('/pdf-organizer.js?v=0f81ab62d78e');
            if (!active()) return;
            openOrganizer({ root, lib, pdf, total, name: options.name, path: options.path, saveUrl,
              settle: saveUrl && annotator ? () => annotator.settle() : null,
              onClose: () => { organizeBtn.disabled = false; organizeBtn.focus(); },
              onCreated: () => {},
              onDone: message => { stop(); const next = window.AxonDocumentViewer.mount(container, options); handle.destroy = next.destroy; handle.keepOnChange = next.keepOnChange; queueMicrotask(() => { const n = container.querySelector('.axon-doc-footer span'); if (n) n.textContent = message; }); } });
          } catch (e) { organizeBtn.disabled = false; note.textContent = 'No se pudo abrir el organizador de páginas.'; console.warn(e); }
        }
        resize = new ResizeObserver(() => { if (['fit', 'width'].includes(zoom) && active()) relayout(); }); resize.observe(stage);
        const cleanup = stopExtra; stopExtra = () => { cleanup(); document.removeEventListener('pointerdown', closeViewMenu, true); annotator?.destroy(); io.disconnect(); thumbIo.disconnect(); clearTimeout(timer); clearTimeout(searchTimer); for (const p of painted.values()) { p.task?.cancel(); p.text?.cancel(); } };
        arrange(); toggleSide(thumbsOn); scale = fitScale(); for (let i = 0; i < total; i++) sizeSheet(i); syncZoomControl(); setCurrent(1);
        const resume = Number(prefs(posKey, '1'));
        if (resume > 1 && resume <= total) { go(resume); note.textContent = `Retomado en la página ${resume}`; }
        else await paint(0);
      }
      async function showTable(workbook = null) {
        let parsed, encoding = '', sheets, csvText, csvParser;
        if (workbook) {
          sheets = workbook.sheets;
          if (!Array.isArray(sheets) || !sheets.length) throw new Error('No se encontraron hojas en la planilla.');
          parsed = { rows: sheets[0].rows, truncated: workbook.truncated };
        } else {
          const lib = await import('/document-table.js?v=ddc187f237fd');
          const response = await fetch(options.sourceUrl, { signal: abort.signal, cache: 'no-store' });
          const data = await lib.readTable(response, abort.signal); encoding = data.encoding; csvText = data.text; csvParser = lib.parseDelimited;
          parsed = lib.parseDelimited(data.text, ext(options.name) === 'tsv' ? '\t' : '');
        }
        if (!active()) return;
        status.hidden = true;
        let page = 0, filtered = parsed.rows.map((row, i) => ({ row, index: i + 1 }));
        if (sheets) {
          const selector = element('select'); selector.setAttribute('aria-label', 'Hoja de la planilla');
          sheets.forEach((sheet, i) => { const option = element('option', '', sheet.name); option.value = String(i); selector.append(option); });
          selector.addEventListener('change', () => { parsed.rows = sheets[Number(selector.value)].rows; search.value = ''; applyFilter(); });
          controls.append(selector);
        } else {
          const separator = element('select'); separator.setAttribute('aria-label', 'Separador de columnas');
          for (const [value, label] of [[',', 'Coma'], [';', 'Punto y coma'], ['\t', 'Tabulación']]) {
            const option = element('option', '', label); option.value = value; separator.append(option);
          }
          separator.value = parsed.separator;
          separator.addEventListener('change', () => { try { parsed = csvParser(csvText, separator.value); applyFilter(); } catch (e) { fail(e.message); } });
          controls.append(separator);
        }
        const previous = button('Filas anteriores', '‹', () => { page--; draw(); });
        const info = element('span', 'axon-doc-count'); controls.append(info);
        const next = button('Filas siguientes', '›', () => { page++; draw(); });
        const search = element('input'); search.type = 'search'; search.placeholder = 'Buscar en la tabla'; search.setAttribute('aria-label', 'Buscar en la tabla'); controls.append(search);
        function applyFilter() { const q = search.value.toLocaleLowerCase(); filtered = parsed.rows.map((row, i) => ({ row, index: i + 1 })).filter(x => x.row.some(c => c.toLocaleLowerCase().includes(q))); page = 0; draw(); }
        search.addEventListener('input', applyFilter);
        stage.classList.add('axon-doc-table-stage');
        const column = n => { let label = ''; do { label = String.fromCharCode(65 + n % 26) + label; n = Math.floor(n / 26) - 1; } while (n >= 0); return label; };
        function draw() {
          note.textContent = `${parsed.rows.length.toLocaleString('es')} filas${encoding ? ' · ' + encoding : ' · valores de lectura'}${parsed.truncated ? ' · Vista limitada: hasta 50 hojas, 10.000 filas, 100 columnas y 100.000 celdas' : ''}`;
          const from = page * 100, visible = filtered.slice(from, from + 100);
          previous.disabled = page === 0; next.disabled = from + 100 >= filtered.length;
          info.textContent = filtered.length ? `${from + 1}–${Math.min(from + 100, filtered.length)} / ${filtered.length}` : 'Sin filas';
          const table = element('table', 'axon-doc-table'); table.setAttribute('aria-label', options.name);
          const head = element('thead'), tr = element('tr'); tr.append(element('th', '', '#'));
          const columns = Math.max(0, ...visible.map(x => x.row.length));
          for (let i = 0; i < columns; i++) { const th = element('th', '', column(i)); th.scope = 'col'; tr.append(th); }
          head.append(tr); table.append(head); const body = element('tbody');
          for (const { row, index } of visible) { const tr = element('tr'); const th = element('th', '', index); th.scope = 'row'; tr.append(th); for (let i = 0; i < columns; i++) tr.append(element('td', '', row[i] || '')); body.append(tr); }
          table.append(body); stage.replaceChildren(table); root.dataset.rendered = 'true';
        }
        draw(); root.removeAttribute('aria-busy');
      }
      async function showMarkdown() {
        let data = { content: options.content, truncated: options.truncated, binary: options.binary };
        if (options.content == null) {
          if (options.textUrl) data = await request(options.textUrl);
          else {
            const response = await fetch(options.sourceUrl, { signal: abort.signal, credentials: 'same-origin', cache: 'no-store' });
            if (!response.ok) throw new Error('No se pudo leer el archivo.');
            const reader = response.body.getReader(), chunks = []; let size = 0;
            const limit = 512 * 1024;
            while (size <= limit) {
              const { done, value } = await reader.read(); if (done) break;
              const take = value.subarray(0, limit + 1 - size); chunks.push(take); size += take.length;
            }
            await reader.cancel();
            data.truncated = size > limit;
            const bytes = new Uint8Array(Math.min(size, limit)); let offset = 0;
            for (const chunk of chunks) { const take = chunk.subarray(0, bytes.length - offset); bytes.set(take, offset); offset += take.length; }
            // Streaming decode ignores an incomplete final character in a limited view.
            data.content = new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: data.truncated });
          }
        }
        if (data.binary || String(data.content || '').includes('\u0000')) throw new Error('Archivo binario o codificación distinta de UTF-8 — sin vista Markdown.');
        const lib = await import('/vendor/markdown.js?v=f75ea506309f');
        if (!active()) return;
        stage.classList.add('axon-doc-markdown-stage');
        const article = element('article', 'axon-markdown'); article.setAttribute('aria-label', options.name);
        lib.renderMarkdown(article, data.content || '', { path: options.path, signal: abort.signal });
        if (!String(data.content || '').trim()) article.append(element('p', 'axon-markdown-empty', 'Este archivo está vacío.'));
        stage.replaceChildren(article);
        note.textContent = data.truncated ? 'Vista limitada a los primeros 512 KB' : options.note || 'Vista de lectura';
        button('Pantalla completa', '⛶', () => {
          if (document.fullscreenElement === root) document.exitFullscreen().catch(() => {});
          else root.requestFullscreen?.().catch(() => { note.textContent = 'Este navegador no permite pantalla completa.'; });
        });
        status.hidden = true; root.removeAttribute('aria-busy'); root.dataset.rendered = 'true';
      }
      function stop() {
        if (disposed) return;
        disposed = true; abort.abort(); resize?.disconnect(); renderVersion++; stopExtra();
        renderTask?.cancel(); textLayer?.cancel();
        if (loading) loading.destroy().catch(() => {});
        root.remove();
      }
      const start = isMarkdown(options.name) ? showMarkdown() : ['csv', 'tsv'].includes(ext(options.name)) ? showTable() : showPdf();
      void start.catch(e => { if (active() && e.name !== 'AbortError') fail(e.message || 'No se pudo abrir el documento.'); });
      // Remounts (retry, reorganised pages) swap the destroy target in place.
      // keepOnChange: the file changed because this viewer saved it — hosts must not remount.
      const handle = { destroy: stop, keepOnChange: () => keepOnChange() };
      return handle;
    },
  };
})();
