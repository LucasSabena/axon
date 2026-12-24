import type { Context, Hono } from 'hono';
import { readFileSync } from 'fs';
import * as path from 'path';
import { atomicPrivateWrite } from './atomic-file';
import { SESSION_TTL_MS } from './session-ttl';

// ---------- Session / device registry ----------
// Session tokens are stateless signed `base64(payload).sig` cookies
// (src/auth.ts), so revocation needs a denylist + a registry of issued tokens.
// Persisted in data/sessions.json: { issued: [...], revoked: [...] }.
//
// A "session id" is the token's `jti` claim. Tokens minted before jti existed
// get a stable derived id: `tok-<sha256(token)>` — revoking that id kills
// exactly that token. Use sessionIdForToken()/sessionIdFromRequest() at every
// call site so both cases are handled identically.

export interface IssuedSession {
  jti: string;       // jti claim, or `tok-<hash>` for legacy tokens
  username: string;
  ua: string;
  created: number;   // epoch ms
  lastSeen: number;  // epoch ms
  expiresAt?: number;
  ip?: string;
  name?: string;
}

const FILE = path.join(
  path.dirname(process.env.CONFIG_PATH || '/app/data/config.json'),
  'sessions.json'
);

// Tokens live SESSION_TTL_MS and slide while used (auth.ts renewSession), so
// entries are pruned by their recorded expiry. Legacy entries without one were
// minted with the old 7-day lifetime.
const ISSUED_MAX_AGE_MS = SESSION_TTL_MS + 24 * 60 * 60 * 1000;
const LEGACY_TTL_MS = 7 * 86400000;
const expiryOf = (s: IssuedSession): number => s.expiresAt ?? s.created + LEGACY_TTL_MS;
const REVOKED_CAP = 2000;
const SAVE_DEBOUNCE_MS = 4000;

const issued = new Map<string, IssuedSession>();
// jti → epoch ms after which the underlying token is dead anyway. Keeping the
// expiry lets us prune the denylist without ever evicting a live revocation.
const revoked = new Map<string, number>();
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let writeQueue: Promise<void> = Promise.resolve();

function loadSync(): void {
  try {
    const obj = JSON.parse(readFileSync(FILE, 'utf-8'));
    if (!obj || !Array.isArray(obj.issued) || !Array.isArray(obj.revoked) ||
        obj.issued.some((s: any) => !s || typeof s.jti !== 'string' || !s.jti || !Number.isFinite(s.created)) ||
        obj.revoked.some((r: any) => !(typeof r === 'string' && r) &&
          !(r && typeof r.jti === 'string' && r.jti && Number.isFinite(r.exp)))) {
      throw new Error('Registro de sesiones inválido');
    }
    for (const s of obj?.issued || []) {
      const expiresAt = Number.isFinite(s?.expiresAt) ? s.expiresAt : s?.created + LEGACY_TTL_MS;
      if (s && typeof s.jti === 'string' && Number.isFinite(s.created) && expiresAt > Date.now()) {
        issued.set(s.jti, {
          jti: s.jti,
          username: String(s.username || ''),
          ua: String(s.ua || ''),
          created: s.created,
          lastSeen: Number.isFinite(s.lastSeen) ? s.lastSeen : s.created,
          expiresAt,
          ip: String(s.ip || '').slice(0, 64),
          name: String(s.name || '').slice(0, 80),
        });
      }
    }
    const now = Date.now();
    for (const r of obj?.revoked || []) {
      // Current files store { jti, exp }; legacy files had plain jti strings.
      if (typeof r === 'string' && r) {
        revoked.set(r, (issued.get(r)?.created ?? now) + ISSUED_MAX_AGE_MS);
      } else if (r && typeof r.jti === 'string' && r.jti && Number.isFinite(r.exp) && r.exp > now) {
        revoked.set(r.jti, r.exp);
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      throw new Error('No se pudo cargar el registro de sesiones; recuperá una copia válida antes de iniciar AXON.', { cause: error });
  }
}
loadSync();

function saveSoon(): void {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void flushSessions().catch(() => console.error('[sessions] No se pudo guardar la actividad de sesiones'));
  }, SAVE_DEBOUNCE_MS);
  (saveTimer as { unref?: () => void })?.unref?.();
}

/** Security mutations are acknowledged only after their complete state is durable. */
export function flushSessions(): Promise<void> {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  const text = JSON.stringify({ issued: [...issued.values()], revoked: [...revoked.entries()].map(([jti, exp]) => ({ jti, exp })) }, null, 1);
  const operation = writeQueue.catch(() => {}).then(() => atomicPrivateWrite(FILE, text));
  writeQueue = operation;
  return operation;
}

function tokenHash(token: string): string {
  return new Bun.CryptoHasher('sha256').update(token).digest('hex').slice(0, 32);
}

