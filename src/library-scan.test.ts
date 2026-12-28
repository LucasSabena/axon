import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { scanRoot, type FolderSource, type LibraryTree } from './library-scan';

let base = '';
beforeAll(async () => { base = await realpath(await mkdtemp(path.join(tmpdir(), 'axon-scan-'))); });
afterAll(async () => { await rm(base, { recursive: true, force: true }); });

const media = (name: string) => /\.(png|mp4)$/.test(name);
const source = (extra: Partial<FolderSource<string>> = {}): FolderSource<string> => ({
  toContainer: (p) => p,
  available: async () => {},
  skip: (name) => name === 'node_modules',
  wantsFile: media,
  wantsLink: media,
  acceptLink: async (p) => { try { return (await realpath(p)).startsWith(base) && (await stat(p)).isFile(); } catch { return false; } },
  // Uneven delays: the order things finish in must not matter.
  read: async (p) => { await Bun.sleep(Math.random() * 3); const st = await stat(p).catch(() => null); return st?.isFile() ? `${p}:${st.size}` : null; },
  ...extra,
});
async function scan(roots: string[], max = 1000, from = source()) {
  const tree: LibraryTree<string> = { files: new Map(), folders: new Map(), parts: [] }, visited = new Set<string>();
  for (const root of roots) await scanRoot(root, from, tree, visited, max);
  return tree;
}
// The previous implementation: one folder at a time.
async function reference(roots: string[], max = 1000) {
  const from = source(), files = new Map<string, string>(), folders: string[] = [], parts: string[] = [], visited = new Set<string>();
  for (const root of roots) {
    const stack = [root.replace(/\/+$/, '')];
    while (stack.length && files.size < max) {
      const dir = stack.pop()!, st = await stat(dir), key = `${st.dev}:${st.ino}`;
      if (visited.has(key)) continue;
      visited.add(key); folders.push(dir);
      const found: string[] = [], links: string[] = [];
      for (const e of await readdir(dir, { withFileTypes: true })) {
        const p = `${dir}/${e.name}`;
        if (e.name.startsWith('.')) { if (e.name.endsWith('.axonpart')) parts.push(p); continue; }
        if (e.isDirectory()) { if (!from.skip(e.name, p)) stack.push(p); }
        else if (e.isSymbolicLink() && media(e.name)) links.push(p);
        else if (e.isFile() && media(e.name) && !files.has(p)) found.push(p);
      }
      for (const p of links) if (await from.acceptLink(p)) found.push(p);
      for (const p of found) { const value = await from.read(p); if (value) files.set(p, value); }
    }
  }
  return { files: [...files], folders, parts };
}
const shape = (tree: LibraryTree<string>) => ({ files: [...tree.files], folders: [...tree.folders.keys()], parts: tree.parts });

async function fixture(name: string) {
  const root = path.join(base, name);
  for (let i = 0; i < 40; i++) {
    const dir = path.join(root, `c${i % 5}`, `d${i % 7}`, `e${i}`);
    await mkdir(dir, { recursive: true });
    for (let f = 0; f < i % 11; f++) await writeFile(path.join(dir, `f${f}.${f % 3 ? 'png' : 'txt'}`), 'x'.repeat(f));
  }
  await mkdir(path.join(root, 'node_modules/p'), { recursive: true }); await writeFile(path.join(root, 'node_modules/p/no.png'), '');
  await mkdir(path.join(root, '.oculta')); await writeFile(path.join(root, '.oculta/no.png'), '');
  await writeFile(path.join(root, 'c0/.subida.axonpart'), '');
  await symlink(path.join(root, 'c1/d1/e1'), path.join(root, 'carpeta-enlazada'));
  await symlink('/etc/hostname', path.join(root, 'afuera.png')); await symlink('no-existe', path.join(root, 'roto.png'));
  await writeFile(path.join(root, 'real.png'), 'real'); await symlink('real.png', path.join(root, 'c2/enlace.png')); await symlink(path.join(root, 'real.png'), path.join(root, 'enlace.png'));
  return root;
}

test('reads the same library in the same order as one folder at a time', async () => {
  const root = await fixture('completa');
  for (const roots of [[root], [root + '/'], [path.join(root, 'c3'), root], [root, path.join(root, 'c3')]]) {
    const expected = await reference(roots);
    expect(expected.files.length).toBeGreaterThan(100);
    for (let run = 0; run < 3; run++) expect(shape(await scan(roots))).toEqual(expected);
  }
  const files = [...(await scan([root])).files.keys()];
  expect(files).toContain(path.join(root, 'enlace.png'));
  expect(files.some((p) => /node_modules|oculta|afuera|roto|carpeta-enlazada/.test(p))).toBe(false);
}, 20_000);

test('a full library stops at the same place every time', async () => {
  const root = await fixture('tope');
  for (const max of [1, 7, 30, 55, 90]) for (let run = 0; run < 4; run++) expect(shape(await scan([root], max))).toEqual(await reference([root], max));
}, 20_000);

test('each folder carries its identity and unreadable or disconnected ones are left out', async () => {
  const root = await fixture('discos'), gone = path.join(root, 'c1');
  const tree = await scan([root, path.join(base, 'no-existe')], 1000, source({ available: async (dir) => { if (dir === gone) throw new Error('desconectado'); } }));
  const st = await stat(root);
  expect(tree.folders.get(root)).toBe(`${st.dev}:${st.ino}`);
  expect([...tree.files.keys(), ...tree.folders.keys()].some((p) => p.startsWith(gone))).toBe(false);
  expect(tree.files.size).toBeGreaterThan(50);
}, 20_000);

test('disk operations in flight stay bounded', async () => {
  const root = path.join(base, 'limite'); await mkdir(root);
  await Promise.all(Array.from({ length: 600 }, (_, i) => writeFile(path.join(root, `${i}.png`), '')));
  let now = 0, peak = 0;
  const tree = await scan([root], 1000, source({ read: async (p) => { peak = Math.max(peak, ++now); await Bun.sleep(1); now--; return p; } }));
  expect(tree.files.size).toBe(600);
  expect(peak).toBeGreaterThan(8); expect(peak).toBeLessThanOrEqual(64);
}, 20_000);
