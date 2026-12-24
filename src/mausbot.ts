/* MausBot: integración con el harness de MausBot (openmausbot) que corre como
 * servicio de systemd en el host, usuario binary. Estado, bots, proveedores
 * (motores), navegador, acceso (emparejamiento, dispositivos y emails),
 * diagnóstico (sentinel), reinicio del servicio y logs.
 * Igual que openbot.ts: solo comandos fijos; lo único que viene del navegador
 * son IDs y emails validados con expresiones cerradas y citados para el shell. */

import type { Hono } from 'hono';
import { hostExec } from './host';
import { body, only, protect } from './storage/http';
import { q, stripAnsi } from './openbot-shared';
import { runJob } from './jobs';

const BIN = 'openmausbot';
const UNIT = 'openmausbot';
const DATA = '"$HOME/.openmausbot"';
const SENTINEL = '"${XDG_STATE_HOME:-$HOME/.local/state}/openmausbot-sentinel"';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@'"`$\\;|&<>()]{1,64}@[a-z0-9.-]{1,190}\.[a-z]{2,24}$/i;
const DOMAIN = /^@[a-z0-9.-]{1,190}\.[a-z]{2,24}$/i;

export interface MausBotStatus {
  version: string | null;
  hostname: string | null;
  running: boolean;
  local: string | null;
  address: string | null;
  devices: number | null;
  addressOk: boolean;
  webAddress: string | null;
  account: string | null;
  raw: string;
}

/* Ejemplo de salida de `openmausbot status`:
 * Server "binary-server"   running · MausBot 0.1.161 on linux
 *   Local        127.0.0.1:8799
 *   Address      http://192.168.1.32:8799   this network only, not encrypted
 * Paired   0 devices   openmausbot devices */
export function parseStatus(text: string): MausBotStatus {
  const lines = stripAnsi(text).split('\n').map((l) => l.trim());
  const pick = (re: RegExp) => lines.map((l) => l.match(re)).find(Boolean)?.[1] ?? null;
  const head = lines.find((l) => l.startsWith('Server')) || '';
  const devices = lines.find((l) => /Paired/.test(l))?.match(/Paired\s+(\d+)/)?.[1] ?? null;
  return {
    version: head.match(/MausBot\s+(\d+\.\d+\.\d+)/)?.[1] ?? null,
    hostname: head.match(/Server\s+"([^"]+)"/)?.[1] ?? null,
    running: /running/.test(head),
    local: pick(/^Local\s+(.+)$/),
    address: pick(/^Address\s+(https?:\/\/\S+)/),
    devices: devices === null ? null : Number(devices),
    addressOk: /answers as this server/.test(lines.find((l) => l.startsWith('Address')) || ''),
    webAddress: pick(/^MausBot web address:\s+(https?:\/\/\S+)/),
    account: pick(/signed in as\s+([^;)\s]+)/),
    raw: stripAnsi(text).trim(),
  };
}

/* MausBot imprime el QR con caracteres de medio bloque (qrcode-terminal, modo
 * "small"): cada carácter son DOS filas del código (mitad de arriba y de abajo),
 * y está pensado para terminales oscuras, así que el bloque lleno es un módulo
 * CLARO y el espacio es un módulo OSCURO. Devuelve filas de '0'/'1' con 1 = oscuro,
 * en orden y sin el margen blanco (el SVG pone el suyo). */
export function parseMausQr(text: string): string[] {
  const rows: string[] = [];
  for (const raw of stripAnsi(text).split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (line.length < 20 || !/^[ ▀▄█]+$/.test(line)) continue;
    let top = '', bottom = '';
    for (const ch of line) {
      const light = ch === '█' ? [true, true] : ch === '▀' ? [true, false] : ch === '▄' ? [false, true] : [false, false];
      top += light[0] ? '0' : '1'; bottom += light[1] ? '0' : '1';
    }
    rows.push(top, bottom);
  }
  const width = Math.max(0, ...rows.map((r) => r.length));
  // Una fila "oscura" de punta a punta es fondo de la terminal (medio renglón de relleno), no el código.
  let grid = rows.filter((r) => r.length === width && width >= 20 && r.includes('0'));
  // Recorta el margen claro.
  while (grid.length && !grid[0].includes('1')) grid.shift();
  while (grid.length && !grid[grid.length - 1].includes('1')) grid.pop();
  if (!grid.length) return [];
  const left = Math.min(...grid.map((r) => (r.includes('1') ? r.indexOf('1') : width)));
  const right = Math.max(...grid.map((r) => r.lastIndexOf('1')));
  grid = grid.map((r) => r.slice(left, right + 1));
  return grid;
}

