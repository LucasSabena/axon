import { expect, test } from 'bun:test';
import { PasskeyChallenges, cleanPasskeyName, relyingParty } from './passkeys';

const req = (url: string, headers: Record<string, string> = {}) => new Request(url, { headers });

test('relying party follows the public https origin and refuses IPs or plain http', () => {
  expect(relyingParty(req('http://localhost:3000/x', { host: 'ports.example.com', 'x-forwarded-proto': 'https' }))).toEqual({ rpID: 'ports.example.com', origin: 'https://ports.example.com' });
  expect(relyingParty(req('http://localhost:3000/x'))).toEqual({ rpID: 'localhost', origin: 'http://localhost:3000' });
  expect(relyingParty(req('http://100.64.0.1:3000/x'))).toBeNull();
  expect(relyingParty(req('https://100.64.0.1/x'))).toBeNull();
  expect(relyingParty(req('http://axon.lan/x'))).toBeNull();
});

test('passkey challenges are single use, typed and expire', async () => {
  const rp = { rpID: 'a.example', origin: 'https://a.example' };
  const store = new PasskeyChallenges(50);
  const id = store.put({ challenge: 'c1', rp, kind: 'login' });
  expect(store.take(id, 'register')).toBeNull();
  expect(store.take(id, 'login')).toBeNull(); // consumed by the wrong-kind attempt
  const ok = store.put({ challenge: 'c2', rp, kind: 'login' });
  expect(store.take(ok, 'login')?.challenge).toBe('c2');
  expect(store.take(ok, 'login')).toBeNull();
  const late = store.put({ challenge: 'c3', rp, kind: 'register' });
  await Bun.sleep(60);
  expect(store.take(late, 'register')).toBeNull();
  expect(store.take('not-an-id', 'login')).toBeNull();
});

test('passkey names are trimmed, bounded and fall back', () => {
  expect(cleanPasskeyName('  Mi celu\u0000 ', 'x')).toBe('Mi celu');
  expect(cleanPasskeyName('', 'Windows')).toBe('Windows');
  expect(cleanPasskeyName('a'.repeat(100), 'x').length).toBe(60);
});
