/* Windowed grid for Biblioteca: the page has the real height of the whole library,
 * but only the rows near the viewport exist. Positions come from arithmetic, so
 * jumping to any point costs the same with a hundred files or a hundred thousand. */
(() => {
  'use strict';
  const HEAD = 40, GAP_GROUP = 20;

  class LibraryGrid {
    /** options: { scroller(), tile(index), head(group), size(), layout(), painted?(), rail?() } */
    constructor(options) {
      this.o = options;
      this.groups = []; this.live = new Map(); this.frame = 0; this.count = 0;
      this.onScroll = () => this.schedule();
      this.resize = new ResizeObserver(() => { if (this.host?.isConnected && this.host.clientWidth !== this.width) { const keep = this.anchor(); this.measure(); this.restoreAnchor(keep); this.paint(true); this.drawRail(); } });
    }

    /** groups: [{ key, label, start, count }] covering the list in order. */
    show(host, groups, count) {
      if (this.host !== host) {
        this.live.clear(); host.replaceChildren(); this.host = host;
        this.resize.disconnect(); this.resize.observe(host);
        this.scroller?.removeEventListener('scroll', this.onScroll);
        this.scroller = this.o.scroller(); this.scroller.addEventListener('scroll', this.onScroll, { passive: true });
      }
      this.groups = groups; this.count = count;
      this.measure(); this.paint(true); this.drawRail();
    }

    measure() {
      this.width = this.host.clientWidth;
      const list = this.o.layout() === 'list', narrow = this.width < 640;
      this.gap = list ? 0 : narrow ? 3 : 8;
      const wanted = narrow && !list ? Math.min(this.o.size(), Math.floor((this.width - this.gap * 2) / 3)) : this.o.size();
      this.columns = list ? 1 : Math.max(1, Math.floor((this.width + this.gap) / (wanted + this.gap)));
      this.side = list ? 52 : (this.width - this.gap * (this.columns - 1)) / this.columns;
      this.row = this.side + this.gap;
      let top = 0;
      for (const g of this.groups) {
        g.top = top; g.head = g.label ? HEAD : 0; g.rows = Math.ceil(g.count / this.columns);
        g.height = g.head + g.rows * this.row; top += g.height + (g.label ? GAP_GROUP : 0);
      }
      this.height = top;
      this.host.style.height = top + 'px';
      this.host.style.setProperty('--lib-columns', this.columns);
      this.host.style.setProperty('--lib-gap', this.gap + 'px');
      this.host.style.setProperty('--lib-side', this.side + 'px');
    }

    schedule() { if (!this.frame) this.frame = requestAnimationFrame(() => { this.frame = 0; if (this.host?.isConnected) { this.pace(); this.paint(); } }); }
    // Flying over thousands of files must not ask for their thumbnails: while the page
    // moves more than a screen per frame, tiles go up empty and fill in on arrival.
    pace() {
      const at = this.scroller.scrollTop; this.flying = Math.abs(at - (this.at ?? at)) > this.scroller.clientHeight * .8; this.at = at;
      if (!this.flying) return;
      clearTimeout(this.landing);
      this.landing = setTimeout(() => { this.flying = false; for (const img of this.host.querySelectorAll('img[data-src]')) { img.src = img.dataset.src; delete img.dataset.src; } }, 90);
    }
    tiles(from, to) {
      let s = ''; for (let n = from; n < to; n++) s += this.o.tile(n);
      return this.flying ? s.replaceAll(' src="', ' data-src="') : s;
    }
    offset() { return this.host.getBoundingClientRect().top - this.scroller.getBoundingClientRect().top; }

    paint(fresh = false) {
      const view = this.scroller.clientHeight, top = -this.offset();
      const from = top - view * .75, to = top + view * 1.75;
      const wanted = new Set();
      for (let i = this.firstGroup(from); i < this.groups.length && this.groups[i].top < to; i++) {
        const g = this.groups[i];
        const a = Math.max(0, Math.floor((from - g.top - g.head) / this.row)), b = Math.min(g.rows, Math.max(0, Math.ceil((to - g.top - g.head) / this.row)));
        wanted.add(i); this.paintGroup(i, g, Math.min(a, g.rows) * this.columns, Math.min(g.count, b * this.columns), fresh);
      }
      for (const [i, node] of this.live) if (!wanted.has(i)) { node.el.remove(); this.live.delete(i); }
      if (this.changed) { this.changed = false; this.o.painted?.(); }
    }

    firstGroup(y) {
      let a = 0, b = this.groups.length;
      while (a < b) { const m = (a + b) >> 1; const g = this.groups[m]; if (g.top + g.height < y) a = m + 1; else b = m; }
      return a;
    }

    paintGroup(i, g, a, b, fresh) {
      let node = this.live.get(i);
      if (!node) {
        const el = document.createElement('div'); el.className = 'lib-group';
        el.innerHTML = `${g.label ? `<div class="lib-group-h">${this.o.head(g)}</div>` : ''}<div class="lib-grid"></div>`;
        this.host.append(el);
        node = { el, grid: el.lastElementChild, a: 0, b: 0, key: g.key }; this.live.set(i, node); this.changed = true;
      } else if (fresh && g.label) node.el.firstElementChild.innerHTML = this.o.head(g);
      node.el.dataset.gk = g.key;
      node.el.style.transform = `translateY(${g.top}px)`; node.el.style.height = g.height + 'px';
      if (!fresh && node.a === a && node.b === b) return;
      const html = (from, to) => this.tiles(g.start + from, g.start + to);
      this.changed = true;
      if (fresh || a >= node.b || b <= node.a) this.replace(node, html(a, b));
      else {
        // Tiles that stay on screen keep their node, so their image never reloads.
        for (let n = node.a; n < a; n++) node.grid.firstElementChild.remove();
        for (let n = node.b; n > b; n--) node.grid.lastElementChild.remove();
        if (a < node.a) node.grid.insertAdjacentHTML('afterbegin', html(a, node.a));
        if (b > node.b) node.grid.insertAdjacentHTML('beforeend', html(node.b, b));
      }
      node.a = a; node.b = b;
      node.grid.style.transform = `translateY(${Math.floor(a / this.columns) * this.row}px)`;
    }

    // After new data, a tile that says the same as before is left alone.
    replace(node, html) {
      const box = document.createElement('template'); box.innerHTML = html;
      const old = new Map([...node.grid.children].map((el) => [el.dataset.id, el]));
      node.grid.replaceChildren(...[...box.content.children].map((el) => {
        const same = old.get(el.dataset.id);
        if (!same || same.dataset.v !== el.dataset.v) return el;
        same.dataset.i = el.dataset.i; return same;
      }));
    }

    /** Years and months along the right edge; pressing or dragging jumps there. */
    drawRail() {
      const rail = this.o.rail?.() || null, useful = rail && this.groups.length > 2 && this.height > this.scroller.clientHeight * 4;
      if (this.rail && this.rail !== rail) this.rail.hidden = true;
      this.rail = rail; if (!rail) return;
      rail.hidden = !useful; if (!useful) return;
      const h = rail.clientHeight, y = (g) => 14 + g.top / this.height * (h - 28), taken = [];
      const free = (at, gap) => taken.every((t) => Math.abs(t - at) >= gap) && taken.push(at);
      let html = '', year = '';
      for (const g of this.groups) { const own = g.key.slice(0, 4); if (own !== year) { year = own; if (free(y(g), 22)) html += `<b style="top:${y(g)}px">${own}</b>`; } }
      for (const g of this.groups) if (free(y(g), 9)) html += `<i style="top:${y(g)}px"></i>`;
      rail.innerHTML = html + '<span class="lib-scrub-tip" hidden></span>';
      if (rail.dataset.wired) return;
      rail.dataset.wired = '1';
      const point = (e) => {
        const box = rail.getBoundingClientRect(), ratio = Math.min(1, Math.max(0, (e.clientY - box.top - 14) / (box.height - 28))), at = ratio * this.height;
        const g = this.groups[Math.min(this.groups.length - 1, this.firstGroup(at))], tip = rail.querySelector('.lib-scrub-tip');
        tip.hidden = false; tip.textContent = g.label; tip.style.top = `${Math.min(box.height - 18, Math.max(18, e.clientY - box.top))}px`;
        if (rail.classList.contains('is-live')) this.scroller.scrollTop += Math.min(at, this.height - this.scroller.clientHeight / 2) + this.offset();
      };
      rail.addEventListener('pointerdown', (e) => { e.preventDefault(); rail.setPointerCapture(e.pointerId); rail.classList.add('is-live'); point(e); });
      rail.addEventListener('pointermove', point);
      const end = () => rail.classList.remove('is-live');
      rail.addEventListener('pointerup', end); rail.addEventListener('pointercancel', end);
      rail.addEventListener('pointerleave', () => { if (!rail.classList.contains('is-live')) rail.querySelector('.lib-scrub-tip').hidden = true; });
    }

    groupOf(index) {
      let a = 0, b = this.groups.length - 1;
      while (a < b) { const m = (a + b + 1) >> 1; if (this.groups[m].start <= index) a = m; else b = m - 1; }
      return this.groups[a];
    }
    position(index) { const g = this.groupOf(index); return g ? g.top + g.head + Math.floor((index - g.start) / this.columns) * this.row : 0; }

    /** Scrolls the least needed for a file to be fully visible, and draws it. */
    reveal(index, block = 'nearest') {
      if (!this.host || index < 0 || index >= this.count) return;
      const start = this.position(index) + this.offset(), view = this.scroller.clientHeight, sticky = 48;
      if (block === 'center') this.scroller.scrollTop += start - (view - this.side) / 2;
      else if (start < sticky) this.scroller.scrollTop += start - sticky;
      else if (start + this.side > view - 12) this.scroller.scrollTop += start + this.side - view + 12;
      this.paint();
    }

    /** Index one row up or down, keeping the column across group boundaries. */
    vertical(index, step) {
      const g = this.groupOf(index), n = index - g.start, column = n % this.columns, at = this.groups.indexOf(g);
      if (step > 0) {
        if (Math.floor(n / this.columns) < g.rows - 1) return g.start + Math.min(n + this.columns, g.count - 1);
        const next = this.groups[at + 1]; return next ? next.start + Math.min(column, next.count - 1) : index;
      }
      if (n >= this.columns) return index - this.columns;
      const prev = this.groups[at - 1]; if (!prev) return index;
      return prev.start + Math.min((prev.rows - 1) * this.columns + column, prev.count - 1);
    }

    /** The file at the top of the screen, to stay on it when sizes change. */
    anchor() {
      if (!this.host || !this.count || !this.row) return null;
      const y = -this.offset(); if (y <= 0) return null;
      const g = this.groups[this.firstGroup(y)]; if (!g) return null;
      const row = Math.max(0, Math.floor((y - g.top - g.head) / this.row));
      const index = Math.min(g.start + row * this.columns, g.start + g.count - 1);
      return { index, delta: y - this.position(index) };
    }
    restoreAnchor(keep) { if (keep) this.scroller.scrollTop += this.position(Math.min(keep.index, this.count - 1)) + this.offset() + Math.min(keep.delta, this.row); }
  }
  window.AxonLibraryGrid = LibraryGrid;
})();
