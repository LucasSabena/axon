import { Database } from 'bun:sqlite';
import { chmodSync, lstatSync, mkdirSync } from 'node:fs';
import path from 'node:path';

export interface AnalyticsEvent {
  domain: string; session: string; kind: 'pageview' | 'heartbeat' | 'click';
  page: string; ip: string; agent: string; width: number; height: number;
  target?: string;
}

/** Private, bounded-retention event storage. Callers must validate input. */
export class AnalyticsStore {
  private db: Database;
  constructor(dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (lstatSync(dir).isSymbolicLink()) throw new Error('Directorio de estadísticas inválido');
    chmodSync(dir, 0o700);
    const file = path.join(dir, 'analytics.sqlite');
    try { if (lstatSync(file).isSymbolicLink()) throw new Error('Archivo de estadísticas inválido'); }
    catch (e: any) { if (e.code !== 'ENOENT') throw e; }
    this.db = new Database(file, { create: true, strict: true });
    chmodSync(file, 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, domain TEXT NOT NULL,
        session TEXT NOT NULL, kind TEXT NOT NULL, page TEXT NOT NULL, ip TEXT NOT NULL,
        agent TEXT NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS events_domain_at ON events(domain, at);
      CREATE INDEX IF NOT EXISTS events_at ON events(at);
      CREATE TABLE IF NOT EXISTS installations (domain TEXT PRIMARY KEY, file TEXT NOT NULL, installed_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS publications (domain TEXT PRIMARY KEY, state TEXT NOT NULL, message TEXT NOT NULL, updated_at INTEGER NOT NULL);
      UPDATE publications SET state='attention',message='AXON se reinició durante la publicación. Comprobá el estado del sitio.' WHERE state='running';`);
    const columns = this.db.query('PRAGMA table_info(events)').all() as {name:string}[];
    if (!columns.some(c => c.name === 'target')) this.db.exec("ALTER TABLE events ADD COLUMN target TEXT NOT NULL DEFAULT ''");
    this.db.exec('PRAGMA secure_delete=ON');
  }
  record(event: AnalyticsEvent, now = Date.now()) {
    this.db.query('INSERT INTO events(at,domain,session,kind,page,ip,agent,width,height,target) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(now,event.domain,event.session,event.kind,event.page,event.ip,event.agent,event.width,event.height,event.target || '');
  }
  prune(now = Date.now()) { return this.db.query('DELETE FROM events WHERE at < ?').run(now - 365 * 86400_000).changes; }
  installed(domain: string) { return this.db.query('SELECT file, installed_at FROM installations WHERE domain=?').get(domain) as {file:string; installed_at:number}|null; }
  setInstalled(domain: string, file: string) { this.db.query('INSERT INTO installations VALUES(?,?,?) ON CONFLICT(domain) DO UPDATE SET file=excluded.file,installed_at=excluded.installed_at').run(domain,file,Date.now()); }
  removeInstalled(domain: string) { this.db.query('DELETE FROM installations WHERE domain=?').run(domain); }
  hasEvents(domain: string, since: number) { return !!this.db.query('SELECT 1 FROM events WHERE domain=? AND at>=? LIMIT 1').get(domain,since); }
  publication(domain: string) { return this.db.query('SELECT state,message,updated_at FROM publications WHERE domain=?').get(domain) as {state:string;message:string;updated_at:number}|null; }
  setPublication(domain: string, state: 'running'|'done'|'attention', message: string) { this.db.query('INSERT INTO publications VALUES(?,?,?,?) ON CONFLICT(domain) DO UPDATE SET state=excluded.state,message=excluded.message,updated_at=excluded.updated_at').run(domain,state,message,Date.now()); }
  clearPublication(domain: string) { this.db.query('DELETE FROM publications WHERE domain=?').run(domain); }
  summary(domain: string, since: number, now = Date.now()) {
    const totals = this.db.query("SELECT COUNT(DISTINCT session) AS sessions, SUM(kind='pageview') AS views FROM events WHERE domain=? AND at>=?").get(domain,since);
    const active = this.db.query('SELECT COUNT(DISTINCT session) AS count FROM events WHERE domain=? AND at>=? AND at<=?').get(domain,now-5*60_000,now);
    const recent = this.db.query("SELECT at,session,kind,page,ip,agent,width,height,target FROM events WHERE domain=? AND at>=? AND kind!='heartbeat' ORDER BY at DESC LIMIT 100").all(domain,since);
    const daily = this.db.query("SELECT strftime('%Y-%m-%d',at/1000,'unixepoch','localtime') AS day, COUNT(*) AS views FROM events WHERE domain=? AND at>=? AND kind='pageview' GROUP BY day ORDER BY day").all(domain,since);
    const pages = this.db.query("SELECT page,COUNT(*) AS views FROM events WHERE domain=? AND at>=? AND kind='pageview' GROUP BY page ORDER BY views DESC LIMIT 10").all(domain,since);
    return { totals, active, recent, daily, pages };
  }
  close() { this.db.close(); }
}
