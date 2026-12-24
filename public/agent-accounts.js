/* Multi-account controls. Tokens stay on the host; only labels/status reach UI. */
(() => {
  'use strict';
  let generation = 0, timer, signedIn = true;
  // The file is imported under bun test (no DOM) — register only in a browser.
  typeof document !== 'undefined' && document.addEventListener('axon:session-expired', () => { signedIn = false; clearTimeout(timer); });
  const shq = s => `'${String(s).replace(/'/g, `'\\''`)}'`;
  window.AxonAgentAccounts = {
    async mount(host, agent) {
      clearTimeout(timer);
      host.dataset.panelAgent = agent;
      const gen = ++generation;
      let data, signature = '', editing = false, waitingVisible = false, revision = 0;
      const alive = () => host.isConnected && gen === generation && signedIn;
      host.innerHTML = '<p class="listener-note" role="status">Cargando cuentas…</p>';
      // Every poll spawns a full python worker (~900/hour at 4s). Poll fast only
      // while a login is in progress; sleep entirely with the tab hidden.
      const pollMs = () => (data?.profiles?.some((p) => p.loginBusy) || ['pending', 'restarting'].includes(data?.desktop?.state) ? 5_000 : 30_000);
      const onVisible = () => {
        if (document.hidden) return;
        document.removeEventListener('visibilitychange', onVisible);
        waitingVisible = false;
        if (alive()) void load();
      };
      function schedule() {
        clearTimeout(timer);
        if (!alive()) return;
        timer = setTimeout(() => {
          if (document.hidden) {
            if (!waitingVisible) { waitingVisible = true; document.addEventListener('visibilitychange', onVisible); }
            return;
          }
          void load();
        }, pollMs());
      }
      async function load(force = false) {
        const started = revision;
        try {
          const next = await api(`/api/agent-accounts/${agent}`);
          if (!alive() || started !== revision) return;
          data = next;
          host.querySelector('[data-account-stale]')?.remove();
          const sig = JSON.stringify(data);
          if (!editing && (force || sig !== signature)) { signature = sig; render(); }
        } catch (err) {
          if (!alive() || started !== revision) return;
          if (!data) { host.innerHTML = `<p class="agd-note" role="alert">${esc(err.message)}</p><button class="btn-secondary" data-account-retry>Reintentar</button>`; host.querySelector('button').onclick = () => load(true); }
          else if (!host.querySelector('[data-account-stale]')) {
            // keep the last snapshot — flag it instead of failing silently
            const note = document.createElement('p');
            note.dataset.accountStale = '1';
            note.className = 'ag-usage-stale';
            note.setAttribute('role', 'status');
            note.textContent = `No se pudo actualizar (${new Date().toLocaleTimeString()}) — se reintenta solo`;
            host.querySelector('.ag-accounts-heading')?.after(note);
          }
        }
        schedule();
      }
      async function mutate(action, body, button) {
        try {
          if (action === 'enable-server') await api(`/api/agent-accounts/${agent}/install`, { method: 'POST', body: {} });
          const result = await api(`/api/agent-accounts/${agent}${action ? '/' + action : ''}`, { method: 'POST', body, busy: button });
          if (result.job) openJobModal(result.job);
          else if (result.terminalCommand) {
            openTermCmd(result.terminalCommand, { label: result.label });
            if (agent === 'copilot') {
              // The terminal opens asynchronously. Check quickly while the
              // device authorization is being started or completed.
              setTimeout(() => { if (alive()) void load(true); }, 2_000);
            }
          }
          else {
            revision++;
            data = result; signature = JSON.stringify(data); editing = false;
            if (alive()) { render(); schedule(); }
            if (action === 'activate' || action === 'enable-server') { toast(data.scope === 'server' ? 'Aplicando la cuenta al servidor… si hay tareas en curso, el panel te avisa' : `Cuenta seleccionada para la terminal: ${data.profiles.find(p => p.active)?.label}`, 'ok'); document.dispatchEvent(new Event('axon:accounts-changed')); }
            if (action === 'delete') toast('Cuenta eliminada', 'ok');
            if (action === 'cancel-switch') toast('Cambio de cuenta cancelado', 'ok');
            if (action === 'cancel-login') toast('Intento de conexión cancelado', 'ok');
            if (!action) toast('Cuenta creada. Conectala para poder usarla.', 'ok');
          }
          if (action === 'login') void load(true);
        } catch (err) {
          errToast(err);
          if (action === 'cancel-login') void load(true);
        }
      }
      function loginActions(p) {
        if (agent === 'claude' && p.loginBusy) {
          return `${p.loginTerminal ? `<button class="btn-action" data-account-login-terminal>${icon('terminal')} Ir a la terminal</button>` : ''}
            ${p.loginAttempt ? `<button class="btn-action" data-account-cancel-login>${icon('x')} Cancelar intento</button>` : ''}`;
        }
        if (agent === 'antigravity' && p.loginBusy) {
          return `${p.loginUrl ? `<button class="btn-action" data-account-login-url>${icon('external-link')} Abrir autorización</button>` : '<span class="listener-note">Generando link de autorización…</span>'}
            <form class="ag-account-code" data-account-code-form>
              <input class="filter-input" name="code" placeholder="Pegá el código completo de Google" autocomplete="off" spellcheck="false" maxlength="400" required>
              <button class="btn-primary" type="submit">Conectar</button>
            </form>
            <span class="listener-note">Abrí el link, autorizá con la cuenta de este perfil y pegá acá el código que te da Google. No hace falta tocar la terminal.</span>`;
        }
        const disabled = p.loginBusy ? 'disabled' : '', loginIcon = icon(p.loginBusy ? 'loader' : 'log-in');
        return p.connected
          ? `<button class="icon-btn" data-account-login ${disabled} aria-label="Volver a conectar ${esc(p.label)}" title="Volver a conectar">${loginIcon}</button>`
          : `<button class="btn-action" data-account-login ${disabled}>${loginIcon} ${p.loginBusy ? 'Conectando…' : 'Conectar'}</button>`;
      }
      function render() {
        const agentName = { codex: 'Codex', claude: 'Claude', copilot: 'GitHub Copilot', antigravity: 'Antigravity' }[agent];
        const server = agent === 'codex' && data.scope === 'server';
        const desktop = data.desktop?.selectedId === data.active ? data.desktop : null;
        const labelOf = id => data.profiles.find(p => p.id === id)?.label || 'la cuenta elegida';
        const threads = (desktop?.threads || []).map(t => `<li>${esc(t.title || 'Hilo sin título')}</li>`).join('');
        const desktopStatus = desktop?.state === 'ready' && desktop.verified
          ? `App por SSH: ${esc(desktop.email || '')} · Identidad verificada`
          : desktop?.state === 'idle' ? 'Sin cambios pendientes en la app por SSH.'
          : desktop?.state === 'offline' ? 'App por SSH desconectada. La próxima conexión usará la cuenta seleccionada.'
          : desktop?.state === 'blocked' ? `<strong>No se cambió a "${esc(labelOf(desktop.requestedId))}".</strong> Hay ${(desktop.threads || []).length ? `${desktop.threads.length} hilo${desktop.threads.length > 1 ? 's' : ''}` : 'tareas'} en curso en la app por SSH (sigue usando "${esc(labelOf(data.active))}"):${threads ? `<ul class="ag-desktop-threads">${threads}</ul>` : ''}`
          : desktop?.state === 'error' ? `<strong>No se pudo cambiar${desktop.requestedId && desktop.requestedId !== data.active ? ` a "${esc(labelOf(desktop.requestedId))}"` : ''}.</strong> ${esc(desktop.detail || 'No se pudo verificar el cambio en la app por SSH.')} ${desktop.requestedId && desktop.requestedId !== data.active ? `Se mantiene "${esc(labelOf(data.active))}".` : 'La cuenta de la terminal sigue disponible.'}`
          : `Cambio pendiente en la app por SSH${desktop?.email ? ` · Todavía usa ${esc(desktop.email)}` : ''}. Se aplica cuando terminen las tareas en curso:${threads ? `<ul class="ag-desktop-threads">${threads}</ul>` : ''}`;
        const switchButtons = !server ? '' : desktop?.state === 'blocked' ? '<button class="btn-primary" data-switch-wait>Esperar y cambiar</button><button class="btn-secondary" data-switch-force>Frenar hilos y cambiar</button><button class="btn-secondary" data-switch-cancel>No cambiar</button>'
          : desktop?.state === 'pending' ? '<button class="btn-secondary" data-switch-force>Frenar hilos y cambiar</button><button class="btn-secondary" data-switch-cancel>Cancelar cambio</button>'
          : desktop?.state === 'error' ? `${desktop.requestedId && desktop.requestedId !== data.active ? '<button class="btn-primary" data-switch-retry>Reintentar</button>' : '<button class="btn-secondary" data-account-server>Aplicar cuenta al servidor y app por SSH</button>'}<button class="btn-secondary" data-switch-cancel>Descartar</button>` : '';
        host.innerHTML = `
          <div class="ag-accounts-heading"><strong>Cuentas guardadas</strong><div class="ag-usage-heading">${agent === 'copilot' ? '' : `<button class="btn-action" data-usage-refresh>${icon('refresh-cw')} Actualizar cuotas</button>`}<button class="btn-action" data-account-add>${icon('plus')} Agregar cuenta</button></div></div>
          ${agent === 'copilot' ? '<p class="listener-note">Conectá cada cuenta existente con un código de GitHub. Usá el perfil de navegador correspondiente a cada cuenta cuando autorices el código.</p>' : ''}
          <p class="listener-note">${server ? 'La cuenta seleccionada se usa en el servidor, en la terminal y en la app conectada por SSH. Los pedidos ya enviados conservan su consumo original.' : `La predeterminada se usa al ejecutar ${agentName} en una terminal con el selector de AXON. Las sesiones abiertas conservan su cuenta.`}</p>
          ${agent === 'codex' ? `<div class="ag-desktop-account" role="${desktop?.state === 'blocked' || desktop?.state === 'error' ? 'alert' : 'status'}"><p>${server ? desktopStatus : 'Este selector todavía sólo controla la terminal. La app de escritorio por SSH puede seguir usando otra cuenta.'}</p>${!server ? '<button class="btn-secondary" data-account-server>Aplicar cuenta al servidor y app por SSH</button>' : switchButtons}</div>` : ''}
          <div class="ag-account-list">${data.profiles.map(p => `
            <div class="ag-account-row ${p.active ? 'ag-account-active' : ''}" data-account-id="${esc(p.id)}">
              <div class="ag-account-identity"><span class="health-dot ${p.connected ? 'health-ok' : 'health-bad'}"></span><div><strong>${esc(p.label)}</strong>${p.active ? '<span class="badge badge-other">Predeterminada</span>' : ''}<small>${esc(p.email || p.method || 'Sin conectar')}${p.loginBusy ? ' · Conectando…' : ''}</small></div></div>
              <div class="ag-account-actions"><button class="icon-btn" data-account-rename title="Cambiar nombre" aria-label="Cambiar nombre de ${esc(p.label)}">${icon('pencil')}</button>
                ${!p.active && !p.native ? `<button class="icon-btn" data-account-delete title="Eliminar cuenta" aria-label="Eliminar cuenta ${esc(p.label)}">${icon('trash-2')}</button>` : ''}
                ${p.connected ? `<button class="btn-action" data-account-open>${icon('terminal')} Abrir</button>` : ''}
                ${loginActions(p)}
                ${!p.active && p.connected ? '<button class="btn-primary" data-account-activate>Usar esta cuenta</button>' : ''}
              </div>
              <div class="ag-account-usage" data-account-usage="${esc(p.id)}"></div>
            </div>`).join('')}</div>
          <form class="ag-account-form hidden"><label for="ag-account-label">Nombre de la cuenta</label><input id="ag-account-label" class="filter-input" name="label" maxlength="48" placeholder="Personal o Empresa" required><div><button class="btn-primary" type="submit">Agregar cuenta</button><button class="btn-secondary" type="button" data-account-cancel>Cancelar</button></div></form>
          ${!data.launcherInstalled ? `<button class="btn-secondary" data-account-install>${icon('terminal')} Habilitar selector en SSH</button>` : `<details class="ag-account-help"><summary>Usar en la terminal SSH</summary><p>En terminales nuevas, ejecutá <code>${agent}</code>. Para habilitarlo en una terminal que ya tenés abierta, ejecutá esta línea una vez:</p><code class="ag-shell-command">. "$HOME/.config/axon/agent-accounts-shell.sh"</code><button class="btn-action" data-account-shell-copy>${icon('copy')} Copiar comando</button><p>Las credenciales y los chats nuevos son independientes. La configuración, instrucciones y skills se comparten con el entorno actual. “Conectada” indica que hay un login guardado; si el servicio lo revoca, deberás volver a conectarla.</p></details>`}`;
        refreshIcons();
        const form = host.querySelector('form');
        host.querySelector('[data-account-add]').onclick = () => { editing = true; form.dataset.id = ''; form.querySelector('input').value = ''; form.querySelector('[type=submit]').textContent = 'Agregar cuenta'; form.classList.remove('hidden'); form.querySelector('input').focus(); };
        host.querySelector('[data-account-cancel]').onclick = () => { editing = false; form.classList.add('hidden'); };
        form.onsubmit = async e => {
          e.preventDefault();
          const label = form.querySelector('input').value.trim();
          await mutate(form.dataset.id ? 'rename' : '', form.dataset.id ? { id: form.dataset.id, label } : { label }, e.submitter);
        };
        host.querySelector('[data-account-install]')?.addEventListener('click', e => mutate('install', {}, e.currentTarget));
        host.querySelector('[data-account-server]')?.addEventListener('click', async e => {
          const active = data.profiles.find(p => p.active)?.label;
          if (!(await confirmDialog('Aplicar cuenta al servidor', `Se cambia la cuenta que usan el servidor y la app de escritorio conectada por SSH${active ? ` a "${active}"` : ''}. Las tareas en curso pueden demorar el cambio.`, 'Aplicar'))) return;
          mutate('enable-server', {}, e.currentTarget);
        });
        const target = () => desktop?.requestedId || data.active;
        host.querySelector('[data-switch-wait]')?.addEventListener('click', e => mutate('activate', { id: target(), mode: 'wait' }, e.currentTarget));
        host.querySelector('[data-switch-retry]')?.addEventListener('click', e => mutate('activate', { id: target(), mode: 'safe' }, e.currentTarget));
        host.querySelector('[data-switch-cancel]')?.addEventListener('click', e => mutate('cancel-switch', {}, e.currentTarget));
        host.querySelector('[data-switch-force]')?.addEventListener('click', async e => {
          const count = desktop?.threads?.length;
          if (!(await confirmDialog('Frenar hilos y cambiar', `Se interrumpen ${count ? `los ${count} hilos en curso` : 'las tareas en curso'} de la app por SSH para cambiar a "${labelOf(target())}". Lo que estaban haciendo se corta; los chats quedan guardados y se pueden retomar.`, 'Frenar y cambiar'))) return;
          mutate('activate', { id: target(), mode: 'force' }, e.currentTarget);
        });
        host.querySelector('[data-account-shell-copy]')?.addEventListener('click', () => AxonTerminalTools.copy('. "$HOME/.config/axon/agent-accounts-shell.sh"'));
        host.querySelectorAll('[data-account-id]').forEach(row => {
          const id = row.dataset.accountId, p = data.profiles.find(p => p.id === id);
          row.querySelector('[data-account-activate]')?.addEventListener('click', e => mutate('activate', { id }, e.currentTarget));
          row.querySelector('[data-account-login]')?.addEventListener('click', e => mutate('login', { id }, e.currentTarget));
          row.querySelector('[data-account-login-terminal]')?.addEventListener('click', () => {
            openTermCmd('', { session: p.loginTerminal, label: `Claude · ${p.label}` });
          });
          row.querySelector('[data-account-login-url]')?.addEventListener('click', () => window.open(p.loginUrl, '_blank', 'noopener'));
          const codeForm = row.querySelector('[data-account-code-form]');
          if (codeForm) {
            const codeInput = codeForm.querySelector('input');
            codeInput.addEventListener('focus', () => { editing = true; });
            codeInput.addEventListener('blur', () => { if (!codeInput.value.trim()) editing = false; });
            codeForm.addEventListener('submit', async (ev) => {
              ev.preventDefault();
              const code = codeInput.value.trim();
              if (!code) return;
              const submit = codeForm.querySelector('[type=submit]');
              try {
                await api('/api/agent-accounts/antigravity/code', { method: 'POST', body: { id, code }, busy: submit });
                codeInput.value = ''; editing = false;
                toast('Código enviado a la conexión en curso. Si no conecta, esperá unos segundos y volvé a autorizar.', 'success');
              } catch (err) { errToast(err); }
            });
          }
          row.querySelector('[data-account-cancel-login]')?.addEventListener('click', e => mutate('cancel-login', { id, attempt: p.loginAttempt }, e.currentTarget));
          row.querySelector('[data-account-open]')?.addEventListener('click', async e => {
            const server = agent === 'codex' && data.scope === 'server';
            if (server && !p.active) { await mutate('activate', { id }, e.currentTarget); if(data.active !== id)return; }
            const command = `"$HOME/.local/bin/axon-agent" ${server ? 'run codex' : `run-profile ${shq(agent)} ${shq(id)}`}`;
            if (!data.launcherInstalled) { toast('Habilitá el selector en SSH primero', 'error'); return; }
            openTermCmd(command, { label: `${agentName} · ${p.label}` });
          });
          row.querySelector('[data-account-rename]').onclick = () => { editing = true; form.dataset.id = id; form.querySelector('input').value = p.label; form.querySelector('[type=submit]').textContent = 'Guardar nombre'; form.classList.remove('hidden'); form.querySelector('input').focus(); };
          row.querySelector('[data-account-delete]')?.addEventListener('click', async e => {
            const description = agent === 'copilot'
              ? `Se elimina el perfil local "${p.label}", incluida su configuración e historial local de Copilot CLI.`
              : `Se elimina "${p.label}" y sus credenciales guardadas del servidor. Los chats de esa cuenta no se tocan.`;
            if (!(await confirmDialog('Eliminar cuenta', description, 'Eliminar'))) return;
            await mutate('delete', { id }, e.currentTarget);
          });
        });
        if (agent !== 'copilot') void window.AxonAgentUsage.mount(host, agent);
      }
      await load(true);
    },
  };
})();
