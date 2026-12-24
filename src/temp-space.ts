import type { Hono } from 'hono';
import { readFile, readdir, stat, lstat, realpath } from 'node:fs/promises';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { hostExec, hostSpawnInteractive, hostToContainer } from './host';
import { atomicPrivateWrite } from './atomic-file';
import { hostVolumes, resolveHostPath } from './host-storage';
import { volumeForPath } from './file-volumes';
import { asrInfo, transcribeHostFile, transcriptAs, type Transcript, type Segment } from './library-tools';

// ---------------------------------------------------------------------------
// TEMPORALES — two disposable areas living on a disk the administrator picks
// (the big secondary disk by default):
//
//   * Transcripción rápida: upload audio/video, choose Whisper or Parakeet,
//     get the text. The media is deleted the moment it is transcribed and the
//     transcript itself disappears TRANSCRIBE_TTL minutes later.
//   * Archivos temporales: a plain folder. Whatever stays in it for FILE_TTL
//     days is deleted. Moving a file out (from Archivos, for instance) saves
//     it: the sweeper only ever touches what is still inside the folder.
// ---------------------------------------------------------------------------

const DATA_DIR = path.dirname(process.env.CONFIG_PATH || '/app/data/config.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'temporales.json');
export const FILES_AREA = 'Archivos';
const TR_AREA = '.transcripciones';
const INDEX_NAME = '.axon-temp-index.json';
const SWEEP_MS = 10 * 60_000;
const ORPHAN_MS = 6 * 3_600_000;

export interface TempSettings { dir: string; transcribeTtlMin: number; fileTtlDays: number }

export const shq = (s: string) => `'${s.replace(/'/g, `'"'"'`)}'`;
const clampInt = (v: unknown, lo: number, hi: number, def: number) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : def;
};
const defaultSettings = (): TempSettings => ({
  dir: process.env.TEMP_DIR || path.posix.join(DATA_DIR, 'temporales'),
  transcribeTtlMin: 10,
  fileTtlDays: 30,
});

let settings: TempSettings | null = null;

export async function loadTempSettings(): Promise<TempSettings> {
  if (settings) return settings;
  let saved: Partial<TempSettings> = {};
  try { saved = JSON.parse(await readFile(SETTINGS_FILE, 'utf-8')); } catch { /* defaults */ }
  const d = defaultSettings();
  settings = {
    dir: typeof saved.dir === 'string' && path.isAbsolute(saved.dir) ? path.posix.normalize(saved.dir) : d.dir,
    transcribeTtlMin: clampInt(saved.transcribeTtlMin, 1, 1440, d.transcribeTtlMin),
    fileTtlDays: clampInt(saved.fileTtlDays, 1, 365, d.fileTtlDays),
  };
  return settings;
}

async function saveTempSettings(s: TempSettings): Promise<void> {
  await atomicPrivateWrite(SETTINGS_FILE, JSON.stringify(s, null, 2));
  settings = s;
}


// The host filesystem may be mounted read-only inside the container, so text
// goes through a host-side `cat` and an atomic rename.
async function writeHostText(file: string, body: string): Promise<void> {
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  const proc = hostSpawnInteractive(`cat > ${shq(tmp)} && mv -f -- ${shq(tmp)} ${shq(file)}`, { user: 'user' });
  const stdin = proc.stdin as { write(d: Uint8Array): unknown; flush(): unknown; end(): void };
  const data = new TextEncoder().encode(body);
  for (let i = 0; i < data.length; i += 1 << 20) {
    await stdin.write(data.subarray(i, i + (1 << 20)));
    await stdin.flush();
  }
  stdin.end();
  if ((await proc.exited) !== 0) throw new Error('No se pudo escribir ' + file);
}

// ---------- Disk safety ----------

