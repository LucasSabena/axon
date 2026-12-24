import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AnalyticsStore } from './analytics-store';

test('domain isolation, active visitors and one-year retention', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'axon-analytics-'));
  const store = new AnalyticsStore(dir);
  try {
    const now = 2_000_000_000_000;
    const event = {domain:'a',session:'one',kind:'pageview' as const,page:'/',ip:'127.0.0.1',agent:'test',width:800,height:600};
    store.record(event, now - 365 * 86400_000 - 1);
    store.record(event, now - 1000);
    store.record({...event, domain:'b',session:'two'}, now);
    expect(store.prune(now)).toBe(1);
    const result = store.summary('a', now - 86400_000, now) as any;
    expect(result.totals.sessions).toBe(1);
    expect(result.totals.views).toBe(1);
    expect(result.active.count).toBe(1);
    expect(result.recent).toHaveLength(1);
  } finally { store.close(); rmSync(dir, {recursive:true,force:true}); }
});
