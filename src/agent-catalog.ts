import type { Hono } from 'hono';
import { protect } from './storage/http';

// Biblioteca de agentes: el registro público de ACP (Agent Client Protocol),
// el mismo que usan T3 Code y Zed para "agregar un agente con un clic".
// AXON lo usa para descubrir e instalar; las integraciones profundas (cuentas,
// cuotas, consumo) siguen siendo código propio por proveedor, porque cada uno
// guarda su login y su uso de forma distinta.
const REGISTRY_URL = 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json';
const ICON_ORIGIN = 'https://cdn.agentclientprotocol.com/';
const TTL_MS = 6 * 3600_000;
const MAX_BYTES = 2_000_000;

// ACP id → agente que AXON ya conoce (src/agents.ts). Un agente conocido se
// instala con su programa de AXON (el CLI completo), no con el adaptador ACP.
const KNOWN: Record<string, string> = {
  'claude-acp': 'claude', 'codex-acp': 'codex', gemini: 'gemini', opencode: 'opencode', 'opencode-v2': 'opencode',
  'mistral-vibe': 'vibe', 'github-copilot-cli': 'copilot', 'kimi-code': 'kimi', 'qwen-code': 'qwen',
  'factory-droid': 'factory', kiro: 'kiro', goose: 'goose', 'amp-acp': 'amp', cursor: 'cursor', devin: 'devin',
  'antigravity-acp': 'antigravity', 'pi-acp': 'pi',
};

export interface CatalogAgent {
  id: string; name: string; description: string; version: string;
  website?: string; repository?: string; icon?: string; authors: string[];
  distributions: ('binary' | 'npx' | 'uvx')[];
  npxPackage?: string; uvxPackage?: string;
  axonId?: string;
}

const str = (v: unknown, max = 240) => typeof v === 'string' ? v.replace(/[\u0000-\u001f]/g, '').slice(0, max) : '';
const https = (v: unknown) => { const s = str(v, 500); return /^https:\/\/[^\s"'<>]+$/.test(s) ? s : undefined; };
// Paquete npm (@scope/name@version) o PyPI (name==x / name@x): sin espacios,
// sin URLs ni rutas, para que nunca llegue a un comando algo arbitrario.
const NPM_PKG = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(@[A-Za-z0-9._^~<>=-]+)?$/;
const PY_PKG = /^[A-Za-z0-9][A-Za-z0-9._-]*(\[[A-Za-z0-9,._-]+\])?((==|@)[A-Za-z0-9._+-]+)?$/;

export function sanitizeRegistry(raw: unknown): CatalogAgent[] {
  const list = (raw as { agents?: unknown })?.agents;
  if (!Array.isArray(list)) throw new Error('Registro de agentes con formato desconocido');
  const out: CatalogAgent[] = [];
  for (const a of list.slice(0, 400)) {
    if (!a || typeof a !== 'object') continue;
    const r = a as Record<string, any>;
    const id = str(r.id, 80);
    if (!/^[a-z0-9][a-z0-9._-]{0,79}$/.test(id)) continue;
    const dist = (r.distribution && typeof r.distribution === 'object') ? r.distribution : {};
    const npx = str(dist.npx?.package, 200), uvx = str(dist.uvx?.package, 200);
    const icon = https(r.icon);
    out.push({
      id, name: str(r.name, 80) || id, description: str(r.description, 400), version: str(r.version, 40),
      website: https(r.website), repository: https(r.repository),
      icon: icon?.startsWith(ICON_ORIGIN) ? icon : undefined,
      authors: Array.isArray(r.authors) ? r.authors.slice(0, 4).map((x: unknown) => str(x, 80)).filter(Boolean) : [],
      distributions: (['binary', 'npx', 'uvx'] as const).filter((k) => dist[k]),
      npxPackage: NPM_PKG.test(npx) ? npx : undefined,
      uvxPackage: PY_PKG.test(uvx) ? uvx : undefined,
      axonId: KNOWN[id],
    });
  }
  return out.sort((x, y) => x.name.localeCompare(y.name, 'es'));
}

let cache: { at: number; agents: CatalogAgent[] } | null = null;
let inflight: Promise<CatalogAgent[]> | null = null;

export async function catalog(force = false, fetcher: typeof fetch = fetch): Promise<{ agents: CatalogAgent[]; fetchedAt: number; stale: boolean }> {
  if (!force && cache && Date.now() - cache.at < TTL_MS) return { agents: cache.agents, fetchedAt: cache.at, stale: false };
  inflight ??= (async () => {
    const res = await fetcher(REGISTRY_URL, { redirect: 'error', signal: AbortSignal.timeout(10_000), headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`El registro respondió ${res.status}`);
    const text = await res.text();
    if (text.length > MAX_BYTES) throw new Error('Registro demasiado grande');
    const agents = sanitizeRegistry(JSON.parse(text));
    cache = { at: Date.now(), agents };
    return agents;
  })().finally(() => { inflight = null; });
  try {
    const agents = await inflight;
    return { agents, fetchedAt: cache!.at, stale: false };
  } catch (e) {
    // Sin red: la última lectura sirve mejor que un panel vacío.
    if (cache) return { agents: cache.agents, fetchedAt: cache.at, stale: true };
    throw e;
  }
}

export async function catalogEntry(id: string): Promise<CatalogAgent | undefined> {
  return (await catalog()).agents.find((a) => a.id === id);
}

export function registerAgentCatalog(app: Hono) {
  protect(app, '/api/agent-catalog');
  app.get('/api/agent-catalog', async (c) => {
    try {
      const r = await catalog(c.req.query('fresh') === '1');
      return c.json({ ok: true, source: REGISTRY_URL, ...r });
    } catch {
      return c.json({ ok: false, error: 'No se pudo leer el registro de agentes (agentclientprotocol.com). Reintentá en unos minutos.' }, 503);
    }
  });
}
