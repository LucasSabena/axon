/* Sesiones de los bots de MausBot y copia desde OpenBot.
 *
 * MausBot (agent-browser) restaura las sesiones de cada bot desde un archivo de estado cifrado:
 *   ~/.agent-browser/sessions/omb-<sha256(sesión)>-<sesión>.json.enc
 * con la sesión "bot-<id del bot>", AES-256-GCM (nonce de 12 bytes al principio, tag de 16 al final)
 * y clave sha256 del texto de ~/.openmausbot/browser-engine-key. El contenido es un storageState de
 * Playwright ({cookies, origins}). Es el mismo formato que MausBot lee para listar los sitios de un
 * bot (browser-sites.js), así que la copia se comprueba con su propia API.
 *
 * Las cookies de OpenBot están en su partición de Chromium, cifradas (v11) con la clave "Chromium
 * Safe Storage" del llavero GNOME de su contenedor. El llavero se abre con la contraseña que el
 * contenedor guarda en su volumen. Todo se lee de COPIAS temporales que se borran al terminar; los
 * valores de las cookies nunca salen del servidor ni pasan por la respuesta HTTP.
 *
 * Las cuentas de Google quedan afuera siempre: Google detecta la misma sesión en dos navegadores y
 * la corta en los dos. */
import type { Hono } from 'hono';
import { body, only, protect } from './storage/http';
import { DATA, KEYRING_DIR, b64, runWithStdin, safeJson } from './openbot-shared';
import { COOKIE_DB, readAccounts, type Account } from './openbot-web';

const MAUS = 'http://127.0.0.1:8799';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SITE = /^[a-z0-9.:[\]-]{1,253}$/;
const ACCOUNT_ID = /^[a-z0-9][a-z0-9.-]{0,120}$/;

/** Dominios que nunca se copian (sesiones de Google: se cortarían en los dos navegadores). */
const BLOCKED = /(^|\.)(google\.[a-z.]+|youtube\.com|gstatic\.com|googleapis\.com|googleusercontent\.com|doubleclick\.net|gmail\.com|withgoogle\.com)$/i;
/** Cuentas que suelen funcionar pero pueden pedir verificar el inicio de sesión. */
const RISKY = /(^|\.)(microsoftonline\.com|live\.com|microsoft\.com|office\.com|apple\.com|icloud\.com)$/i;

export function blockedHost(host: string) { return BLOCKED.test(host.replace(/^\./, '')); }
export function riskyHost(host: string) { return RISKY.test(host.replace(/^\./, '')); }

export interface SourceAccount extends Account { blocked: boolean; risky: boolean }
export function classify(accounts: Account[]): SourceAccount[] {
  return accounts.map((a) => ({ ...a, blocked: a.id === 'google' || a.domains.some(blockedHost), risky: a.domains.some(riskyHost) }));
}

/** Llama a la API local de MausBot: desde este servidor tiene permiso de dueño. */
async function maus(path: string, init: RequestInit = {}, timeoutMs = 30_000): Promise<any> {
  const r = await fetch(MAUS + path, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(data?.error || `MausBot respondió ${r.status}`), { status: r.status });
  return data;
}

