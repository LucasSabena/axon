import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { registerFilesRoutes } from './files';
import { createSlots } from './file-uploads';

let app: Hono;
let dir: string;
const active = new Set<string>();
beforeEach(async () => {
  dir = await mkdtemp(tmpdir() + '/axon-upload-test-');
  app = new Hono();
  registerFilesRoutes(app);
});
afterEach(async () => {
  for (const id of active) await app.request(`/api/files/upload/${id}`, { method: 'DELETE' });
  active.clear();
  await rm(dir, { recursive: true, force: true });
});
async function init(name: string, size: number, target = dir) {
  const r = await app.request('/api/files/upload/init', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: target, name, size }),
  });
  const data = await r.json();
  if (data.id) active.add(data.id);
  return { r, ...data };
}
const chunk = (id: string, offset: number, body: BodyInit) => app.request(`/api/files/upload/${id}?offset=${offset}`, { method: 'PUT', body });
const finish = (id: string) => app.request(`/api/files/upload/${id}/finish`, { method: 'POST' });

test('uploads 72 MiB in bounded requests and preserves every byte', async () => {
  const size = 72 * 1024 * 1024;
  const u = await init('video.mp4', size);
  expect(u.r.status).toBe(200);
  const expected = createHash('sha256');
  for (let off = 0; off < size; off += u.chunkSize) {
    const bytes = Buffer.alloc(u.chunkSize, off / u.chunkSize);
    expected.update(bytes);
    const r = await chunk(u.id, off, bytes);
    expect(r.status).toBe(200);
    expect((await r.json()).received).toBe(off + u.chunkSize);
  }
  expect((await finish(u.id)).status).toBe(200);
  const file = Bun.file(dir + '/video.mp4');
  expect(file.size).toBe(size);
  const actual = createHash('sha256');
  for await (const bytes of file.stream()) actual.update(bytes);
  expect(actual.digest('hex')).toBe(expected.digest('hex'));
  expect(await readdir(dir)).toEqual(['video.mp4']);
});

test('retries a lost acknowledgement without appending the block twice', async () => {
  const u = await init('retry.bin', 6);
  expect((await chunk(u.id, 0, 'abc')).status).toBe(200);
  const retry = await chunk(u.id, 0, 'abc');
  expect(retry.status).toBe(409);
  expect((await retry.json()).received).toBe(3);
  expect((await finish(u.id)).status).toBe(400);
  expect((await chunk(u.id, 3, 'def')).status).toBe(200);
  expect((await finish(u.id)).status).toBe(200);
  expect((await finish(u.id)).status).toBe(200);
  expect(await readFile(dir + '/retry.bin', 'utf8')).toBe('abcdef');
});

test('consumes the retry body before replying through the proxy', async () => {
  const u = await init('retry.bin', 6);
  await chunk(u.id, 0, 'abc');
  let consumed = 0;
  const retry = new ReadableStream({
    pull(c) {
      consumed++;
      if (consumed <= 3) c.enqueue(new Uint8Array([97]));
      else c.close();
    },
  });
  expect((await chunk(u.id, 0, retry)).status).toBe(409);
  expect(consumed).toBe(4);
  expect((await chunk(u.id, 3, 'def')).status).toBe(200);
  expect((await finish(u.id)).status).toBe(200);
  expect(await readFile(dir + '/retry.bin', 'utf8')).toBe('abcdef');
});

test('failed streams roll back to the last acknowledged block', async () => {
  const u = await init('retry.bin', 6);
  await chunk(u.id, 0, 'abc');
  const stream = new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode('de')); },
    pull(c) { c.error(new Error('connection lost')); },
  });
  const r = await chunk(u.id, 3, stream);
  expect(r.status).toBe(500);
  expect((await r.json()).received).toBe(3);
  expect((await chunk(u.id, 3, 'def')).status).toBe(200);
  expect((await finish(u.id)).status).toBe(200);
  expect(await readFile(dir + '/retry.bin', 'utf8')).toBe('abcdef');
});

test('cancelled overwrite preserves the original and removes temporary files', async () => {
  await writeFile(dir + '/existing.mp4', 'original');
  const u = await init('existing.mp4', 6);
  await chunk(u.id, 0, 'abc');
  expect(await readFile(dir + '/existing.mp4', 'utf8')).toBe('original');
  expect((await app.request(`/api/files/upload/${u.id}`, { method: 'DELETE' })).status).toBe(200);
  expect(await readdir(dir)).toEqual(['existing.mp4']);
  expect(await readFile(dir + '/existing.mp4', 'utf8')).toBe('original');
  expect((await finish(u.id)).status).toBe(404);
});

