// Writes AXON annotations into the PDF as standard annotations (Highlight,
// Underline, StrikeOut, Text, Ink, FreeText, Square, Circle, Line), each with
// its own appearance stream so Acrobat, Chrome, Preview and pdf.js show them.
// Saving is an incremental update: the original bytes stay untouched and the
// changed objects plus a new cross-reference section are appended, as Acrobat
// does. pdf-lib is only used to parse objects and serialize dictionaries.
const LIB = '/vendor/pdf-lib.js?v=72c052d97b4d';

const clamp = (n, a, b) => Math.max(a, Math.min(b, n));
const num = n => { const v = Math.round(n * 1000) / 1000; return Object.is(v, -0) ? '0' : String(v); };
export function hexToRgb(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '')); const v = m ? parseInt(m[1], 16) : 0xffd400;
  return [(v >> 16 & 255) / 255, (v >> 8 & 255) / 255, (v & 255) / 255];
}
export function rgbToHex(rgb) {
  if (!rgb || rgb.length < 3) return null;
  const scale = [...rgb].some(v => v > 1) ? 1 : 255;
  return '#' + [...rgb].slice(0, 3).map(v => clamp(Math.round(v * scale), 0, 255).toString(16).padStart(2, '0')).join('');
}
// Quad points follow the de-facto Acrobat order: TL, TR, BL, BR.
export const quadBox = q => {
  const xs = [q[0], q[2], q[4], q[6]], ys = [q[1], q[3], q[5], q[7]];
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
};
const union = boxes => boxes.reduce((u, b) => [Math.min(u[0], b[0]), Math.min(u[1], b[1]), Math.max(u[2], b[2]), Math.max(u[3], b[3])], [Infinity, Infinity, -Infinity, -Infinity]);
const grow = (b, d) => [b[0] - d, b[1] - d, b[2] + d, b[3] + d];
export const NOTE_SIZE = 20;

// Geometry box of an annotation in PDF user space.
export function boundsOf(a) {
  const w = (a.width || 1) / 2 + 1;
  switch (a.type) {
    case 'highlight': case 'underline': case 'strike': case 'squiggly': return union(a.quads.map(quadBox));
    case 'ink': return grow(union(a.paths.map(p => { const xs = p.filter((_, i) => i % 2 === 0), ys = p.filter((_, i) => i % 2); return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]; })), w);
    case 'line': case 'arrow': { const [x1, y1, x2, y2] = a.line; return grow([Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)], w + (a.type === 'arrow' ? (a.width || 1) * 4 + 4 : 0)); }
    case 'note': return [a.rect[0], a.rect[3] - NOTE_SIZE, a.rect[0] + NOTE_SIZE, a.rect[3]];
    default: return a.rect.slice();
  }
}

