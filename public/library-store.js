/* Local copy of the library index.
 *
 * A big library is tens of MB: it is downloaded once, kept in IndexedDB split into
 * the same parts the server uses (src/library-sync.ts), and from then on only the
 * parts that changed travel. Everything here works in small slices so the page
 * never freezes, and a browser without IndexedDB just downloads it per visit. */
(() => {
  'use strict';
  const PARTS = 512, DB = 'axon-library', SLICE_MS = 7;
  const empty = () => Array.from({ length: PARTS }, () => ({ v: '', items: [] }));
  let parts = empty(), header = null, folders = { version: '', list: [] }, opened = null, generation = 0;

  const breathe = () => new Promise((resolve) => { const c = new MessageChannel(); c.port1.onmessage = resolve; c.port2.postMessage(0); });
  function slicer() {
    let until = performance.now() + SLICE_MS;
    return async () => { if (performance.now() > until) { await breathe(); until = performance.now() + SLICE_MS; } };
  }

  // Every item gets the same fields in the same order: the grid reads them constantly.
  const full = (it) => ({
    id: it.id, p: it.p, n: it.p.slice(it.p.lastIndexOf('/') + 1), e: it.e, k: it.k, s: it.s, m: it.m, tk: it.tk, t: it.t, w: it.w, h: it.h, d: it.d, c: it.c,
    th: it.th || 0, wv: it.wv || 0, nw: it.nw || 0, vw: it.vw || 0, bv: it.bv || 0, tr: it.tr || 0,
  });

  const done = (request) => new Promise((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
  function database() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB, 1);
      request.onupgradeneeded = () => { request.result.createObjectStore('parts'); request.result.createObjectStore('meta'); };
      request.onsuccess = () => resolve(request.result);
      request.onerror = request.onblocked = () => reject(request.error || new Error('blocked'));
    });
  }

  /** Loads the copy saved by an earlier visit. False when there is none for this user. */
  async function restore() {
    const mine = generation;
    try {
      const db = await database();
      const tx = db.transaction(['parts', 'meta']);
      const [meta, keys, lines] = await Promise.all([done(tx.objectStore('meta').get('state')), done(tx.objectStore('parts').getAllKeys()), done(tx.objectStore('parts').getAll())]);
      db.close();
      if (!meta || meta.owner !== window.AxonUser || !lines.length) return false;
      const next = empty(), pause = slicer();
      for (let i = 0; i < lines.length; i++) {
        const line = JSON.parse(lines[i]);
        next[keys[i]] = { v: line.v, items: line.i.map(full) };
        await pause();
      }
      if (mine !== generation) return false;
      parts = next; header = meta.header; folders = meta.folders;
      return true;
    } catch { return false; }
  }

  async function save(lines, complete) {
    const mine = generation;
    try {
      const db = await database();
      const tx = db.transaction(['parts', 'meta'], 'readwrite');
      if (mine !== generation) { db.close(); return; }
      if (complete) tx.objectStore('parts').clear();
      for (const [key, line] of lines) tx.objectStore('parts').put(line, key);
      tx.objectStore('meta').put({ owner: window.AxonUser, header, folders }, 'state');
      await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onerror = tx.onabort = () => reject(tx.error); });
      db.close();
    } catch { /* private window or full disk: next visit downloads it again */ }
  }

  function snapshot(changed) {
    return { ...header, directories: folders.list, changed, get items() { return parts.flatMap((p) => p.items); } };
  }

  /** The saved copy, if any, without waiting for the network. */
  function open() { return opened ||= restore().then((ok) => (ok ? snapshot(true) : null)); }

  /** Brings the copy up to date. `changed` is false when no file moved, changed or appeared. */
  async function sync() {
    await open();
    const mine = generation, fresh = parts.every((p) => !p.v);
    const response = await fetch('/api/library/sync', {
      method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ have: parts.map((p) => p.v), folders: folders.version }),
    });
    if (!response.ok || !response.body) {
      if (response.status === 401) document.dispatchEvent(new CustomEvent('axon:session-expired'));
      const detail = await response.json().catch(() => ({}));
      throw Object.assign(new Error(detail.error || 'No se pudo leer la biblioteca'), { status: response.status });
    }
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader(), pause = slicer();
    const received = []; let rest = '', head = null, next = parts;
    const take = (line) => {
      if (!head) { head = JSON.parse(line); return; }
      const part = JSON.parse(line);
      if (next === parts) next = parts.slice();
      next[part.b] = { v: part.v, items: part.i.map(full) };
      received.push([part.b, line]);
    };
    for (;;) {
      const { value, done: finished } = await reader.read();
      if (finished) break;
      const lines = (rest + value).split('\n'); rest = lines.pop();
      for (const line of lines) { take(line); await pause(); }
    }
    // A connection cut halfway must not leave parts missing without anyone noticing.
    if (rest || !head || head.changed !== received.length) throw new Error('La lista de la biblioteca llegó incompleta. Reintentá.');
    if (mine !== generation) throw Object.assign(new Error('Sesión cambiada'), { cancelled: true });
    const { directories, foldersVersion, changed, ...info } = head;
    const foldersChanged = Boolean(directories);
    if (directories) folders = { version: foldersVersion, list: directories };
    parts = next; header = info;
    if (received.length || foldersChanged) void save(received, fresh);
    return snapshot(received.length > 0 || foldersChanged);
  }

  /** File names are private: nothing stays in the browser after signing out. */
  function clear() {
    generation++; parts = empty(); header = null; folders = { version: '', list: [] }; opened = null;
    return new Promise((resolve) => {
      try { const r = indexedDB.deleteDatabase(DB); r.onsuccess = r.onerror = r.onblocked = resolve; } catch { resolve(); }
    });
  }
  document.addEventListener('axon:signed-out', () => void clear());

  window.AxonLibraryStore = { open, sync, clear };
})();
