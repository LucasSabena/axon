import type { Hono } from 'hono';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { hostExec, hostSpawn, killHostProc } from './host';
import { ensureReady, diskUsage, freeName, shq, FILES_AREA } from './temp-space';

// ---------------------------------------------------------------------------
// DESCARGAR DE UN LINK — paste a URL, see everything downloadable in it and
// pick what to keep. Everything lands in the "Archivos temporales" area, so
// it expires on its own like any other temporary file.
//
//   yt-dlp     video / audio of YouTube, Vimeo, X, Reddit, Instagram, TikTok…
//   gallery-dl images and carousels (Instagram, X, Reddit galleries, …)
//   web scan   any other page: <img>, <video>, <audio>, og: tags, media links
// ---------------------------------------------------------------------------

type Kind = 'video' | 'audio' | 'image' | 'file';
type Via = 'ytdlp' | 'gdl' | 'web';
interface LinkItem {
  id: string; kind: Kind; via: Via; title: string; url: string; page?: string; referer?: string;
  thumb?: string; ext?: string; size?: number; duration?: number; w?: number; h?: number; heights?: number[];
}
interface Inspection { id: string; url: string; title: string; site: string; uploader?: string; items: LinkItem[]; created: number; notes: string[] }

const INSPECT_TTL = 30 * 60_000;
const MAX_ITEMS = 400;
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const IMG_EXT = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'bmp', 'svg', 'tif', 'tiff', 'heic', 'jxl']);
const VID_EXT = new Set(['mp4', 'webm', 'mov', 'mkv', 'm4v', 'avi', 'flv', 'ts', 'm3u8', '3gp']);
const AUD_EXT = new Set(['mp3', 'm4a', 'wav', 'ogg', 'oga', 'opus', 'flac', 'aac', 'wma', 'amr']);
const MIME_EXT: Record<string, string> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'image/avif': 'avif', 'image/svg+xml': 'svg',
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/ogg': 'ogg', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/flac': 'flac',
};

const inspections = new Map<string, Inspection>();
const extOf = (u: string): string => {
  try { const m = new URL(u).pathname.match(/\.([a-z0-9]{2,5})$/i); return m ? m[1].toLowerCase() : ''; } catch { return ''; }
};
const kindOfExt = (e: string): Kind | null => IMG_EXT.has(e) ? 'image' : VID_EXT.has(e) ? 'video' : AUD_EXT.has(e) ? 'audio' : null;

// ---------- Safety ----------

function privateIp(ip: string): boolean {
  const v = ip.toLowerCase().replace(/^::ffff:/, '');
  if (isIP(v) === 4) {
    const [a, b] = v.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  return v === '::' || v === '::1' || /^f[cd]/.test(v) || /^fe[89ab]/.test(v);
}

// The server lives on the administrator's network: a pasted link must never be
// a way to reach the router, Docker, or another local service.
async function assertPublicUrl(raw: string): Promise<URL> {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { throw new Error('El link no es válido'); }
  if (!/^https?:$/.test(u.protocol)) throw new Error('Sólo se aceptan links http o https');
  if (u.username || u.password) throw new Error('El link no puede incluir usuario o contraseña');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) throw new Error('Ese link apunta a una dirección interna');
  const addrs = isIP(host) ? [{ address: host }] : await lookup(host, { all: true }).catch(() => { throw new Error('No se pudo encontrar ese sitio'); });
  if (!addrs.length || addrs.some((a) => privateIp(a.address))) throw new Error('Ese link apunta a una dirección interna');
  return u;
}

// ---------- Tools ----------

let toolCache: { at: number; ytdlp: string | null; gdl: string | null } | null = null;
async function tools() {
  if (toolCache && Date.now() - toolCache.at < 5 * 60_000) return toolCache;
  const [y, g] = await Promise.all([
    hostExec('yt-dlp --version', { user: 'user', timeoutMs: 10_000 }),
    hostExec('gallery-dl --version', { user: 'user', timeoutMs: 10_000 }),
  ]);
  toolCache = { at: Date.now(), ytdlp: y.ok ? y.stdout.trim() : null, gdl: g.ok ? g.stdout.trim() : null };
  return toolCache;
}