// WinAnsi covers Spanish; anything else degrades to '?' only inside the
// appearance stream — /Contents keeps the exact Unicode text.
const WIN = { 0x20ac: 0x80, 0x201a: 0x82, 0x192: 0x83, 0x201e: 0x84, 0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87, 0x2c6: 0x88, 0x2030: 0x89, 0x160: 0x8a, 0x2039: 0x8b, 0x152: 0x8c, 0x17d: 0x8e, 0x2018: 0x91, 0x2019: 0x92, 0x201c: 0x93, 0x201d: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97, 0x2dc: 0x98, 0x2122: 0x99, 0x161: 0x9a, 0x203a: 0x9b, 0x153: 0x9c, 0x17e: 0x9e, 0x178: 0x9f };
function pdfText(s) {
  let out = '(';
  for (const ch of s) {
    const c = ch.codePointAt(0); let b = c >= 0x20 && c < 0x7f ? c : c >= 0xa0 && c <= 0xff ? c : WIN[c] || 0x3f;
    if (b === 0x28 || b === 0x29 || b === 0x5c) out += '\\' + String.fromCharCode(b);
    else if (b < 0x20 || b > 0x7e) out += '\\' + b.toString(8).padStart(3, '0');
    else out += String.fromCharCode(b);
  }
  return out + ')';
}
// Wraps with the canvas metrics of Helvetica/Arial (same widths).
let measureCtx;
export function wrapText(text, size, maxWidth) {
  measureCtx ||= (typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(1, 1) : document.createElement('canvas')).getContext('2d');
  measureCtx.font = `${size}px Helvetica, Arial, sans-serif`;
  const lines = [];
  for (const para of String(text).split(/\r?\n/)) {
    let line = '';
    for (const word of para.split(/(\s+)/)) {
      const next = line + word;
      if (line && measureCtx.measureText(next.trimEnd()).width > maxWidth) { lines.push(line.trimEnd()); line = word.trimStart(); }
      else line = next;
      while (measureCtx.measureText(line).width > maxWidth && line.length > 1) {
        let cut = line.length - 1; while (cut > 1 && measureCtx.measureText(line.slice(0, cut)).width > maxWidth) cut--;
        lines.push(line.slice(0, cut)); line = line.slice(cut);
      }
    }
    lines.push(line.trimEnd());
  }
  return lines;
}
const ellipsePath = ([x1, y1, x2, y2]) => {
  const k = 0.5523, cx = (x1 + x2) / 2, cy = (y1 + y2) / 2, rx = (x2 - x1) / 2, ry = (y2 - y1) / 2;
  return [`${num(cx + rx)} ${num(cy)} m`,
    `${num(cx + rx)} ${num(cy + k * ry)} ${num(cx + k * rx)} ${num(cy + ry)} ${num(cx)} ${num(cy + ry)} c`,
    `${num(cx - k * rx)} ${num(cy + ry)} ${num(cx - rx)} ${num(cy + k * ry)} ${num(cx - rx)} ${num(cy)} c`,
    `${num(cx - rx)} ${num(cy - k * ry)} ${num(cx - k * rx)} ${num(cy - ry)} ${num(cx)} ${num(cy - ry)} c`,
    `${num(cx + k * rx)} ${num(cy - ry)} ${num(cx + rx)} ${num(cy - k * ry)} ${num(cx + rx)} ${num(cy)} c`].join('\n');
};
export function arrowHead(x1, y1, x2, y2, w) {
  const len = Math.max(6, w * 4 + 4), ang = Math.atan2(y2 - y1, x2 - x1), spread = Math.PI / 7;
  return [x2 - len * Math.cos(ang - spread), y2 - len * Math.sin(ang - spread), x2, y2, x2 - len * Math.cos(ang + spread), y2 - len * Math.sin(ang + spread)];
}

// Content stream for each annotation's normal appearance, in page space
// (BBox = Rect, identity Matrix).
function appearance(a, rect) {
  const [r, g, b] = hexToRgb(a.color), rgb = `${num(r)} ${num(g)} ${num(b)}`, w = num(a.width || 1);
  const ops = ['/GS0 gs'];
  switch (a.type) {
    case 'highlight':
      ops.push(rgb + ' rg');
      for (const q of a.quads) ops.push(`${num(q[0])} ${num(q[1])} m ${num(q[2])} ${num(q[3])} l ${num(q[6])} ${num(q[7])} l ${num(q[4])} ${num(q[5])} l h f`);
      break;
    case 'underline': case 'strike': case 'squiggly':
      ops.push(rgb + ' RG');
      for (const q of a.quads) {
        const [x1, y1, x2, y2] = quadBox(q), h = y2 - y1, lw = Math.max(0.6, h / 14);
        if (a.type === 'squiggly') {
          const amp = h / 12, step = h / 6, y = y1 + amp * 1.5; let x = x1, up = true; const pts = [`${num(x)} ${num(y)} m`];
          while (x < x2) { x = Math.min(x2, x + step); pts.push(`${num(x)} ${num(up ? y + amp : y - amp)} l`); up = !up; }
          ops.push(`${num(lw)} w`, pts.join(' '), 'S');
        } else {
          const y = a.type === 'strike' ? y1 + h * 0.45 : y1 + h * 0.08;
          ops.push(`${num(lw)} w ${num(x1)} ${num(y)} m ${num(x2)} ${num(y)} l S`);
        }
      }
      break;
    case 'ink':
      ops.push(rgb + ' RG', w + ' w 1 J 1 j');
      for (const p of a.paths) {
        if (p.length < 4) { ops.push(`${num(p[0])} ${num(p[1])} m ${num(p[0] + 0.01)} ${num(p[1])} l S`); continue; }
        const seg = [`${num(p[0])} ${num(p[1])} m`];
        for (let i = 2; i < p.length; i += 2) seg.push(`${num(p[i])} ${num(p[i + 1])} l`);
        ops.push(seg.join(' '), 'S');
      }
      break;
    case 'square': case 'circle': {
      const d = (a.width || 1) / 2, box = [a.rect[0] + d, a.rect[1] + d, a.rect[2] - d, a.rect[3] - d];
      ops.push(rgb + ' RG', w + ' w');
      ops.push(a.type === 'square' ? `${num(box[0])} ${num(box[1])} ${num(box[2] - box[0])} ${num(box[3] - box[1])} re S` : ellipsePath(box) + ' S');
      break;
    }
    case 'line': case 'arrow': {
      const [x1, y1, x2, y2] = a.line;
      ops.push(rgb + ' RG', w + ' w 1 J 1 j', `${num(x1)} ${num(y1)} m ${num(x2)} ${num(y2)} l S`);
      if (a.type === 'arrow') { const h = arrowHead(x1, y1, x2, y2, a.width || 1); ops.push(`${num(h[0])} ${num(h[1])} m ${num(h[2])} ${num(h[3])} l ${num(h[4])} ${num(h[5])} l S`); }
      break;
    }
    case 'freetext': {
      const size = a.fontSize || 12, pad = 2, lines = wrapText(a.contents || '', size, Math.max(10, rect[2] - rect[0] - pad * 2));
      ops.push('BT', `/Helv ${num(size)} Tf`, rgb + ' rg', `${num(size * 1.2)} TL`, `${num(rect[0] + pad)} ${num(rect[3] - pad - size)} Td`);
      lines.forEach((line, i) => ops.push((i ? 'T* ' : '') + pdfText(line) + ' Tj'));
      ops.push('ET');
      break;
    }
    case 'note': {
      // A folded speech-bubble icon, filled with the note colour.
      const [x, y] = [rect[0], rect[1]], s = NOTE_SIZE;
      ops.push(rgb + ' rg', '0.25 0.25 0.25 RG 0.8 w',
        `${num(x + 1)} ${num(y + 5)} m ${num(x + 19)} ${num(y + 5)} l ${num(x + 19)} ${num(y + s - 1)} l ${num(x + 1)} ${num(y + s - 1)} l h`,
        `${num(x + 5)} ${num(y + 5)} m ${num(x + 4)} ${num(y + 1)} l ${num(x + 9)} ${num(y + 5)} l h B`,
        '0.25 0.25 0.25 RG 1 w', ...[15, 12, 9].map(dy => `${num(x + 4)} ${num(y + dy)} m ${num(x + 16)} ${num(y + dy)} l S`));
      break;
    }
  }
  return ops.join('\n');
}

