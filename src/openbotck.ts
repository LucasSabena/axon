/* OpenBot (CopilotKit): instancia de prueba que corre en Docker en el host
 * (~/openbotck-server, container "openbot-ck", 127.0.0.1:3021).
 * Estado del container, salud HTTP, configuración del .env (claves enmascaradas),
 * acciones de Docker y logs. Igual que openbot.ts: solo comandos fijos del host;
 * lo que viene del navegador se valida con expresiones cerradas y se cita. */
import type { Hono } from 'hono';
import { hostExec } from './host';
import { body, only, protect } from './storage/http';
import { MaintenanceError } from './storage/types';
import { q, stripAnsi } from './openbot-shared';

export const DIR = '~/openbotck-server';
export const CONTAINER = 'openbot-ck';
const PORT = 3021;

/* Claves del .env que AXON puede mostrar (no secretas) y editar.
 * Las secretas se reportan solo como booleano "está seteada". */
export const SECRET_KEYS = ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GOOGLE_API_KEY', 'CPK_INTELLIGENCE_API_KEY', 'KEY_ENCRYPTION_KEY', 'OPENBOT_INSTALL_TOKEN'] as const;
export const EDITABLE: Record<string, { secret: boolean; hint: string }> = {
  OPENAI_API_KEY: { secret: true, hint: 'API key de OpenAI, o del endpoint compatible si usás OPENAI_BASE_URL' },
  ANTHROPIC_API_KEY: { secret: true, hint: 'API key de Anthropic (requiere BOT_PROVIDER=anthropic)' },
  GOOGLE_API_KEY: { secret: true, hint: 'API key de Google AI (requiere BOT_PROVIDER=google)' },
  CPK_INTELLIGENCE_API_KEY: { secret: true, hint: 'Clave cpk-… del proyecto en intelligence.copilotkit.ai → API Keys' },
  OPENBOT_INSTALL_TOKEN: { secret: true, hint: 'Token de instalación (lo genera la instalación; el browser entra una vez con la URL de Resumen)' },
  BOT_PROVIDER: { secret: false, hint: 'openai (default), anthropic o google' },
  BOT_MODEL: { secret: false, hint: 'Modelo de los bots (default por provider: gpt-5.5, claude-sonnet-5-5, gemini-2.5-flash)' },
  OPENAI_BASE_URL: { secret: false, hint: 'Endpoint compatible OpenAI, si el modelo no viene de OpenAI directa' },
};
const KEY_RE = /^[A-Za-z0-9_.-]{8,240}$/;
const URL_RE = /^https?:\/\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]{4,240}$/;
const PROVIDERS = ['openai', 'anthropic', 'google'] as const;

export interface OpenBotCKEnv {
  present: boolean;
  secrets: Record<string, boolean>;
  values: Record<string, string>;
  missing: string[]; // requisitos de arranque que faltan
}

/** Lee el .env del host y devuelve el estado de sus claves sin exponer secretos. */
export function parseEnv(text: string): OpenBotCKEnv {
  const out: OpenBotCKEnv = { present: false, secrets: {}, values: {}, missing: [] };
  const seen = new Map<string, string>();
  for (const line of text.split('\n')) {
    const m = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
    if (m) seen.set(m[1], m[2]);
  }
  if (seen.size) out.present = true;
  for (const k of SECRET_KEYS) out.secrets[k] = !!(seen.get(k) || '').trim();
  for (const [k, def] of Object.entries(EDITABLE)) if (!def.secret) out.values[k] = (seen.get(k) || '').trim();
  const provider = (seen.get('BOT_PROVIDER') || 'openai').trim();
  const keyFor: Record<string, string> = { openai: 'OPENAI_API_KEY', anthropic: 'ANTHROPIC_API_KEY', google: 'GOOGLE_API_KEY' };
  if (!out.secrets.CPK_INTELLIGENCE_API_KEY) out.missing.push('CPK_INTELLIGENCE_API_KEY (cuenta CopilotKit / Intelligence)');
  if (!out.secrets[keyFor[provider] || 'OPENAI_API_KEY']) out.missing.push(`${keyFor[provider] || 'OPENAI_API_KEY'} (model key, BOT_PROVIDER=${provider})`);
  return out;
}

