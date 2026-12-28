import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import * as path from 'node:path';

/** Fingerprints of the files in public/, computed on demand and kept while the
 * file does not change. Matches the ?v= that scripts/fingerprint-assets.ts writes. */
export class AssetVersions {
  private known = new Map<string, { mtime: number; size: number; version: string }>();
  constructor(private root: string) {}

  /** True only when `version` is the fingerprint of the content on disk right now.
   * That is what makes it safe to cache forever: a URL can never name other bytes. */
  async matches(pathname: string, version: string | undefined): Promise<boolean> {
    if (!version || !/^[a-f0-9]{12}$/.test(version)) return false;
    let decoded: string;
    try { decoded = decodeURIComponent(pathname); } catch { return false; }
    const file = path.resolve(this.root, '.' + path.posix.normalize('/' + decoded));
    if (!file.startsWith(path.resolve(this.root) + path.sep)) return false;
    const info = await stat(file).catch(() => null);
    if (!info?.isFile()) return false;
    let entry = this.known.get(file);
    if (!entry || entry.mtime !== info.mtimeMs || entry.size !== info.size) {
      const bytes = await readFile(file).catch(() => null);
      if (!bytes) return false;
      entry = { mtime: info.mtimeMs, size: info.size, version: createHash('sha256').update(bytes).digest('hex').slice(0, 12) };
      this.known.set(file, entry);
    }
    return entry.version === version;
  }
}

/** Year-long caching in the browser and at the CDN edge. */
export const IMMUTABLE = 'public, max-age=31536000, immutable';
