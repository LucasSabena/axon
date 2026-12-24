/* Biblioteca de agentes: el registro público ACP (el mismo de T3 Code y Zed).
   Descubrir e instalar es automático; cuentas, cuotas y consumo dependen de
   la integración propia de AXON para cada proveedor. */
(() => {
  'use strict';
  let data = null, loading = null;
  const norm = s => String(s || '').toLocaleLowerCase('es').normalize('NFD').replace(/\p{Diacritic}/gu, '');

  function load(fresh = false) {
    if (data && !fresh) return Promise.resolve(data);
    loading ??= api('/api/agent-catalog' + (fresh ? '?fresh=1' : ''), { fresh: true })
      .then(r => { data = r; return r; })
      .finally(() => { loading = null; });
    return loading;
  }

  function state(entry) {
    const agents = window.__pmAgents || [];
    const known = entry.axonId ? agents.find(a => a.id === entry.axonId) : null;
    const registered = !known && agents.find(a => a.custom && norm(a.name) === norm(entry.name));
    return { known, registered, installed: !!(known?.installed || registered?.installed) };
  }

  function card(entry) {
    const { known, registered, installed } = state(entry);
    const iconHtml = known?.brandIcon ? `<img src="${esc(known.brandIcon)}" alt="" loading="lazy">`
      : entry.icon ? `<img src="${esc(entry.icon)}" alt="" loading="lazy" class="agcat-mono">` : icon('bot');
    const badges = [
      known ? `<span class="badge badge-ok" title="AXON muestra sus cuentas, uso y config">Integrado en AXON</span>` : '',
      installed ? `<span class="badge badge-node">Instalado</span>` : '',
      registered ? `<span class="badge badge-other">Registrado a mano</span>` : '',
    ].join('');
    const how = entry.npxPackage ? `pnpm · ${entry.npxPackage.replace(/(.)@[^@/]*$/, '$1')}`
      : entry.uvxPackage ? `uv · ${entry.uvxPackage.replace(/(==|@).*$/, '')}` : entry.distributions.includes('binary') ? 'binario del proveedor' : '';
    let actions = '';
    if (known && installed) actions = `<button class="btn-action" data-cat-open="${esc(known.id)}">${icon('arrow-right')} Abrir</button>`;
    else if (known?.programId) actions = `<button class="btn-primary" data-cat-program="${esc(known.programId)}" data-cat-name="${esc(entry.name)}">${icon('download')} Instalar</button>`;
    else if (!installed && (entry.npxPackage || entry.uvxPackage)) actions = `<button class="btn-primary" data-cat-install="${esc(entry.id)}">${icon('download')} Instalar</button>`;
    if (!known && !registered) actions += `<button class="btn-secondary" data-cat-register="${esc(entry.id)}" title="Agregarlo a la lista de agentes de AXON">${icon('plus')} Registrar</button>`;
    const site = entry.website || entry.repository;
    if (site) actions += `<a class="btn-secondary" href="${esc(site)}" target="_blank" rel="noopener noreferrer">${icon('external-link')} Sitio</a>`;
    return `<article class="agcat-card" data-name="${esc(norm(entry.name + ' ' + entry.description + ' ' + entry.authors.join(' ')))}">
      <div class="agcat-head"><span class="agcat-icon">${iconHtml}</span><div><h4>${esc(entry.name)}</h4><span class="listener-note">${esc(entry.authors.join(', ') || entry.id)}${entry.version ? ' · v' + esc(entry.version) : ''}</span></div></div>
      <p class="agcat-desc">${esc(entry.description || 'Sin descripción')}</p>
      <div class="agcat-badges">${badges}${how ? `<span class="agcat-how">${esc(how)}</span>` : ''}</div>
      <div class="agcat-actions">${actions}</div>
    </article>`;
  }

  async function open() {
    const previous = document.activeElement;
    const d = document.createElement('dialog');
    d.className = 'agcat-dialog';
    d.setAttribute('aria-label', 'Biblioteca de agentes');
    d.innerHTML = `<div class="agcat-body">
      <div class="agcat-top"><div><h3>${icon('library')} Biblioteca de agentes</h3>
        <p class="listener-note">Registro público ACP (agentclientprotocol.com), el mismo que usa T3 Code. Instalar y registrar es automático. Los marcados <strong>Integrado en AXON</strong> además muestran cuentas, cupo y consumo; para un proveedor nuevo eso necesita una integración propia.</p></div>
        <button type="button" class="icon-btn" data-close aria-label="Cerrar">${icon('x')}</button></div>
      <div class="agcat-tools"><input type="search" class="filter-input" placeholder="Buscar agente…" data-cat-q>
        <label class="agcat-filter"><input type="checkbox" data-cat-known> Sólo integrados</label>
        <button class="btn-secondary" data-cat-refresh title="Volver a leer el registro">${icon('refresh-cw')}</button></div>
      <div class="agcat-grid" aria-live="polite">${AxonUI.skeleton('Leyendo el registro de agentes', 6)}</div>
      <p class="listener-note agcat-foot"></p></div>`;
    const grid = d.querySelector('.agcat-grid'), q = d.querySelector('[data-cat-q]'), onlyKnown = d.querySelector('[data-cat-known]');
    const filter = () => {
      const t = norm(q.value).split(/\s+/).filter(Boolean);
      grid.querySelectorAll('.agcat-card').forEach(c => { c.hidden = !t.every(w => c.dataset.name.includes(w)) || (onlyKnown.checked && !c.querySelector('.badge-ok')); });
    };
    const render = r => {
      grid.innerHTML = r.agents.map(card).join('') || '<p class="listener-note">El registro está vacío.</p>';
      d.querySelector('.agcat-foot').textContent = `${r.agents.length} agentes · leído ${new Date(r.fetchedAt).toLocaleString('es-AR', { hour12: false })}${r.stale ? ' · sin conexión, lectura anterior' : ''}`;
      filter(); refreshIcons();
    };
    const refresh = async (fresh) => {
      try { render(await load(fresh)); }
      catch (err) { grid.innerHTML = `<p class="ag-usage-notice" role="alert">${esc(err.message)}</p>`; }
    };
    q.addEventListener('input', filter); onlyKnown.addEventListener('change', filter);
    d.querySelector('[data-cat-refresh]').addEventListener('click', () => refresh(true));
    d.querySelector('[data-close]').onclick = () => d.close();
    d.addEventListener('close', () => { d.remove(); previous?.focus?.(); });
    d.addEventListener('click', async (e) => {
      if (e.target === d) { d.close(); return; }
      const b = e.target.closest('button'); if (!b) return;
      try {
        if (b.dataset.catOpen) { d.close(); window.pmGotoAgent?.(b.dataset.catOpen); }
        else if (b.dataset.catProgram) {
          const { job } = await api(`/api/programs/${b.dataset.catProgram}/install`, { method: 'POST', busy: b });
          openJobModal(job); toast(`Instalando ${b.dataset.catName}. Al terminar, recargá Agentes.`, 'ok');
        } else if (b.dataset.catInstall) {
          const { job } = await api(`/api/agent-catalog/${b.dataset.catInstall}/install`, { method: 'POST', busy: b });
          openJobModal(job); toast('Instalando. Después tocá Registrar para verlo en la lista.', 'ok');
        } else if (b.dataset.catRegister) {
          const entry = data?.agents.find(a => a.id === b.dataset.catRegister); if (!entry) return;
          const name = entry.name.replace(/[^\w áéíóúñü.-]/gi, '').slice(0, 60) || entry.id;
          await api('/api/agents-discovered/add', { method: 'POST', body: { name, dir: '', bin: '' }, busy: b });
          toast(`${entry.name} registrado. Podés ajustar su carpeta de config desde la ficha.`, 'ok');
          document.querySelector('#agents-refresh')?.click();
          b.remove();
        }
      } catch (err) { errToast(err); }
    });
    document.body.append(d); d.showModal(); refreshIcons(); q.focus();
    refresh(false);
  }

  window.AxonAgentCatalog = { open, load };
})();
