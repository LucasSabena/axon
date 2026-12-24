/* AXON — IA → Bots → OpenBot (CopilotKit)
 * Estado, configuración (.env: modelo, Intelligence), acciones y logs de la
 * instancia de OpenBot de CopilotKit que corre en Docker en el servidor
 * (~/openbotck-server, container "openbot-ck", http://127.0.0.1:3021).
 * Se monta dentro de IA (feat-ia.js) como un programa más, junto al OpenBot
 * de nightly-labs y a MausBot. Reusa los globales de app.js:
 * $, $$, api, esc, icon, toast, errToast, confirmDialog, refreshIcons, relTime.
 */
(() => {
  'use strict';

  const TABS = [
    { id: 'summary', label: 'Resumen', icon: 'layout-dashboard' },
    { id: 'config', label: 'Configuración', icon: 'settings-2' },
    { id: 'logs', label: 'Registro', icon: 'scroll-text' },
  ];
  const TAB_KEY = 'axon:openbotck-tab';
  const PROVIDERS = [['openai', 'OpenAI'], ['anthropic', 'Anthropic'], ['google', 'Google']];
  let tab = (() => { try { return localStorage.getItem(TAB_KEY) || 'summary'; } catch { return 'summary'; } })();
  if (!TABS.some((t) => t.id === tab)) tab = 'summary';
  let root = null, ctx = null, status = null, config = null, logText = '', timer = null, busy = false, active = false, ticket = 0;

  const API = (path, opts) => api('/api/openbotck' + path, opts);

  // ---------- datos ----------
  async function loadStatus() {
    try { status = await API('/status'); status.error = null; }
    catch (e) { status = status ? { ...status, error: e.message || 'Sin conexión' } : { ok: false, error: e.message || 'Sin conexión' }; }
    const [tone, label] = stateView();
    ctx?.status({ tone, label });
  }
  async function loadConfig() {
    try { config = await API('/config'); }
    catch (e) { config = { ok: false, error: e.message || 'No se pudo leer la configuración' }; }
  }
  async function loadLogs() {
    try { logText = (await API('/logs')).text || ''; }
    catch (e) { logText = 'No se pudo leer el log: ' + (e.message || ''); }
  }
  async function refreshAll(force = false) {
    const mine = ++ticket;
    if (force || (!status && tab !== 'config')) paintSkeleton();
    if (tab === 'config') await Promise.all([loadStatus(), (force || !config) ? loadConfig() : null]);
    else if (tab === 'logs') await Promise.all([loadStatus(), (force || !logText) ? loadLogs() : null]);
    else await loadStatus();
    if (mine !== ticket || !active) return;
    paint();
    ctx?.stamp('Actualizado ' + new Date().toLocaleTimeString('es-AR', { hour12: false }));
  }
  function poll() { clearInterval(timer); timer = setInterval(async () => { if (!active || document.hidden || busy) return; await loadStatus(); if (tab === 'summary') paintStatusOnly(); }, 20000); }

  // ---------- DOM ----------
  function mount(el, context) {
    root = el; ctx = context;
    el.innerHTML = (`
      <div id="ock-tabs" class="bots-tabs" role="tablist" aria-label="Secciones de OpenBot (CopilotKit)"></div>
      <div id="ock-body" class="bots-body"></div>`);
    el.addEventListener('click', onClick);
    el.addEventListener('submit', onSubmit);
  }
  async function enter(params = {}) {
    if (params.tab && TABS.some((t) => t.id === params.tab)) tab = params.tab;
    active = true; poll();
    if (status) paint();
    await refreshAll();
  }
  function leave() { active = false; clearInterval(timer); }
  function paintSkeleton() { const b = $('#ock-body'); if (b && !status?.ok) { paintTabs(); b.innerHTML = AxonUI.skeleton('Leyendo OpenBot (CopilotKit)', 4); } }

  // ---------- estado ----------
  function stateView() {
    const c = status?.container, env = status?.env;
    if (!status?.ok) return ['danger', 'Sin datos', status?.error || 'No se pudo leer el estado'];
    if (!c?.exists && !env?.present) return ['idle', 'Sin instalar', 'Desde Desinstalar podés revisar si quedaron datos en el host.'];
    if (env && env.missing.length) return ['warn', 'Pendiente', 'Falta configurar: ' + env.missing.join(' · ')];
    if (!c?.exists) return ['danger', 'Sin crear', 'El contenedor no existe todavía; Iniciar lo crea'];
    if (c.state !== 'running') return ['idle', 'Detenido', 'Iniciable desde acá'];
    if (c.health && c.health !== 'healthy') return ['warn', 'Arrancando', 'Verificando salud…'];
    if (!status.online) return ['warn', 'Sin responder', 'El proceso corre pero la web no responde todavía'];
    return ['ok', 'Funcionando', 'Interfaz en línea en 127.0.0.1:3021'];
  }

  // ---------- render ----------
  function paintTabs() {
    const el = $('#ock-tabs'); if (!el) return;
    const prev = el.scrollLeft;
    el.innerHTML = TABS.map((t) => `<button type="button" role="tab" class="bots-tab ${t.id === tab ? 'is-on' : ''}" data-tab-go="${t.id}" aria-selected="${t.id === tab}">${icon(t.icon)}<span>${esc(t.label)}</span></button>`).join('');
    el.scrollLeft = prev;
    el.querySelector('.is-on')?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
  }
  function statusCard() {
    const [tone, label, hint] = stateView(), c = status?.container || {}, env = status?.env || {};
    const row = (k, v) => `<div class="bots-kv"><dt>${k}</dt><dd>${v}</dd></div>`;
    const shortImage = (c.image || '').replace(/^.*@sha256:([0-9a-f]{12}).*$/, 'v1.1.0 · sha $1…');
    return `<article class="bots-card bots-status" id="ock-status-card">
      <header><span class="bots-dot is-${tone}"></span><h3>${esc(label)}</h3><small>${esc(hint)}</small></header>
      <dl class="bots-facts">
        ${row('Producto', 'OpenBot™ by CopilotKit 1.1.0')}
        ${row('Imagen', c.image ? esc(shortImage) : '—')}
        ${row('Interfaz', c.exists ? `<a href="${esc(status.url || '')}" target="_blank" rel="noopener">${esc(status.url || '')}</a>` : '—')}
        ${row('HTTP', c.exists ? esc(status.httpCode || '—') : '—')}
        ${row('Encendido', c.startedAt ? esc(relTime(Date.parse(c.startedAt))) : '—')}
        ${row('Reinicios', c.restarts ? `<span class="bots-warn">${c.restarts}</span>` : '0')}
        ${row('Intelligence', env.secrets?.CPK_INTELLIGENCE_API_KEY ? '<span class="badge bots-badge is-ok">Conectada</span>' : '<span class="bots-dim">sin clave</span>')}
        ${row('Modelo', env.missing?.some((m) => m.includes('API_KEY')) ? '<span class="bots-dim">sin key</span>' : '<span class="badge bots-badge is-ok">Configurado</span>')}
      </dl>
      ${env.missing?.length ? `<p class="bots-note is-warn">Para arrancar falta: ${esc(env.missing.join(' · '))}. Se carga en <strong>Configuración</strong>.</p>` : ''}
      ${status.refusal?.length ? `<p class="bots-note is-warn">${esc(status.refusal.join(' · '))}</p>` : ''}
    </article>`;
  }
  function actionsCard() {
    if (!status?.container?.exists && !status?.env?.present) return '';
    const running = status?.container?.state === 'running';
    const b = (act, ic, label, cls = 'btn-secondary') => `<button class="${cls}" data-act="${act}" ${busy ? 'disabled' : ''}>${icon(ic)} ${label}</button>`;
    return `<article class="bots-card"><header><h3>Acciones</h3></header><div class="bots-actions wrap">
      ${b('restart', 'rotate-cw', 'Reiniciar')}
      ${running ? b('stop', 'square', 'Detener') : b('start', 'play', 'Iniciar', 'btn-primary')}</div>
      <p class="bots-hint">La imagen está fijada por digest (v1.1.0): no se actualiza sola. Para probar una versión nueva se cambia el digest en <code>~/openbotck-server/compose.yaml</code>.</p></article>`;
  }
  function accessCard() {
    const enter = status?.enterUrl;
    return `<article class="bots-card"><header><h3>Cómo se entra</h3></header>
      <dl class="bots-facts"><div class="bots-kv"><dt>URL local</dt><dd>http://127.0.0.1:3021</dd></div></dl>
      ${enter ? `<p class="bots-hint" style="margin-top:12px">Primera vez: abrí <strong>este enlace con el token</strong> (deja la cookie de instalador y entra solo):<br><code class="ock-enter" style="word-break:break-all">${esc(enter)}</code></p>
      <div class="bots-actions"><a class="btn-secondary" href="${esc(enter)}" target="_blank" rel="noopener">${icon('external-link')} Abrir con token</a><button class="btn-secondary" data-act="copy-url" data-copy="${esc(enter)}">${icon('copy')} Copiar enlace</button></div>`
      : `<p class="bots-hint" style="margin-top:12px">Falta el token de instalación en el .env.</p>`}
      <p class="bots-hint">Solo escucha en el servidor. Para usarlo desde tu compu: <strong>túnel SSH</strong> (<code>ssh -L 3021:127.0.0.1:3021</code> y abrir el enlace de arriba cambiando el host por <code>127.0.0.1</code>), o abrirlo dentro del <strong>Chrome del servidor</strong> (visor Navegador de AXON).</p></article>`;
  }
  function configCard() {
    if (!config?.ok) return `<article class="bots-card bots-wide"><header><h3>Configuración</h3></header><p class="bots-note is-warn">${esc(config?.error || 'Sin datos')}</p></article>`;
    const env = config.env, v = env.values || {};
    const chip = (k, label) => `<span class="badge bots-badge ${env.secrets?.[k] ? 'is-ok' : 'is-warn'}">${label}: ${env.secrets?.[k] ? 'seteada' : 'falta'}</span>`;
    const fld = (name, label, value, hint, type = 'text') => `<label>${label}<input class="filter-input" name="${name}" type="${type}" value="${esc(value || '')}" placeholder="${esc(hint)}" spellcheck="false" autocomplete="off"></label>`;
    return `<article class="bots-card bots-wide"><header><h3>Configuración del servidor</h3><div class="bots-chips">${chip('CPK_INTELLIGENCE_API_KEY', 'Intelligence')}${chip('OPENAI_API_KEY', 'OpenAI')}${chip('ANTHROPIC_API_KEY', 'Anthropic')}${chip('GOOGLE_API_KEY', 'Google')}</div></header>
      <form class="bots-form" data-form="config">
        <label>Provider de los bots<select class="filter-input" name="BOT_PROVIDER">${PROVIDERS.map(([val, label]) => `<option value="${val}" ${(v.BOT_PROVIDER || 'openai') === val ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
        ${fld('BOT_MODEL', 'Modelo (opcional)', v.BOT_MODEL, 'default del provider')}
        ${fld('OPENAI_BASE_URL', 'Endpoint compatible (opcional)', v.OPENAI_BASE_URL, 'https://…/v1 para otro proveedor')}
        ${fld('OPENAI_API_KEY', 'API key de OpenAI', '', 'vacío = no tocar' + (env.secrets?.OPENAI_API_KEY ? ' (ya hay una guardada)' : ''), 'password')}
        ${fld('ANTHROPIC_API_KEY', 'API key de Anthropic', '', 'vacío = no tocar' + (env.secrets?.ANTHROPIC_API_KEY ? ' (ya hay una guardada)' : ''), 'password')}
        ${fld('GOOGLE_API_KEY', 'API key de Google', '', 'vacío = no tocar' + (env.secrets?.GOOGLE_API_KEY ? ' (ya hay una guardada)' : ''), 'password')}
        ${fld('CPK_INTELLIGENCE_API_KEY', 'Clave Intelligence (cpk-…)', '', 'intelligence.copilotkit.ai → API Keys' + (env.secrets?.CPK_INTELLIGENCE_API_KEY ? ' (ya hay una guardada)' : ''), 'password')}
        <div class="bots-actions"><button class="btn-primary" ${busy ? 'disabled' : ''}>${icon('save')} Guardar</button></div>
      </form>
      <p class="bots-hint">Se escribe en <code>~/openbotck-server/.env</code>. Los campos vacíos no tocan lo guardado; para cambiar una clave, poné el valor nuevo. Después de guardar, <strong>Reiniciar</strong> desde Resumen para que levante.</p>
      ${env.missing?.length ? `<p class="bots-note is-warn">Sin esto el servidor se niega a arrancar: ${esc(env.missing.join(' · '))}</p>` : ''}
    </article>`;
  }
  function logsCard() {
    return `<article class="bots-card bots-wide"><header><h3>Registros</h3><div class="bots-actions"><button class="btn-secondary" data-act="logs">${icon('refresh-cw')} Recargar</button></div></header>
      ${logText ? `<pre class="bots-log" tabindex="0">${esc(logText)}</pre>` : '<p class="bots-dim">Sin registros todavía.</p>'}</article>`;
  }
  function paint() {
    const b = $('#ock-body'); if (!b) return;
    paintTabs();
    const keep = { logs: $('.bots-log')?.scrollTop, y: $('main.content')?.scrollTop };
    if (tab === 'config') b.innerHTML = `<div class="bots-grid">${configCard()}</div>`;
    else if (tab === 'logs') b.innerHTML = `<div class="bots-grid">${logsCard()}</div>`;
    else b.innerHTML = `<div class="bots-grid">${statusCard()}<div class="bots-col">${accessCard()}${actionsCard()}</div></div>`;
    refreshIcons();
    const l = $('.bots-log'); if (l) l.scrollTop = keep.logs ?? l.scrollHeight;
  }
  function paintStatusOnly() { const old = $('#ock-status-card'); if (!old) return paint(); const tpl = document.createElement('div'); tpl.innerHTML = statusCard(); old.replaceWith(tpl.firstElementChild); refreshIcons(); }

  // ---------- eventos ----------
  async function guarded(fn) { if (busy) return; busy = true; paint(); try { await fn(); } catch (e) { errToast(e); } finally { busy = false; paint(); } }
  async function onSubmit(ev) {
    const form = ev.target.closest('[data-form]'); if (!form) return; ev.preventDefault();
    if (form.dataset.form !== 'config') return;
    const data = Object.fromEntries(new FormData(form));
    return guarded(async () => {
      const changes = {};
      for (const [k, v] of Object.entries(data)) if (String(v).trim()) changes[k] = String(v).trim();
      if (!Object.keys(changes).length) { toast('Nada que guardar: los campos vacíos no cambian nada', 'ok'); return; }
      const r = await API('/config', { method: 'POST', body: changes });
      toast(r.ok ? 'Guardado' : (r.error || 'No se pudo guardar'), r.ok ? 'ok' : 'error');
      await loadConfig(); await loadStatus(); paint();
    });
  }
  async function onClick(ev) {
    const go = ev.target.closest('[data-tab-go]');
    if (go) { tab = go.dataset.tabGo; try { localStorage.setItem(TAB_KEY, tab); } catch { /* sin storage */ } ctx?.changed(); return refreshAll(); }
    const el = ev.target.closest('[data-act]'); if (!el) return;
    const act = el.dataset.act;
    if (act === 'logs') { await loadLogs(); return paint(); }
    const cp = el.dataset.copy || status?.url || 'http://127.0.0.1:3021';
    if (act === 'copy-url') { try { await navigator.clipboard.writeText(cp); toast('Enlace copiado', 'ok'); } catch { toast('No se pudo copiar', 'error'); } return; }
    if (act === 'start') return guarded(async () => { const r = await API('/action', { method: 'POST', body: { action: 'start' } }); toast(r.message || 'Iniciado', r.ok ? 'ok' : 'error'); await loadStatus(); paint(); });
    if (act === 'stop' || act === 'restart') {
      const texts = { stop: ['Detener OpenBot (CopilotKit)', 'Queda detenido hasta que lo inicies de nuevo.', 'Detener'], restart: ['Reiniciar OpenBot (CopilotKit)', 'Se corta unos segundos lo que esté haciendo.', 'Reiniciar'] }[act];
      if (!(await confirmDialog(texts[0], texts[1], texts[2]))) return;
      return guarded(async () => { const r = await API('/action', { method: 'POST', body: { action: act } }); toast(r.message || 'Listo', r.ok ? 'ok' : 'error'); await loadStatus(); paint(); });
    }
  }

  document.addEventListener('axon:session-expired', leave);
  async function peek() { await loadStatus(); const [tone, label] = stateView(); return { tone, label }; }
  (window.AxonIA ||= { programs: [] }).programs.push({
    id: 'openbotck', name: 'OpenBot (CopilotKit)', logo: '/icons/openbotck.svg', order: 3,
    mount, enter, leave, peek,
    params: () => ({ tab }),
    refresh: () => refreshAll(true),
  });
})();