const lastLine = (s: string) => s.trim().split('\n').filter(Boolean).slice(-1)[0]?.replace(/^ERROR:\s*/, '').slice(0, 300) || '';

// ---------- Inspect: yt-dlp ----------

async function inspectYtdlp(url: string): Promise<{ title: string; site: string; uploader?: string; items: LinkItem[] }> {
  const r = await hostExec(`yt-dlp --ignore-config -J --flat-playlist --playlist-end 200 --no-warnings --socket-timeout 15 -- ${shq(url)}`, { user: 'user', timeoutMs: 75_000 });
  if (!r.ok || !r.stdout.trim()) throw new Error(lastLine(r.stderr) || 'yt-dlp no encontró nada');
  const j = JSON.parse(r.stdout);
  const site = String(j.extractor_key || j.extractor || '').replace(/(:.*|Playlist|User|Tab)$/g, '') || new URL(url).hostname;
  const thumbOf = (e: any) => e.thumbnail || (Array.isArray(e.thumbnails) && e.thumbnails.length ? e.thumbnails[e.thumbnails.length - 1].url : undefined);
  const mk = (e: any, i: number): LinkItem => {
    const audioOnly = e.vcodec === 'none' || (e.resolution === 'audio only');
    const heights = Array.isArray(e.formats) ? [...new Set<number>(e.formats.map((f: any) => Number(f.height)).filter((h: number) => h > 0))].sort((a, b) => b - a) : undefined;
    return {
      id: `y${i}`, kind: audioOnly ? 'audio' : 'video', via: 'ytdlp', title: String(e.title || e.id || `Video ${i + 1}`),
      url: String(e.webpage_url || e.url || url), page: String(e.webpage_url || e.url || url), thumb: thumbOf(e),
      duration: Number(e.duration) || undefined, w: Number(e.width) || undefined, h: Number(e.height) || undefined, heights,
      ext: e.ext, size: Number(e.filesize || e.filesize_approx) || undefined,
    };
  };
  const entries: any[] = Array.isArray(j.entries) ? j.entries.filter(Boolean) : [j];
  return { title: String(j.title || entries[0]?.title || url), site, uploader: j.uploader || j.channel || entries[0]?.uploader, items: entries.slice(0, MAX_ITEMS).map(mk) };
}

// ---------- Inspect: gallery-dl ----------

async function inspectGallery(url: string): Promise<{ title: string; site: string; uploader?: string; items: LinkItem[] }> {
  const r = await hostExec(`gallery-dl -j --no-download --ignore-config -- ${shq(url)}`, { user: 'user', timeoutMs: 75_000 });
  let rows: any[] = [];
  try { rows = JSON.parse(r.stdout || '[]'); } catch { /* error below */ }
  const files = rows.filter((x) => Array.isArray(x) && x[0] === 3 && typeof x[1] === 'string');
  if (!files.length) throw new Error(lastLine(r.stderr) || 'gallery-dl no encontró archivos');
  const first = files[0][2] || {};
  const items: LinkItem[] = [];
  for (const [, u, m] of files.slice(0, MAX_ITEMS)) {
    const e = String(m?.extension || extOf(u) || '').toLowerCase();
    const k = kindOfExt(e) || (m?.type === 'video' ? 'video' : 'image');
    const name = String(m?.title || m?.description || m?.filename || '').replace(/\s+/g, ' ').trim();
    items.push({
      id: `g${items.length}`, kind: k, via: 'gdl', title: name.slice(0, 120), url: u.replace(/^ytdl:/, ''), referer: url,
      ext: e || undefined, w: Number(m?.width) || undefined, h: Number(m?.height) || undefined, thumb: k === 'image' ? u : undefined,
    });
  }
  const who = first.user?.name || first.user?.username || first.username || first.author?.name || first.author || first.uploader;
  return { title: String(first.title || first.description || first.subreddit || first.gallery_title || url).replace(/\s+/g, ' ').slice(0, 120), site: String(first.category || new URL(url).hostname), uploader: typeof who === 'string' ? who : undefined, items };
}

// ---------- Inspect: any web page ----------