// Corre en el host como el usuario: lee copias, descifra y escribe el estado del bot. Imprime solo un resumen.
const COPY_PY = String.raw`
import sys, json, struct, hashlib, sqlite3, os, time
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
work, keyring, keypass, home = sys.argv[1:5]
req = json.load(sys.stdin)
hosts = set(req['hosts']); bot = req['bot']

def safe_storage(path, pwfile, app):
    data = open(path, 'rb').read(); password = open(pwfile, 'rb').read()
    class R:
        def __init__(s, b, o=0): s.b, s.o = b, o
        def u32(s):
            v = struct.unpack('>I', s.b[s.o:s.o+4])[0]; s.o += 4; return v
        def u8(s):
            v = s.b[s.o]; s.o += 1; return v
        def raw(s, n):
            v = s.b[s.o:s.o+n]; s.o += n; return v
        def str(s):
            n = s.u32()
            return None if n == 0xffffffff else s.raw(n)
        def time(s): s.u32(); s.u32()
    r = R(data)
    if r.raw(16) != b'GnomeKeyring\n\r\x00\n': raise SystemExit('llavero desconocido')
    if (r.u8(), r.u8(), r.u8(), r.u8()) != (0, 0, 0, 0): raise SystemExit('versión de llavero desconocida')
    r.str(); r.time(); r.time(); r.u32(); r.u32()
    iterations = r.u32(); salt = r.raw(8)
    for _ in range(4): r.u32()
    n = r.u32()
    for _ in range(n):
        r.u32(); r.u32()
        for _ in range(r.u32()):
            r.str()
            if r.u32() == 0: r.str()
            else: r.u32()
    blob = r.raw(r.u32())
    for pw in (password, password.rstrip(b'\n')):
        d = hashlib.sha256(pw + salt).digest()
        for _ in range(1, iterations): d = hashlib.sha256(d).digest()
        dec = Cipher(algorithms.AES(d[:16]), modes.CBC(d[16:32])).decryptor()
        plain = dec.update(blob) + dec.finalize()
        if hashlib.md5(plain[16:]).digest() != plain[:16]: continue
        q = R(plain, 16)
        for _ in range(n):
            q.str(); secret = q.str(); q.time(); q.time(); q.str()
            for _ in range(4): q.u32()
            attrs = {}
            for _ in range(q.u32()):
                k = q.str(); t = q.u32(); attrs[k] = q.str() if t == 0 else q.u32()
            for _ in range(q.u32()):
                q.u32(); q.str(); q.str(); q.str(); q.u32()
            if attrs.get(b'application') == app and attrs.get(b'xdg:schema') == b'chrome_libsecret_os_crypt_password_v2':
                return secret
        raise SystemExit('el llavero de OpenBot no tiene la clave de su navegador')
    raise SystemExit('no se pudo abrir el llavero de OpenBot')

key = hashlib.pbkdf2_hmac('sha1', safe_storage(keyring, keypass, b'OpenBot'), b'saltysalt', 1, 16)
db = sqlite3.connect(os.path.join(work, 'Cookies'))
version = int((db.execute("select value from meta where key='version'").fetchone() or ['0'])[0])
EPOCH = 11644473600
SAME = {0: 'None', 1: 'Lax', 2: 'Strict'}
cookies, failed = [], 0
for host, name, value, enc, path, exp, secure, http, same, persistent in db.execute(
        "select host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, samesite, is_persistent from cookies"):
    if host not in hosts: continue
    if enc and bytes(enc[:3]) in (b'v10', b'v11'):
        d = Cipher(algorithms.AES(key), modes.CBC(b' ' * 16)).decryptor()
        p = d.update(bytes(enc[3:])) + d.finalize(); pad = p[-1]
        if not (1 <= pad <= 16 and p[-pad:] == bytes([pad]) * pad): failed += 1; continue
        p = p[:-pad]
        if version >= 24:
            if p[:32] != hashlib.sha256(host.encode()).digest(): failed += 1; continue
            p = p[32:]
        try: value = p.decode('utf-8')
        except UnicodeDecodeError: failed += 1; continue
    expires = (exp / 1e6 - EPOCH) if (persistent and exp) else -1
    if 0 < expires < time.time(): continue
    cookies.append({'name': name, 'value': value, 'domain': host, 'path': path or '/', 'expires': expires,
                    'httpOnly': bool(http), 'secure': bool(secure), 'sameSite': SAME.get(same, 'Lax')})

# Estado del bot en MausBot.
session = 'bot-' + ''.join(c if c.isalnum() or c in '_.-' else '_' for c in bot)[:92]
sessions = os.path.join(home, '.agent-browser', 'sessions')
os.makedirs(sessions, mode=0o700, exist_ok=True)
state_path = os.path.join(sessions, 'omb-' + hashlib.sha256(session.encode()).hexdigest() + '-' + session + '.json.enc')
keytext = open(os.path.join(home, '.openmausbot', 'browser-engine-key')).read().strip()
aes = AESGCM(hashlib.sha256(keytext.encode()).digest())
state = {'cookies': [], 'origins': []}
if os.path.exists(state_path):
    raw = open(state_path, 'rb').read()
    try: state = json.loads(aes.decrypt(raw[:12], raw[12:], None))
    except Exception: raise SystemExit('no se pudo leer el estado guardado del bot; no se tocó nada')
    os.replace(state_path, state_path + '.axon-backup')
key_of = lambda c: (c.get('name'), c.get('domain'), c.get('path', '/'))
merged = {key_of(c): c for c in state.get('cookies', [])}
for c in cookies: merged[key_of(c)] = c
state['cookies'] = list(merged.values()); state.setdefault('origins', [])
nonce = os.urandom(12)
tmp = state_path + '.%d.tmp' % os.getpid()
fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
with os.fdopen(fd, 'wb') as f: f.write(nonce + aes.encrypt(nonce, json.dumps(state).encode(), None))
os.replace(tmp, state_path)
per = {}
for c in cookies: per[c['domain']] = per.get(c['domain'], 0) + 1
print(json.dumps({'copied': len(cookies), 'failed': failed, 'total': len(state['cookies']), 'perHost': per}))
`;