test('overwrite commits only after all bytes arrive, including empty files and nested folders', async () => {
  await writeFile(dir + '/existing.mp4', 'original');
  const u = await init('existing.mp4', 3);
  await chunk(u.id, 0, 'new');
  expect(await readFile(dir + '/existing.mp4', 'utf8')).toBe('original');
  expect((await finish(u.id)).status).toBe(200);
  expect(await readFile(dir + '/existing.mp4', 'utf8')).toBe('new');
  const empty = await init('empty.txt', 0, dir + '/nested/folder');
  expect((await finish(empty.id)).status).toBe(200);
  expect((await stat(dir + '/nested/folder/empty.txt')).size).toBe(0);
});

test('rejects oversized blocks, extra bytes, unsafe sizes, and invalid paths', async () => {
  const u = await init('blocks.bin', 10 * 1024 * 1024);
  expect((await chunk(u.id, 0, Buffer.alloc(u.chunkSize + 1))).status).toBe(500);
  expect((await chunk(u.id, 0, 'abc')).status).toBe(200);
  const small = await init('small.bin', 1);
  expect((await chunk(small.id, 0, 'ab')).status).toBe(500);
  expect((await chunk(small.id, 0, 'a')).status).toBe(200);
  expect((await finish(small.id)).status).toBe(200);
  expect((await init('../escape', 0)).r.status).toBe(400);
  expect((await init('bad', 1.5)).r.status).toBe(400);
  expect((await init('bad', -1)).r.status).toBe(400);
  expect((await init('bad', Number.MAX_SAFE_INTEGER + 1)).r.status).toBe(400);
  expect((await init('bad', 0, '/bin')).r.status).toBe(403);
});

test('serializes writes and waits for an active block before cancellation', async () => {
  const u = await init('concurrent.bin', 6);
  let controller!: ReadableStreamDefaultController;
  let started!: () => void;
  const ready = new Promise<void>((r) => { started = r; });
  const body = new ReadableStream({ start(c) { controller = c; }, pull() { started(); } });
  const first = chunk(u.id, 0, body);
  await ready;
  expect((await chunk(u.id, 0, 'def')).status).toBe(409);
  expect((await finish(u.id)).status).toBe(409);
  const cancel = app.request(`/api/files/upload/${u.id}`, { method: 'DELETE' });
  controller.enqueue(new TextEncoder().encode('abc'));
  controller.close();
  await first;
  expect((await cancel).status).toBe(200);
  expect(await readdir(dir)).toEqual([]);
});

test('rechecks symlink destinations at completion', async () => {
  const u = await init('video.mp4', 3);
  await chunk(u.id, 0, 'abc');
  await symlink('/etc/hostname', dir + '/video.mp4');
  expect((await finish(u.id)).status).toBe(403);
});

type Entry = { path: string; data: string | Buffer; overwrite?: boolean; size?: number };
function packet(entries: Entry[]) {
  const bodies = entries.map((e) => Buffer.from(e.data as any));
  const header = Buffer.from(JSON.stringify({ files: entries.map((e, i) => ({ path: e.path, size: e.size ?? bodies[i]!.length, overwrite: e.overwrite ?? false })) }));
  const length = Buffer.alloc(4); length.writeUInt32BE(header.length);
  return Buffer.concat([length, header, ...bodies]);
}
async function batch(entries: Entry[] | Buffer, target = dir) {
  const r = await app.request(`/api/files/upload-batch?path=${encodeURIComponent(target)}`, { method: 'PUT', body: new Uint8Array(Buffer.isBuffer(entries) ? entries : packet(entries)) });
  return { status: r.status, ...(await r.json()) };
}
const tree = async () => (await readdir(dir, { recursive: true })).sort();

test('a packet creates folders and writes every file byte for byte, leaving no staging files', async () => {
  const binary = Buffer.from(Array.from({ length: 4096 }, (_, i) => i % 256));
  const r = await batch([
    { path: 'proyecto/a.txt', data: 'uno' },
    { path: 'proyecto/sub/más profundo/ñandú .bin', data: binary },
    { path: 'proyecto/sub/vacio', data: '' },
    { path: `proyecto/it's "raro" $(x).txt`, data: 'dos' },
  ]);
  expect(r.status).toBe(200);
  expect(r.results.map((x: any) => [x.ok, x.created])).toEqual([[true, true], [true, true], [true, true], [true, true]]);
  expect(await readFile(dir + '/proyecto/a.txt', 'utf8')).toBe('uno');
  expect(await readFile(dir + '/proyecto/sub/más profundo/ñandú .bin')).toEqual(binary);
  expect((await stat(dir + '/proyecto/sub/vacio')).size).toBe(0);
  expect(r.results[3].path).toBe(`${dir}/proyecto/it's "raro" $(x).txt`);
  expect((await tree()).filter((n) => String(n).includes('.axon-upload'))).toEqual([]);
});

