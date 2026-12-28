import { readdir, stat } from 'node:fs/promises';

// Reading a library is tens of thousands of short disk waits. One after the
// other they add up to a minute when the server is busy, so folders and files
// are read in parallel. The tree is then walked in a fixed order, which makes
// the result independent of what finished first.

export interface FolderSource<T> {
  toContainer(p: string): string;
  /** Rejects while the disk holding the folder is disconnected. */
  available(dir: string): Promise<unknown>;
  /** Folders left out, by name and path. */
  skip(name: string, p: string): boolean;
  wantsFile(name: string): boolean;
  wantsLink(name: string): boolean;
  /** Whether a link may be listed (it must resolve inside the library). */
  acceptLink(p: string): Promise<boolean>;
  read(p: string): Promise<T | null>;
}

interface Folder<T> {
  identity: string;
  folders: string[];
  files: string[];
  values: (T | null)[];
  parts: string[];
}
interface Trail { identity: string; parent: Trail | null }

export interface LibraryTree<T> {
  /** Path → what `read` returned, in walk order. */
  files: Map<string, T>;
  /** Folder → device and inode, in walk order. */
  folders: Map<string, string>;
  /** Unfinished uploads found on the way. */
  parts: string[];
}

// Together these keep up to 64 operations waiting, like the previous scan did
// inside one folder: other requests share the same disk threads.
const READERS = 16;
const FILES_PER_READER = 4;

async function readFolders<T>(root: string, source: FolderSource<T>, visited: ReadonlySet<string>, maxFiles: number): Promise<Map<string, Folder<T>>> {
  const tree = new Map<string, Folder<T>>();
  const jobs: (() => Promise<void>)[] = [];
  let files = 0;

  const readFiles = (folder: Folder<T>, from: number, to: number, links: boolean) => {
    for (let at = from; at < to; at += FILES_PER_READER) jobs.push(async () => {
      await Promise.all(folder.files.slice(at, Math.min(at + FILES_PER_READER, to)).map(async (p, i) => {
        folder.values[at + i] = !links || await source.acceptLink(p) ? await source.read(p) : null;
      }));
    });
  };
  const readFolder = (dir: string, parent: Trail | null) => async () => {
    if (files >= maxFiles) return;
    let identity: string, entries;
    try {
      await source.available(dir);
      const st = await stat(source.toContainer(dir));
      identity = `${st.dev}:${st.ino}`;
      if (visited.has(identity)) return;
      // A folder mounted inside itself would never end.
      for (let t = parent; t; t = t.parent) if (t.identity === identity) return;
      entries = await readdir(source.toContainer(dir), { withFileTypes: true });
    } catch { return; }
    const folder: Folder<T> = { identity, folders: [], files: [], values: [], parts: [] };
    const links: string[] = [];
    for (const entry of entries) {
      const p = `${dir}/${entry.name}`;
      if (entry.name.startsWith('.')) {
        if (entry.name.endsWith('.axonpart')) folder.parts.push(p);
      } else if (entry.isDirectory()) {
        if (!source.skip(entry.name, p)) folder.folders.push(p);
      } else if (entry.isSymbolicLink()) {
        if (source.wantsLink(entry.name)) links.push(p);
      } else if (entry.isFile() && source.wantsFile(entry.name)) folder.files.push(p);
    }
    tree.set(dir, folder);
    const trail = { identity, parent }, regular = folder.files.length;
    folder.files.push(...links);
    files += folder.files.length;
    for (const p of folder.folders) jobs.push(readFolder(p, trail));
    readFiles(folder, 0, regular, false);
    readFiles(folder, regular, folder.files.length, true);
  };

  jobs.push(readFolder(root, null));
  let running = 0;
  await new Promise<void>((resolve, reject) => {
    const next = () => {
      while (running < READERS && jobs.length) {
        running++;
        jobs.pop()!().then(() => { running--; next(); }, reject);
      }
      if (!running && !jobs.length) resolve();
    };
    next();
  });
  return tree;
}

/** Adds the library under `root` to `into`. A folder reachable through several
 * paths or roots is listed once, under the first one. */
export async function scanRoot<T>(root: string, source: FolderSource<T>, into: LibraryTree<T>, visited: Set<string>, maxItems: number): Promise<void> {
  const start = root.replace(/\/+$/, '');
  const budget = maxItems * 2, tree = await readFolders(start, source, visited, budget);
  let read = 0;
  for (const folder of tree.values()) read += folder.files.length;
  const stack = [start];
  while (stack.length && into.files.size < maxItems) {
    const dir = stack.pop()!;
    // A library over the limit stopped reading wherever it was: fetch what the
    // fixed order needs, so every scan keeps the same files.
    if (read >= budget && !tree.has(dir)) for (const [p, folder] of await readFolders(dir, source, visited, 1)) tree.set(p, folder);
    const folder = tree.get(dir);
    if (!folder || visited.has(folder.identity)) continue;
    visited.add(folder.identity);
    into.folders.set(dir, folder.identity);
    into.parts.push(...folder.parts);
    stack.push(...folder.folders);
    folder.files.forEach((p, i) => {
      const value = folder.values[i];
      if (value && !into.files.has(p)) into.files.set(p, value);
    });
  }
}
