import type { Hono } from 'hono';
import { serveStatic } from 'hono/bun';
import { LEGACY, SECTIONS } from '../public/navigation-model.js';

// Only known application routes serve the shell. Missing APIs, assets and
// share links retain their own 404/auth behavior.
export function registerNavigationRoutes(app: Hono): void {
  const shell = serveStatic({ path: './public/index.html' });
  app.use('*', async (c, next) => {
    if (Object.values(SECTIONS).some(([p]) => c.req.path === '/respaldos' || c.req.path === '/respaldos/' || c.req.path === p || (p !== '/' && c.req.path === p + '/'))) {
      c.header('CDN-Cache-Control', 'no-store');
      c.header('Cloudflare-CDN-Cache-Control', 'no-store');
    }
    await next();
  });
  for (const alias of ['/respaldos','/respaldos/']) app.get(alias, async(c,next)=>{c.header('Cache-Control','private, no-store');return shell(c,next);});
  // Drop was removed; its device list lives in Configuración → Sesiones.
  for (const old of ['/drop','/drop/']) app.get(old, c => c.redirect('/configuracion?section=sessions', 301));
  // Bots y MausBot se unificaron en IA (/agentes?div=bots&bot=…).
  for (const [old, params] of Object.entries(LEGACY as Record<string, Record<string, string>>)) {
    for (const p of [old, old + '/']) app.get(p, (c) => c.redirect('/agentes?' + new URLSearchParams(params), 302));
  }
  for (const [pathname] of Object.values(SECTIONS) as [string, string][]) {
    app.get(pathname, async (c, next) => { c.header('Cache-Control', 'private, no-store'); return shell(c, next); });
    if (pathname !== '/') app.get(pathname + '/', async (c, next) => { c.header('Cache-Control', 'private, no-store'); return shell(c, next); });
  }
}