test('never replaces a file without overwrite, and accepts a repeated packet', async () => {
  await writeFile(dir + '/propio.txt', 'original');
  const first = await batch([{ path: 'propio.txt', data: 'otro' }, { path: 'nuevo.txt', data: 'n' }]);
  expect(first.results[0].ok).toBe(false);
  expect(first.results[1].created).toBe(true);
  expect(await readFile(dir + '/propio.txt', 'utf8')).toBe('original');
  const again = await batch([{ path: 'nuevo.txt', data: 'n' }]);
  expect(again.results[0]).toMatchObject({ ok: true, created: false });
  const forced = await batch([{ path: 'propio.txt', data: 'otro', overwrite: true }]);
  expect(forced.results[0].ok).toBe(true);
  expect(await readFile(dir + '/propio.txt', 'utf8')).toBe('otro');
  expect(await tree()).toEqual(['nuevo.txt', 'propio.txt']);
});

test('a bad file fails alone and cannot leave the destination', async () => {
  await writeFile(dir + '/archivo', 'x');
  await mkdir(dir + '/carpeta');
  const r = await batch([
    { path: '../escape.txt', data: 'x' }, { path: '/etc/escape', data: 'x' }, { path: 'a//b', data: 'x' }, { path: 'a/..', data: 'x' }, { path: 'con\\barra', data: 'x' },
    { path: 'archivo/hijo.txt', data: 'x' }, { path: 'carpeta', data: 'x', overwrite: true }, { path: 'bien.txt', data: 'ok' },
  ]);
  expect(r.status).toBe(200);
  expect(r.results.map((x: any) => x.ok)).toEqual([false, false, false, false, false, false, false, true]);
  expect(await readFile(dir + '/bien.txt', 'utf8')).toBe('ok');
  expect(await readFile(dir + '/archivo', 'utf8')).toBe('x');
  expect(await tree()).toEqual(['archivo', 'bien.txt', 'carpeta']);
});

test('links cannot redirect writes outside the allowed roots or through an existing link', async () => {
  await symlink('/proc', dir + '/fuera');
  await writeFile(dir + '/destino-real', 'intacto');
  await symlink(dir + '/destino-real', dir + '/enlace');
  const r = await batch([{ path: 'fuera/x', data: 'x' }, { path: 'enlace', data: 'nuevo', overwrite: true }]);
  expect(r.results[0].ok).toBe(false);
  expect(r.results[1].ok).toBe(true);
  // The link itself is replaced; whatever it pointed to is left alone.
  expect(await readFile(dir + '/destino-real', 'utf8')).toBe('intacto');
  expect(await readFile(dir + '/enlace', 'utf8')).toBe('nuevo');
});

test('rejects malformed, truncated and oversized packets without writing anything', async () => {
  const good = packet([{ path: 'a', data: 'abc' }]);
  for (const bad of [Buffer.from('no es un paquete'), good.subarray(0, good.length - 1), Buffer.concat([good, Buffer.from('z')]),
    packet([{ path: 'a', data: 'abc', size: 2 }]), packet([]), packet(Array.from({ length: 501 }, (_, i) => ({ path: 'f' + i, data: '' })))]) {
    expect((await batch(bad)).status).toBe(400);
  }
  expect((await batch([{ path: 'gigante', data: Buffer.alloc(8 * 1024 * 1024 + 1) }])).status).toBe(400);
  expect((await batch(Buffer.alloc(13 * 1024 * 1024))).status).toBe(413);
  expect((await batch([{ path: 'a', data: 'a' }], '/proc')).status).toBe(403);
  expect(await tree()).toEqual([]);
});

test('writes a full packet of 500 files', async () => {
  const r = await batch(Array.from({ length: 500 }, (_, i) => ({ path: `lote/d${i % 20}/f${i}.txt`, data: String(i) })));
  expect(r.status).toBe(200);
  expect(r.results.every((x: any) => x.ok && x.created)).toBe(true);
  expect(await readFile(dir + '/lote/d19/f499.txt', 'utf8')).toBe('499');
});

test('only a fixed number of packets are processed at once', async () => {
  const slot = createSlots(2);
  let running = 0, peak = 0;
  await Promise.all(Array.from({ length: 9 }, (_, i) => slot(async () => {
    peak = Math.max(peak, ++running);
    await new Promise((r) => setTimeout(r, 5));
    running--;
    if (i === 3) throw new Error('falla');
  }).catch(() => {})));
  expect(peak).toBe(2);
  expect(await slot(async () => 'libre')).toBe('libre');
});