const SUBTYPE = { stamp: 'Stamp', highlight: 'Highlight', underline: 'Underline', strike: 'StrikeOut', squiggly: 'Squiggly', note: 'Text', ink: 'Ink', freetext: 'FreeText', square: 'Square', circle: 'Circle', line: 'Line', arrow: 'Line' };

export async function openWriter(bytes, libUrl = LIB) {
  const lib = await import(libUrl);
  const { PDFDocument, PDFName, PDFArray, PDFDict, PDFRef, PDFHexString, PDFString, PDFNumber } = lib;
  let doc;
  try { doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false, throwOnInvalidObject: false }); }
  catch { throw new Error('Este PDF tiene una estructura que AXON no puede modificar. Las anotaciones no se guardaron.'); }
  if (doc.isEncrypted) throw new Error('Este PDF está cifrado: se puede leer, pero no guardar anotaciones dentro.');
  const ctx = doc.context, N = s => PDFName.of(s);
  let data = bytes, startXref = lastStartXref(bytes);
  if (startXref < 0) throw new Error('No se encontró la tabla de objetos del PDF.');
  const xrefStream = !/^\s*xref/.test(ascii(bytes, startXref, 16));
  // pdf-lib drops cross-reference streams from its object table; never reuse
  // their numbers (or any number below the trailer's /Size).
  const declared = /\/Size\s+(\d+)/.exec(ascii(bytes, startXref, 4096));
  if (declared) ctx.largestObjectNumber = Math.max(ctx.largestObjectNumber, Number(declared[1]) - 1);
  // Page refs in document order, without pdf-lib's page normalisation.
  const pages = [];
  (function walk(node, seen = new Set()) {
    const dict = node instanceof PDFRef ? ctx.lookup(node) : node; if (!(dict instanceof PDFDict) || seen.has(dict)) return; seen.add(dict);
    const kids = dict.lookup(N('Kids'));
    if (dict.lookup(N('Type')) === N('Pages') || kids instanceof PDFArray) { if (kids instanceof PDFArray) for (let i = 0; i < kids.size(); i++) walk(kids.get(i), seen); }
    else pages.push(node);
  })(ctx.lookup(ctx.trailerInfo.Root).get(N('Pages')));
  const parseRef = id => { const m = /^(\d+)R(\d*)$/.exec(String(id || '')); return m ? PDFRef.of(Number(m[1]), Number(m[2] || 0)) : null; };
  const refId = ref => ref.objectNumber + 'R' + (ref.generationNumber ? ref.generationNumber : '');
  const text = s => PDFHexString.fromText(String(s));
  const date = t => PDFString.fromDate(new Date(t || Date.now()));

  function build(a, pageRef, ref) {
    const rect = a.type === 'note' ? boundsOf(a) : a.type === 'freetext' || a.type === 'stamp' ? a.rect.slice() : grow(boundsOf(a), a.type === 'highlight' || a.type === 'ink' ? 0 : 1);
    const [r, g, b] = hexToRgb(a.color);
    const opacity = clamp(Number(a.opacity ?? 1), 0.05, 1);
    const gs = ctx.obj({ Type: 'ExtGState', CA: opacity, ca: opacity, ...(a.type === 'highlight' ? { BM: 'Multiply' } : {}) });
    const resources = { ExtGState: { GS0: gs } };
    let content;
    if (a.type === 'stamp') {
      const img = images.get(a.image); if (!img) throw new Error('Falta la imagen del sello.');
      resources.XObject = { Im0: img };
      content = `/GS0 gs q ${num(rect[2] - rect[0])} 0 0 ${num(rect[3] - rect[1])} ${num(rect[0])} ${num(rect[1])} cm /Im0 Do Q`;
    }
    if (a.type === 'freetext') resources.Font = { Helv: ctx.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica', Encoding: 'WinAnsiEncoding' }) };
    const ap = ctx.register(ctx.stream(content || appearance(a, rect), { Type: 'XObject', Subtype: 'Form', FormType: 1, BBox: rect, Resources: resources }));
    const dict = ctx.obj({ Type: 'Annot', Subtype: SUBTYPE[a.type], Rect: rect, F: a.type === 'note' ? 28 : 4, P: pageRef, AP: { N: ap }, Border: [0, 0, a.type === 'freetext' ? 0 : a.width || 1] });
    dict.set(N('NM'), text(a.nm || a.id));
    dict.set(N('M'), date(a.modified)); dict.set(N('CreationDate'), date(a.created));
    if (a.author) dict.set(N('T'), text(a.author));
    if (a.contents) dict.set(N('Contents'), text(a.contents));
    if (a.type !== 'freetext' && a.type !== 'stamp') dict.set(N('C'), ctx.obj([r, g, b]));
    if (a.type === 'stamp') dict.set(N('Name'), N(a.label ? 'Approved' : 'Image'));
    dict.set(N('CA'), PDFNumber.of(opacity));
    if (a.quads) dict.set(N('QuadPoints'), ctx.obj(a.quads.flat().map(v => Math.round(v * 1000) / 1000)));
    if (a.type === 'ink') { dict.set(N('InkList'), ctx.obj(a.paths.map(p => p.map(v => Math.round(v * 100) / 100)))); dict.set(N('BS'), ctx.obj({ W: a.width || 1, S: 'S' })); }
    if (['square', 'circle', 'line', 'arrow'].includes(a.type)) dict.set(N('BS'), ctx.obj({ W: a.width || 1, S: 'S' }));
    if (a.type === 'line' || a.type === 'arrow') { dict.set(N('L'), ctx.obj(a.line)); dict.set(N('LE'), ctx.obj(['None', a.type === 'arrow' ? 'OpenArrow' : 'None'])); }
    if (a.type === 'freetext') {
      dict.set(N('DA'), PDFString.of(`/Helv ${num(a.fontSize || 12)} Tf ${num(r)} ${num(g)} ${num(b)} rg`));
      dict.set(N('Q'), PDFNumber.of(0));
    }
    if (a.type === 'note') {
      dict.set(N('Name'), N('Comment')); dict.set(N('Open'), lib.PDFBool.False);
      const popup = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Popup', Parent: ref, Open: false, F: 28, Rect: [rect[2], rect[3] - 120, rect[2] + 200, rect[3]] }));
      dict.set(N('Popup'), popup);
      return { dict, extra: [popup] };
    }
    return { dict, extra: [] };
  }

  // changes = { adds:[a], updates:[{ref, a, mode:'full'|'content'}], deletes:[{ref, page}] }
  // Returns the new file bytes and the ref assigned to each added annotation.
  const images = new Map();
  async function embedImage(key, dataUrl) {
    if (images.has(key)) return;
    const m = /^data:(image\/(?:png|jpeg));base64,(.*)$/.exec(dataUrl || ''); if (!m) throw new Error('Imagen del sello inválida.');
    const raw = Uint8Array.from(atob(m[2]), c => c.charCodeAt(0));
    const img = m[1] === 'image/png' ? await doc.embedPng(raw) : await doc.embedJpg(raw);
    await img.embed(); images.set(key, img.ref);
  }
  async function write(changes) {
    const prevLength = data.length;
    for (const a of [...(changes.adds || []), ...(changes.updates || []).map(u => u.a)]) if (a.type === 'stamp') await embedImage(a.image, changes.images?.[a.image]);
    const dirty = new Map(), byPage = new Map(), assigned = new Map();
    const touch = ref => dirty.set(ref.objectNumber + ' ' + ref.generationNumber, ref);
    const annotsOf = page => {
      if (byPage.has(page)) return byPage.get(page);
      const pageRef = pages[page]; if (!(pageRef instanceof PDFRef)) throw new Error('Página sin referencia en el PDF.');
      const pageDict = ctx.lookup(pageRef), raw = pageDict.get(N('Annots'));
      let arr, owner;
      if (raw instanceof PDFRef) { arr = ctx.lookup(raw); owner = raw; if (!(arr instanceof PDFArray)) { arr = ctx.obj([]); ctx.assign(raw, arr); } }
      else { arr = raw instanceof PDFArray ? raw : ctx.obj([]); pageDict.set(N('Annots'), arr); owner = pageRef; }
      const entry = { arr, owner, pageRef }; byPage.set(page, entry); return entry;
    };
    const removeRef = (arr, ref) => { for (let i = arr.size() - 1; i >= 0; i--) { const v = arr.get(i); if (v instanceof PDFRef && v.objectNumber === ref.objectNumber && v.generationNumber === ref.generationNumber) arr.remove(i); } };
    for (const d of changes.deletes || []) {
      const ref = parseRef(d.ref); if (!ref) continue;
      const { arr, owner } = annotsOf(d.page), old = ctx.lookup(ref);
      removeRef(arr, ref);
      const popup = old instanceof PDFDict ? old.get(N('Popup')) : null; if (popup instanceof PDFRef) removeRef(arr, popup);
      touch(owner);
    }
    for (const u of changes.updates || []) {
      const ref = parseRef(u.ref); if (!ref) continue;
      const old = ctx.lookup(ref);
      if (u.mode === 'content' && old instanceof PDFDict) {
        if (u.a.contents) old.set(N('Contents'), text(u.a.contents)); else old.delete(N('Contents'));
        old.delete(N('RC')); old.set(N('M'), date(u.a.modified));
        if (u.a.author && !old.get(N('T'))) old.set(N('T'), text(u.a.author));
        touch(ref); continue;
      }
      const { arr, owner, pageRef } = annotsOf(u.a.page);
      const oldPopup = old instanceof PDFDict ? old.get(N('Popup')) : null;
      if (oldPopup instanceof PDFRef) { removeRef(arr, oldPopup); touch(owner); }
      const { dict, extra } = build(u.a, pageRef, ref);
      ctx.assign(ref, dict); touch(ref);
      for (const e of extra) { arr.push(e); touch(e); touch(owner); }
    }
    for (const a of changes.adds || []) {
      const { arr, owner, pageRef } = annotsOf(a.page);
      const ref = ctx.nextRef(), { dict, extra } = build(a, pageRef, ref);
      ctx.assign(ref, dict); arr.push(ref); touch(ref); touch(owner);
      for (const e of extra) { arr.push(e); touch(e); }
      assigned.set(a.id, refId(ref));
    }
    if (changes.fields?.length) writeFields(changes.fields, touch);
    // New appearance streams, fonts and graphics states were registered too.
    for (const [ref] of ctx.enumerateIndirectObjects()) if (ref.objectNumber > baseLargest) touch(ref);
    if (!dirty.size) return { bytes: data, assigned, delta: new Uint8Array(0), baseLength: prevLength };
    const out = appendUpdate([...dirty.values()]);
    data = out.bytes; startXref = out.startXref; baseLargest = ctx.largestObjectNumber;
    // Only the appended section travels to the server.
    return { bytes: data, assigned, delta: data.subarray(prevLength), baseLength: prevLength };
  }

  // Form values: /V on the terminal field, /AS on each check/radio widget and
  // a fresh appearance for text and choice widgets (plus NeedAppearances).
  function writeFields(fields, touch) {
    const helv = ctx.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica', Encoding: 'WinAnsiEncoding' });
    for (const f of fields) {
      for (const w of f.widgets) {
        const wref = parseRef(w.id); if (!wref) continue;
        const wd = ctx.lookup(wref); if (!(wd instanceof PDFDict)) continue;
        let field = wd, fieldRef = wref;
        for (let guard = 0; !field.get(N('T')) && guard < 20; guard++) { const parent = field.get(N('Parent')); if (!(parent instanceof PDFRef)) break; fieldRef = parent; field = ctx.lookup(parent); }
        if (f.kind === 'checkbox') {
          const on = w.onState || 'Yes', state = f.value ? on : 'Off';
          field.set(N('V'), N(state)); wd.set(N('AS'), N(state)); touch(fieldRef); touch(wref);
        } else if (f.kind === 'radio') {
          const state = f.value && f.value === w.onState ? w.onState : 'Off';
          field.set(N('V'), f.value ? N(f.value) : N('Off')); wd.set(N('AS'), N(state)); touch(fieldRef); touch(wref);
        } else {
          const value = String(f.value ?? '');
          field.set(N('V'), text(value)); touch(fieldRef);
          const shown = f.kind === 'choice' ? (w.options?.find(o => o.exportValue === value)?.displayValue ?? value) : value;
          const width = Math.abs(w.rect[2] - w.rect[0]), height = Math.abs(w.rect[3] - w.rect[1]);
          const fs = w.fontSize || (w.multiLine ? 10 : Math.max(6, Math.min(12, height * 0.65)));
          const lines = w.multiLine ? wrapText(shown, fs, Math.max(10, width - 4)) : [shown];
          const color = w.color ? hexToRgb(w.color).map(num).join(' ') : '0 0 0';
          const first = w.multiLine ? height - 2 - fs : (height - fs) / 2 + fs * 0.22;
          const ops = ['/Tx BMC', 'q', `1 1 ${num(width - 2)} ${num(height - 2)} re W n`, 'BT', `/Helv ${num(fs)} Tf`, color + ' rg', `${num(fs * 1.15)} TL`, `2 ${num(first)} Td`];
          lines.forEach((line, i) => ops.push((i ? 'T* ' : '') + pdfText(line) + ' Tj'));
          ops.push('ET', 'Q', 'EMC');
          const ap = ctx.register(ctx.stream(ops.join('\n'), { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, width, height], Resources: { Font: { Helv: helv } } }));
          wd.set(N('AP'), ctx.obj({ N: ap })); touch(wref);
        }
      }
    }
    const root = ctx.lookup(ctx.trailerInfo.Root), acro = root.get(N('AcroForm'));
    if (acro instanceof PDFRef) { const d = ctx.lookup(acro); if (d instanceof PDFDict) { d.set(N('NeedAppearances'), lib.PDFBool.True); touch(acro); } }
    else if (acro instanceof PDFDict) { acro.set(N('NeedAppearances'), lib.PDFBool.True); touch(ctx.trailerInfo.Root); }
  }
  let baseLargest = ctx.largestObjectNumber;

  function appendUpdate(refs) {
    refs.sort((a, b) => a.objectNumber - b.objectNumber);
    const enc = new TextEncoder(), chunks = [], entries = [];
    let offset = data.length;
    const push = u8 => { chunks.push(u8); offset += u8.length; };
    if (data[data.length - 1] !== 0x0a && data[data.length - 1] !== 0x0d) push(enc.encode('\n'));
    for (const ref of refs) {
      const obj = ctx.lookup(ref); if (!obj) continue;
      entries.push({ num: ref.objectNumber, gen: ref.generationNumber, offset });
      push(enc.encode(`${ref.objectNumber} ${ref.generationNumber} obj\n`));
      const body = new Uint8Array(obj.sizeInBytes()); obj.copyBytesInto(body, 0); push(body);
      push(enc.encode('\nendobj\n'));
    }
    const t = ctx.trailerInfo, refStr = r => r ? `${r.objectNumber} ${r.generationNumber} R` : '';
    let idStr = '';
    if (t.ID) { const b = new Uint8Array(t.ID.sizeInBytes()); t.ID.copyBytesInto(b, 0); idStr = '/ID ' + latin1(b); }
    const common = `/Root ${refStr(t.Root)}${t.Info ? ' /Info ' + refStr(t.Info) : ''} ${idStr} /Prev ${startXref}`;
    let xrefOffset;
    if (!xrefStream) {
      xrefOffset = offset;
      const size = ctx.largestObjectNumber + 1;
      let s = 'xref\n';
      for (const group of runs(entries)) { s += `${group[0].num} ${group.length}\n`; for (const e of group) s += `${String(e.offset).padStart(10, '0')} ${String(e.gen).padStart(5, '0')} n \n`; }
      s += `trailer\n<< /Size ${size} ${common} >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
      push(enc.encode(s));
    } else {
      const self = ctx.nextRef(); xrefOffset = offset;
      entries.push({ num: self.objectNumber, gen: 0, offset: xrefOffset });
      const size = ctx.largestObjectNumber + 1, groups = runs(entries), rows = new Uint8Array(entries.length * 7);
      let i = 0; for (const group of groups) for (const e of group) { rows[i] = 1; rows[i + 1] = e.offset >>> 24 & 255; rows[i + 2] = e.offset >>> 16 & 255; rows[i + 3] = e.offset >>> 8 & 255; rows[i + 4] = e.offset & 255; rows[i + 5] = e.gen >> 8 & 255; rows[i + 6] = e.gen & 255; i += 7; }
      const index = groups.map(g => `${g[0].num} ${g.length}`).join(' ');
      push(enc.encode(`${self.objectNumber} 0 obj\n<< /Type /XRef /Size ${size} /W [1 4 2] /Index [${index}] ${common} /Length ${rows.length} >>\nstream\n`));
      push(rows); push(enc.encode(`\nendstream\nendobj\nstartxref\n${xrefOffset}\n%%EOF\n`));
    }
    const bytes = new Uint8Array(offset); bytes.set(data, 0); let at = data.length;
    for (const c of chunks) { bytes.set(c, at); at += c.length; }
    return { bytes, startXref: xrefOffset };
  }

  return { write, pageCount: pages.length, get bytes() { return data; } };
}

function runs(entries) {
  const sorted = [...entries].sort((a, b) => a.num - b.num), groups = [];
  for (const e of sorted) { const g = groups.at(-1); if (g && g.at(-1).num + 1 === e.num) g.push(e); else groups.push([e]); }
  return groups;
}
function latin1(b) { let s = ''; for (const c of b) s += String.fromCharCode(c); return s; }
function ascii(bytes, from, len) { let s = ''; for (let i = from; i < Math.min(bytes.length, from + len); i++) s += String.fromCharCode(bytes[i]); return s; }
function lastStartXref(bytes) {
  const tail = ascii(bytes, Math.max(0, bytes.length - 2048), 2048), at = tail.lastIndexOf('startxref');
  if (at < 0) return -1; const m = /startxref\s+(\d+)/.exec(tail.slice(at)); return m ? Number(m[1]) : -1;
}

// Converts pdf.js annotation data to the editor model. Unsupported types
// (links, widgets, stamps, files…) stay pdf.js-rendered and untouched.
const TYPE_OF = { Stamp: 'stamp', Highlight: 'highlight', Underline: 'underline', StrikeOut: 'strike', Squiggly: 'squiggly', Text: 'note', Ink: 'ink', FreeText: 'freetext', Square: 'square', Circle: 'circle', Line: 'line' };
export function fromPdfJs(d, page) {
  const type = TYPE_OF[d.subtype]; if (!type || !/^\d+R\d*$/.test(String(d.id))) return null;
  const color = rgbToHex(d.color) || (type === 'highlight' ? '#ffd400' : type === 'freetext' ? '#000000' : '#e5484d');
  const a = { id: String(d.id), page, type, color, opacity: d.opacity ?? 1, width: d.borderStyle?.width || 1, rect: [...d.rect],
    contents: d.contentsObj?.str || '', author: d.titleObj?.str || '', created: parseDate(d.creationDate), modified: parseDate(d.modificationDate) };
  if (['highlight', 'underline', 'strike', 'squiggly'].includes(type)) {
    const q = d.quadPoints; if (!q || q.length < 8) return null;
    a.quads = []; for (let i = 0; i + 7 < q.length; i += 8) a.quads.push([...q.slice(i, i + 8)]);
  } else if (type === 'ink') {
    if (!d.inkLists?.length) return null; a.paths = d.inkLists.map(p => p.length && typeof p[0] === 'object' ? p.flatMap(pt => [pt.x, pt.y]) : [...p]);
  } else if (type === 'line') {
    if (!d.lineCoordinates) return null; a.line = [...d.lineCoordinates];
    if ((d.lineEndings || [])[1] && !/None/.test(String(d.lineEndings[1]))) a.type = 'arrow';
  } else if (type === 'freetext') {
    a.contents = d.contentsObj?.str || (d.textContent || []).join('\n');
    a.fontSize = d.defaultAppearanceData?.fontSize || 12;
    const fc = d.defaultAppearanceData?.fontColor; a.color = rgbToHex(fc) || '#000000';
  } else if (type === 'stamp') { a.image = null; a.color = '#000000'; }
  else if (type === 'note') a.rect = [d.rect[0], d.rect[3] - NOTE_SIZE, d.rect[0] + NOTE_SIZE, d.rect[3]];
  return a;
}
function parseDate(s) {
  const m = /^(?:D:)?(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?/.exec(String(s || '')); if (!m) return 0;
  return Date.UTC(+m[1], (+m[2] || 1) - 1, +m[3] || 1, +m[4] || 0, +m[5] || 0, +m[6] || 0);
}

// Form widgets (text, check boxes, radios, choices) as editable fields.
export function widgetOf(d, page) {
  if (d.subtype !== 'Widget' || !/^\d+R\d*$/.test(String(d.id)) || !d.fieldName || d.hidden) return null;
  let kind = null;
  if (d.fieldType === 'Tx') kind = 'text';
  else if (d.fieldType === 'Ch') kind = 'choice';
  else if (d.fieldType === 'Btn' && d.checkBox) kind = 'checkbox';
  else if (d.fieldType === 'Btn' && d.radioButton) kind = 'radio';
  if (!kind) return null;
  const value = kind === 'checkbox' ? !!d.fieldValue && d.fieldValue !== 'Off' : kind === 'radio' ? (d.fieldValue && d.fieldValue !== 'Off' ? String(d.fieldValue) : null) : Array.isArray(d.fieldValue) ? String(d.fieldValue[0] ?? '') : String(d.fieldValue ?? '');
  return { id: String(d.id), page, name: d.fieldName, kind, value, rect: [...d.rect], readOnly: !!d.readOnly, multiLine: !!d.multiLine,
    onState: kind === 'checkbox' ? d.exportValue || 'Yes' : kind === 'radio' ? d.buttonValue : null, options: d.options || null, combo: !!d.combo,
    fontSize: d.defaultAppearanceData?.fontSize || 0, color: rgbToHex(d.defaultAppearanceData?.fontColor), maxLen: d.maxLen || 0, label: d.alternativeText || '' };
}

// ---------- Page organisation (rewrites the whole file) ----------
// items: [{ src: -1 | extra index, index, rotate }] in the new order.
export async function organizePdf(bytes, items, extras = [], libUrl = LIB) {
  const lib = await import(libUrl);
  const base = await loadForEdit(lib, bytes);
  const others = await Promise.all(extras.map(b => loadForEdit(lib, b)));
  const own = base.getPages(), copied = await Promise.all(others.map(d => base.copyPages(d, d.getPageIndices())));
  for (let i = base.getPageCount() - 1; i >= 0; i--) base.removePage(i);
  for (const it of items) {
    const page = it.src < 0 ? own[it.index] : copied[it.src][it.index];
    base.addPage(page); if (it.rotate) page.setRotation(lib.degrees(((page.getRotation().angle + it.rotate) % 360 + 360) % 360));
  }
  collectGarbage(lib, base);
  return base.save({ useObjectStreams: true });
}
// A brand new PDF with the chosen pages (extraction / merged copy).
export async function buildPdf(bytes, items, extras = [], libUrl = LIB) {
  const lib = await import(libUrl);
  const sources = [await loadForEdit(lib, bytes), ...await Promise.all(extras.map(b => loadForEdit(lib, b)))];
  const out = await lib.PDFDocument.create();
  for (const it of items) {
    const [page] = await out.copyPages(sources[it.src + 1], [it.index]); out.addPage(page);
    if (it.rotate) page.setRotation(lib.degrees(((page.getRotation().angle + it.rotate) % 360 + 360) % 360));
  }
  return out.save({ useObjectStreams: true });
}
async function loadForEdit(lib, bytes) {
  let d;
  try { d = await lib.PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false, throwOnInvalidObject: false }); }
  catch { throw new Error('Uno de los PDF tiene una estructura que AXON no puede reorganizar.'); }
  if (d.isEncrypted) throw new Error('Uno de los PDF está cifrado: no se puede reorganizar.');
  return d;
}
// Drop objects no longer reachable (deleted pages and their content).
function collectGarbage(lib, doc) {
  const { PDFRef, PDFDict, PDFArray } = lib, ctx = doc.context, seen = new Set(), stack = [];
  const visit = v => {
    if (v instanceof PDFRef) { const k = v.toString(); if (seen.has(k)) return; seen.add(k); stack.push(ctx.lookup(v)); }
    else if (v) stack.push(v);
  };
  for (const v of Object.values(ctx.trailerInfo)) visit(v);
  while (stack.length) {
    const o = stack.pop(); if (!o) continue;
    const dict = o instanceof PDFDict ? o : o.dict instanceof PDFDict ? o.dict : null;
    if (dict) for (const [, v] of dict.entries()) visit(v);
    else if (o instanceof PDFArray) for (let i = 0; i < o.size(); i++) visit(o.get(i));
  }
  for (const [ref] of ctx.enumerateIndirectObjects()) if (!seen.has(ref.toString())) ctx.delete(ref);
}
