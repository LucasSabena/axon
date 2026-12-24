/* AXON — IA: una sola sección con dos divisiones.
 *  · Proveedores: las herramientas de IA del host (Claude, Codex, Gemini…), de feat-agents.js.
 *  · Bots: los programas que usan esos proveedores (OpenBot, MausBot), cada uno con sus pestañas.
 * Cada programa se registra en window.AxonIA.programs con:
 *   { id, name, logo, mount(el, ctx), enter(params), leave(), params(), refresh(), peek() }
 * ctx: status({tone,label}), stamp(text), changed(), active().
 * La ruta es /agentes (Proveedores) o /agentes?div=bots&bot=<id>&tab=<pestaña>. */
(() => {
  'use strict';
  const IA = (window.AxonIA ||= { programs: [] });
  const BOT_KEY = 'axon:ia:bot';
  const read = (k) => { try { return localStorage.getItem(k) || ''; } catch { return ''; } };
  const write = (k, v) => { try { localStorage.setItem(k, v); } catch { /* sin storage */ } };
  let div = 'providers', bot = read(BOT_KEY), entered = null, provParams = {}, wired = false;
  const states = {}; // programa → { tone, label }
  const peeked = {}; // programa → último vistazo (ms)
  const mounted = new Set();

  const progs = () => IA.programs.slice().sort((a, b) => (a.order || 9) - (b.order || 9));
  const prog = (id) => IA.programs.find((p) => p.id === id);
  const nav = () => window.AxonNavigation;
  const url = (params) => nav()?.url('agents', params) || '/agentes';
  const botParams = (id) => ({ div: 'bots', bot: id });

  function ctxFor(p) {
    return {
      active: () => div === 'bots' && entered === p.id,
      status: (s) => { states[p.id] = s; paintPrograms(); paintBadge(); },
      stamp: (text) => { if (div === 'bots' && entered === p.id) { const el = document.getElementById('ia-bots-updated'); if (el) el.textContent = text || ''; } },
      changed: () => {
        const n = nav();
        if (!(n?.ready && !n.applying && n.current?.section === 'agents' && div === 'bots' && entered === p.id)) return;
        n.update('agents', page.params());
      },
    };
  }

  // ---------- DOM ----------
  function init() {
    const sec = document.getElementById('tab-agents');
    if (!sec || sec.dataset.ia) return !!sec;
    sec.dataset.ia = '1';
    sec.classList.add('ia-section');
    const head = sec.querySelector('.section-header');
    const title = head?.querySelector('h2');
    if (title) title.textContent = 'IA';
    const divs = document.createElement('nav');
    divs.className = 'ia-divs'; divs.setAttribute('aria-label', 'Divisiones de IA');
    divs.innerHTML = `<a class="ia-div" data-ia-div="providers" href="/agentes">${icon('cpu')}<span>Proveedores</span></a>
      <a class="ia-div" data-ia-div="bots" href="/agentes?div=bots">${icon('bot')}<span>Bots</span></a>`;
    title?.after(divs);
    const actions = head?.querySelector('.section-actions');
    if (actions) {
      const mine = document.createElement('span'); mine.className = 'ia-acts'; mine.dataset.iaFor = 'providers';
      mine.append(...actions.childNodes);
      const bots = document.createElement('span'); bots.className = 'ia-acts'; bots.dataset.iaFor = 'bots'; bots.hidden = true;
      bots.innerHTML = `<span class="last-updated" id="ia-bots-updated"></span><button id="ia-bots-uninstall" class="btn-secondary" aria-label="Desinstalar bot">${icon('trash-2')} <span>Desinstalar</span></button><button id="ia-bots-refresh" class="btn-secondary" title="Actualizar" aria-label="Actualizar">${icon('refresh-cw')}</button>`;
      actions.append(mine, bots);
      bots.querySelector('#ia-bots-refresh').addEventListener('click', () => prog(entered)?.refresh?.());
      bots.querySelector('#ia-bots-uninstall').addEventListener('click', (e) => {
        const selected = prog(entered);
        if (selected) void uninstall(selected, e.currentTarget);
      });
    }
    // Proveedores: lo que ya armó feat-agents.js, sin el texto introductorio.
    const providers = document.createElement('div');
    providers.className = 'ia-pane'; providers.dataset.iaPane = 'providers';
    sec.querySelector(':scope > .listener-note')?.remove();
    const layout = sec.querySelector(':scope > .agents-layout');
    if (layout) providers.append(layout);
    const bots = document.createElement('div');
    bots.className = 'ia-pane'; bots.dataset.iaPane = 'bots'; bots.hidden = true;
    bots.innerHTML = '<nav class="ia-programs" aria-label="Programas de bots"></nav><div class="ia-hosts"></div>';
    sec.append(providers, bots);
    // Aviso de los bots en la entrada IA del menú (al lado de las actualizaciones de proveedores).
    const btn = document.querySelector('.sidebar-nav [data-tab="agents"]');
    if (btn && !document.getElementById('nav-count-ia-bots')) {
      const badge = document.createElement('span');
      badge.className = 'nav-count nav-alert hidden'; badge.id = 'nav-count-ia-bots'; badge.textContent = '!';
      badge.title = 'Un bot necesita atención';
      btn.append(badge);
    }
    sec.addEventListener('click', (e) => {
      const d = e.target.closest('[data-ia-div]');
      if (d && d.dataset.iaDiv === 'bots' && div === 'providers') provParams = original().params?.() || {};
    }, true);
    paintDivs(); paintPrograms(); refreshIcons();
    return true;
  }

  function mount(p) {
    if (mounted.has(p.id)) return document.getElementById('ia-' + p.id);
    const host = document.querySelector('#tab-agents .ia-hosts'); if (!host) return null;
    const el = document.createElement('div');
    el.className = 'ia-program'; el.id = 'ia-' + p.id; el.dataset.program = p.id; el.hidden = true;
    host.append(el);
    mounted.add(p.id);
    p.mount(el, ctxFor(p));
    return el;
  }

  function paintDivs() {
    const sec = document.getElementById('tab-agents'); if (!sec) return;
    sec.querySelectorAll('[data-ia-div]').forEach((a) => {
      const on = a.dataset.iaDiv === div;
      a.classList.toggle('is-on', on);
      if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
      a.href = a.dataset.iaDiv === 'bots' ? url(botParams(bot || progs()[0]?.id)) : url(provParams);
    });
    sec.querySelectorAll('[data-ia-pane]').forEach((p) => { p.hidden = p.dataset.iaPane !== div; });
    sec.querySelectorAll('[data-ia-for]').forEach((p) => { p.hidden = p.dataset.iaFor !== div; });
  }

  function paintPrograms() {
    const box = document.querySelector('#tab-agents .ia-programs'); if (!box) return;
    const current = entered || bot;
    box.innerHTML = progs().map((p) => {
      const s = states[p.id], on = p.id === current;
      return `<a class="ia-prog ${on ? 'is-on' : ''}" data-ia-prog="${esc(p.id)}" href="${esc(url(botParams(p.id)))}" ${on ? 'aria-current="page"' : ''}>
        <img src="${esc(p.logo)}" alt="" width="28" height="28">
        <span class="ia-prog-text"><strong>${esc(p.name)}</strong>
          <small><i class="bots-dot is-${esc(s?.tone || 'idle')}" aria-hidden="true"></i>${esc(s?.label || 'Sin revisar')}</small></span></a>`;
    }).join('');
  }

  function paintBadge() {
    const el = document.getElementById('nav-count-ia-bots'); if (!el) return;
    const bad = Object.values(states).some((s) => s?.tone === 'danger' || s?.tone === 'warn');
    el.classList.toggle('hidden', !bad);
  }

  async function uninstall(selected, trigger) {
    await customElements.whenDefined('wa-dialog');
    const dialog = document.createElement('wa-dialog');
    dialog.className = 'ia-uninstall';
    dialog.label = `Desinstalar ${selected.name}`;
    dialog.innerHTML = `<div data-uninstall-inventory role="status">Verificando los recursos de la instalación…</div>
      <button type="button" slot="footer" class="btn-secondary" data-uninstall-cancel>Cancelar</button>
      <button type="button" slot="footer" class="btn-danger" data-uninstall-confirm disabled>Desinstalar</button>`;
    document.body.append(dialog);
    const cancel = dialog.querySelector('[data-uninstall-cancel]');
    const confirm = dialog.querySelector('[data-uninstall-confirm]');
    const inventory = dialog.querySelector('[data-uninstall-inventory]');
    dialog.addEventListener('wa-after-hide', () => {
      dialog.remove();
      if (trigger.isConnected) trigger.focus({ preventScroll: true });
    }, { once: true });
    dialog.addEventListener('wa-after-show', () => cancel.focus(), { once: true });
    cancel.onclick = () => { dialog.open = false; };
    dialog.open = true;
    const endpoint = `/api/bot-lifecycle/${encodeURIComponent(selected.id)}`;
    const list = (title, resources) => resources.length ? `<section><h3>${title}</h3><ul>${resources.map(({ label, location }) =>
      `<li>${esc(label)}<code>${esc(location)}</code></li>`).join('')}</ul></section>` : '';
    try {
      const info = await api(endpoint);
      if (!dialog.open) return;
      if (!info.runtime.length && !info.data.length) {
        inventory.textContent = 'No quedan recursos de esta instalación para desinstalar.';
        cancel.textContent = 'Cerrar';
        return;
      }
      inventory.removeAttribute('role');
      inventory.innerHTML = `
        ${list('Se eliminan al desinstalar', info.runtime)}
        ${list('Datos de esta instalación', info.data)}
        ${info.data.length ? `<fieldset>
          <legend>Qué hacer con los datos</legend>
          <label><input type="radio" name="bot-data" value="keep" checked> Conservar datos</label>
          <label><input type="radio" name="bot-data" value="delete"> Eliminar datos definitivamente</label>
        </fieldset>` : ''}
        ${list('Recursos que se conservan', info.shared)}
        <p role="alert" data-uninstall-error></p>`;
      const mode = () => inventory.querySelector('input:checked')?.value || 'keep';
      const update = () => {
        confirm.disabled = !info.runtime.length && mode() === 'keep';
        confirm.textContent = mode() === 'delete' ? (info.runtime.length ? 'Desinstalar y eliminar datos' : 'Eliminar datos') : 'Desinstalar y conservar datos';
        if (!info.data.length) confirm.textContent = 'Desinstalar';
      };
      inventory.addEventListener('change', update);
      update();
      confirm.onclick = async () => {
        const error = inventory.querySelector('[data-uninstall-error]');
        error.textContent = '';
        confirm.disabled = true;
        cancel.disabled = true;
        const preventClose = event => event.preventDefault();
        dialog.addEventListener('wa-hide', preventClose);
        try {
          const { job } = await api(endpoint, { method: 'POST', body: { action: 'uninstall', plan: info.plan, data: mode() } });
          dialog.removeEventListener('wa-hide', preventClose);
          dialog.addEventListener('wa-after-hide', () => openJobModal(job), { once: true });
          dialog.open = false;
          const onComplete = (event) => {
            if (event.detail.id !== job.id) return;
            document.removeEventListener('axon:job-complete', onComplete);
            if (entered === selected.id) void selected.refresh?.();
          };
          document.addEventListener('axon:job-complete', onComplete);
        } catch (err) {
          dialog.removeEventListener('wa-hide', preventClose);
          error.textContent = err.message;
          cancel.disabled = false;
          update();
        }
      };
    } catch (err) {
      inventory.setAttribute('role', 'alert');
      inventory.textContent = err.message;
    }
  }

  // ---------- ciclo de vida ----------
  function leaveProgram() {
    if (!entered) return;
    try { prog(entered)?.leave?.(); } catch (e) { console.error(e); }
    entered = null;
  }

  async function enterProgram(id, params) {
    const p = prog(id) || progs()[0]; if (!p) return;
    if (entered && entered !== p.id) leaveProgram();
    bot = p.id; write(BOT_KEY, bot);
    const el = mount(p);
    document.querySelectorAll('#tab-agents .ia-program').forEach((x) => { x.hidden = x !== el; });
    const stamp = document.getElementById('ia-bots-updated'); if (stamp) stamp.textContent = '';
    entered = p.id;
    paintPrograms(); paintDivs();
    // Un vistazo liviano a los otros programas para que el selector muestre su estado.
    for (const other of progs()) {
      if (other.id === p.id || !other.peek || Date.now() - (peeked[other.id] || 0) < 60_000) continue;
      peeked[other.id] = Date.now();
      other.peek().then((s) => { if (s) { states[other.id] = s; paintPrograms(); paintBadge(); } }).catch(() => {});
    }
    await p.enter(params || {});
  }

  const original = () => IA.agentsPage || {};
  const page = {
    params: () => (div === 'bots'
      ? { ...botParams(entered || bot), ...(prog(entered || bot)?.params?.() || {}) }
      : (original().params?.() || {})),
    dirty: () => original().dirty?.() || false,
    canLeave: (route) => original().canLeave?.(route),
    capture: () => ({ div, bot, agents: original().capture?.() }),
    restore: async (params = {}, snap) => {
      init();
      div = params.div === 'bots' ? 'bots' : 'providers';
      paintDivs();
      if (div === 'bots') {
        const id = prog(params.bot) ? params.bot : (prog(bot) ? bot : progs()[0]?.id);
        await enterProgram(id, params);
      } else {
        leaveProgram();
        provParams = { ...params };
        await original().restore?.(params, snap?.agents ?? snap);
      }
    },
    leave: () => { leaveProgram(); original().leave?.(); },
  };

  function wire() {
    if (wired) return;
    const pages = (window.AxonPages ||= {});
    if (!pages.agents || pages.agents === page) return;
    IA.agentsPage = pages.agents;
    pages.agents = page;
    wired = true;
  }

  IA.page = page;
  IA.register = (p) => { if (!prog(p.id)) IA.programs.push(p); paintPrograms(); };
  document.addEventListener('axon:section', (e) => { if (e.detail !== 'agents') leaveProgram(); });
  document.addEventListener('axon:session-expired', leaveProgram);
  const boot = () => { wire(); init(); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();
