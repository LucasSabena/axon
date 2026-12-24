/* Llaves de acceso (WebAuthn): login sin contraseña y gestión en Configuración. */
(() => {
  'use strict';
  const $ = (s) => document.querySelector(s);
  const supported = !!(window.PublicKeyCredential && navigator.credentials?.create);
  const request = (path, opts) => window.AxonUI.request(path, opts || {});

  // ---- base64url <-> ArrayBuffer (sin depender de parse*FromJSON, que Bitwarden y navegadores viejos no siempre traen) ----
  const toBuf = (b64) => { const s = atob(b64.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((b64.length + 3) % 4)); const a = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) a[i] = s.charCodeAt(i); return a.buffer; };
  const toB64 = (buf) => { if (!buf) return undefined; let s = ''; for (const b of new Uint8Array(buf)) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
  const withIds = (list) => (list || []).map((c) => ({ ...c, id: toBuf(c.id) }));

  function credentialJSON(cred) {
    const r = cred.response;
    const response = { clientDataJSON: toB64(r.clientDataJSON) };
    if (r.attestationObject) {
      response.attestationObject = toB64(r.attestationObject);
      response.transports = r.getTransports?.() || [];
    } else {
      response.authenticatorData = toB64(r.authenticatorData);
      response.signature = toB64(r.signature);
      response.userHandle = toB64(r.userHandle);
    }
    return { id: cred.id, rawId: toB64(cred.rawId), type: cred.type, response, clientExtensionResults: cred.getClientExtensionResults?.() || {}, authenticatorAttachment: cred.authenticatorAttachment || undefined };
  }

  const friendly = (err) => {
    if (err?.name === 'NotAllowedError') return 'Se canceló o venció la verificación.';
    if (err?.name === 'InvalidStateError') return 'Este dispositivo ya tiene una llave de acceso de AXON.';
    if (err?.name === 'SecurityError') return 'Las llaves de acceso necesitan entrar por tu dominio con HTTPS.';
    return err?.message || 'No se pudo usar la llave de acceso.';
  };

  // ---------- Login ----------
  const loginBtn = $('#login-passkey');
  if (loginBtn && supported) {
    loginBtn.classList.remove('hidden');
    $('#login-passkey-sep')?.classList.remove('hidden');
    loginBtn.addEventListener('click', async () => {
      if (loginBtn.disabled) return;
      const error = $('#login-error'), status = $('#login-status');
      error.textContent = '';
      loginBtn.disabled = true;
      status.textContent = 'Esperando la llave de acceso…';
      try {
        const { id, options } = await request('/api/auth/passkey/login/options', { method: 'POST', body: {} });
        const cred = await navigator.credentials.get({ publicKey: { ...options, challenge: toBuf(options.challenge), allowCredentials: withIds(options.allowCredentials) } });
        await request('/api/auth/passkey/login/verify', { method: 'POST', body: { id, response: credentialJSON(cred) } });
        status.textContent = 'Acceso verificado. Abriendo tu espacio.';
        let back = '';
        try { back = sessionStorage.getItem('axon:return') || ''; sessionStorage.removeItem('axon:return'); } catch { /* noop */ }
        if (back && back !== location.pathname + location.search) location.assign(back); else location.reload();
      } catch (err) {
        error.textContent = friendly(err);
        status.textContent = '';
        loginBtn.disabled = false;
      }
    });
  }

  // ---------- Configuración ----------
  const list = $('#passkey-list');
  if (!list) return;
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const date = (ms) => ms ? new Date(ms).toLocaleDateString('es-AR', { day: 'numeric', month: 'short', year: 'numeric' }) : 'nunca';
  const notify = (msg, type) => window.toast ? window.toast(msg, type) : null;

  function render(passkeys) {
    $('#passkey-status').textContent = passkeys.length ? `${passkeys.length} ${passkeys.length === 1 ? 'llave' : 'llaves'}` : 'Ninguna';
    list.innerHTML = passkeys.map((p) => `<li class="passkey-item" data-id="${esc(p.id)}">
      <span class="passkey-name"><strong>${esc(p.name)}</strong><small>Creada ${date(p.created)} · último uso ${date(p.lastUsed)}${p.here ? '' : ` · para ${esc(p.rpID)}`}${p.backedUp ? ' · sincronizada' : ''}</small></span>
      <button type="button" class="btn-secondary" data-rename>Renombrar</button>
      <button type="button" class="btn-danger" data-delete>Borrar</button></li>`).join('');
  }
  async function refresh() {
    try { const r = await request('/api/auth/passkeys'); render(r.passkeys); $('#passkey-add-btn').disabled = !supported || !r.supported; $('#passkey-add-btn').title = !supported ? 'Este navegador no soporta llaves de acceso' : !r.supported ? 'Entrá por tu dominio con HTTPS para crear una llave' : ''; }
    catch (err) { $('#passkey-status').textContent = 'No disponible'; }
  }
  // La fila vive en el modal de Configuración: refrescar cada vez que se abre.
  new MutationObserver(() => { if (!$('#settings-modal')?.classList.contains('hidden')) refresh(); })
    .observe($('#settings-modal'), { attributes: true, attributeFilter: ['class'] });

  list.addEventListener('click', async (e) => {
    const item = e.target.closest('.passkey-item');
    if (!item) return;
    const id = encodeURIComponent(item.dataset.id), name = item.querySelector('strong').textContent;
    try {
      if (e.target.closest('[data-rename]')) {
        const next = prompt('Nombre de la llave de acceso', name);
        if (!next || next.trim() === name) return;
        render((await request('/api/auth/passkeys/' + id, { method: 'PATCH', body: { name: next } })).passkeys);
      } else if (e.target.closest('[data-delete]')) {
        if (!confirm(`¿Borrar la llave "${name}"? Ese dispositivo ya no va a poder entrar con ella. Acordate de borrarla también del dispositivo o gestor.`)) return;
        render((await request('/api/auth/passkeys/' + id, { method: 'DELETE' })).passkeys);
        notify('Llave de acceso borrada', 'ok');
      }
    } catch (err) { notify(err.message || 'No se pudo completar la acción', 'error'); }
  });

  const modal = $('#passkey-modal');
  $('#passkey-add-btn').addEventListener('click', () => {
    $('#passkey-name').value = '';
    $('#passkey-password').value = '';
    $('#passkey-error').textContent = '';
    modal.classList.remove('hidden');
    setTimeout(() => $('#passkey-name').focus(), 50);
  });
  $('#passkey-cancel').addEventListener('click', () => modal.classList.add('hidden'));
  $('#passkey-password').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('#passkey-confirm').click(); } });
  $('#passkey-confirm').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    if (btn.disabled) return;
    btn.disabled = true;
    $('#passkey-error').textContent = '';
    try {
      const secret = $('#passkey-password').value.trim();
      const body = { name: $('#passkey-name').value, password: secret, code: secret };
      const { id, options } = await request('/api/auth/passkeys/options', { method: 'POST', body });
      const cred = await navigator.credentials.create({ publicKey: {
        ...options,
        challenge: toBuf(options.challenge),
        user: { ...options.user, id: toBuf(options.user.id) },
        excludeCredentials: withIds(options.excludeCredentials),
      } });
      const r = await request('/api/auth/passkeys/verify', { method: 'POST', body: { id, response: credentialJSON(cred) } });
      render(r.passkeys);
      modal.classList.add('hidden');
      notify('Llave de acceso creada — ya podés entrar con ella', 'ok');
    } catch (err) {
      $('#passkey-error').textContent = friendly(err);
    } finally { btn.disabled = false; }
  });
})();
