/* AXON — IA → Bots → MausBot
 * Harness de MausBot (openmausbot.service) en el host: estado, bots, proveedores
 * (motores), navegador de los bots, acceso (emparejamiento, dispositivos y emails),
 * diagnóstico (sentinel) y registro. Mismo criterio que OpenBot: solo comandos
 * fijos del host; nada del navegador entra al shell sin validarse. */
(() => {
  'use strict';
  const LOGO = '/icons/mausbot.svg';
  const TAB_KEY = 'axon:mausbot-tab';
  const TABS = [
    ['summary', 'Resumen', 'layout-dashboard'], ['bots', 'Bots', 'bot'], ['providers', 'Proveedores', 'plug'],
    ['browser', 'Navegador', 'globe'], ['access', 'Acceso', 'smartphone'], ['doctor', 'Diagnóstico', 'stethoscope'], ['logs', 'Registro', 'scroll-text'],
  ];
  // Motores de MausBot → herramienta equivalente en IA → Proveedores.
  const AXON_ID = { codex: 'codex', chatgpt: 'codex', claude: 'claude', claudeApi: 'claude', opencodeGo: 'opencode', devin: 'devin', gemini: 'gemini', cursor: 'cursor', githubCopilot: 'copilot', kimi: 'kimi', qwen: 'qwen', cline: 'cline', droid: 'droid', kiro: 'kiro' };
  const ENGINE_NAME = { codex: 'Codex', chatgpt: 'ChatGPT', claude: 'Claude Code', claudeApi: 'Claude (API)', opencodeGo: 'OpenCode Go', devin: 'Devin', commandCode: 'Command Code', githubCopilot: 'GitHub Copilot', cursor: 'Cursor', grok: 'Grok', xaiApi: 'xAI (API)', kimi: 'Kimi', droid: 'Droid', kiro: 'Kiro', antigravity: 'Antigravity', openaiCompat: 'Compatible con OpenAI', openai: 'OpenAI (API)', openrouter: 'OpenRouter', mistral: 'Mistral', mistralVibe: 'Mistral Vibe', cerebras: 'Cerebras', groq: 'Groq', deepseek: 'DeepSeek', museCode: 'Muse Code', qwen: 'Qwen', hermes: 'Hermes', cline: 'Cline', meta: 'Meta', greenference: 'Greenference', modelgo: 'ModelGo', pi: 'Pi', omp: 'OMP' };
  const TTL = [['', '2 min'], ['1h', '1 hora'], ['24h', '24 horas']];

  let root = null, ctx = null, active = false, busy = false, timer = null, ticket = 0;
  let tab = (() => { try { return localStorage.getItem(TAB_KEY) || 'summary'; } catch { return 'summary'; } })();
  if (!TABS.some(([id]) => id === tab)) tab = 'summary';
  const data = { status: null, statusError: null, bots: null, engines: null, browser: null, access: null, devices: null, sentinel: null, logText: null };
  const errors = {};
  const files = {}; // bot → { soul, memory } | 'loading'
  let openBot = null, axonIds = null;
  // Navegador: sesiones del bot elegido y cuentas de OpenBot para copiar.
  let siteBot = null, sites = null, sources = null, picked = new Set(), copyResult = null;
  let pair = null, qrLeft = 0, qrTimer = null, pairMode = 'phone', pairTtl = '';

  const $ = (s, r) => (r || document).querySelector(s);
  const when = (ms) => (ms ? new Date(ms).toLocaleString('es-AR', { hour12: false, dateStyle: 'short', timeStyle: 'short' }) : '—');
  const engineName = (id) => ENGINE_NAME[id] || id || '—';
  const card = (title, body, { wide = false, extra = '', sub = '' } = {}) => `<article class="bots-card ${wide ? 'bots-wide' : ''}"><header><h3>${title}</h3>${sub ? `<small>${sub}</small>` : ''}${extra}</header>${body}</article>`;
  const retry = (key, msg) => `<p class="bots-note is-warn">${esc(msg || 'Sin datos')}</p><div class="bots-actions"><button class="btn-secondary" data-maus="reload" data-key="${key}">Reintentar</button></div>`;
  const kv = (k, v) => `<div class="bots-kv"><dt>${k}</dt><dd>${v}</dd></div>`;
  const dim = (t) => `<span class="bots-dim">${t}</span>`;

  // ---------- datos ----------
  async function get(key, path, opts) {
    try { const r = await api(path, opts); errors[key] = null; return r; }
    catch (e) { errors[key] = e.message || 'No se pudo leer'; return null; }
  }
  async function loadStatus() {
    const r = await get('status', '/api/mausbot/status', { timeoutMs: 40000 });
    if (r) { data.status = r; data.statusError = null; } else data.statusError = errors.status;
    ctx?.status(stateView());
  }
  async function loadBots() { const r = await get('bots', '/api/mausbot/bots'); if (r) { data.bots = r.bots; data.engines = r.engines; } }
  async function loadProviders() {
    const [r] = await Promise.all([get('providers', '/api/mausbot/providers'), loadAxonIds()]);
    if (r) { data.engines = r.engines; data.bots = data.bots || r.bots; }
  }
  async function loadAxonIds() {
    if (axonIds) return;
    const list = window.__pmAgents || (await api('/api/agents', { cacheMs: 120000 }).then((r) => r.agents).catch(() => null));
    if (list) axonIds = new Set(list.filter((a) => a.installed).map((a) => a.id));
  }
  async function loadBrowser() { const r = await get('browser', '/api/mausbot/browser'); if (r) data.browser = r; }
  async function loadSites() {
    if (!siteBot) return;
    const r = await get('sites', `/api/mausbot-sessions/bot/${encodeURIComponent(siteBot)}`, { timeoutMs: 60000 });
    sites = r ? r : null;
  }
  async function loadSources() {
    const r = await get('sources', '/api/mausbot-sessions/sources', { timeoutMs: 60000 });
    if (r) { sources = r.accounts; if (!picked.size) sources.filter((a) => !a.blocked && a.state !== 'expired').forEach((a) => picked.add(a.id)); }
  }
  async function loadBrowserTab() {
    await Promise.all([loadBrowser(), data.bots ? null : loadBots()]);
    if (!siteBot || !data.bots?.some((b) => b.id === siteBot)) siteBot = (data.bots || []).find((b) => !b.hidden)?.id || data.bots?.[0]?.id || null;
    await Promise.all([loadSites(), loadSources()]);
  }
  async function loadAccess() {
    const [a, d] = await Promise.all([get('access', '/api/mausbot/access'), get('devices', '/api/mausbot/devices')]);
    if (a) data.access = a.entries; if (d) data.devices = d.devices;
  }
  async function loadSentinel() { const r = await get('sentinel', '/api/mausbot/sentinel'); if (r) data.sentinel = r; }
  async function loadLogs() { const r = await get('logs', '/api/mausbot/logs'); if (r) data.logText = r.text || ''; }
  const LOADERS = {
    summary: () => Promise.all([loadBots(), loadBrowser(), loadSentinel()]),
    bots: loadBots, providers: loadProviders, browser: loadBrowserTab, access: loadAccess, doctor: loadSentinel, logs: loadLogs,
  };
  const loadedTabs = new Set();

  async function refresh(force = false) {
    const mine = ++ticket, t = tab;
    if (!data.status || force || !loadedTabs.has(t)) paint();
    await Promise.all([loadStatus(), (force || !loadedTabs.has(t)) ? LOADERS[t]() : null]);
    loadedTabs.add(t);
    if (mine !== ticket || !active) return;
    paint();
    ctx?.stamp('Actualizado ' + new Date().toLocaleTimeString('es-AR', { hour12: false }));
  }
  async function guarded(fn) { if (busy) return; busy = true; paint(); try { await fn(); } catch (e) { errToast(e); } finally { busy = false; paint(); } }

  function stateView() {
    const s = data.status;
    if (!s) return { tone: 'danger', label: 'Sin datos', hint: data.statusError || 'No se pudo leer el estado' };
    if (s.installed === false) return { tone: 'idle', label: 'Sin instalar', hint: 'Desde Desinstalar podés revisar si quedaron datos en el host.' };
    if (!s.running) return { tone: 'idle', label: 'Detenido', hint: 'El servicio openmausbot no está corriendo' };
    if (s.address && !s.addressOk) return { tone: 'warn', label: 'Sin respuesta pública', hint: 'Corre, pero la dirección pública no responde como este servidor' };
    return { tone: 'ok', label: 'Funcionando', hint: s.address ? 'Servidor en línea y accesible' : 'Servidor en línea' };
  }

  // ---------- render ----------
  function paintTabs() {
    const el = $('#maus-tabs'); if (!el) return;
    const issues = data.sentinel?.issues?.length || 0;
    el.innerHTML = TABS.map(([id, label, ic]) => {
      const n = id === 'doctor' && issues ? issues : '';
      return `<button type="button" role="tab" class="bots-tab ${id === tab ? 'is-on' : ''}" data-maus-tab="${id}" aria-selected="${id === tab}">${icon(ic)}<span>${label}</span>${n ? `<em class="bots-tab-badge">${n}</em>` : ''}</button>`;
    }).join('');
    el.querySelector('.is-on')?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
  }
  function paint() {
    const body = $('#maus-body'); if (!body || !root) return;
    paintTabs();
    const keepLog = $('#maus-body .bots-log')?.scrollTop;
    if (!data.status && !loadedTabs.has(tab) && !errors.status) body.innerHTML = AxonUI.skeleton('Leyendo MausBot', 4);
    else body.innerHTML = `<div class="bots-grid">${({ summary, bots: botsView, providers: providersView, browser: browserView, access: accessView, doctor: doctorView, logs: logsView })[tab]()}</div>`;
    refreshIcons();
    const log = $('#maus-body .bots-log'); if (log) log.scrollTop = keepLog ?? log.scrollHeight;
  }

  function statusCard() {
    const s = data.status || {}, v = stateView();
    const address = s.address
      ? `<a class="ia-addr" href="${esc(s.address)}" target="_blank" rel="noopener" title="${esc(s.address)}"><code>${esc(s.address.replace(/^https?:\/\//, ''))}</code></a>${s.addressOk ? ' <span class="bots-ok" title="Responde como este servidor">✓</span>' : ''}${/^http:\/\//.test(s.address) ? dim(' · red local, sin cifrar') : ''}`
      : dim('—');
    return `<article class="bots-card bots-status"><header><span class="bots-dot is-${v.tone}"></span><h3>${esc(v.label)}</h3><small>${esc(v.hint)}</small></header>
      <dl class="bots-facts">
        ${kv('Versión', esc(s.version ? 'MausBot ' + s.version : '—'))}
        ${kv('Servidor', esc(s.hostname || '—'))}
        ${kv('Dirección local', `<code>${esc(s.local || '—')}</code>`)}
        ${kv('Dirección pública', address)}
        ${kv('Cuenta', s.account ? esc(s.account) : dim('sin cuenta'))}
        ${kv('Dispositivos', s.devices == null ? '—' : esc(String(s.devices)))}
      </dl>
      ${data.statusError && data.status ? `<p class="bots-note is-warn">${esc(data.statusError)}</p>` : ''}</article>`;
  }
  function actionsCard() {
    if (data.status?.installed === false) return '';
    const d = busy ? 'disabled' : '';
    return card('Acciones', `<div class="bots-actions wrap">
        <button class="btn-primary" data-maus="goto" data-tab="access" ${d}>${icon('qr-code')} Conectar un dispositivo</button>
        ${data.status?.running
          ? `<button class="btn-secondary" data-maus="restart" ${d}>${icon('rotate-ccw')} Reiniciar</button><button class="btn-secondary" data-maus="stop" ${d}>${icon('square')} Detener</button>`
          : `<button class="btn-primary" data-maus="start" ${d}>${icon('play')} Iniciar</button>`}
        <button class="btn-secondary" data-maus="goto" data-tab="logs" ${d}>${icon('scroll-text')} Ver registro</button></div>
      <p class="bots-hint" style="margin-top:12px">El estado de este servicio se conserva al reiniciar el servidor.</p>`);
  }
  function summary() {
    if (!data.status && errors.status) return card('MausBot', retry('status', errors.status), { wide: true });
    const bots = data.bots, engines = data.engines || [], issues = data.sentinel?.issues;
    const ready = engines.filter((e) => e.state === 'available');
    const tile = (k, v, sub, goto) => `<button type="button" class="bots-tile ia-tile" data-maus="goto" data-tab="${goto}"><span>${k}</span><strong>${v}</strong>${sub ? `<small>${sub}</small>` : ''}</button>`;
    const tiles = `<div class="bots-tiles ia-tiles">
      ${tile('Bots', bots ? bots.filter((b) => !b.hidden).length : '—', bots ? esc(bots.map((b) => b.name).slice(0, 3).join(', ')) : '', 'bots')}
      ${tile('Proveedores listos', data.engines ? ready.length : '—', data.engines ? `${ready.filter((e) => e.authenticated).length} con sesión` : '', 'providers')}
      ${tile('Navegador', data.browser ? (data.browser.available ? 'Listo' : 'Sin instalar') : '—', '', 'browser')}
      ${tile('Problemas', issues ? issues.length : '—', data.sentinel?.lastScanAt ? 'revisado ' + esc(relTime(data.sentinel.lastScanAt)) : '', 'doctor')}</div>`;
    return `<div class="bots-wide">${tiles}</div>${statusCard()}<div class="bots-col">${actionsCard()}</div>`;
  }

  function botsView() {
    if (!data.bots) return card('Bots', errors.bots ? retry('bots', errors.bots) : AxonUI.skeleton('Cargando', 2), { wide: true });
    if (!data.bots.length) return card('Bots', `<p class="bots-dim">MausBot todavía no tiene bots. Se crean desde la app de MausBot.</p>`, { wide: true });
    const engines = new Map((data.engines || []).map((e) => [e.id, e]));
    const rows = data.bots.map((b) => {
      const e = engines.get(b.engine);
      const f = files[b.id], open = openBot === b.id;
      const badges = [b.chiefOfStaff && '<span class="badge bots-badge is-ok">Jefe de equipo</span>', b.hidden && '<span class="badge bots-badge">Oculto</span>', !b.notifications && '<span class="badge bots-badge">Sin avisos</span>'].filter(Boolean).join(' ');
      const engineCell = b.engine ? `${esc(engineName(b.engine))}${e && e.state !== 'available' ? ' <span class="badge bots-badge is-danger">no disponible</span>' : ''}<small class="bots-sub">${esc(b.model || '')}</small>` : dim('sin modelo');
      const detail = open ? `<tr class="ia-detail"><td colspan="4">${f === 'loading' || !f ? AxonUI.skeleton('Leyendo', 2) : `
          <div class="ia-files"><section><h4>Alma (SOUL.md)</h4>${f.soul?.trim() ? `<pre class="bots-log">${esc(f.soul)}</pre>` : dim('Sin personalidad definida.')}</section>
          <section><h4>Memoria (MEMORY.md)</h4>${f.memory?.trim() ? `<pre class="bots-log">${esc(f.memory)}</pre>` : dim('Sin memoria guardada.')}</section></div>`}</td></tr>` : '';
      return `<tr><td><strong>${esc(b.name)}</strong> ${badges}${b.title || b.description ? `<small class="bots-sub">${esc(b.title || b.description)}</small>` : ''}</td>
        <td>${engineCell}</td><td class="num">${b.tasks}</td>
        <td class="num"><button class="btn-secondary" data-maus="files" data-id="${esc(b.id)}" aria-expanded="${open}">${icon(open ? 'chevron-up' : 'chevron-down')} ${open ? 'Ocultar' : 'Alma y memoria'}</button></td></tr>${detail}`;
    }).join('');
    return card('Bots', `<div class="bots-tablewrap"><table class="bots-table"><thead><tr><th>Bot</th><th>Proveedor y modelo</th><th class="num">Tareas</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>
      <p class="bots-hint" style="margin-top:12px">Los bots, su modelo y su personalidad se crean y editan desde la app de MausBot. Acá ves cómo quedaron.</p>`, { wide: true, sub: `${data.bots.length}` });
  }

  function providersView() {
    if (!data.engines) return card('Proveedores', errors.providers ? retry('providers', errors.providers) : AxonUI.skeleton('Cargando', 3), { wide: true });
    const users = (id) => (data.bots || []).filter((b) => b.engine === id).map((b) => b.name);
    const ready = data.engines.filter((e) => e.state === 'available'), rest = data.engines.filter((e) => e.state !== 'available');
    const link = (id) => { const ax = AXON_ID[id]; return ax && (!axonIds || axonIds.has(ax)) ? `<a class="btn-secondary ia-link" href="${esc(window.AxonNavigation?.url('agents', { id: ax, tab: 'provider' }) || '/agentes')}">${icon('arrow-up-right')} Ver en Proveedores</a>` : ''; };
    const rows = ready.map((e) => {
      const used = users(e.id);
      return `<tr><td><strong>${esc(engineName(e.id))}</strong><small class="bots-sub">${esc(e.version || e.cli || '')}</small></td>
        <td>${e.authenticated === true ? `<span class="badge bots-badge is-ok">Con sesión</span>${e.account ? `<small class="bots-sub">${esc(e.account)}</small>` : ''}` : e.authenticated === false ? '<span class="badge bots-badge is-warn">Sin sesión</span>' : dim('—')}</td>
        <td>${used.length ? esc(used.join(', ')) : dim('ninguno')}</td><td class="num">${link(e.id)}</td></tr>`;
    }).join('');
    return `${card('Listos para usar', ready.length ? `<div class="bots-tablewrap"><table class="bots-table"><thead><tr><th>Proveedor</th><th>Sesión</th><th>Lo usan</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : dim('Ningún proveedor disponible.'), { wide: true, sub: `${ready.length} de ${data.engines.length}` })}
      ${card('Cómo se conectan', `<p class="bots-hint">MausBot usa las herramientas de IA instaladas en este servidor (Codex, Claude Code, OpenCode…) con sus propias sesiones. Se instalan, actualizan y configuran en <a href="/agentes">IA → Proveedores</a>; MausBot las detecta solo.</p>`)}
      ${rest.length ? card('No disponibles', `<details class="ia-more"><summary>Ver ${rest.length} motores sin instalar o sin configurar</summary><ul class="bots-list">${rest.map((e) => `<li><span><strong>${esc(engineName(e.id))}</strong>${e.reason ? `<small class="bots-sub">${esc(e.reason)}</small>` : ''}</span></li>`).join('')}</ul></details>`) : ''}`;
  }

  function browserView() {
    const b = data.browser;
    if (!b) return card('Navegador de los bots', errors.browser ? retry('browser', errors.browser) : AxonUI.skeleton('Cargando', 2), { wide: true });
    const d = busy ? 'disabled' : '';
    const engine = b.text.match(/browser:\s*([^\n;]+)/)?.[1]?.replace(/\s*\(.*$/, '') || '';
    const status = `<article class="bots-card bots-status"><header><span class="bots-dot is-${b.available ? 'ok' : 'warn'}"></span><h3>${b.available ? 'Listo' : 'Sin instalar'}</h3><small>${b.available ? `Los bots navegan con ${esc(engine || 'Chrome')}, cada uno con su propio perfil` : 'Los bots no pueden abrir páginas hasta instalarlo'}</small></header>
        <div class="bots-actions wrap">${b.available ? '' : `<button class="btn-primary" data-maus="browser-install" ${d}>${icon('download')} Instalar navegador</button>`}
          <button class="btn-secondary" data-maus="reload" data-key="browser" ${d}>${icon('refresh-cw')} Volver a revisar</button></div>
        <details class="ia-more" style="margin-top:12px"><summary>Detalle técnico</summary><pre class="bots-log">${esc(b.text || '')}</pre></details></article>`;
    const bots = (data.bots || []).filter((x) => !x.hidden);
    const pickBot = bots.length > 1 ? `<div class="bots-seg" role="group" aria-label="Bot">${bots.map((x) => `<button type="button" class="${x.id === siteBot ? 'is-on' : ''}" data-maus="site-bot" data-id="${esc(x.id)}">${esc(x.name)}</button>`).join('')}</div>` : '';
    const botName = bots.find((x) => x.id === siteBot)?.name || 'el bot';
    const siteList = !siteBot ? dim('MausBot no tiene bots todavía.') : !sites ? (errors.sites ? retry('browser', errors.sites) : AxonUI.skeleton('Leyendo', 2))
      : sites.sites?.length ? `<ul class="bots-list">${sites.sites.map((x) => `<li><span><strong>${esc(x.site)}</strong><small class="bots-sub">${x.cookies} ${x.cookies === 1 ? 'cookie' : 'cookies'}${x.storage ? ` · ${x.storage} datos guardados` : ''}</small></span><button class="btn-secondary" data-maus="site-out" data-site="${esc(x.site)}" ${d}>Cerrar sesión</button></li>`).join('')}</ul>`
      : dim(`${esc(botName)} todavía no inició sesión en ningún sitio.`);
    const sitesCard = card(`Sesiones de ${esc(botName)}`, `${siteList}${sites?.running ? '<p class="bots-note">El navegador del bot está abierto ahora mismo.</p>' : ''}
      <p class="bots-hint" style="margin-top:12px">Son los sitios en los que el bot ya entró. Se guardan cifrados en el servidor y se cargan cada vez que abre su navegador.</p>`, { sub: sites?.sites ? String(sites.sites.length) : '', extra: pickBot });
    const ok = (sources || []).filter((a) => !a.blocked);
    const copyBody = !sources ? (errors.sources ? retry('browser', errors.sources) : AxonUI.skeleton('Leyendo OpenBot', 2)) : `
      ${ok.length ? `<ul class="bots-list ia-picks">${ok.map((a) => `<li><label class="bots-check"><input type="checkbox" data-maus-pick="${esc(a.id)}" ${picked.has(a.id) ? 'checked' : ''} ${a.state === 'expired' ? 'disabled' : ''}>
          <span><strong>${esc(a.name)}</strong>${a.risky ? ' <span class="badge bots-badge is-warn">puede pedir verificar</span>' : ''}${a.state === 'expired' ? ' <span class="badge bots-badge">vencida</span>' : ''}<small class="bots-sub">${esc(a.domains.slice(0, 3).join(', '))}${a.domains.length > 3 ? '…' : ''}</small></span></label></li>`).join('')}</ul>` : dim('OpenBot no tiene cuentas que se puedan copiar.')}
      ${sources.some((a) => a.blocked) ? `<p class="bots-hint" style="margin-top:10px">${icon('shield-alert')} Las cuentas de Google no se copian: Google detecta la misma sesión en dos navegadores y la corta en los dos. Para Google, iniciá sesión desde el navegador del bot.</p>` : ''}
      ${copyResult ? `<p class="bots-note">${esc(copyResult)}</p>` : ''}
      <div class="bots-actions" style="margin-top:12px"><button class="btn-primary" data-maus="copy" ${d || !picked.size || !siteBot ? 'disabled' : ''}>${icon('copy')} Copiar a ${esc(botName)}</button></div>`;
    const copyCard = card('Copiar sesiones de OpenBot', `<p class="bots-hint">Pasa las sesiones del navegador de OpenBot al de este bot, para no volver a iniciar sesión. OpenBot las conserva.</p>${copyBody}`);
    return `${status}${sitesCard}${copyCard}`;
  }

  function qrSvg(rows) {
    if (!rows || !rows.length) return '';
    const M = 4, w = rows[0].length, h = rows.length; let d = '';
    rows.forEach((row, y) => { for (let x = 0; x < w; x++) if (row[x] === '1') d += `M${x + M} ${y + M}h1v1h-1z`; });
    return `<svg class="bots-qr" viewBox="0 0 ${w + 2 * M} ${h + 2 * M}" role="img" aria-label="Código QR para conectar un dispositivo a MausBot" shape-rendering="crispEdges"><rect width="${w + 2 * M}" height="${h + 2 * M}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
  }
  const left = (s) => (s >= 3600 ? `${Math.round(s / 3600)} h` : s >= 120 ? `${Math.round(s / 60)} min` : `${s} s`);
  function accessView() {
    const d = busy ? 'disabled' : '';
    const seg = (name, value, opts) => `<div class="bots-seg" role="group">${opts.map(([v, l]) => `<button type="button" class="${v === value ? 'is-on' : ''}" data-maus="opt" data-name="${name}" data-value="${v}" aria-pressed="${v === value}">${l}</button>`).join('')}</div>`;
    const pairCard = card('Conectar un dispositivo', `
      <div class="ia-opts"><span>Tipo</span>${seg('mode', pairMode, [['phone', 'Celular'], ['full', 'Acceso completo']])}</div>
      <div class="ia-opts"><span>Vence en</span>${seg('ttl', pairTtl, TTL)}</div>
      <p class="bots-hint">${pairMode === 'phone' ? 'Celular: chat y aprobaciones, sin configuración. Escaneá el QR con la app de MausBot.' : 'Acceso completo: para la app de escritorio (＋ → Conectar a un servidor), con configuración.'} Cada código sirve para una sola conexión.</p>
      ${pair ? `<div class="bots-qrbox">${qrSvg(pair.qr)}
        <p class="bots-hint">${pair.code ? `Código <strong>${esc(pair.code)}</strong> · ` : ''}vence en <strong id="maus-qr-left">${left(qrLeft)}</strong></p>
        ${pair.link ? `<div class="ia-link-box"><code class="ia-code" title="${esc(pair.link)}">${esc(pair.link)}</code>
          <button type="button" class="btn-primary" data-maus="copy-link" data-link="${esc(pair.link)}">${icon('copy')} Copiar enlace</button></div>
          <p class="bots-hint">En la Mac: app de MausBot → ＋ → <strong>Conectar a un servidor</strong> → pegá el enlace completo.</p>` : ''}</div>` : ''}
      <div class="bots-actions wrap"><button class="btn-primary" data-maus="pair" ${d}>${icon('qr-code')} ${pair ? 'Nuevo código' : 'Generar código'}</button>${pair ? '<button class="btn-secondary" data-maus="pair-hide">Ocultar</button>' : ''}</div>`);
    const devs = data.devices;
    const devCard = card('Dispositivos', !devs ? (errors.devices ? retry('access', errors.devices) : AxonUI.skeleton('Cargando', 2)) : devs.length
      ? `<div class="bots-tablewrap"><table class="bots-table"><thead><tr><th>Dispositivo</th><th>Permiso</th><th>Última vez</th><th>Vence</th><th></th></tr></thead><tbody>${devs.map((x) => `<tr><td><strong>${esc(x.device || 'Sin nombre')}</strong><small class="bots-sub"><code>${esc(x.id.slice(0, 8))}</code></small></td><td>${x.scope === 'admin' ? '<span class="badge bots-badge is-ok">Administrador</span>' : x.scope === 'client' ? '<span class="badge bots-badge is-warn">Solo chat</span>' : esc(x.scope)}</td><td>${esc(x.lastSeen)}</td><td>${esc(x.expires)}</td>
          <td class="num"><button class="btn-secondary" data-maus="revoke" data-id="${esc(x.id)}" data-name="${esc(x.device)}" ${d}>Revocar</button></td></tr>`).join('')}</tbody></table></div>`
      : dim('No hay dispositivos emparejados.'), { wide: true, sub: devs ? String(devs.length) : '' }).replace('</article>', devs?.some((x) => x.scope !== 'admin') ? `<p class="bots-hint" style="margin-top:12px">"Solo chat" no puede cambiar configuración ni emparejar. Para administrar desde ese dispositivo, generá un código con <strong>Acceso completo</strong>, conectalo de nuevo y revocá la sesión vieja.</p></article>` : '</article>');
    const acc = data.access;
    const accCard = card('Entrar con email', `
      <p class="bots-hint">Quién puede entrar en la dirección pública con un código por email, además de los códigos de emparejamiento. Aplica al instante.</p>
      ${!acc ? (errors.access ? retry('access', errors.access) : '') : acc.length ? `<ul class="bots-list">${acc.map((a) => `<li><span><strong>${esc(a.who)}</strong>${a.chatOnly ? ' <span class="badge bots-badge">solo chat</span>' : ''}</span><button class="btn-secondary" data-maus="access-remove" data-who="${esc(a.who)}" ${d}>Quitar</button></li>`).join('')}</ul>` : dim('Nadie todavía: solo códigos de emparejamiento.')}
      <form class="bots-form" data-maus-form="access" style="margin-top:12px" autocomplete="off">
        <label>Email o dominio<input class="filter-input" name="who" placeholder="persona@dominio.com o @dominio.com" required spellcheck="false"></label>
        <label class="bots-check"><input type="checkbox" name="chatOnly"> Solo chat y aprobaciones (sin configuración)</label>
        <div class="bots-actions"><button class="btn-primary" ${d}>Agregar</button></div></form>`);
    return `${pairCard}${accCard}${devCard}`;
  }

  function doctorView() {
    const s = data.sentinel, d = busy ? 'disabled' : '';
    const head = `<div class="bots-seg"><button type="button" data-maus="scan" ${d}>${icon('refresh-cw')} Escanear ahora</button></div>`;
    if (!s) return card('Diagnóstico', errors.sentinel ? retry('doctor', errors.sentinel) : AxonUI.skeleton('Cargando', 2), { wide: true, extra: head });
    const label = (i) => i.title || i.kind || i.type || i.id || 'Problema';
    const extra = (i) => Object.entries(i).filter(([k]) => !['title', 'id', 'kind'].includes(k)).slice(0, 4).map(([k, v]) => `${k}: ${typeof v === 'number' && v > 1e12 ? when(v) : v}`).join(' · ');
    const list = s.issues.length
      ? s.issues.map((i) => `<li class="bots-find is-warn"><span class="bots-find-ic">${icon('triangle-alert')}</span><div><strong>${esc(label(i))}</strong><p>${esc(i.kind ? i.kind + (extra(i) ? ' · ' : '') : '')}${esc(extra(i))}</p></div></li>`).join('')
      : `<li class="bots-find is-ok"><span class="bots-find-ic">${icon('circle-check')}</span><div><strong>Sin problemas detectados</strong><p>Ninguna herramienta falló, ningún turno se cortó y no hay colas trabadas ni turnos caros.</p></div></li>`;
    return `${card('Diagnóstico', `<ul class="bots-finds">${list}</ul>
        <p class="bots-hint" style="margin-top:12px">El sentinel de MausBot revisa sus datos sin modificarlos: herramientas que fallan, turnos cortados o vencidos, colas largas, turnos caros y reintentos en bucle. No copia mensajes.</p>`, { wide: true, sub: s.lastScanAt ? 'Revisado ' + esc(when(s.lastScanAt)) : 'Sin escanear', extra: head })}
      ${data.status?.raw ? card('Estado del servidor', `<pre class="bots-log">${esc(data.status.raw)}</pre>`, { wide: true }) : ''}`;
  }

  function logsView() {
    const head = `<div class="bots-seg"><button type="button" data-maus="reload" data-key="logs">${icon('refresh-cw')} Recargar</button></div>`;
    if (data.logText === null) return card('Registro', errors.logs ? retry('logs', errors.logs) : AxonUI.skeleton('Cargando', 3), { wide: true, extra: head });
    return card('Registro', `<pre class="bots-log" tabindex="0">${esc(data.logText || 'Sin contenido')}</pre>`, { wide: true, sub: 'journalctl -u openmausbot', extra: head });
  }

  // ---------- QR ----------
  function stopQr() { if (qrTimer) { clearInterval(qrTimer); qrTimer = null; } }
  function startCountdown() {
    stopQr(); qrLeft = pair?.expiresInSeconds || 120;
    qrTimer = setInterval(() => { qrLeft -= 1; const el = $('#maus-qr-left'); if (el) el.textContent = left(qrLeft); if (qrLeft <= 0) { stopQr(); pair = null; paint(); } }, 1000);
  }

  // ---------- eventos ----------
  function goTab(id) {
    if (!TABS.some(([t]) => t === id) || id === tab) return;
    tab = id; try { localStorage.setItem(TAB_KEY, tab); } catch { /* sin storage */ }
    ctx?.changed(); void refresh();
  }
  async function onClick(ev) {
    const t = ev.target.closest('[data-maus-tab]'); if (t) return goTab(t.dataset.mausTab);
    const b = ev.target.closest('[data-maus]'); if (!b) return;
    const act = b.dataset.maus;
    if (act === 'goto') return goTab(b.dataset.tab);
    if (act === 'reload') { const k = b.dataset.key; return guarded(async () => { if (k === 'status') await loadStatus(); else await (LOADERS[k] || LOADERS[tab])(); }); }
    if (act === 'opt') { if (b.dataset.name === 'mode') pairMode = b.dataset.value; else pairTtl = b.dataset.value; return paint(); }
    if (act === 'pair') return guarded(async () => {
      const r = await api('/api/mausbot/pair', { method: 'POST', body: { mode: pairMode, ttl: pairTtl } });
      if (r.ok) { pair = r; startCountdown(); } else errToast(r.error || 'No se pudo emparejar');
    });
    if (act === 'copy-link') {
      const link = b.dataset.link || '';
      try { await navigator.clipboard.writeText(link); toast('Enlace copiado', 'ok'); }
      catch { const code = b.previousElementSibling; const range = document.createRange(); range.selectNodeContents(code); const sel = getSelection(); sel.removeAllRanges(); sel.addRange(range); toast('Copialo con Ctrl+C / ⌘C: ya está seleccionado', 'info'); }
      return;
    }
    if (act === 'pair-hide') { stopQr(); pair = null; return paint(); }
    if (act === 'files') {
      const id = b.dataset.id;
      if (openBot === id) { openBot = null; return paint(); }
      openBot = id;
      if (!files[id] || files[id] === 'loading') { files[id] = 'loading'; paint(); try { files[id] = await api(`/api/mausbot/bots/${encodeURIComponent(id)}/files`); } catch (e) { delete files[id]; openBot = null; errToast(e); } }
      return paint();
    }
    if (act === 'start' || act === 'stop') {
      if (act === 'stop' && !(await confirmDialog('Detener MausBot', 'El servicio queda apagado hasta que lo vuelvas a iniciar.', 'Detener'))) return;
      return guarded(async () => {
        await api('/api/bot-lifecycle/mausbot', { method: 'POST', body: { action: act } });
        toast(act === 'start' ? 'MausBot iniciado' : 'MausBot detenido', 'ok');
        await loadStatus();
      });
    }
    if (act === 'restart') {
      if (!(await confirmDialog('Reiniciar MausBot', 'Reinicia el servicio openmausbot del servidor. Los bots dejan de responder unos segundos.', 'Reiniciar'))) return;
      return guarded(async () => { const r = await api('/api/mausbot/restart', { method: 'POST', body: {} }); toast(r.text || (r.ok ? 'Reiniciado' : 'Falló'), r.ok ? 'ok' : 'error'); await loadStatus(); });
    }
    if (act === 'revoke') {
      if (!(await confirmDialog(`Revocar ${b.dataset.name || 'dispositivo'}`, 'Ese dispositivo pierde el acceso hasta emparejarse de nuevo.', 'Revocar'))) return;
      return guarded(async () => { const r = await api('/api/mausbot/devices/revoke', { method: 'POST', body: { id: b.dataset.id } }); toast(r.text || (r.ok ? 'Revocado' : 'No se pudo'), r.ok ? 'ok' : 'error'); await Promise.all([loadAccess(), loadStatus()]); });
    }
    if (act === 'access-remove') {
      if (!(await confirmDialog(`Quitar ${b.dataset.who}`, 'Ya no va a poder entrar con un código por email.', 'Quitar'))) return;
      return guarded(async () => { const r = await api('/api/mausbot/access', { method: 'POST', body: { who: b.dataset.who, remove: true } }); toast(r.text, r.ok ? 'ok' : 'error'); await loadAccess(); });
    }
    if (act === 'browser-install') {
      if (!(await confirmDialog('Instalar el navegador de MausBot', 'Descarga agent-browser y Chrome for Testing (unos cientos de MB) con el usuario del servidor. Puede tardar varios minutos.', 'Instalar'))) return;
      return guarded(async () => { const r = await api('/api/mausbot/browser/install', { method: 'POST', body: {} }); if (r.job && typeof openJobModal === 'function') openJobModal(r.job); else toast('Instalación iniciada', 'ok'); });
    }
    if (act === 'site-bot') { siteBot = b.dataset.id; sites = null; paint(); await loadSites(); return paint(); }
    if (act === 'site-out') {
      if (!(await confirmDialog(`Cerrar sesión en ${b.dataset.site}`, 'El bot pierde esa sesión y tendría que volver a iniciarla.', 'Cerrar sesión'))) return;
      return guarded(async () => { await api(`/api/mausbot-sessions/bot/${encodeURIComponent(siteBot)}/sign-out`, { method: 'POST', body: { site: b.dataset.site } }); toast('Sesión cerrada', 'ok'); await loadSites(); });
    }
    if (act === 'copy') {
      const names = (sources || []).filter((a) => picked.has(a.id)).map((a) => a.name).join(', ');
      if (!(await confirmDialog('Copiar sesiones', `Se copian a ${(data.bots || []).find((x) => x.id === siteBot)?.name || 'el bot'}: ${names}. Se guarda un respaldo de lo que tenía antes.`, 'Copiar'))) return;
      return guarded(async () => {
        const r = await api('/api/mausbot-sessions/copy', { method: 'POST', body: { bot: siteBot, accounts: [...picked] }, timeoutMs: 120000 });
        copyResult = `Copiadas ${r.copied} cookies${r.failed ? ` (${r.failed} no se pudieron leer)` : ''}. Las vencidas no se copian.`;
        if (r.sites) sites = { running: false, sites: r.sites }; else await loadSites();
        toast('Sesiones copiadas', 'ok');
      });
    }
    if (act === 'scan') return guarded(async () => {
      const r = await api('/api/mausbot/sentinel/scan', { method: 'POST', body: {}, timeoutMs: 160000 });
      data.sentinel = r; toast(r.summary?.added ? `${r.summary.added} problemas nuevos` : 'Escaneo terminado: nada nuevo', r.summary?.added ? 'error' : 'ok');
    });
  }
  async function onSubmit(ev) {
    const form = ev.target.closest('form[data-maus-form="access"]'); if (!form) return;
    ev.preventDefault();
    const who = String(new FormData(form).get('who') || '').trim(), chatOnly = form.querySelector('input[name=chatOnly]')?.checked === true;
    if (!who) return;
    await guarded(async () => { const r = await api('/api/mausbot/access', { method: 'POST', body: { who, chatOnly } }); toast(r.text, r.ok ? 'ok' : 'error'); if (r.ok) await loadAccess(); });
  }

  // ---------- programa ----------
  function mount(el, context) {
    root = el; ctx = context;
    el.innerHTML = `<div id="maus-tabs" class="bots-tabs" role="tablist" aria-label="Secciones de MausBot"></div><div id="maus-body" class="bots-body"></div>`;
    el.addEventListener('click', onClick);
    el.addEventListener('submit', onSubmit);
    el.addEventListener('change', (ev) => {
      const box = ev.target.closest?.('[data-maus-pick]'); if (!box) return;
      if (box.checked) picked.add(box.dataset.mausPick); else picked.delete(box.dataset.mausPick);
      const btn = el.querySelector('[data-maus="copy"]'); if (btn) btn.disabled = busy || !picked.size || !siteBot;
    });
  }
  async function enter(params = {}) {
    if (params.tab && TABS.some(([id]) => id === params.tab)) { tab = params.tab; try { localStorage.setItem(TAB_KEY, tab); } catch { /* sin storage */ } }
    active = true;
    clearInterval(timer);
    timer = setInterval(async () => { if (!active || document.hidden || busy) return; await loadStatus(); if (tab === 'summary') paint(); }, 20000);
    await refresh();
  }
  function leave() { active = false; clearInterval(timer); timer = null; stopQr(); pair = null; }
  async function peek() { await loadStatus(); const v = stateView(); return { tone: v.tone, label: v.label }; }
  document.addEventListener('axon:session-expired', leave);
  (window.AxonIA ||= { programs: [] }).programs.push({
    id: 'mausbot', name: 'MausBot', logo: LOGO, order: 2,
    mount, enter, leave, peek, params: () => ({ tab }), refresh: () => refresh(true),
  });
})();
