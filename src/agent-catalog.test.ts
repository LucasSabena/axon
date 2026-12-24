import { expect, test } from 'bun:test';
import { catalog, sanitizeRegistry } from './agent-catalog';

test('sanitizes the ACP registry and maps known agents', () => {
  const agents = sanitizeRegistry({ agents: [
    { id: 'mistral-vibe', name: 'Mistral Vibe', icon: 'https://cdn.agentclientprotocol.com/registry/v1/latest/mistral-vibe.svg', distribution: { binary: {} } },
    { id: 'cline', name: 'Cline', website: 'javascript:alert(1)', distribution: { npx: { package: 'cline@3.0.76' } } },
    { id: 'evil', name: 'Evil', icon: 'https://evil.example/x.svg', distribution: { npx: { package: 'x; rm -rf /' }, uvx: { package: 'ok-pkg==1.0' } } },
    { id: '../bad', name: 'Bad' },
  ] });
  expect(agents.map(a => a.id)).toEqual(['cline', 'evil', 'mistral-vibe']);
  const [cline, evil, vibe] = agents;
  expect(vibe.axonId).toBe('vibe');
  expect(vibe.icon).toContain('cdn.agentclientprotocol.com');
  expect(cline.npxPackage).toBe('cline@3.0.76');
  expect(cline.website).toBeUndefined();
  expect(evil.npxPackage).toBeUndefined();
  expect(evil.uvxPackage).toBe('ok-pkg==1.0');
  expect(evil.icon).toBeUndefined();
});

test('keeps the last good read when the registry is down', async () => {
  const ok = (async () => new Response(JSON.stringify({ agents: [{ id: 'goose', name: 'goose', distribution: { binary: {} } }] }))) as unknown as typeof fetch;
  const down = (async () => { throw new Error('offline'); }) as unknown as typeof fetch;
  expect((await catalog(true, ok)).agents[0].axonId).toBe('goose');
  const stale = await catalog(true, down);
  expect(stale.stale).toBe(true);
  expect(stale.agents).toHaveLength(1);
});