// A removable disk that is not plugged in leaves its mount point as a plain
// folder on the system disk. Writing there would silently fill the wrong
// drive, so anything under /mnt or /media must sit on its own mount.
async function mountState(dir: string): Promise<{ ok: boolean; reason?: string; mount?: string }> {
  // The folder may not exist yet: ask about its closest existing parent.
  const r = await hostExec(`p=${shq(dir)}; while [ ! -e "$p" ] && [ "$p" != / ]; do p=$(dirname "$p"); done; findmnt -n -o TARGET -T "$p" 2>/dev/null || true`, { user: 'user', timeoutMs: 8000 });
  const mount = r.stdout.trim().split('\n')[0] || '';
  const removable = /^\/(mnt|media|run\/media)\//.test(dir);
  if (removable && (!mount || mount === '/')) return { ok: false, reason: 'El disco de esta carpeta no está conectado o montado.', mount };
  return { ok: true, mount };
}

export async function diskUsage(dir: string): Promise<{ free: number; total: number } | null> {
  let probe = dir;
  // The folder may not exist yet; measure the closest existing parent.
  for (let i = 0; i < 6 && !(await stat(hostToContainer(probe)).catch(() => null)); i++) probe = path.posix.dirname(probe);
  const r = await hostExec(`df -B1 --output=avail,size -- ${shq(probe)}`, { user: 'user', timeoutMs: 8000 });
  const [free, total] = (r.stdout.trim().split('\n').pop() || '').trim().split(/\s+/).map(Number);
  return r.ok && Number.isFinite(free) && Number.isFinite(total) ? { free, total } : null;
}

export async function ensureReady(create = true): Promise<{ s: TempSettings; error?: string }> {
  const s = await loadTempSettings();
  const m = await mountState(s.dir);
  if (!m.ok) return { s, error: m.reason };
  if (create) {
    const mk = await hostExec(`mkdir -p -- ${shq(s.dir + '/' + FILES_AREA)} ${shq(s.dir + '/' + TR_AREA)}`, { user: 'user', timeoutMs: 15_000 });
    if (!mk.ok) return { s, error: 'No se pudo crear la carpeta de temporales: ' + (mk.stderr.trim().slice(-200) || 'sin permisos') };
  }
  return { s };
}

// ---------- Files area: 30-day expiry ----------

interface IndexEntry { added: number; keep?: boolean }
type TempIndex = Record<string, IndexEntry>;