// Session id for a raw token: the `jti` claim when present (new format),
// otherwise a stable `tok-<hash>` of the whole token (legacy tokens).
export function sessionIdForToken(token: string): string | null {
  if (!token) return null;
  try {
    const body = token.split('.')[0];
    if (body) {
      const json = new TextDecoder().decode(
        Uint8Array.from(atob(body), (ch) => ch.charCodeAt(0))
      );
      const payload = JSON.parse(json);
      if (payload && typeof payload.jti === 'string' && payload.jti) return payload.jti;
    }
  } catch { /* fall through to the hash fallback */ }
  return `tok-${tokenHash(token)}`;
}

// Read the axon_session cookie off a Hono context (or the auth.ts cookie name)
// and return its session id — one-liner for the integrator's middleware.
export function sessionIdFromRequest(c: Context): string | null {
  const cookie = c.req.header('cookie') || '';
  const m = cookie.match(/(?:^|;\s*)axon_session=([^;]+)/);
  if (!m) return null;
  try {
    return sessionIdForToken(decodeURIComponent(m[1]));
  } catch {
    return sessionIdForToken(m[1]); // malformed % escape — use raw value
  }
}

// Accepts either a jti or a full token (legacy callers); normalizes to the id.
function normalizeId(jtiOrToken: string | null | undefined): string | null {
  if (!jtiOrToken) return null;
  if (jtiOrToken.includes('.')) return sessionIdForToken(jtiOrToken);
  return jtiOrToken;
}

// Record a freshly minted session. INTEGRATOR: call right after createSession()
// in /api/login and /pair — e.g.
//   recordSession(sessionIdForToken(token), username, c.req.header('user-agent'))
// Best long-term fix: add `jti: crypto.randomUUID()` to the payload in
// auth.ts createSession() so revoking doesn't depend on token hashing.
export async function recordSession(jtiOrToken: string, username: string, ua: string, ip = ''): Promise<void> {
  const jti = normalizeId(jtiOrToken);
  if (!jti) return;
  const now = Date.now();
  const existing = issued.get(jti);
  issued.set(jti, {
    jti,
    username: String(username || ''),
    ua: String(ua || '').slice(0, 300),
    created: existing?.created ?? now,
    lastSeen: now,
    expiresAt: tokenExpiry(jtiOrToken) ?? existing?.expiresAt ?? now + SESSION_TTL_MS,
    ip: ip.slice(0, 64),
    name: existing?.name || '',
  });
  // Recording activity must never undo an existing revocation.
  await flushSessions();
}

// Update lastSeen — call from the auth middleware on each request. The write
// is debounced so per-request cost is just a map write.
function tokenExpiry(token: string): number | null {
  try { const exp = JSON.parse(atob(token.split('.')[0])).exp; return Number.isFinite(exp) ? exp * 1000 : null; } catch { return null; }
}

// Details are supplied only after signature verification, including legacy
// cookies minted before the registry existed. Never bootstrap unverified IDs.
export function touchSession(jtiOrToken: string, details?: { username: string; expiresAt: number; ua: string; ip: string }): void {
  const jti = normalizeId(jtiOrToken);
  if (!jti) return;
  let s = issued.get(jti);
  if (revokedHas(jti)) return;
  if (!s && details && details.expiresAt > Date.now()) {
    s = { jti, username: details.username, ua: details.ua.slice(0, 300), ip: details.ip.slice(0, 64), expiresAt: details.expiresAt, created: Date.now(), lastSeen: Date.now() };
    issued.set(jti, s); saveSoon();
  }
  if (!s) return;
  const now = Date.now();
  const changed = details && (s.ip !== details.ip || s.expiresAt !== details.expiresAt);
  if (now - s.lastSeen < 60_000 && !changed) return;
  s.lastSeen = now;
  if (details) { s.ip = details.ip.slice(0, 64); s.expiresAt = details.expiresAt; }
  saveSoon();
}

// A deny entry only matters while its token could still verify: issued
// entries carry the mint time, anything else gets the full max age.
function revokedExpiry(jti: string): number {
  const s = issued.get(jti);
  return s ? expiryOf(s) : Date.now() + ISSUED_MAX_AGE_MS;
}

const revokeListeners = new Set<(id: string) => void>();
export function onSessionRevoked(listener: (id: string) => void): () => void {
  revokeListeners.add(listener); return () => revokeListeners.delete(listener);
}
function denySession(jti: string): void {
  revoked.set(jti, revokedExpiry(jti));
  for (const listener of revokeListeners) { try { listener(jti); } catch { /* denial must survive a disconnected socket */ } }
}
export async function revokeOtherSessions(current: string): Promise<number> {
  pruneIssued(); let count = 0;
  for (const s of issued.values()) if (s.jti !== current && !revokedHas(s.jti) && expiryOf(s) > Date.now()) { denySession(s.jti); count++; }
  await flushSessions(); return count;
}

