import { expect, test } from 'bun:test';
import net from 'node:net';
import { pumpToSocket, socketDrained } from './socket-pump';

const HANDSHAKE = 'GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n';

test('a slow browser gets the whole output, and the process waits for it', async () => {
  const CHUNKS = 120, SIZE = 100_000; let produced = 0, finished = false;
  const source = () => new ReadableStream<Uint8Array>({
    pull(c) { if (produced === CHUNKS) { c.close(); return; } produced++; c.enqueue(new Uint8Array(SIZE).fill(produced)); },
  }, { highWaterMark: 0 });
  const server = Bun.serve({
    port: 0, hostname: '127.0.0.1', fetch: (r, s) => (s.upgrade(r) ? undefined : new Response('')),
    websocket: { open(ws) { void pumpToSocket(source(), ws).then(() => { finished = true; }); }, message() {}, drain: socketDrained, close: socketDrained },
  });
  const client = net.connect(server.port!, '127.0.0.1'); let received = 0;
  client.on('data', (d) => { received += d.length; }); client.write(HANDSHAKE); client.pause();
  await Bun.sleep(250);
  expect(finished).toBe(false);
  expect(produced).toBeLessThan(CHUNKS); // held back instead of queued in memory
  client.resume();
  for (let i = 0; i < 100 && !finished; i++) await Bun.sleep(20);
  await Bun.sleep(50);
  expect(finished).toBe(true);
  expect(received).toBeGreaterThanOrEqual(CHUNKS * SIZE);
  client.destroy(); server.stop(true);
});

test('closing the browser releases a pump that was waiting', async () => {
  let ended = false;
  const server = Bun.serve({
    port: 0, hostname: '127.0.0.1', fetch: (r, s) => (s.upgrade(r) ? undefined : new Response('')),
    websocket: { open(ws) { void pumpToSocket(new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(200_000)); } }), ws).then(() => { ended = true; }); }, message() {}, drain: socketDrained, close: socketDrained },
  });
  const client = net.connect(server.port!, '127.0.0.1'); client.write(HANDSHAKE); client.pause();
  await Bun.sleep(150); expect(ended).toBe(false);
  client.destroy();
  for (let i = 0; i < 100 && !ended; i++) await Bun.sleep(20);
  expect(ended).toBe(true); server.stop(true);
});