async function readLimited(res: Response, max: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let n = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength; chunks.push(value);
    if (n > max) { await reader.cancel().catch(() => {}); break; }
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

const decodeAttr = (s: string) => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');

async function scanPage(url: string): Promise<{ title: string; site: string; items: LinkItem[] }> {
  const res = await fetch(url, { headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml,*/*' }, redirect: 'follow', signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`El sitio respondió ${res.status}`);
  const finalUrl = new URL(res.url);
  await assertPublicUrl(finalUrl.href);
  const ctype = res.headers.get('content-type') || '';
  const direct = kindOfExt(extOf(finalUrl.href)) || (/^(image|video|audio)\//.test(ctype) ? (ctype.split('/')[0] as Kind) : null);
  if (direct) {
    await res.body?.cancel().catch(() => {});
    return { title: path.posix.basename(finalUrl.pathname) || finalUrl.hostname, site: finalUrl.hostname, items: [{ id: 'w0', kind: direct, via: 'web', title: '', url: finalUrl.href, referer: finalUrl.href, ext: extOf(finalUrl.href) || MIME_EXT[ctype.split(';')[0]] }] };
  }
  const html = await readLimited(res, 6 * 1024 * 1024);
  const base = new URL((html.match(/<base[^>]+href=["']([^"']+)["']/i)?.[1]) || finalUrl.href, finalUrl.href);
  const title = decodeAttr((html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']*)["']/i)?.[1] || html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || finalUrl.hostname).replace(/\s+/g, ' ').trim()).slice(0, 140);
  const seen = new Map<string, LinkItem>();
  const add = (raw: string | undefined, kind: Kind | null, extra: Partial<LinkItem> = {}) => {
    if (!raw) return;
    const v = decodeAttr(raw.trim());
    if (!v || /^(data:|blob:|javascript:|#|about:)/i.test(v)) return;
    let abs: string;
    try { abs = new URL(v, base).href; } catch { return; }
    if (!/^https?:/.test(abs)) return;
    const e = extOf(abs);
    const k = kind || kindOfExt(e);
    if (!k || seen.size >= MAX_ITEMS * 2) return;
    const key = abs.split('#')[0];
    if (seen.has(key)) { Object.assign(seen.get(key)!, Object.fromEntries(Object.entries(extra).filter(([, x]) => x !== undefined))); return; }
    seen.set(key, { id: '', kind: k, via: 'web', title: '', url: key, referer: finalUrl.href, thumb: k === 'image' ? key : undefined, ext: e || undefined, ...extra });
  };
  const attrs = (tag: string) => {
    const o: Record<string, string> = {};
    for (const m of tag.matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) o[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? '';
    return o;
  };
  const srcset = (v: string) => {
    let best = '', bw = -1;
    for (const part of v.split(',')) {
      const [u, d] = part.trim().split(/\s+/);
      if (!u) continue;
      const w = d ? parseFloat(d) * (d.endsWith('x') ? 1000 : 1) : 0;
      if (w >= bw) { best = u; bw = w; }
    }
    return best;
  };
  for (const m of html.matchAll(/<(img|source|video|audio|embed|iframe)\b[^>]*>/gi)) {
    const a = attrs(m[0]);
    const tag = m[1].toLowerCase();
    const alt = decodeAttr(a.alt || a.title || '').trim();
    const dims = { w: Number(a.width) || undefined, h: Number(a.height) || undefined };
    if (tag === 'img') {
      const cand = a['data-original'] || a['data-full'] || a['data-large-file'] || a['data-src'] || a['data-lazy-src'] || (a.srcset && srcset(a.srcset)) || (a['data-srcset'] && srcset(a['data-srcset'])) || a.src;
      add(cand, 'image', { title: alt, ...dims });
    } else if (tag === 'source') {
      const cand = a.src || (a.srcset && srcset(a.srcset));
      const t = (a.type || '').split('/')[0];
      add(cand, t === 'video' || t === 'audio' || t === 'image' ? (t as Kind) : null);
    } else if (tag === 'video') { add(a.src, 'video', { title: alt }); add(a.poster, 'image'); }
    else if (tag === 'audio') add(a.src, 'audio', { title: alt });
    else if (tag === 'iframe' || tag === 'embed') {
      const s = a.src || a['data-src'] || '';
      if (/(youtube\.com\/embed|youtube-nocookie\.com\/embed|player\.vimeo\.com|dailymotion\.com\/embed|streamable\.com\/e|twitch\.tv\/|facebook\.com\/plugins\/video|tiktok\.com\/embed)/i.test(s)) {
        try { const abs = new URL(s, base).href; seen.set('embed:' + abs, { id: '', kind: 'video', via: 'ytdlp', title: alt || 'Video incrustado', url: abs, page: abs }); } catch { /* skip */ }
      }
    }
  }
  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    const a = attrs(m[0]);
    const prop = (a.property || a.name || '').toLowerCase();
    if (/^(og:image(:secure_url)?|twitter:image(:src)?)$/.test(prop)) add(a.content, 'image');
    else if (/^og:video(:secure_url|:url)?$/.test(prop)) add(a.content, kindOfExt(extOf(a.content || '')) === 'video' ? 'video' : null);
    else if (/^og:audio(:secure_url|:url)?$/.test(prop)) add(a.content, 'audio');
  }
  for (const m of html.matchAll(/<a\b[^>]*>/gi)) {
    const a = attrs(m[0]);
    if (a.href && kindOfExt(extOf(a.href))) add(a.href, null, { title: decodeAttr(a.title || '').trim() });
  }
  for (const m of html.matchAll(/url\(\s*["']?([^"')]+\.(?:jpe?g|png|gif|webp|avif))(?:\?[^"')]*)?["']?\s*\)/gi)) add(m[1], 'image');
  // Media that only appears as a plain URL inside scripts / JSON blobs.
  for (const m of html.matchAll(/https?:\\?\/\\?\/[^\s"'<>\\]+?\.(?:mp4|webm|m3u8|mp3|m4a)(?:\?[^\s"'<>\\]*)?/gi)) add(m[0].replace(/\\\//g, '/'), null);

  let items = [...seen.values()];
  // Size + real type of each candidate (bounded: a page can reference hundreds).
  const budget = Date.now() + 6000;
  let idx = 0;
  const worker = async () => {
    while (idx < items.length && Date.now() < budget) {
      const it = items[idx++];
      if (it.via !== 'web') continue;
      try {
        const h = await fetch(it.url, { method: 'HEAD', headers: { 'user-agent': UA, referer: finalUrl.href }, redirect: 'follow', signal: AbortSignal.timeout(3500) });
        const len = Number(h.headers.get('content-length'));
        if (Number.isFinite(len) && len > 0) it.size = len;
        const ct = (h.headers.get('content-type') || '').split(';')[0];
        if (!it.ext && MIME_EXT[ct]) it.ext = MIME_EXT[ct];
      } catch { /* size stays unknown */ }
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  items = items.filter((it) => !(it.kind === 'image' && it.size !== undefined && it.size < 2048));
  items.forEach((it, i) => { it.id = `w${i}`; });
  return { title, site: finalUrl.hostname.replace(/^www\./, ''), items: items.slice(0, MAX_ITEMS) };
}

// ---------- Download ----------

type JobState = 'queued' | 'running' | 'done' | 'error' | 'cancelled';
interface DlJob {
  id: string; title: string; site: string; state: JobState; total: number; done: number; failed: number; pct: number; current?: string;
  folder: string; files: string[]; errors: string[]; created: number; finished?: number;
  cancelled?: boolean; kill?: () => void;
}
const dlJobs = new Map<string, DlJob>();
let dlChain: Promise<void> = Promise.resolve();
const publicJob = (j: DlJob) => { const { cancelled, kill, ...r } = j; void cancelled; void kill; return r; };

const slug = (s: string, max = 80) =>
  s.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').replace(/^[.\s]+|[.\s]+$/g, '').slice(0, max).trim();
const today = () => { const d = new Date(); const p = (n: number) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; };
const siteSlug = (s: string) => {
  let h = s.toLowerCase().trim();
  if (h.includes('.')) {
    const p = h.split('.');
    p.pop();
    if (p.length > 1 && ['co', 'com', 'org', 'net', 'gov', 'edu'].includes(p[p.length - 1])) p.pop();
    h = p[p.length - 1] || h;
  }
  return slug(h, 24) || 'web';
};
const unescapeName = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };
const KIND_DIR: Record<Kind, string> = { image: 'Imágenes', video: 'Videos', audio: 'Audios', file: 'Archivos' };

// Runs a host command and feeds each stdout line to `onLine`.
async function run(job: DlJob, cmd: string, onLine: (l: string) => void, timeoutSec: number): Promise<{ code: number; err: string }> {
  const proc = hostSpawn(cmd, { user: 'user', timeoutSec });
  job.kill = () => killHostProc(proc);
  const err = new Response(proc.stderr as ReadableStream).text();
  const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
  const dec = new TextDecoder();
  let buf = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const parts = buf.split(/\r|\n/);
    buf = parts.pop() || '';
    parts.forEach((l) => l && onLine(l));
  }
  if (buf) onLine(buf);
  const code = await proc.exited;
  job.kill = undefined;
  return { code, err: await err };
}

const YT_COMMON = '--ignore-config --no-playlist --no-warnings --socket-timeout 20 --retries 3 --concurrent-fragments 4 -q --progress --newline';

async function downloadItem(job: DlJob, it: LinkItem, dir: string, base: string, mode: string): Promise<string> {
  const wantAudio = mode === 'audio';
  if (it.via === 'ytdlp') {
    await assertPublicUrl(it.page || it.url);
    const h = /^\d+$/.test(mode) ? Number(mode) : 0;
    const fmt = wantAudio
      ? '-f ba/b -x --audio-format mp3 --audio-quality 0 --embed-metadata'
      : `-f "bv*+ba/b" -S "${h ? `res:${h},` : 'res,'}vcodec:h264,acodec:m4a" --merge-output-format mp4 --embed-metadata`;
    let out = '';
    const cmd = `yt-dlp ${YT_COMMON} ${fmt} --progress-template ${shq('download:AXPCT %(progress._percent_str)s')} --print ${shq('after_move:AXFILE %(filepath)s')} -o ${shq(`${dir}/${base}.%(ext)s`)} -- ${shq(it.page || it.url)}`;
    const r = await run(job, cmd, (l) => {
      if (l.startsWith('AXFILE ')) out = l.slice(7).trim();
      else if (l.startsWith('AXPCT ')) { const p = parseFloat(l.slice(6)); if (Number.isFinite(p)) job.pct = Math.min(99, Math.round(((job.done + p / 100) / job.total) * 100)); }
    }, 3 * 3600);
    if (job.cancelled) throw new Error('cancelado');
    if (r.code !== 0 || !out) throw new Error(lastLine(r.err) || 'yt-dlp no pudo descargarlo');
    return out;
  }
  await assertPublicUrl(it.url);
  const ext = it.ext || kindOfExt(extOf(it.url)) && extOf(it.url) || (it.kind === 'image' ? 'jpg' : it.kind === 'video' ? 'mp4' : it.kind === 'audio' ? 'mp3' : 'bin');
  const part = `${dir}/${base}.part`;
  const cmd = `curl -fsSL --proto '=http,https' --proto-redir '=http,https' --max-redirs 6 --connect-timeout 20 --retry 2 -A ${shq(UA)} ${it.referer ? `-e ${shq(it.referer)} ` : ''}-w '%{content_type}' -o ${shq(part)} -- ${shq(it.url)}`;
  let ctype = '';
  const r = await run(job, cmd, (l) => { ctype += l; }, 3600);
  if (job.cancelled) { await hostExec(`rm -f -- ${shq(part)}`, { user: 'user', timeoutMs: 10_000 }); throw new Error('cancelado'); }
  if (r.code !== 0) { await hostExec(`rm -f -- ${shq(part)}`, { user: 'user', timeoutMs: 10_000 }); throw new Error(lastLine(r.err).replace(/^curl: \(\d+\)\s*/, '') || 'no se pudo descargar'); }
  // A URL without a recognisable extension gets the one its content type says.
  const finalExt = (kindOfExt(ext) || ext === 'bin') && !it.ext ? (MIME_EXT[ctype.split(';')[0].trim()] || ext) : ext;
  const finalName = await freeName(dir, `${base}.${finalExt}`);
  const mv = await hostExec(`mv -f -- ${shq(part)} ${shq(`${dir}/${finalName}`)}`, { user: 'user', timeoutMs: 15_000 });
  if (!mv.ok) throw new Error('no se pudo guardar el archivo');
  return `${dir}/${finalName}`;
}

async function runDownload(job: DlJob, insp: Inspection, items: LinkItem[], mode: string): Promise<void> {
  const { s, error } = await ensureReady(true);
  if (error) throw new Error(error);
  const disk = await diskUsage(s.dir);
  if (disk && disk.free < 1024 * 1024 * 1024) throw new Error('Casi no queda espacio en el disco elegido');
  const root = path.posix.join(s.dir, FILES_AREA, 'Descargas');
  const date = today();
  const many = items.length > 1;
  const siteName = siteSlug(insp.site);
  // One file goes straight into Descargas; several get their own dated folder,
  // split by type when the batch mixes images, videos and audio.
  const topName = many ? `${date} · ${siteName} · ${slug(insp.title, 60) || 'descarga'}` : '';
  const top = many ? path.posix.join(root, await freeName(root, topName)) : root;
  const kinds = new Set(items.map((i) => (mode === 'audio' && i.via === 'ytdlp' ? 'audio' : i.kind)));
  const split = many && kinds.size > 1;
  const width = Math.max(2, String(items.length).length);
  job.folder = many ? path.posix.relative(path.posix.join(s.dir, FILES_AREA), top) : 'Descargas';
  const counters = new Map<string, number>();

  for (const it of items) {
    if (job.cancelled) break;
    const eff: Kind = mode === 'audio' && it.via === 'ytdlp' ? 'audio' : it.kind;
    const dir = split ? path.posix.join(top, KIND_DIR[eff]) : top;
    await hostExec(`mkdir -p -- ${shq(dir)}`, { user: 'user', timeoutMs: 15_000 });
    const n = (counters.get(dir) || 0) + 1;
    counters.set(dir, n);
    const title = slug(it.title, 70) || slug(unescapeName(path.posix.basename(new URL(it.url).pathname)).replace(/\.[^.]+$/, ''), 50) || KIND_DIR[eff].toLowerCase().replace(/s$/, '');
    const stem = many ? `${String(n).padStart(width, '0')} - ${title}` : `${date} · ${siteName} · ${title}`;
    job.current = it.title || title;
    try {
      const file = await downloadItem(job, it, dir, stem, mode);
      job.files.push(path.posix.relative(path.posix.join(s.dir, FILES_AREA), file));
      job.done++;
    } catch (e) {
      if (job.cancelled) break;
      job.failed++;
      job.errors.push(`${it.title || title}: ${String((e as Error)?.message || e).slice(0, 240)}`);
    }
    job.pct = Math.min(99, Math.round(((job.done + job.failed) / job.total) * 100));
  }
  // Nothing saved → do not leave an empty dated folder behind.
  if (many && !job.files.length) await hostExec(`rmdir -p --ignore-fail-on-non-empty -- ${shq(top)} 2>/dev/null; true`, { user: 'user', timeoutMs: 10_000 });
}

// ---------- Routes ----------

const ok = (c: { json: (b: unknown, s?: number) => Response }, extra: Record<string, unknown> = {}) => c.json({ ok: true, ...extra });
const fail = (c: { json: (b: unknown, s?: number) => Response }, status: number, error: string) => c.json({ ok: false, error }, status);

export function registerLinkRoutes(app: Hono): void {
  setInterval(() => {
    const cut = Date.now() - INSPECT_TTL;
    for (const [k, v] of inspections) if (v.created < cut) inspections.delete(k);
    for (const [k, j] of dlJobs) if (j.finished && j.finished < Date.now() - 6 * 3_600_000) dlJobs.delete(k);
  }, 5 * 60_000).unref();

  app.get('/api/temp/links/tools', async (c) => { const t = await tools(); return ok(c, { ytdlp: t.ytdlp, gallerydl: t.gdl }); });

  app.post('/api/temp/links/inspect', async (c) => {
    const b = await c.req.json<{ url?: string }>().catch(() => ({} as never));
    let u: URL;
    try { u = await assertPublicUrl(String(b.url || '')); } catch (e) { return fail(c, 400, (e as Error).message); }
    const t = await tools();
    const notes: string[] = [];
    if (!t.ytdlp) notes.push('yt-dlp no está instalado: no se pueden bajar videos de plataformas.');
    if (!t.gdl) notes.push('gallery-dl no está instalado: los carruseles de imágenes de redes pueden no aparecer.');
    const [y, g] = await Promise.allSettled([t.ytdlp ? inspectYtdlp(u.href) : Promise.reject(new Error('sin yt-dlp')), t.gdl ? inspectGallery(u.href) : Promise.reject(new Error('sin gallery-dl'))]);
    let title = '', site = '', uploader: string | undefined;
    let items: LinkItem[] = [];
    if (y.status === 'fulfilled') { ({ title, site, uploader } = y.value); items = y.value.items; }
    if (g.status === 'fulfilled') {
      // Videos already come (better) from yt-dlp; keep gallery-dl for images and anything yt-dlp missed.
      const extra = g.value.items.filter((i) => !(items.some((x) => x.kind === 'video') && i.kind === 'video'));
      if (!items.length) { title = g.value.title; site = g.value.site; uploader = g.value.uploader; }
      items = [...items, ...extra];
    }
    if (!items.length) {
      try {
        const w = await scanPage(u.href);
        title = w.title; site = w.site; items = w.items;
      } catch (e) {
        const why = y.status === 'rejected' ? String(y.reason?.message || '') : '';
        const login = /login|sign in|cookies|private|restricted|age/i.test(why + (g.status === 'rejected' ? String(g.reason?.message || '') : ''));
        return fail(c, 422, login
          ? 'Ese contenido necesita iniciar sesión (es privado o de edad restringida). AXON no usa tus cuentas.'
          : `No se encontró nada para descargar. ${(e as Error).message}${why ? ' · ' + why : ''}`);
      }
    }
    items.forEach((it, i) => { it.id = `${it.via[0]}${i}`; });
    const insp: Inspection = { id: randomBytes(6).toString('hex'), url: u.href, title: title || u.hostname, site: site || u.hostname, uploader, items: items.slice(0, MAX_ITEMS), created: Date.now(), notes };
    inspections.set(insp.id, insp);
    return ok(c, { inspection: insp });
  });

  app.post('/api/temp/links/download', async (c) => {
    const b = await c.req.json<{ inspection?: string; items?: string[]; mode?: string }>().catch(() => ({} as never));
    const insp = inspections.get(String(b.inspection || ''));
    if (!insp) return fail(c, 404, 'El análisis venció. Volvé a analizar el link.');
    const want = new Set(Array.isArray(b.items) ? b.items.map(String) : []);
    const items = insp.items.filter((i) => want.has(i.id));
    if (!items.length) return fail(c, 400, 'Elegí al menos un archivo');
    const mode = b.mode === 'audio' ? 'audio' : ['2160', '1440', '1080', '720', '480', '360'].includes(String(b.mode)) ? String(b.mode) : 'best';
    const { error } = await ensureReady(true);
    if (error) return fail(c, 409, error);
    const job: DlJob = { id: randomBytes(6).toString('hex'), title: insp.title, site: insp.site, state: 'queued', total: items.length, done: 0, failed: 0, pct: 0, folder: '', files: [], errors: [], created: Date.now() };
    dlJobs.set(job.id, job);
    dlChain = dlChain.then(async () => {
      if (job.cancelled) { job.state = 'cancelled'; job.finished = Date.now(); return; }
      job.state = 'running';
      try { await runDownload(job, insp, items, mode); job.state = job.cancelled ? 'cancelled' : job.done ? 'done' : 'error'; if (!job.done && !job.cancelled && !job.errors.length) job.errors.push('No se descargó nada'); }
      catch (e) { job.state = job.cancelled ? 'cancelled' : 'error'; job.errors.push(String((e as Error)?.message || e).slice(0, 300)); }
      finally { job.pct = job.state === 'done' ? 100 : job.pct; job.current = undefined; job.finished = Date.now(); }
    }).catch(() => {});
    return ok(c, { job: publicJob(job) });
  });

  app.get('/api/temp/links/jobs', (c) => ok(c, { jobs: [...dlJobs.values()].sort((a, b) => b.created - a.created).map(publicJob) }));

  app.delete('/api/temp/links/jobs/:id', (c) => {
    const j = dlJobs.get(c.req.param('id'));
    if (!j) return ok(c);
    if (j.state === 'running' || j.state === 'queued') { j.cancelled = true; j.kill?.(); } else dlJobs.delete(j.id);
    return ok(c);
  });
}