/** Reescribe claves del .env: devuelve el texto nuevo a partir del actual. */
export function applyEnv(text: string, changes: Record<string, string>): string {
  const lines = text.replace(/\r/g, '').split('\n');
  for (const [key, value] of Object.entries(changes)) {
    const re = new RegExp(`^${key}=`);
    const idx = lines.findIndex((l) => re.test(l));
    if (idx >= 0) lines[idx] = `${key}=${value}`;
    else {
      const last = lines.map((l, i) => (l ? -1 : i)).filter((i) => i >= 0).pop() ?? lines.length - 1;
      lines.splice(last, 0, `${key}=${value}`);
    }
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\s+$/, '\n');
}

export function registerOpenBotCK(app: Hono) {
  protect(app, '/api/openbotck', 300_000);
  const fail = (c: any, e: unknown, fallback: string) => {
    if (e instanceof MaintenanceError) return e.getResponse();
    return c.json({ ok: false, error: fallback }, 503);
  };

  app.get('/api/openbotck/status', async (c) => {
    try {
      const cmd = [
        `docker inspect ${CONTAINER} --format '{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}|{{.Config.Image}}|{{.State.StartedAt}}|{{.RestartCount}}' 2>/dev/null || echo 'missing'`,
        `echo '@@ENV'; sed -E 's/^(KEY_ENCRYPTION_KEY|OPENBOT_INSTALL_TOKEN|.*API_KEY)=.*/\\1=<set>/I' ${DIR}/.env 2>/dev/null`,
        `echo '@@HEALTH'; curl -s -o /dev/null -w '%{http_code}' --max-time 4 http://127.0.0.1:${PORT}/ || echo 000`,
        `echo '@@REFUSAL'; docker logs --tail 15 ${CONTAINER} 2>&1 | grep -iE 'refus|missing|required|must be set' | tail -n 3`,
        `echo '@@ENTER'; T=$(grep '^OPENBOT_INSTALL_TOKEN=' ${DIR}/.env 2>/dev/null | cut -d= -f2); test -n "$T" && echo "http://127.0.0.1:${PORT}/api/install/enter?token=$T&to=/"`,
      ].join('; ');
      const r = await hostExec(cmd, { user: 'user', timeoutMs: 30_000 });
      const parts = r.stdout.split(/^@@(\w+)$/m);
      const sections: Record<string, string> = { HEAD: parts[0] };
      for (let i = 1; i < parts.length; i += 2) sections[parts[i]] = (parts[i + 1] || '').replace(/^\n/, '');
      const head = sections.HEAD.trim().split('\n')[0] || 'missing';
      const [state, health, image, startedAt, restarts] = head.split('|');
      const container = head === 'missing' ? { exists: false } : { exists: true, state, health: health || null, image, startedAt, restarts: Number(restarts) || 0 };
      const env = parseEnv(sections.ENV || '');
      const httpCode = (sections.HEALTH || '').trim();
      const online = httpCode.startsWith('2');
      const refusal = stripAnsi((sections.REFUSAL || '').trim()).split('\n').filter(Boolean).slice(-3);
      const enterUrl = (sections.ENTER || '').trim() || null;
      return c.json({ ok: true, container, env, online, httpCode: httpCode || null, refusal, url: `http://127.0.0.1:${PORT}`, enterUrl });
    } catch (e) { return fail(c, e, 'No se pudo leer el estado de OpenBot (CopilotKit)'); }
  });

  app.get('/api/openbotck/logs', async (c) => {
    try {
      const r = await hostExec(`docker logs --tail 250 ${CONTAINER} 2>&1 | tail -n 200`, { user: 'user', timeoutMs: 20_000 });
      return c.json({ ok: true, text: stripAnsi(r.stdout).slice(-40_000) });
    } catch (e) { return fail(c, e, 'No se pudo leer el log'); }
  });

  app.get('/api/openbotck/config', async (c) => {
    try {
      const r = await hostExec(`cat ${DIR}/.env 2>/dev/null`, { user: 'user', timeoutMs: 10_000 });
      const env = parseEnv(r.stdout);
      // El texto completo del .env, con los secretos tapados, para editar a mano.
      const masked = r.stdout.split('\n').map((l) => l.replace(/^([A-Z][A-Z0-9_]*(?:API_KEY|ENCRYPTION_KEY))=.+$/, '$1=·····')).join('\n');
      return c.json({ ok: true, env, text: env.present ? masked : '' });
    } catch (e) { return fail(c, e, 'No se pudo leer la configuración'); }
  });

  app.post('/api/openbotck/config', async (c) => {
    try {
      const b = await body(c);
      const allowed = Object.keys(EDITABLE);
      only(b, allowed);
      const changes: Record<string, string> = {};
      for (const [k, v] of Object.entries(b)) {
        if (typeof v !== 'string') throw new MaintenanceError(`Valor no válido para ${k}`, 400);
        const value = v.trim();
        if (value === '') continue; // vacío = no tocar
        if (k === 'BOT_PROVIDER' && !(PROVIDERS as readonly string[]).includes(value)) throw new MaintenanceError('BOT_PROVIDER debe ser openai, anthropic o google', 400);
        else if (EDITABLE[k]?.secret && !KEY_RE.test(value)) throw new MaintenanceError(`El valor de ${k} no parece una clave válida`, 400);
        else if (EDITABLE[k] && !EDITABLE[k].secret && !URL_RE.test(value) && !/^[A-Za-z0-9_.\/:-]{1,120}$/.test(value)) throw new MaintenanceError(`El valor de ${k} no es válido`, 400);
        changes[k] = value.replace(/[`$\\]/g, '');
      }
      if (!Object.keys(changes).length) throw new MaintenanceError('Nada que guardar', 400);
      // Se reescribe el .env completo desde b64 (sin interpolar nada en el shell).
      const read = await hostExec(`cat ${DIR}/.env 2>/dev/null`, { user: 'user', timeoutMs: 10_000 });
      if (!parseEnv(read.stdout).present) throw new MaintenanceError('No encontré el .env de OpenBot (CopilotKit)', 503);
      const next = applyEnv(read.stdout, changes);
      const b64 = Buffer.from(next).toString('base64');
      const write = `cd ${DIR} && printf %s ${q(b64)} | base64 -d > .env.new && chmod 600 .env.new && mv .env.new .env`;
      const r2 = await hostExec(write, { user: 'user', timeoutMs: 10_000 });
      if (!r2.ok) throw new MaintenanceError('No se pudo escribir el .env', 503);
      return c.json({ ok: true, saved: Object.keys(changes) });
    } catch (e) { return fail(c, e, 'No se pudo guardar la configuración'); }
  });

  app.post('/api/openbotck/action', async (c) => {
    try {
      const b = await body(c); only(b, ['action']);
      const action = b.action;
      if (!['start', 'stop', 'restart'].includes(String(action))) throw new MaintenanceError('Acción no válida', 400);
      const cmds: Record<string, string> = {
        start: `cd ${DIR} && docker compose up -d`,
        stop: `docker stop -t 60 ${CONTAINER}`,
        restart: `docker restart -t 60 ${CONTAINER}`,
      };
      const r = await hostExec(cmds[String(action)], { user: 'user', timeoutMs: 120_000 });
      return c.json({ ok: r.ok, message: r.ok ? 'Listo' : stripAnsi(r.stderr || r.stdout).split('\n').filter(Boolean).slice(-2).join(' · ') || 'No se pudo ejecutar' });
    } catch (e) { return fail(c, e, 'No se pudo ejecutar la acción'); }
  });
}
