import { getConnInfo } from 'hono/bun';
import type { Context, MiddlewareHandler } from 'hono';

const peers = new WeakMap<object, string>();

// Must run before middleware which replaces c.req.raw: Bun.requestIP accepts
// the original incoming Request, not a reconstructed body-limited Request.
export const captureRequestPeer: MiddlewareHandler = async (c, next) => {
  try { peers.set(c, getConnInfo(c).remote.address || ''); } catch { /* Non-Bun adapters. */ }
  await next();
};

export function requestPeer(c: Context): string {
  const captured = peers.get(c);
  if (captured) return captured;
  try { return getConnInfo(c).remote.address || ''; } catch { return ''; }
}
