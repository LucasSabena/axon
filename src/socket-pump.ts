import type { ServerWebSocket } from 'bun';

// Bun's send() answers -1 when the message was queued but the browser isn't
// keeping up (nothing is lost) and 0 when the socket is gone. Reading on would
// pile up output the user has yet to see; stopping there would freeze the
// terminal. The pump waits for the queue to empty and then goes on.
const waiting = new WeakMap<object, Array<() => void>>();

/** Call from the server's `drain` and `close` websocket handlers. */
export function socketDrained(ws: ServerWebSocket<any>): void {
  const list = waiting.get(ws); if (!list) return;
  waiting.delete(ws); for (const go of list) go();
}
function drained(ws: ServerWebSocket<any>): Promise<void> {
  if (ws.readyState !== WebSocket.OPEN || !ws.getBufferedAmount()) return Promise.resolve();
  return new Promise((resolve) => { const list = waiting.get(ws) || []; list.push(resolve); waiting.set(ws, list); });
}

/** Frames this big are worth compressing: scrollback, large outputs. A key echo isn't. */
const COMPRESS_FROM = 1024;
export async function sendPaced(ws: ServerWebSocket<any>, data: Uint8Array | string): Promise<boolean> {
  if (ws.readyState !== WebSocket.OPEN) return false;
  const sent = typeof data === 'string' ? ws.sendText(data, data.length >= COMPRESS_FROM) : ws.sendBinary(data as Uint8Array<ArrayBuffer>, data.byteLength >= COMPRESS_FROM);
  if (sent === 0 && data.length) return false;
  if (sent < 0) await drained(ws);
  return ws.readyState === WebSocket.OPEN;
}

/** Copies a process's output to the browser at the pace the browser reads it. */
export async function pumpToSocket(stream: ReadableStream<Uint8Array> | undefined, ws: ServerWebSocket<any>): Promise<void> {
  if (!stream) return;
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done || !(await sendPaced(ws, value))) break;
    }
  } catch { /* closed */ } finally { reader.releaseLock(); }
}
