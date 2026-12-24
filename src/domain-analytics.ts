import type { Hono } from 'hono';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { AnalyticsStore } from './analytics-store';
import { hostExec, hostToContainer, procStartTime } from './host';
import { resolveHostPath } from './host-storage';
import { writeHostFile } from './files';
import type { DomainMapping, Project, PortProcess } from './types';

type Verification = { verified: boolean; reason: string; pending?: boolean };
type PublicationResult = {ok: boolean; message?: string; backup?: string; restart?: 'done'|'failed'|'none'};
type ServiceTarget = {unit:string;pid:number;start:number;port:number;hostname:string};
type PublishEntry = {root:string;file:string;kind:'astro'|'vite';service?:ServiceTarget};
type Deps = { domains: () => DomainMapping[]; projects: () => Promise<Project[]>; processes?: () => Promise<PortProcess[]>; dockerRoots?: (port: number) => Promise<string[]>; productionProcess?: (pid:number) => Promise<boolean>; verify?: (domain: DomainMapping) => Promise<Verification>; publish?: (entry: PublishEntry, domain: DomainMapping, action:'install'|'remove') => Promise<PublicationResult>; ip: (c: any) => string; directory: string; origin: string };
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const marker = (id: string) => `axon-analytics:${id}`;
const idPattern = /^[a-zA-Z0-9_-]{1,100}$/;
const hostnamePattern = /^(?=.{1,253}$)[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;
function tagFor(d: DomainMapping, origin: string, jsx: boolean, astro: boolean) {
  const comment = jsx ? `{/* ${marker(d.id)} */}` : `<!-- ${marker(d.id)} -->`;
  return `<script ${astro?'is:inline ':''}${jsx?'':'defer '}src="${origin}/axon-analytics/tracker.js" data-axon-domain="${d.id}" data-axon-host="${d.fullDomain}"${jsx?' />':'></script>'}${comment}`;
}
const tracker = `(()=>{const s=document.currentScript;if(!s)return;const id=s.dataset.axonDomain, endpoint=new URL('/axon-analytics/event',s.src).href;if(!id||s.dataset.axonHost!==location.hostname)return;window.__axonAnalytics=window.__axonAnalytics||{};if(window.__axonAnalytics[id])return;window.__axonAnalytics[id]=true;let sid;try{sid=sessionStorage.getItem('axon-analytics-session');if(!sid){sid=crypto.randomUUID();sessionStorage.setItem('axon-analytics-session',sid)}}catch{sid=crypto.randomUUID()}const send=(kind,target='')=>{if(document.visibilityState==='hidden'&&kind==='heartbeat')return;const payload=JSON.stringify({domain:id,session:sid,kind,target,page:location.pathname,width:screen.width,height:screen.height});navigator.sendBeacon(endpoint,new Blob([payload],{type:'text/plain'}))};send('pageview');let last=location.pathname;setInterval(()=>{if(location.pathname!==last){last=location.pathname;send('pageview')}else send('heartbeat')},30000);document.addEventListener('click',e=>{if(e.target instanceof Element){const el=e.target.closest('a,button,[role=button]');if(el){const ident=/^[a-zA-Z][a-zA-Z0-9_-]{0,60}$/.test(el.id)?'#'+el.id:'';send('click',el.tagName.toLowerCase()+ident)}}},{passive:true});})();`;

async function detect(d: DomainMapping, deps: Deps) {
  const projects = await deps.projects();
  let matches: Project[];
  let listeners: PortProcess[] = [];
  if (d.processType === 'docker') {
    const roots = [...new Set(await deps.dockerRoots?.(d.port) || [])];
    matches = roots.map((cwd, i) => projects.find(p => p.cwd === cwd) || {id:`container-${i}`,name:d.projectName,cwd,type:'other',autoDetect:false} as Project);
  } else if (deps.processes) {
    listeners = (await deps.processes()).filter(p => p.ports.includes(d.port) && p.cwd.startsWith('/'));
    const roots = [...new Set(listeners.map(p => p.cwd))];
    matches = roots.map((cwd, i) => projects.filter(p => cwd === p.cwd || cwd.startsWith(p.cwd + '/')).sort((a,b) => b.cwd.length - a.cwd.length)[0] || {id:`process-${i}`,name:path.basename(cwd),cwd,type:'other',autoDetect:false} as Project);
    matches = [...new Map(matches.map(p => [p.cwd,p])).values()];
  } else matches = projects.filter(p => p.running?.ports.includes(d.port));
  if (matches.length !== 1) throw new Error('No se pudo asociar el puerto a un único proyecto con código fuente accesible.');
  const p = matches[0];
  const root = await resolveHostPath(p.cwd, { directory: true, fresh: true });
  // Only source entry points whose semantics we can verify. Do not edit build output.
  const candidates = ['index.html', 'public/index.html', 'src/app.html', 'app/layout.tsx', 'src/app/layout.tsx', 'app/layout.jsx', 'src/app/layout.jsx', 'app/layout.js', 'src/app/layout.js', 'pages/_document.tsx', 'src/pages/_document.tsx', 'pages/_document.jsx', 'src/pages/_document.jsx'].map(f => path.join(root, f));
  try {
    const names = await readdir(hostToContainer(path.join(root, 'src/layouts')));
    for (const name of names) if (/^[\w.-]+\.astro$/.test(name)) candidates.push(path.join(root, 'src/layouts', name));
  } catch { /* No Astro layouts directory. */ }
  const found: { file: string; text: string; jsx: boolean; astro: boolean; end: RegExp }[] = [];
  for (const file of candidates) {
    try {
      const st = await lstat(hostToContainer(file));
      if (!st.isFile() || st.isSymbolicLink() || st.size > 512 * 1024) continue;
      const text = await readFile(hostToContainer(file), 'utf8');
      const jsx = /\.(?:tsx|jsx|js)$/.test(file);
      const astro = file.endsWith('.astro');
      const body = /\/app\/layout\./.test(file);
      const end = body ? /<\/body\s*>/i : /<\/head\s*>/i;
      const count = body ? (text.match(/<\/body\s*>/gi) || []).length : (text.match(/<\/head\s*>/gi) || []).length;
      if (count === 1) found.push({file,text,jsx,astro,end});
    } catch { /* absent */ }
  }
  if (found.length !== 1) throw new Error('No se encontró un único punto de entrada compatible. No se modificó ningún archivo.');
  const listener = listeners.length === 1 ? listeners[0] : undefined;
  const cmd = listener?.cmd || '';
  const standardArgs = !/--(?:root|outDir)(?:\s|=)/i.test(cmd);
  let kind: 'astro'|'vite'|null = null;
  if (found[0]!.astro && standardArgs && /\bastro(?:\.mjs)?\s+preview\b/.test(cmd)) kind='astro';
  if (!found[0]!.astro && found[0]!.file === path.join(root,'index.html') && standardArgs) {
    if (/\bvite(?:\.js)?\s+preview\b/.test(cmd)) kind='vite';
    else if (listener && /\btsx\b.*\bserver\/index\.ts\b/.test(cmd) && await deps.productionProcess?.(listener.pid)) {
      try {
        const server = await readFile(hostToContainer(path.join(root,'server/index.ts')),'utf8');
        if (/process\.env\.NODE_ENV\s*===\s*["']production["']/.test(server) && /express\.static\s*\(\s*staticRoot\s*\)/.test(server) && /STATIC_DIRECTORY\s*\|\|\s*["']dist["']/.test(server)) kind='vite';
      } catch { /* Unsupported server layout. */ }
    }
  }
  let service: ServiceTarget|undefined;
  if (kind === 'astro' && listener?.identity?.unitScope === 'user' && !listener.identity.protected && /^[a-zA-Z0-9][a-zA-Z0-9_.@:-]{0,190}\.service$/.test(listener.identity.unit || '')) {
    const start=procStartTime(listener.pid);
    try {
      const target=new URL(d.target);
      if (start && target.protocol === 'http:' && ['localhost','127.0.0.1'].includes(target.hostname) && Number(target.port) === d.port)
        service={unit:listener.identity.unit!,pid:listener.pid,start,port:d.port,hostname:d.fullDomain};
    } catch { /* The target cannot be verified as loopback. */ }
  }
  return { project:p, root, kind, service, ...found[0] };
}

const shellQuote = (s: string) => `'${s.replace(/'/g, `'"'"'`)}'`;
async function publishStatic(entry: PublishEntry, domain: DomainMapping, action: 'install'|'remove') {
  const script=await readFile(new URL('./analytics-build-host.py',import.meta.url),'utf8');
  const selfStat=await readFile('/proc/self/stat','utf8');
  const ownerStart=selfStat.slice(selfStat.lastIndexOf(')')+1).trim().split(/\s+/)[19];
  if (!ownerStart) throw new Error('No se pudo identificar la tarea de publicación.');
  const params=JSON.stringify({root:entry.root,entry:entry.file,domain:domain.id,action,kind:entry.kind,service:entry.service,ownerPid:process.pid,ownerStart});
  const result=await hostExec(`python3 -c ${shellQuote(script)} ${shellQuote(params)}`,{user:'user',timeoutMs:260_000});
  if (!result.ok) return {ok:false,message:'No se pudo completar la compilación; se conservó la versión anterior.'};
  try { return JSON.parse(result.stdout) as {ok:boolean;message?:string;backup?:string;restart?:'done'|'failed'|'none'}; }
  catch { return {ok:false,message:'No se pudo confirmar la publicación; revisá el estado del sitio.'}; }
}

export function registerAnalyticsPublic(app: Hono, deps: Deps, store: AnalyticsStore) {
  const counters = new Map<string, {at:number; count:number}>();
  app.get('/axon-analytics/tracker.js', c => c.body(tracker, 200, {'Content-Type':'application/javascript; charset=utf-8','Cache-Control':'public, max-age=300','X-Content-Type-Options':'nosniff'}));
  app.post('/axon-analytics/event', async c => {
    const origin = c.req.header('origin');
    let hostname = ''; try { const u = new URL(origin || ''); if (u.protocol !== 'https:' || u.origin !== origin) return c.body(null,403); hostname = u.hostname; } catch { return c.body(null,403); }
    if (Number(c.req.header('content-length') || 0) > 4096) return c.body(null,413);
    const text = await c.req.text(); if (text.length > 4096) return c.body(null,413);
    let e: any; try { e = JSON.parse(text); } catch { return c.body(null,400); }
    const domain = deps.domains().find(d => d.id === e?.domain && d.fullDomain === hostname);
    if (!domain || !store.installed(domain.id) || (typeof e.session !== 'string' || !idPattern.test(e.session)) || !['pageview','click','heartbeat'].includes(e.kind) || typeof e.page !== 'string' || !e.page.startsWith('/') || e.page.length > 500 || /[?#\x00-\x1f]/.test(e.page)) return c.body(null,400);
    const ip = deps.ip(c).slice(0,100), now = Date.now();
    const key = ip + ':' + domain.id, entry = counters.get(key);
    if (entry && now-entry.at < 60_000) { if (++entry.count > 120) return c.body(null,429); }
    else { if (counters.size >= 10000) for (const [k,v] of counters) if (now-v.at>60_000) counters.delete(k); if (counters.size >= 10000 && !counters.has(key)) return c.body(null,429); counters.set(key,{at:now,count:1}); }
    if (counters.size > 10000) for (const [k,v] of counters) if (now-v.at>60_000) counters.delete(k);
    const dimension = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? Math.max(0,Math.min(20000,Math.round(v))) : 0;
    store.record({domain:domain.id,session:e.session,kind:e.kind,page:e.page,ip,agent:(c.req.header('user-agent') || '').slice(0,512),width:dimension(e.width),height:dimension(e.height),target:typeof e.target === 'string' && /^[a-z0-9#_-]{0,80}$/i.test(e.target) ? e.target : ''},now);
    return c.body(null,204,{'Access-Control-Allow-Origin':origin!, 'Vary':'Origin'});
  });
}

export async function verifyAnalyticsPage(d: DomainMapping, fetchPage: typeof fetch = fetch): Promise<Verification> {
    try {
      let url = new URL(`https://${d.fullDomain}/`);
      let response: Response | undefined;
      for (let redirects=0; redirects<=4; redirects++) {
        response=await fetchPage(url, {redirect:'manual',signal:AbortSignal.timeout(8000)});
        if (![301,302,303,307,308].includes(response.status)) break;
        const location=response.headers.get('location');
        await response.body?.cancel().catch(()=>{});
        if (!location) return {verified:false,reason:'El sitio redirige sin indicar un destino válido.'};
        const next=new URL(location,url);
        if (next.protocol!=='https:' || next.hostname!==d.fullDomain || next.port) return {verified:false,reason:'El sitio redirige a otra dirección; comprobá allí que el código esté instalado.'};
        if (/\/(?:login|signin|sign-in|auth)(?:\/|$)/i.test(next.pathname)) return {verified:false,pending:true,reason:'El sitio requiere iniciar sesión. La medición se comprobará cuando alguien entre a la aplicación.'};
        if (redirects===4) return {verified:false,reason:'El sitio redirige demasiadas veces; no se pudo comprobar.'};
        url=next;
      }
      if (!response?.ok || !response.body) return {verified:false,reason:`El sitio respondió ${response?.status || 'sin respuesta'}; no se pudo comprobar.`};
      const reader=response.body.getReader(); let html='', size=0;
      while(size<2_000_000) { const {done,value}=await reader.read(); if(done) break; size+=value.length; html+=new TextDecoder().decode(value); }
      await reader.cancel().catch(()=>{});
      const verified=html.includes(`data-axon-domain="${d.id}"`) && html.includes('/axon-analytics/tracker.js');
      return {verified,reason:verified?'El código aparece en la página publicada.':url.pathname !== '/' ? 'La página redirigida no muestra el código; podría requerir acceso o una nueva publicación.' : 'El código aún no aparece en la página publicada. El proyecto podría necesitar una nueva compilación.'};
    } catch { return {verified:false,reason:'No se pudo consultar el sitio publicado.'}; }
}

export function registerAnalyticsAdmin(app: Hono, deps: Deps, store: AnalyticsStore) {
  const domainFor = (id: string) => deps.domains().find(d => d.id === id && idPattern.test(id) && hostnamePattern.test(d.fullDomain));
  const verify = deps.verify || verifyAnalyticsPage;
  const activePublications = new Set<string>();
  function schedulePublication(d: DomainMapping, entry: Awaited<ReturnType<typeof detect>>, action: 'install'|'remove'): boolean {
    if (!entry.kind) return false;
    const publicationEntry = {root:entry.root,file:entry.file,kind:entry.kind,service:entry.service};
    activePublications.add(d.id);
    store.setPublication(d.id,'running','Preparando y comprobando la nueva versión del sitio…');
    void (async () => {
      try {
        const result=await (deps.publish || publishStatic)(publicationEntry,d,action);
        if (!result.ok) { store.setPublication(d.id,'attention',result.message || 'No se pudo publicar la nueva versión.'); return; }
        if (result.restart === 'failed') { store.setPublication(d.id,'attention',result.message || 'La nueva versión se publicó, pero el servicio que la sirve no se pudo reiniciar; puede seguir mostrando la versión anterior.'); return; }
        if (action === 'remove') { store.setPublication(d.id,'done','El código se retiró y la nueva versión quedó publicada.'); return; }
        const check=await verify(d);
        store.setPublication(d.id,check.verified || check.pending?'done':'attention',check.verified?'El seguimiento está instalado y publicado.':check.reason);
      } catch { store.setPublication(d.id,'attention','No se pudo completar la publicación. Comprobá el estado del sitio.'); }
      finally { activePublications.delete(d.id); }
    })();
    return true;
  }
  app.get('/api/domains/:id/analytics', c => {
    const d=domainFor(c.req.param('id')); if(!d) return c.json({ok:false,error:'Dominio no encontrado'},404);
    const days = Math.max(1,Math.min(365,Number(c.req.query('days')) || 30));
    return c.json({ok:true,installation:store.installed(d.id),publication:store.publication(d.id),...store.summary(d.id, Date.now()-days*86400_000)});
  });
  app.get('/api/domains/:id/analytics/verify', async c => {
    const d=domainFor(c.req.param('id')); if(!d) return c.json({ok:false,error:'Dominio no encontrado'},404);
    const installation=store.installed(d.id);
    if(!installation) return c.json({ok:true,verified:false,reason:'El seguimiento no está instalado.'});
    const result=await verify(d);
    if (result.pending && store.hasEvents(d.id,installation.installed_at)) return c.json({ok:true,verified:true,reason:'AXON recibió actividad desde la aplicación.'});
    return c.json({ok:true,...result});
  });
  app.post('/api/domains/:id/analytics/manual', c => {
    const d=domainFor(c.req.param('id')); if(!d) return c.json({ok:false,error:'Dominio no encontrado'},404);
    const existing=store.installed(d.id);
    if(existing && existing.file !== '(manual)') return c.json({ok:false,error:'El seguimiento ya está instalado en un archivo del proyecto.'},409);
    if (activePublications.has(d.id)) return c.json({ok:false,error:'La publicación todavía está en curso.'},409);
    store.clearPublication(d.id);
    store.setInstalled(d.id,'(manual)');
    return c.json({ok:true,code:tagFor(d,deps.origin,false,false)});
  });
  app.post('/api/domains/:id/analytics/publish', async c => {
    const d=domainFor(c.req.param('id')); if(!d) return c.json({ok:false,error:'Dominio no encontrado'},404);
    if (activePublications.has(d.id)) return c.json({ok:false,error:'La publicación todavía está en curso.'},409);
    const saved=store.installed(d.id);
    if (!saved || saved.file === '(manual)') return c.json({ok:false,error:'No hay una instalación automática para publicar.'},409);
    try {
      const entry=await detect(d,deps);
      if (entry.file !== saved.file || !entry.text.includes(tagFor(d,deps.origin,entry.jsx,entry.astro))) return c.json({ok:false,error:'El código instalado cambió; revisá el proyecto antes de publicar.'},409);
      if (!schedulePublication(d,entry,'install')) return c.json({ok:false,error:'Este proyecto necesita su publicación habitual.'},409);
      return c.json({ok:true,pending:true,reason:'Preparando la nueva versión del sitio.'});
    } catch(e) { return c.json({ok:false,error:e instanceof Error?e.message:'No se pudo preparar la publicación.'},409); }
  });
  app.post('/api/domains/:id/analytics/remove', async c => {
    const d=domainFor(c.req.param('id')); if(!d) return c.json({ok:false,error:'Dominio no encontrado'},404);
    if (activePublications.has(d.id)) return c.json({ok:false,error:'La publicación todavía está en curso.'},409);
    try {
      const saved=store.installed(d.id); if(!saved) return c.json({ok:true,already:true});
      if(saved.file === '(manual)') { store.removeInstalled(d.id); store.clearPublication(d.id); return c.json({ok:true,notice:'Seguimiento desactivado. Retirá también el código de la página.'}); }
      const entry=await detect(d,deps);
      if(entry.file!==saved.file) throw new Error('El archivo instalado ya no coincide con el proyecto detectado.');
      const tag=tagFor(d,deps.origin,entry.jsx,entry.astro);
      if(!entry.text.includes(tag)) throw new Error('El código instalado cambió; no se puede retirar automáticamente.');
      const updated=entry.text.replace(tag+'\n','').replace(tag,'');
      const result=await writeHostFile(entry.file,Buffer.from(updated),'',{sha:hash(entry.text)});
      if(!result.ok) throw new Error(result.error || 'No se pudo guardar el archivo.');
      store.removeInstalled(d.id);
      if (schedulePublication(d,entry,'remove')) return c.json({ok:true,pending:true,notice:'Código retirado. Preparando la nueva versión del sitio.'});
      store.clearPublication(d.id);
      return c.json({ok:true,notice:'Código retirado. Puede ser necesario volver a desplegar el proyecto.'});
    } catch(e) { return c.json({ok:false,error:e instanceof Error?e.message:'No se pudo retirar'},409); }
  });
  app.post('/api/domains/:id/analytics/install', async c => {
    const d=domainFor(c.req.param('id')); if(!d) return c.json({ok:false,error:'Dominio no encontrado'},404);
    if (activePublications.has(d.id)) return c.json({ok:false,error:'La publicación todavía está en curso.'},409);
    try {
      const entry=await detect(d,deps);
      const tag=tagFor(d,deps.origin,entry.jsx,entry.astro);
      if(entry.text.includes(tag)) { store.setInstalled(d.id,entry.file); store.clearPublication(d.id); return c.json({ok:true,already:true,file:entry.file,project:entry.project.name,...await verify(d)}); }
      if(entry.text.includes(marker(d.id))) throw new Error('Existe un código de seguimiento distinto; revisá el archivo antes de instalar.');
      const updated=entry.text.replace(entry.end, match => tag+'\n'+match);
      const result=await writeHostFile(entry.file,Buffer.from(updated),'',{sha:hash(entry.text)});
      if(!result.ok) throw new Error(result.error || 'No se pudo guardar el archivo.');
      store.setInstalled(d.id,entry.file);
      if (schedulePublication(d,entry,'install')) return c.json({ok:true,pending:true,file:entry.file,project:entry.project.name,reason:'Código instalado. Preparando la nueva versión del sitio.'});
      store.clearPublication(d.id);
      return c.json({ok:true,file:entry.file,project:entry.project.name,...await verify(d)});
    } catch(e) { return c.json({ok:false,error:e instanceof Error?e.message:'No se pudo instalar'},409); }
  });
}