export interface MausBotPairing {
  code: string | null;
  link: string | null;
  qr: string[]; // filas de '0'/'1' para el SVG
  expiresInSeconds: number;
}

export function parsePairing(text: string): MausBotPairing {
  const lines = stripAnsi(text).split('\n').map((l) => l.trim());
  const code = lines.map((l) => l.match(/Pairing code\s+([A-Z0-9-]+)/))?.find(Boolean)?.[1] ?? null;
  const link = lines.map((l) => l.match(/Link\s+(https?:\/\/\S+)/))?.find(Boolean)?.[1] ?? null;
  const ttl = lines.map((l) => l.match(/until\s+(\d{1,2}:\d{2})/))?.find(Boolean)?.[1] ?? null;
  // Ventana de emparejamiento de 2 minutos (docs oficiales); si el texto la
  // aclara con horario, se mantiene el default fijo.
  const expiresInSeconds = 120;
  void ttl;
  return { code, link, qr: parseMausQr(text), expiresInSeconds };
}

export interface MausBotDevice { id: string; device: string; scope: string; lastSeen: string; expires: string }

/* `openmausbot devices` imprime una tabla con columnas separadas por 2+ espacios:
 * id  device  scope  last seen  expires */
export function parseDevices(text: string): MausBotDevice[] {
  const lines = stripAnsi(text).split('\n');
  const head = lines.findIndex((l) => /^\s*id\s{2,}device\b/i.test(l));
  if (head < 0) return [];
  const out: MausBotDevice[] = [];
  for (const line of lines.slice(head + 1)) {
    if (!line.trim()) break;
    const [id, device = '', scope = '', lastSeen = '', expires = ''] = line.trim().split(/\s{2,}/);
    if (id && /^[A-Za-z0-9-]{4,64}$/.test(id)) out.push({ id, device, scope, lastSeen, expires });
  }
  return out;
}

export interface MausBotAccess { who: string; chatOnly: boolean }

/* `openmausbot access list`: una persona o @dominio por línea; "chat-only" si solo tiene chat. */
export function parseAccess(text: string): MausBotAccess[] {
  const clean = stripAnsi(text);
  if (/nobody can sign in/i.test(clean)) return [];
  const out: MausBotAccess[] = [];
  for (const line of clean.split('\n')) {
    if (/openmausbot access/i.test(line)) continue;
    const who = line.match(/(?:^|\s)((?:[^\s@]+)?@[a-z0-9.-]+\.[a-z]{2,})/i)?.[1];
    if (who && !out.some((a) => a.who === who)) out.push({ who, chatOnly: /chat[ -]?only/i.test(line) });
  }
  return out;
}

export function parseBrowser(text: string): { available: boolean; text: string } {
  const clean = stripAnsi(text).trim();
  const line = clean.split('\n').find((l) => /browser engine/i.test(l)) || '';
  return { available: !!line && !/unavailable|not installed|missing/i.test(line), text: clean };
}

export interface MausBotEngine { id: string; kind: string; cli: string | null; state: string; version: string | null; authenticated: boolean | null; account: string | null; reason: string | null }

export function parseEngines(raw: string): MausBotEngine[] {
  let data: any;
  try { data = JSON.parse(raw); } catch { return []; }
  const str = (v: unknown, max = 300) => (typeof v === 'string' && v ? v.slice(0, max) : null);
  return (Array.isArray(data?.engines) ? data.engines : []).filter((e: any) => e && typeof e.instanceId === 'string').map((e: any) => {
    const s = e.snapshot || {};
    return {
      id: e.instanceId.slice(0, 64), kind: str(e.driverKind, 64) || '', cli: str(e.cli, 64),
      state: str(s.state, 32) || 'unknown', version: str(s.version, 80),
      authenticated: typeof s.authenticated === 'boolean' ? s.authenticated : null,
      account: str(s.account, 120), reason: str(s.reason),
    };
  });
}