const indexPath = (s: TempSettings) => path.posix.join(s.dir, INDEX_NAME);
async function readIndex(s: TempSettings): Promise<TempIndex> {
  try {
    const j = JSON.parse(await readFile(hostToContainer(indexPath(s)), 'utf-8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? j : {};
  } catch { return {}; }
}
async function writeIndex(s: TempSettings, idx: TempIndex): Promise<void> {
  await writeHostText(indexPath(s), JSON.stringify(idx));
}

interface FileRow { rel: string; name: string; size: number; mtime: number; added: number; expires: number | null; keep: boolean }

async function walkFiles(root: string, rel = ''): Promise<{ rel: string; size: number; mtime: number }[]> {
  const out: { rel: string; size: number; mtime: number }[] = [];
  let names: import('node:fs').Dirent[];
  try { names = await readdir(path.join(hostToContainer(root), rel), { withFileTypes: true }); } catch { return out; }
  for (const e of names) {
    if (e.name.startsWith('.axon-upload.')) continue;
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...(await walkFiles(root, r)));
    else if (e.isFile()) {
      const st = await lstat(path.join(hostToContainer(root), r)).catch(() => null);
      if (st) out.push({ rel: r, size: st.size, mtime: st.mtimeMs });
    }
    if (out.length > 20_000) break;
  }
  return out;
}

// Registers files seen for the first time, forgets the ones that left the
// folder (moved or deleted by hand: they are no longer ours to expire).
async function syncIndex(s: TempSettings): Promise<{ rows: FileRow[]; idx: TempIndex }> {
  const filesRoot = path.posix.join(s.dir, FILES_AREA);
  const found = await walkFiles(filesRoot);
  const idx = await readIndex(s);
  const now = Date.now();
  const next: TempIndex = {};
  let changed = false;
  for (const f of found) {
    const prev = idx[f.rel];
    if (prev) next[f.rel] = prev;
    else { next[f.rel] = { added: now }; changed = true; }
  }
  if (Object.keys(idx).length !== Object.keys(next).length) changed = true;
  if (changed) await writeIndex(s, next).catch(() => {});
  const ttl = s.fileTtlDays * 86_400_000;
  const rows = found.map((f): FileRow => {
    const e = next[f.rel];
    return { rel: f.rel, name: path.posix.basename(f.rel), size: f.size, mtime: f.mtime, added: e.added, keep: !!e.keep, expires: e.keep ? null : e.added + ttl };
  }).sort((a, b) => b.added - a.added);
  return { rows, idx: next };
}

let sweeping = false;
export async function sweepTemp(): Promise<{ files: number; transcripts: number }> {
  const res = { files: 0, transcripts: 0 };
  if (sweeping) return res;
  sweeping = true;
  try {
    const { s, error } = await ensureReady(false);
    if (error) return res;
    const root = path.posix.join(s.dir, FILES_AREA);
    if (await stat(hostToContainer(root)).catch(() => null)) {
      const { rows } = await syncIndex(s);
      const now = Date.now();
      for (const r of rows) {
        if (r.expires === null || r.expires > now) continue;
        const rm = await hostExec(`rm -f -- ${shq(path.posix.join(root, r.rel))}`, { user: 'user', timeoutMs: 15_000 });
        if (rm.ok) res.files++;
      }
      if (res.files) await syncIndex(s);
    }
    res.transcripts = await sweepTranscripts(s);
  } catch (e) {
    console.error('[axon] temporales sweep:', e);
  } finally { sweeping = false; }
  return res;
}

// ---------- Quick transcription ----------

type TrState = 'uploading' | 'queued' | 'running' | 'done' | 'error' | 'cancelled';
interface TrJob {
  id: string; name: string; size: number; state: TrState; stage?: string; pct: number;
  engine: string; model: string; language: string; task: string;
  created: number; finished?: number; expires?: number; error?: string; note?: string;
  dir: string; media?: string;
  cancel?: () => void; cancelled?: boolean;
  transcript?: Transcript;
}

const trJobs = new Map<string, TrJob>();
const trRoot = (s: TempSettings) => path.posix.join(s.dir, TR_AREA);
const publicTr = (j: TrJob, withText = false) => {
  const { cancel, cancelled, dir, media, transcript, ...rest } = j;
  void cancel; void cancelled; void dir; void media;
  return {
    ...rest,
    text: withText && transcript ? transcriptAs(transcript, 'txt').body.trim() : undefined,
    segments: withText && transcript ? transcript.segments.length : undefined,
  };
};

async function persistTranscript(s: TempSettings, j: TrJob): Promise<void> {
  await writeHostText(path.posix.join(trRoot(s), `${j.id}.json`), JSON.stringify({ id: j.id, name: j.name, expires: j.expires, finished: j.finished, engine: j.engine, model: j.model, transcript: j.transcript }));
}

// Rebuilds finished transcripts after a restart so the countdown survives it.
async function loadPersisted(s: TempSettings): Promise<void> {
  let names: string[] = [];
  try { names = await readdir(hostToContainer(trRoot(s))); } catch { return; }
  for (const n of names) {
    if (!n.endsWith('.json') || n.includes('.tmp')) continue;
    const id = n.slice(0, -5);
    if (trJobs.has(id)) continue;
    try {
      const d = JSON.parse(await readFile(path.join(hostToContainer(trRoot(s)), n), 'utf-8'));
      if (!d?.transcript) continue;
      trJobs.set(id, {
        id, name: String(d.name || id), size: 0, state: 'done', pct: 100, engine: String(d.engine || ''), model: String(d.model || ''),
        language: '', task: 'transcribe', created: Number(d.finished) || Date.now(), finished: Number(d.finished) || Date.now(),
        expires: Number(d.expires) || Date.now(), dir: path.posix.join(trRoot(s), id), transcript: d.transcript,
      });
    } catch { /* corrupt entry: the sweeper removes it by age */ }
  }
}

async function removeTr(s: TempSettings, id: string): Promise<void> {
  await hostExec(`rm -rf -- ${shq(path.posix.join(trRoot(s), id))} ${shq(path.posix.join(trRoot(s), id + '.json'))}`, { user: 'user', timeoutMs: 20_000 });
  trJobs.delete(id);
}

async function sweepTranscripts(s: TempSettings): Promise<number> {
  await loadPersisted(s);
  const now = Date.now();
  let n = 0;
  for (const j of [...trJobs.values()]) {
    const dead = (j.state === 'done' && j.expires && j.expires <= now)
      || ((j.state === 'error' || j.state === 'cancelled') && j.finished && j.finished + s.transcribeTtlMin * 60_000 <= now);
    if (dead) { await removeTr(s, j.id); n++; }
  }
  // Leftovers of crashed or abandoned uploads: anything untouched for hours.
  let names: string[] = [];
  try { names = await readdir(hostToContainer(trRoot(s))); } catch { return n; }
  for (const name of names) {
    const id = name.replace(/\.json$/, '');
    if (trJobs.has(id)) continue;
    const st = await stat(path.join(hostToContainer(trRoot(s)), name)).catch(() => null);
    if (st && now - st.mtimeMs > ORPHAN_MS) { await removeTr(s, id); n++; }
  }
  return n;
}

let trChain: Promise<void> = Promise.resolve();
function enqueue(s: TempSettings, j: TrJob): void {
  j.state = 'queued';
  trChain = trChain.then(() => runTr(s, j)).catch(() => {});
}

async function runTr(s: TempSettings, j: TrJob): Promise<void> {
  if (j.cancelled) { j.state = 'cancelled'; j.finished = Date.now(); await removeTr(s, j.id).catch(() => {}); return; }
  j.state = 'running';
  try {
    if (!j.media) throw new Error('Falta el archivo');
    const res = await transcribeHostFile(j.media, { engine: j.engine, model: j.model, language: j.language || null, task: j.task }, j);
    const segs = (res.segments as Segment[]) || [];
    const now = Date.now();
    j.transcript = {
      name: j.name, engine: j.engine, model: String(res.model || j.model), device: String(res.device || ''),
      language: (res.language as string) || j.language || null, created: now,
      duration: Number(res.duration) || undefined, elapsed: Number(res.elapsed) || undefined, segments: segs,
    };
    j.note = segs.length ? `${segs.length} segmentos · ${res.device === 'cuda' ? 'GPU' : 'CPU'} · ${Math.round(Number(res.elapsed) || 0)} s` : 'No se detectó voz';
    j.finished = now;
    j.expires = now + s.transcribeTtlMin * 60_000;
    j.state = 'done';
    j.pct = 100;
    await persistTranscript(s, j).catch(() => {});
  } catch (e) {
    j.finished = Date.now();
    if (j.cancelled) j.state = 'cancelled';
    else { j.state = 'error'; j.error = String((e as Error)?.message || e).slice(-500); }
  } finally {
    // The media is never kept: it is only needed while the model reads it.
    j.cancel = undefined;
    if (j.media) await hostExec(`rm -rf -- ${shq(j.dir)}`, { user: 'user', timeoutMs: 30_000 }).catch(() => {});
    j.media = undefined;
  }
}

// ---------- Routes ----------

const ok = (c: { json: (b: unknown, s?: number) => Response }, extra: Record<string, unknown> = {}) => c.json({ ok: true, ...extra });
const fail = (c: { json: (b: unknown, s?: number) => Response }, status: number, error: string) => c.json({ ok: false, error }, status);

const safeName = (raw: unknown): string | null => {
  const n = path.posix.basename(String(raw || '').replace(/\\/g, '/')).replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (!n || n === '.' || n === '..' || Buffer.byteLength(n, 'utf8') > 200) return null;
  return n.startsWith('.') ? '_' + n : n;
};

export async function freeName(dir: string, name: string): Promise<string> {
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let i = 0; i < 1000; i++) {
    const cand = i ? `${base} (${i})${ext}` : name;
    if (!(await stat(path.join(hostToContainer(dir), cand)).catch(() => null))) return cand;
  }
  return `${base}-${randomBytes(3).toString('hex')}${ext}`;
}

