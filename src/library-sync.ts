/** Incremental copy of the library index for the browser.
 *
 * The index is split into fixed parts by item id. Each part travels with a digest
 * of its own content; the browser keeps the parts it received and sends back their
 * digests, and only the parts that differ are sent again. Comparing content instead
 * of revisions keeps the browser copy valid after AXON restarts or updates. */
export const PARTS = 512;

export interface LibraryPart { version: string; body: string }

/** Part an item belongs to. Ids are hexadecimal hashes, so parts fill evenly. */
export function partOf(id: string): number {
  const n = parseInt(id.slice(0, 3), 16);
  return Number.isNaN(n) ? 0 : n % PARTS;
}

export class LibraryParts<T extends { id: string }> {
  private ready: { revision: number; parts: LibraryPart[] } | null = null;
  private flight: Promise<{ revision: number; parts: LibraryPart[] }> | null = null;

  /** `wire` must return the same JSON for the same item: it is what gets compared. */
  constructor(private items: () => Iterable<T>, private wire: (item: T) => unknown, private revision: () => number, private chunk = 2000) {}

  /** Parts for a revision that is at least as recent as the one at the time of the call. */
  async current(): Promise<{ revision: number; parts: LibraryPart[] }> {
    while (this.flight) {
      const done = await this.flight;
      if (done.revision === this.revision()) return done;
    }
    if (this.ready?.revision === this.revision()) return this.ready;
    this.flight = this.build().finally(() => { this.flight = null; });
    return this.flight;
  }

  private async build(): Promise<{ revision: number; parts: LibraryPart[] }> {
    // Read before the walk: anything that changes meanwhile leaves a newer revision
    // behind, and the browser asks again.
    const revision = this.revision();
    const bodies: string[][] = Array.from({ length: PARTS }, () => []);
    let n = 0;
    for (const item of [...this.items()]) {
      bodies[partOf(item.id)].push(JSON.stringify(this.wire(item)));
      // Serializing everything at once would hold up every other request.
      if (++n % this.chunk === 0) await new Promise((resolve) => setImmediate(resolve));
    }
    const parts = bodies.map((list) => {
      // Sorted, so the order the disks were read in doesn't look like a change.
      const body = `[${list.sort().join(',')}]`;
      return { version: list.length ? Bun.hash(body).toString(36) : '', body };
    });
    this.ready = { revision, parts };
    return this.ready;
  }
}

/** Digests the browser says it has. Anything malformed counts as "nothing". */
export function readHave(value: unknown): string[] {
  if (!Array.isArray(value) || value.length !== PARTS) return new Array(PARTS).fill('');
  return value.map((v) => (typeof v === 'string' && /^[a-z0-9]{0,16}$/.test(v) ? v : ''));
}

/** One JSON document per line: a header, then each part that changed. */
export function* syncLines(header: object, parts: LibraryPart[], have: string[]): Generator<string> {
  const changed = parts.flatMap((part, i) => (part.version !== have[i] ? [i] : []));
  yield JSON.stringify({ ...header, changed: changed.length }) + '\n';
  for (const i of changed) yield `{"b":${i},"v":"${parts[i].version}","i":${parts[i].body}}\n`;
}
