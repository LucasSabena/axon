import { expect, test } from 'bun:test';
import { Hono } from 'hono';
import { boundedRequestBody, requestBodyLimit } from './request-body';
import { captureRequestPeer, requestPeer } from './request-peer';

test('retains the real peer after bounded body reconstruction on Bun', async () => {
  const app = new Hono(); app.use('*', captureRequestPeer); app.use('*', boundedRequestBody);
  app.post('/axon-analytics/event', async c => c.json({peer:requestPeer(c), body:await c.req.text()}));
  const server = Bun.serve({hostname:'127.0.0.1',port:0,fetch:app.fetch});
  try {
    const response = await fetch(`http://127.0.0.1:${server.port}/axon-analytics/event`,{method:'POST',body:'fixture'});
    expect(await response.json()).toEqual({peer:'127.0.0.1',body:'fixture'});
  } finally { server.stop(true); }
});

test('streamed control bodies are capped in bytes before any handler buffers or parses them', async () => {
  const app = new Hono(); let handled = 0, cancelled = false, chunks = 0;
  app.use('*', boundedRequestBody);
  app.post('/api/login', async c => { handled++; return c.json({ text: await c.req.text() }); });
  const stream = new ReadableStream({ pull(c) { chunks++; c.enqueue(new Uint8Array(4096)); }, cancel() { cancelled = true; } });
  const response = await app.request('/api/login', { method: 'POST', body: stream });
  expect(response.status).toBe(413); expect(handled).toBe(0); expect(cancelled).toBe(true); expect(chunks).toBeLessThanOrEqual(4);
});

test('declared lengths cannot bypass actual byte bounds and small JSON remains available to handlers', async () => {
  const app = new Hono(); let handled = 0;
  app.use('*', boundedRequestBody);
  app.post('/api/login', async c => { handled++; return c.json(await c.req.json()); });
  const bad = await app.request('/api/login', { method: 'POST', headers: { 'content-length': '1' }, body: 'x'.repeat(8193) });
  expect(bad.status).toBe(413); expect(handled).toBe(0);
  const good = await app.request('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'fixture', password: 'contraseña' }) });
  expect(await good.json()).toEqual({ username: 'fixture', password: 'contraseña' }); expect(handled).toBe(1);
});

test('public shares and pairing have small limits; chunked uploads remain streamed with their existing per-block bounds', async () => {
  for (const route of ['/pair', '/s/id/unlock', '/s/id/activity', '/api/onboarding/setup', '/api/auth/password']) expect(requestBodyLimit(route, 'POST')).toBe(8192);
  const app = new Hono(); let sameBody = false;
  const stream = new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1, 2, 3])); c.close(); } });
  app.use('*', boundedRequestBody);
  expect(requestBodyLimit('/api/files/upload-batch', 'PUT')).toBeNull();
  expect(requestBodyLimit('/api/files/upload-batch', 'POST')).toBe(8 * 1024 * 1024);
  app.put('/api/files/upload/id', c => { sameBody = c.req.raw.body === stream; return c.body(c.req.raw.body); });
  const response = await app.request('/api/files/upload/id', { method: 'PUT', body: stream });
  expect(sameBody).toBe(true); expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([1, 2, 3]);
  for (const route of ['/api/files/upload/id', '/api/library/upload/id', '/api/v1/cloud/uploads/id']) expect(requestBodyLimit(route, 'PUT')).toBeNull();
  expect(requestBodyLimit('/api/library/upload/init', 'POST')).toBe(8 * 1024 * 1024);
  // Public upload links stream blocks without /api cookie auth; their
  // control endpoints stay small so an anonymous JSON body can't buffer RAM.
  expect(requestBodyLimit('/u/token/up/uid', 'PUT')).toBeNull();
  expect(requestBodyLimit('/u/token/up/init', 'POST')).toBe(16384);
  expect(requestBodyLimit('/u/token/unlock', 'POST')).toBe(16384);
  expect(requestBodyLimit('/u/token/up/uid/finish', 'POST')).toBe(16384);
});

test('interrupted bodies fail visibly without invoking a mutation', async () => {
  const app = new Hono(); let handled = 0;
  app.use('*', boundedRequestBody); app.post('/pair', c => { handled++; return c.json({ ok: true }); });
  const body = new ReadableStream({ start(c) { c.error(new Error('fixture disconnect')); } });
  expect((await app.request('/pair', { method: 'POST', body })).status).toBe(400); expect(handled).toBe(0);
});
