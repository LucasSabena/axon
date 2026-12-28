import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { LibraryParts, PARTS, partOf, readHave, syncLines } from './library-sync';

interface Item { id: string; p: string; s: number }
const item = (p: string, s = 1): Item => ({ id: createHash('sha1').update(p).digest('hex').slice(0, 16), p, s });

/** What the browser does with the answer. */
class Browser {
  parts: { v: string; i: Item[] }[] = Array.from({ length: PARTS }, () => ({ v: '', i: [] }));
  received = 0;
  have() { return this.parts.map((p) => p.v); }
  apply(lines: Iterable<string>) {
    const [header, ...rest] = [...lines].map((l) => JSON.parse(l));
    this.received = rest.length;
    expect(header.changed).toBe(rest.length);
    for (const r of rest) this.parts[r.b] = { v: r.v, i: r.i };
    return header;
  }
  items() { return this.parts.flatMap((p) => p.i).sort((a, b) => a.p.localeCompare(b.p)); }
}

function library(count: number) {
  const items = new Map<string, Item>();
  let rev = 1;
  const put = (it: Item) => { items.set(it.id, it); rev++; };
  for (let i = 0; i < count; i++) put(item(`/media/${i}.jpg`));
  const sorted = () => [...items.values()].sort((a, b) => a.p.localeCompare(b.p));
  return { items, put, drop: (id: string) => { items.delete(id); rev++; }, sorted, bump: () => { rev++; }, rev: () => rev };
}

test('the browser copy follows additions, edits and removals receiving only what changed', async () => {
  const lib = library(5000), parts = new LibraryParts(() => lib.items.values(), (it) => it, lib.rev, 500), browser = new Browser();
  const sync = async () => { const now = await parts.current(); return browser.apply(syncLines({ revision: now.revision }, now.parts, readHave(browser.have()))); };
  await sync();
  expect(browser.items()).toEqual(lib.sorted());
  await sync();
  expect(browser.received).toBe(0);

  const victim = lib.sorted()[7];
  lib.put(item('/media/new.mp4')); lib.put({ ...lib.sorted()[3], s: 99 }); lib.drop(victim.id);
  const header = await sync();
  expect(browser.received).toBeLessThanOrEqual(3);
  expect(browser.items()).toEqual(lib.sorted());
  expect(browser.items().some((it) => it.id === victim.id)).toBe(false);
  expect(header.revision).toBe(lib.rev());

  // Emptying a part has to reach the browser too.
  for (const it of lib.sorted()) if (partOf(it.id) === 5) lib.drop(it.id);
  await sync();
  expect(browser.parts[5].i).toEqual([]);
  expect(browser.items()).toEqual(lib.sorted());
});

test('a restart or a different reading order sends nothing again', async () => {
  const lib = library(3000), browser = new Browser();
  const first = await new LibraryParts(() => lib.items.values(), (it) => it, lib.rev).current();
  browser.apply(syncLines({}, first.parts, readHave(null)));
  const reversed = await new LibraryParts(() => [...lib.items.values()].reverse(), (it) => it, () => 1).current();
  browser.apply(syncLines({}, reversed.parts, readHave(browser.have())));
  expect(browser.received).toBe(0);
});

test('changes that land while the parts are being built are not lost', async () => {
  const lib = library(4000), parts = new LibraryParts(() => lib.items.values(), (it) => it, lib.rev, 100), browser = new Browser();
  const building = parts.current();
  await new Promise((r) => setImmediate(r));
  lib.put(item('/media/late.jpg'));
  const stale = await building;
  expect(stale.revision).toBeLessThan(lib.rev());
  const [a, b] = await Promise.all([parts.current(), parts.current()]);
  expect(a.revision).toBe(lib.rev());
  expect(b).toBe(a);
  browser.apply(syncLines({}, a.parts, readHave([])));
  expect(browser.items()).toEqual(lib.sorted());
});

test('digests that do not come from AXON are ignored', () => {
  expect(readHave('x').every((v) => v === '')).toBe(true);
  expect(readHave(new Array(PARTS).fill('"; drop')).every((v) => v === '')).toBe(true);
  expect(readHave(new Array(PARTS + 1).fill('abc')).every((v) => v === '')).toBe(true);
  expect(readHave(new Array(PARTS).fill('abc'))[9]).toBe('abc');
  expect(partOf('zzz')).toBe(0);
});