// Drop deny entries whose token can't be valid anymore. A revocation for a
// jti absent from `issued` is NOT automatically stale — legacy tokens never
// entered the registry but can still be live.
function pruneRevoked(): void {
  const now = Date.now();
  for (const [jti, exp] of revoked) if (exp <= now) revoked.delete(jti);
}

function revokedHas(jti: string): boolean {
  const exp = revoked.get(jti);
  if (exp === undefined) return false;
  if (exp <= Date.now()) {
    revoked.delete(jti); // token can't be valid anymore — lazily prune
    return false;
  }
  return true;
}

export async function revokeSession(jtiOrToken: string): Promise<void> {
  const jti = normalizeId(jtiOrToken);
  if (!jti) return;
  if (revoked.size >= REVOKED_CAP) {
    // Only expired-token revocations may leave — evicting a live one would
    // silently un-revoke a still-valid session. If nothing is stale the set
    // grows past the cap; correctness beats the memory bound.
    pruneRevoked();
  }
  denySession(jti);
  await flushSessions();
}

export function isRevoked(jtiOrToken: string): boolean {
  const jti = normalizeId(jtiOrToken);
  return !!jti && revokedHas(jti);
}

// Drop entries older than the token lifetime — loadSync does this at boot,
// but during long uptimes the map would otherwise grow forever.
function pruneIssued(): void {
  const now = Date.now();
  let dirty = false;
  for (const [jti, s] of issued) {
    if (expiryOf(s) <= now) {
      issued.delete(jti);
      dirty = true;
    }
  }
  if (dirty) saveSoon();
}

// issued sorted by lastSeen desc; revoked as a plain list. No token material.
export function listSessions(): { issued: IssuedSession[]; revoked: string[] } {
  pruneIssued();
  pruneRevoked();
  return {
    issued: [...issued.values()].sort((a, b) => b.lastSeen - a.lastSeen),
    revoked: [...revoked.keys()],
  };
}

function fail(c: Context, status: number, error: string) {
  return c.json({ ok: false, error }, status as never);
}

// INTEGRATOR: call AFTER app.use('/api/*', requireAuth) so these stay authed.
export function registerSessionRoutes(app: Hono): void {
  app.get('/api/sessions', (c) => {
    const current = sessionIdFromRequest(c);
    return c.json({
      ok: true,
      sessions: listSessions().issued.map((s) => ({
        jti: s.jti, // opaque registry ID; never the signed cookie
        username: s.username,
        ua: s.ua,
        created: s.created,
        lastSeen: s.lastSeen,
        revoked: revokedHas(s.jti),
        current: s.jti === current,
        expiresAt: expiryOf(s),
        expired: expiryOf(s) <= Date.now(),
        ip: s.ip || '',
        name: s.name || '',
      })),
    });
  });

  // Registered before /:jti/revoke so 'revoke-others' isn't eaten by :jti.
  app.post('/api/sessions/revoke-others', async (c) => {
    const current = sessionIdFromRequest(c);
    if (!current) {
      return fail(c, 400, 'No se pudo identificar la sesión actual');
    }
    const n = await revokeOtherSessions(current);
    return c.json({ ok: true, revoked: n });
  });

  app.patch('/api/sessions/:jti', async (c) => {
    const s = issued.get(c.req.param('jti'));
    if (!s) return fail(c, 404, 'Sesión no encontrada');
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body.name !== 'string' || body.name.trim().length > 80 || /[\u0000-\u001f\u007f]/.test(body.name)) return fail(c, 400, 'Usá un nombre de hasta 80 caracteres');
    s.name = body.name.trim(); await flushSessions(); return c.json({ ok: true });
  });

  app.post('/api/sessions/:jti/revoke', async (c) => {
    const p = c.req.param('jti');
    // The UI sends the 12-char prefix shown by GET /api/sessions; shorter
    // prefixes are rejected to avoid prefix-collision revocations.
    if (p.length < 12) return fail(c, 400, 'Identificador de sesión demasiado corto');
    const matches = [...issued.keys()].filter((j) => j === p || j.startsWith(p));
    if (matches.length > 1) return fail(c, 409, 'Identificador de sesión ambiguo');
    const target = matches[0];
    if (!target) {
      if ([...revoked.keys()].some((j) => j === p || j.startsWith(p))) return c.json({ ok: true });
      return fail(c, 404, 'Sesión no encontrada');
    }
    await revokeSession(target);
    if (target === sessionIdFromRequest(c)) c.header('set-cookie', 'axon_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
    return c.json({ ok: true });
  });
}