// Resolves a relative path inside the files area; null when it escapes it.
async function insideFiles(s: TempSettings, rel: unknown): Promise<string | null> {
  const r = String(rel || '');
  if (!r || r.includes('\0') || r.split('/').some((p) => p === '..' || p === '')) return null;
  const root = path.posix.join(s.dir, FILES_AREA);
  const full = path.posix.join(root, r);
  const real = await realpath(hostToContainer(full)).catch(() => null);
  const realRoot = await realpath(hostToContainer(root)).catch(() => null);
  if (!real || !realRoot || !(real === realRoot || real.startsWith(realRoot + '/'))) return null;
  return full;
}

export function registerTempRoutes(app: Hono): void {
  loadTempSettings().then(() => {
    setTimeout(() => { void sweepTemp(); }, 20_000).unref();
    setInterval(() => { void sweepTemp(); }, SWEEP_MS).unref();
  }).catch(() => {});

  app.get('/api/temp', async (c) => {
    const { s, error } = await ensureReady(true);
    const base: Record<string, unknown> = { settings: s, available: !error, error };
    const [asr, snap] = await Promise.all([asrInfo().catch(() => null), hostVolumes.snapshot().catch(() => ({ volumes: [] as any[] }))]);
    const volumes = (snap.volumes || []).filter((v: any) => v.path && v.readable && !v.readOnly && !v.technical && !v.hidden && !/^\/(boot|snap|var\/lib)/.test(v.path))
      .map((v: any) => ({ name: v.name, path: v.path, size: v.size, available: v.available, external: v.external, filesystem: v.filesystem }));
    const here = volumeForPath((snap.volumes || []) as any[], s.dir);
    if (error) return ok(c, { ...base, asr, volumes, files: [], transcriptions: [], disk: null });
    const [{ rows }, disk] = await Promise.all([syncIndex(s), diskUsage(s.dir)]);
    await loadPersisted(s);
    const transcriptions = [...trJobs.values()].sort((a, b) => b.created - a.created).map((j) => publicTr(j, j.state === 'done'));
    return ok(c, {
      ...base, asr, volumes, disk: disk && { ...disk, mount: here?.path || null, disk: here?.name || null },
      files: rows, filesPath: path.posix.join(s.dir, FILES_AREA), transcriptions, now: Date.now(),
    });
  });

  app.put('/api/temp/settings', async (c) => {
    const b = await c.req.json<Partial<TempSettings>>().catch(() => ({} as Partial<TempSettings>));
    const cur = await loadTempSettings();
    let dir = cur.dir;
    if (typeof b.dir === 'string' && b.dir.trim() && b.dir.trim() !== cur.dir) {
      const want = b.dir.trim();
      if (!path.isAbsolute(want) || want.includes('\0') || want.split('/').includes('..')) return fail(c, 400, 'La carpeta tiene que ser una ruta absoluta');
      const norm = path.posix.normalize(want).replace(/\/+$/, '') || '/';
      if (norm === '/' || /^\/(etc|boot|bin|sbin|usr|lib|lib64|proc|sys|dev|run|var|root)(\/|$)/.test(norm)) return fail(c, 400, 'Elegí una carpeta de datos, no una carpeta del sistema');
      try { await resolveHostPath(norm, { root: true }); } catch (e) { return fail(c, 403, e instanceof Error ? e.message : 'Ruta no permitida'); }
      const m = await mountState(norm);
      if (!m.ok) return fail(c, 409, m.reason || 'Disco no disponible');
      const mk = await hostExec(`mkdir -p -- ${shq(norm + '/' + FILES_AREA)} ${shq(norm + '/' + TR_AREA)}`, { user: 'user', timeoutMs: 15_000 });
      if (!mk.ok) return fail(c, 500, 'No se pudo crear la carpeta: ' + (mk.stderr.trim().slice(-200) || 'sin permisos'));
      dir = norm;
    }
    await saveTempSettings({
      dir,
      transcribeTtlMin: clampInt(b.transcribeTtlMin, 1, 1440, cur.transcribeTtlMin),
      fileTtlDays: clampInt(b.fileTtlDays, 1, 365, cur.fileTtlDays),
    });
    return ok(c, { settings: settings });
  });

  // Hands the client a destination for the shared chunked uploader
  // (/api/files/upload/*): a free file name in the files area, or a private
  // job folder for a transcription.
  app.post('/api/temp/prepare', async (c) => {
    const b = await c.req.json<{ area?: string; name?: string; size?: number; engine?: string; model?: string; language?: string; task?: string }>().catch(() => ({} as never));
    const name = safeName(b.name);
    if (!name) return fail(c, 400, 'Nombre de archivo inválido');
    const size = Number(b.size);
    if (!Number.isSafeInteger(size) || size < 0) return fail(c, 400, 'Tamaño inválido');
    const { s, error } = await ensureReady(true);
    if (error) return fail(c, 409, error);
    const disk = await diskUsage(s.dir);
    if (disk && size > disk.free - 512 * 1024 * 1024) return fail(c, 507, 'No hay espacio suficiente en el disco elegido');
    if (b.area === 'files') {
      const dir = path.posix.join(s.dir, FILES_AREA);
      return ok(c, { dir, name: await freeName(dir, name) });
    }
    if (b.area !== 'transcribe') return fail(c, 400, 'Área inválida');
    const asr = await asrInfo();
    const engine = b.engine === 'parakeet' ? 'parakeet' : 'whisper';
    const eng = asr.engines.find((e) => e.id === engine)!;
    if (!eng.available) return fail(c, 400, `${eng.label} no está disponible: ${eng.note}`);
    const model = eng.models.includes(String(b.model)) ? String(b.model) : eng.models[0];
    const language = /^[a-z]{2,3}$/.test(String(b.language || '')) ? String(b.language) : '';
    const id = randomBytes(6).toString('hex');
    const dir = path.posix.join(trRoot(s), id);
    const mk = await hostExec(`mkdir -p -- ${shq(dir)}`, { user: 'user', timeoutMs: 15_000 });
    if (!mk.ok) return fail(c, 500, 'No se pudo preparar la carpeta de trabajo');
    trJobs.set(id, { id, name, size, state: 'uploading', pct: 0, engine, model, language, task: b.task === 'translate' ? 'translate' : 'transcribe', created: Date.now(), dir });
    return ok(c, { id, dir, name: 'media' + (path.posix.extname(name).toLowerCase().replace(/[^.a-z0-9]/g, '') || '') });
  });

  app.post('/api/temp/transcriptions/:id/start', async (c) => {
    const j = trJobs.get(c.req.param('id'));
    if (!j || j.state !== 'uploading') return fail(c, 404, 'Trabajo no encontrado');
    const b = await c.req.json<{ name?: string }>().catch(() => ({} as never));
    const media = path.posix.join(j.dir, String(b.name || ''));
    if (path.posix.dirname(media) !== j.dir || !(await stat(hostToContainer(media)).catch(() => null))) return fail(c, 400, 'El archivo no llegó completo');
    j.media = media;
    j.pct = 0;
    const s = await loadTempSettings();
    enqueue(s, j);
    return ok(c, { job: publicTr(j) });
  });

  app.get('/api/temp/transcriptions/:id', (c) => {
    const j = trJobs.get(c.req.param('id'));
    if (!j) return fail(c, 404, 'La transcripción ya no existe (se borra sola)');
    return ok(c, { job: publicTr(j, j.state === 'done'), now: Date.now() });
  });

  app.get('/api/temp/transcriptions/:id/export', (c) => {
    const j = trJobs.get(c.req.param('id'));
    if (!j?.transcript) return c.text('La transcripción ya no existe', 404);
    const fmt = ['txt', 'srt', 'vtt', 'md', 'json'].includes(c.req.query('fmt') || '') ? c.req.query('fmt')! : 'txt';
    const out = transcriptAs(j.transcript, fmt);
    const headers: Record<string, string> = { 'Content-Type': out.mime, 'Cache-Control': 'no-store' };
    if (c.req.query('dl') === '1') {
      const name = `${j.name.replace(/\.[^.]+$/, '') || 'transcripcion'}.${out.ext}`;
      headers['Content-Disposition'] = `attachment; filename="${name.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`;
    }
    return new Response(out.body, { headers });
  });

  // Delete now: cancels a running job, or erases a finished transcript early.
  app.delete('/api/temp/transcriptions/:id', async (c) => {
    const j = trJobs.get(c.req.param('id'));
    if (!j) return ok(c);
    const s = await loadTempSettings();
    if (j.state === 'running') { j.cancelled = true; j.cancel?.(); return ok(c); }
    if (j.state === 'queued') j.cancelled = true;
    await removeTr(s, j.id);
    return ok(c);
  });

  // Files area -------------------------------------------------------------

  app.get('/api/temp/files/download', async (c) => {
    const { s, error } = await ensureReady(false);
    if (error) return c.text(error, 409);
    const full = await insideFiles(s, c.req.query('path'));
    if (!full) return c.text('Archivo no encontrado', 404);
    const name = path.posix.basename(full);
    const f = Bun.file(hostToContainer(full));
    return new Response(f as unknown as BodyInit, { headers: {
      'Content-Type': f.type || 'application/octet-stream', 'Cache-Control': 'private, no-store',
      'Content-Disposition': `attachment; filename="${name.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`,
    } });
  });

  app.post('/api/temp/files/keep', async (c) => {
    const b = await c.req.json<{ path?: string; keep?: boolean }>().catch(() => ({} as never));
    const { s, error } = await ensureReady(false);
    if (error) return fail(c, 409, error);
    const full = await insideFiles(s, b.path);
    if (!full) return fail(c, 404, 'Archivo no encontrado');
    const { idx } = await syncIndex(s);
    const rel = String(b.path);
    if (!idx[rel]) return fail(c, 404, 'Archivo no encontrado');
    if (b.keep === false) { idx[rel] = { added: Date.now() }; } else idx[rel] = { ...idx[rel], keep: true };
    await writeIndex(s, idx);
    return ok(c);
  });

  app.post('/api/temp/files/delete', async (c) => {
    const b = await c.req.json<{ paths?: string[] }>().catch(() => ({} as never));
    const { s, error } = await ensureReady(false);
    if (error) return fail(c, 409, error);
    let n = 0;
    for (const rel of (Array.isArray(b.paths) ? b.paths : []).slice(0, 500)) {
      const full = await insideFiles(s, rel);
      if (!full) continue;
      if ((await hostExec(`rm -f -- ${shq(full)}`, { user: 'user', timeoutMs: 15_000 })).ok) n++;
    }
    await syncIndex(s);
    return ok(c, { deleted: n });
  });

  app.post('/api/temp/sweep', async (c) => ok(c, { ...(await sweepTemp()) }));
}