export interface MausBotBot { id: string; name: string; title: string; description: string; color: string; engine: string | null; model: string | null; chiefOfStaff: boolean; hidden: boolean; notifications: boolean; createdAt: number | null; tasks: number }

export function parseBots(raw: string): MausBotBot[] {
  let data: any;
  try { data = JSON.parse(raw); } catch { return []; }
  const str = (v: unknown, max = 200) => (typeof v === 'string' ? v.slice(0, max) : '');
  return (Array.isArray(data) ? data : []).filter((b: any) => b && typeof b.id === 'string' && UUID.test(b.id)).map((b: any) => ({
    id: b.id, name: str(b.name, 80) || 'Sin nombre', title: str(b.title), description: str(b.description, 600), color: str(b.color, 32),
    engine: str(b.modelSelection?.instanceId, 64) || null, model: str(b.modelSelection?.model, 120) || null,
    chiefOfStaff: !!b.chiefOfStaff, hidden: !!b.hidden, notifications: b.notifications !== false,
    createdAt: typeof b.createdAt === 'number' ? b.createdAt : null, tasks: Array.isArray(b.tasks) ? b.tasks.length : 0,
  }));
}

/* issues.jsonl del sentinel: solo campos simples; el sentinel no copia texto de mensajes. */
export function parseIssues(raw: string, limit = 200): Record<string, string | number | boolean>[] {
  const out: Record<string, string | number | boolean>[] = [];
  for (const line of raw.split('\n').filter((l) => l.trim()).slice(-limit)) {
    try {
      const v = JSON.parse(line);
      if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
      const row: Record<string, string | number | boolean> = {};
      for (const [k, x] of Object.entries(v).slice(0, 30)) if (['string', 'number', 'boolean'].includes(typeof x)) row[k.slice(0, 40)] = typeof x === 'string' ? x.slice(0, 300) : (x as number | boolean);
      out.push(row);
    } catch { /* línea rota: se ignora */ }
  }
  return out.reverse();
}

const TTLS: Record<string, number> = { '': 120, '1h': 3600, '24h': 86400 };