export async function copyOpenBotSessions(bot: string, hosts: string[]) {
  const script = `set -e; T=$(mktemp -d); trap 'rm -rf "$T"' EXIT; chmod 700 "$T"
sudo -n cat ${DATA}/${COOKIE_DB} > "$T/Cookies"
sudo -n cat ${DATA}/${COOKIE_DB}-wal > "$T/Cookies-wal" 2>/dev/null || true
sudo -n cat ${KEYRING_DIR}/keyrings/login.keyring > "$T/login.keyring"
sudo -n cat ${DATA}/.config/openbot-hosted/keyring-password > "$T/keyring-password"
echo ${b64(COPY_PY)} | base64 -d > "$T/copy.py"
python3 -I "$T/copy.py" "$T" "$T/login.keyring" "$T/keyring-password" "$HOME"`;
  const r = await runWithStdin(script, JSON.stringify({ bot, hosts }), 'user', 90_000);
  const out = safeJson<{ copied: number; failed: number; total: number; perHost: Record<string, number> }>(r.stdout.trim().split('\n').pop() || '');
  if (!r.ok || !out) throw new Error((r.stderr || r.stdout).trim().split('\n').pop() || 'No se pudo copiar');
  return out;
}

export function registerMausBotSessions(app: Hono) {
  protect(app, '/api/mausbot-sessions', 300_000);
  const fail = (c: any, e: any, fallback: string) => c.json({ ok: false, error: e?.message || fallback }, e?.status && e.status < 500 ? e.status : 503);

  /** Sitios en los que inició sesión un bot de MausBot (según MausBot). */
  app.get('/api/mausbot-sessions/bot/:id', async (c) => {
    const id = c.req.param('id');
    if (!UUID.test(id)) return c.json({ ok: false, error: 'Bot no válido' }, 400);
    try { return c.json({ ok: true, ...(await maus(`/api/browser-sites?bot=${id}`)) }); }
    catch (e) { return fail(c, e, 'No se pudieron leer las sesiones del bot'); }
  });

  app.post('/api/mausbot-sessions/bot/:id/sign-out', async (c) => {
    const id = c.req.param('id');
    if (!UUID.test(id)) return c.json({ ok: false, error: 'Bot no válido' }, 400);
    try {
      const b = await body(c); only(b, ['site']);
      const site = typeof b.site === 'string' ? b.site : '';
      if (!SITE.test(site)) return c.json({ ok: false, error: 'Sitio no válido' }, 400);
      const r = await maus('/api/browser-sites/sign-out', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ bot: id, site }) });
      return c.json({ ok: true, ...r });
    } catch (e) { return fail(c, e, 'No se pudo cerrar la sesión'); }
  });

  /** Cuentas guardadas en el navegador de OpenBot, marcadas si se pueden copiar. */
  app.get('/api/mausbot-sessions/sources', async (c) => {
    try {
      const data = await readAccounts();
      return c.json({ ok: true, accounts: classify(data.accounts) });
    } catch (e) { return fail(c, e, 'No se pudieron leer las cuentas de OpenBot'); }
  });

  app.post('/api/mausbot-sessions/copy', async (c) => {
    try {
      const b = await body(c); only(b, ['bot', 'accounts']);
      const bot = typeof b.bot === 'string' ? b.bot : '';
      if (!UUID.test(bot)) return c.json({ ok: false, error: 'Elegí un bot' }, 400);
      const ids = Array.isArray(b.accounts) ? b.accounts.filter((x): x is string => typeof x === 'string' && ACCOUNT_ID.test(x)) : [];
      if (!ids.length) return c.json({ ok: false, error: 'Elegí al menos una cuenta' }, 400);
      // Con el navegador del bot abierto, agent-browser pisaría la copia al guardar su propio estado.
      const before = await maus(`/api/browser-sites?bot=${bot}`);
      if (before?.running) return c.json({ ok: false, error: 'El navegador de ese bot está abierto. Esperá a que termine lo que está haciendo y probá de nuevo.' }, 409);
      const data = await readAccounts();
      const accounts = classify(data.accounts).filter((a) => ids.includes(a.id));
      const refused = accounts.filter((a) => a.blocked).map((a) => a.name);
      const hosts = accounts.filter((a) => !a.blocked).flatMap((a) => a.domains).filter((h) => !blockedHost(h));
      if (!hosts.length) return c.json({ ok: false, error: refused.length ? 'Las cuentas de Google no se copian: Google cortaría la sesión en los dos navegadores.' : 'Esas cuentas ya no están en OpenBot' }, 400);
      const result = await copyOpenBotSessions(bot, hosts);
      const after = await maus(`/api/browser-sites?bot=${bot}`).catch(() => null);
      return c.json({ ok: true, ...result, refused, sites: after?.sites ?? null });
    } catch (e) { return fail(c, e, 'No se pudieron copiar las sesiones'); }
  });
}
