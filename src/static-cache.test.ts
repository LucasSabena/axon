import { afterAll, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { AssetVersions } from './static-cache';

const root = await mkdtemp(path.join(tmpdir(), 'axon-static-'));
afterAll(() => rm(root, { recursive: true, force: true }));
const version = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 12);

test('only the fingerprint of the current content can be cached forever', async () => {
  await mkdir(path.join(root, 'vendor'));
  await writeFile(path.join(root, 'vendor/a b.js'), 'one');
  const assets = new AssetVersions(root);
  expect(await assets.matches('/vendor/a%20b.js', version('one'))).toBe(true);
  expect(await assets.matches('/vendor/a%20b.js', version('two'))).toBe(false);
  expect(await assets.matches('/vendor/a%20b.js', undefined)).toBe(false);
  expect(await assets.matches('/vendor/a%20b.js', '5')).toBe(false);

  // A deploy that changes the file retires the old URL at once.
  await writeFile(path.join(root, 'vendor/a b.js'), 'two');
  await utimes(path.join(root, 'vendor/a b.js'), new Date(), new Date(Date.now() + 5000));
  expect(await assets.matches('/vendor/a%20b.js', version('one'))).toBe(false);
  expect(await assets.matches('/vendor/a%20b.js', version('two'))).toBe(true);
});

test('paths outside the public folder and folders never match', async () => {
  await writeFile(path.join(root, '../axon-static-outside.js'), 'x').catch(() => {});
  const assets = new AssetVersions(root);
  expect(await assets.matches('/../axon-static-outside.js', version('x'))).toBe(false);
  expect(await assets.matches('/%2e%2e/axon-static-outside.js', version('x'))).toBe(false);
  expect(await assets.matches('/%zz', version('x'))).toBe(false);
  expect(await assets.matches('/vendor', version('x'))).toBe(false);
  await rm(path.join(root, '../axon-static-outside.js'), { force: true });
});