export function registerMausBot(app: Hono) {
  protect(app, '/api/mausbot', 300_000);
  const fail = (c: any, e: unknown, fallback: string) =>
    c.json({ ok: false, error: e instanceof Error && e.message ? e.message : fallback }, 503);

  app.get('/api/mausbot/status', async (c) => {
    try {
      const unit = await hostExec(`systemctl show ${UNIT}.service -p LoadState -p ActiveState --no-pager`, { user: 'user', timeoutMs: 10_000 });
      if (!unit.stdout.includes('LoadState=')) return fail(c, null, 'No se pudo consultar el servicio de MausBot');
      const installed = /^LoadState=loaded$/m.test(unit.stdout);
      const running = /^ActiveState=(active|reloading)$/m.test(unit.stdout);
      const r = running ? await hostExec(`${BIN} status 2>&1`, { user: 'user', timeoutMs: 30_000 }) : null;
      return c.json({ ok: true, ...parseStatus(r?.stdout || ''), running, installed });
    } catch (e) { return fail(c, e, 'No se pudo leer el estado de MausBot'); }
  });

  app.post('/api/mausbot/pair', async (c) => {
    try {
      const b = await body(c); only(b, ['phone', 'mode', 'ttl']);
      const phone = b.phone === 'android' ? 'android' : 'ios';
      const ttl = typeof b.ttl === 'string' && Object.hasOwn(TTLS, b.ttl) ? b.ttl : '';
      // "phone": solo chat y aprobaciones (app del celular); "full": acceso completo (app de escritorio).
      const mode = b.mode === 'full' ? '' : ` --phone ${phone}`;
      const r = await hostExec(`timeout 25 ${BIN} pair${mode}${ttl ? ` --ttl ${ttl}` : ''} 2>&1`, { user: 'user', timeoutMs: 30_000 });
      const p = parsePairing(r.stdout);
      if (!p.code && !p.link) return c.json({ ok: false, error: 'openmausbot no devolvió un código. ¿Está el servidor corriendo?' }, 409);
      return c.json({ ok: true, ...p, expiresInSeconds: TTLS[ttl], mode: b.mode === 'full' ? 'full' : 'phone' });
    } catch (e) { return fail(c, e, 'No se pudo generar el código de emparejamiento'); }
  });

  app.get('/api/mausbot/devices', async (c) => {
    try {
      const r = await hostExec(`${BIN} devices 2>&1`, { user: 'user', timeoutMs: 30_000 });
      const text = stripAnsi(r.stdout).trim();
      return c.json({ ok: r.ok, text, devices: parseDevices(text) });
    } catch (e) { return fail(c, e, 'No se pudieron listar los dispositivos'); }
  });

  app.post('/api/mausbot/devices/revoke', async (c) => {
    try {
      const b = await body(c); only(b, ['id']);
      const id = typeof b.id === 'string' ? b.id.trim() : '';
      if (!/^[A-Za-z0-9-]{4,64}$/.test(id)) return c.json({ ok: false, error: 'ID no válido' }, 400);
      const r = await hostExec(`${BIN} devices revoke ${id} 2>&1`, { user: 'user', timeoutMs: 30_000 });
      return c.json({ ok: r.ok, text: stripAnsi(r.stdout).trim() || (r.ok ? 'Revocado' : 'No se pudo revocar') });
    } catch (e) { return fail(c, e, 'No se pudo revocar el dispositivo'); }
  });

  app.post('/api/mausbot/restart', async (c) => {
    try {
      only(await body(c), []);
      const r = await hostExec(`systemctl restart ${UNIT} && sleep 2 && systemctl is-active ${UNIT}`, { user: 'root', timeoutMs: 60_000 });
      return c.json({ ok: r.ok && r.stdout.trim() === 'active', text: stripAnsi(r.stdout).trim() || (r.ok ? 'Reiniciado' : 'Falló el reinicio') });
    } catch (e) { return fail(c, e, 'No se pudo reiniciar el servicio'); }
  });

  const readData = async (file: string) => {
    const r = await hostExec(`cat ${DATA}/${file} 2>/dev/null`, { user: 'user', timeoutMs: 15_000 });
    return r.ok ? r.stdout : '';
  };

  app.get('/api/mausbot/bots', async (c) => {
    try {
      const [bots, engines] = await Promise.all([readData('bots.json'), readData('providers/engine-status.json')]);
      return c.json({ ok: true, bots: parseBots(bots), engines: parseEngines(engines) });
    } catch (e) { return fail(c, e, 'No se pudieron leer los bots de MausBot'); }
  });

  app.get('/api/mausbot/bots/:id/files', async (c) => {
    try {
      const id = c.req.param('id');
      if (!UUID.test(id)) return c.json({ ok: false, error: 'ID no válido' }, 400);
      const read = async (rel: string) => {
        const r = await hostExec(`f=${DATA}/${rel}; [ -f "$f" ] && head -c 65536 "$f"`, { user: 'user', timeoutMs: 15_000 });
        return r.ok ? r.stdout : null;
      };
      const [soul, memory] = await Promise.all([read(`bots/${id}/SOUL.md`), read(`workspaces/${id}/MEMORY.md`)]);
      return c.json({ ok: true, soul, memory });
    } catch (e) { return fail(c, e, 'No se pudo leer el bot'); }
  });

  app.get('/api/mausbot/providers', async (c) => {
    try {
      const [engines, bots] = await Promise.all([readData('providers/engine-status.json'), readData('bots.json')]);
      return c.json({ ok: true, engines: parseEngines(engines), bots: parseBots(bots).map((b) => ({ id: b.id, name: b.name, engine: b.engine, model: b.model })) });
    } catch (e) { return fail(c, e, 'No se pudieron leer los proveedores de MausBot'); }
  });

  app.get('/api/mausbot/browser', async (c) => {
    try {
      const r = await hostExec(`${BIN} browser status 2>&1`, { user: 'user', timeoutMs: 30_000 });
      return c.json({ ok: true, ...parseBrowser(r.stdout) });
    } catch (e) { return fail(c, e, 'No se pudo leer el navegador de MausBot'); }
  });

  app.post('/api/mausbot/browser/install', async (c) => {
    try {
      only(await body(c), []);
      const job = runJob('Instalar el navegador de MausBot', [
        { label: 'Instalar agent-browser y Chrome for Testing', cmd: `${BIN} browser install 2>&1`, user: 'user', timeoutMs: 20 * 60_000 },
        { label: 'Comprobar', cmd: `${BIN} browser status 2>&1`, user: 'user', timeoutMs: 60_000 },
      ]);
      return c.json({ ok: true, job });
    } catch (e) { return fail(c, e, 'No se pudo iniciar la instalación'); }
  });

  app.get('/api/mausbot/access', async (c) => {
    try {
      const r = await hostExec(`${BIN} access list 2>&1`, { user: 'user', timeoutMs: 30_000 });
      const text = stripAnsi(r.stdout).trim();
      return c.json({ ok: r.ok, text, entries: parseAccess(text) });
    } catch (e) { return fail(c, e, 'No se pudo leer quién puede entrar'); }
  });

  app.post('/api/mausbot/access', async (c) => {
    try {
      const b = await body(c); only(b, ['who', 'chatOnly', 'remove']);
      const who = typeof b.who === 'string' ? b.who.trim().toLowerCase() : '';
      if (who.length > 254 || !(EMAIL.test(who) || DOMAIN.test(who))) return c.json({ ok: false, error: 'Usá un email (persona@dominio.com) o un dominio (@dominio.com)' }, 400);
      const cmd = b.remove === true ? `${BIN} access remove ${q(who)}` : `${BIN} access add ${q(who)}${b.chatOnly === true ? ' --chat-only' : ''}`;
      const r = await hostExec(`${cmd} 2>&1`, { user: 'user', timeoutMs: 30_000 });
      return c.json({ ok: r.ok, text: stripAnsi(r.stdout).trim() || (r.ok ? 'Listo' : 'No se pudo cambiar el acceso') });
    } catch (e) { return fail(c, e, 'No se pudo cambiar el acceso'); }
  });

  const readSentinel = async () => {
    const [issues, state] = await Promise.all([
      hostExec(`tail -n 400 ${SENTINEL}/issues.jsonl 2>/dev/null`, { user: 'user', timeoutMs: 15_000 }),
      hostExec(`cat ${SENTINEL}/state.json 2>/dev/null`, { user: 'user', timeoutMs: 15_000 }),
    ]);
    let lastScanAt: number | null = null;
    try { const v = JSON.parse(state.stdout); if (typeof v?.lastScanAt === 'number') lastScanAt = v.lastScanAt; } catch { /* sin escaneos */ }
    return { issues: parseIssues(issues.stdout), lastScanAt };
  };

  app.get('/api/mausbot/sentinel', async (c) => {
    try { return c.json({ ok: true, ...(await readSentinel()) }); }
    catch (e) { return fail(c, e, 'No se pudo leer el diagnóstico'); }
  });

  app.post('/api/mausbot/sentinel/scan', async (c) => {
    try {
      only(await body(c), []);
      const r = await hostExec(`${BIN} sentinel --once --json 2>&1`, { user: 'user', timeoutMs: 150_000 });
      let summary: Record<string, unknown> | null = null;
      try { const v = JSON.parse(stripAnsi(r.stdout).trim().split('\n').filter((l) => l.startsWith('{')).pop() || ''); summary = { added: Number(v.added) || 0, totalIssues: Number(v.totalIssues) || 0, records: v.records && typeof v.records === 'object' ? v.records : null }; } catch { /* salida no JSON */ }
      if (!summary) return c.json({ ok: false, error: stripAnsi(r.stdout).trim().slice(-400) || 'El escaneo no devolvió un resumen' }, 503);
      return c.json({ ok: true, summary, ...(await readSentinel()) });
    } catch (e) { return fail(c, e, 'No se pudo escanear'); }
  });

  app.get('/api/mausbot/logs', async (c) => {
    try {
      const r = await hostExec(`journalctl -u ${UNIT} -n 150 --no-pager 2>&1 | cat`, { user: 'user', timeoutMs: 20_000 });
      return c.json({ ok: r.ok, text: stripAnsi(r.stdout).slice(-40_000) });
    } catch (e) { return fail(c, e, 'No se pudo leer el log'); }
  });
}
