import { test, expect } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { AnalyticsStore } from './analytics-store';
import { registerAnalyticsAdmin, registerAnalyticsPublic, verifyAnalyticsPage } from './domain-analytics';
import { initHostStorage } from './host-storage';
import { HOST_USER, setHostUser } from './host';
import type { DomainMapping, Project } from './types';

test('verification follows same-domain redirects and never fetches an external redirect', async () => {
  const domain = {id:'demo',fullDomain:'demo.example.com'} as DomainMapping;
  let calls = 0;
  const sameHost = (async () => ++calls === 1
    ? new Response(null,{status:302,headers:{location:'/landing'}})
    : new Response('<script src="/axon-analytics/tracker.js" data-axon-domain="demo"></script>')) as unknown as typeof fetch;
  expect((await verifyAnalyticsPage(domain,sameHost)).verified).toBe(true);
  expect(calls).toBe(2);
  calls = 0;
  const external = (async () => { calls++; return new Response(null,{status:302,headers:{location:'https://other.example.com/'}}); }) as unknown as typeof fetch;
  expect((await verifyAnalyticsPage(domain,external)).verified).toBe(false);
  expect(calls).toBe(1);
  const login = (async () => new Response(null,{status:302,headers:{location:'/login'}})) as unknown as typeof fetch;
  expect(await verifyAnalyticsPage(domain,login)).toMatchObject({verified:false,pending:true});
});

test('install, collect, isolate and remove tracking from a real HTML project', async () => {
  const root=mkdtempSync(path.join(tmpdir(),'axon-stat-test-'));
  const file=path.join(root,'index.html');
  const original='<!doctype html><html><head><title>Demo</title></head><body><button>Continuar</button></body></html>';
  writeFileSync(file,original);
  const previousUser=HOST_USER; initHostStorage(root); setHostUser(userInfo().username);
  const store=new AnalyticsStore(path.join(root,'data'));
  const domain:DomainMapping={id:'demo',subdomain:'demo',fullDomain:'demo.example.com',target:'http://localhost:3333',port:3333,projectName:'demo',processType:'process',createdAt:new Date().toISOString()};
  const project:Project={id:'demo',name:'demo',cwd:root,type:'static',autoDetect:false,running:{pid:1,ports:[3333],startedAt:''}};
  const deps={domains:()=>[domain],projects:async()=>[project],ip:()=> '192.0.2.1',directory:root,origin:'https://ports.example.com',verify:async()=>({verified:false,reason:'fixture'})};
  const app=new Hono();registerAnalyticsPublic(app,deps,store);registerAnalyticsAdmin(app,deps,store);
  try {
    let res=await app.request('/api/domains/demo/analytics/install',{method:'POST'});
    expect(res.status).toBe(200); expect((await res.json() as any).reason).toBe('fixture'); expect(readFileSync(file,'utf8')).toContain('data-axon-domain="demo"');
    const event={domain:'demo',session:'test-session',kind:'pageview',page:'/home',width:1280,height:720};
    res=await app.request('/axon-analytics/event',{method:'POST',headers:{origin:'https://other.example.com'},body:JSON.stringify(event)}); expect(res.status).toBe(400);
    res=await app.request('/axon-analytics/event',{method:'POST',headers:{origin:'https://demo.example.com','user-agent':'test'},body:JSON.stringify(event)}); expect(res.status).toBe(204);
    res=await app.request('/api/domains/demo/analytics'); const stats:any=await res.json(); expect(stats.totals.views).toBe(1); expect(stats.active.count).toBe(1); expect(stats.recent[0].ip).toBe('192.0.2.1');
    res=await app.request('/api/domains/demo/analytics/remove',{method:'POST'}); expect(res.status).toBe(200); expect(readFileSync(file,'utf8')).toBe(original);
    res=await app.request('/axon-analytics/event',{method:'POST',headers:{origin:'https://demo.example.com'},body:JSON.stringify(event)}); expect(res.status).toBe(400);
    res=await app.request('/api/domains/demo/analytics/manual',{method:'POST'}); expect(res.status).toBe(200); expect((await res.json() as any).code).toContain('data-axon-domain="demo"');
    res=await app.request('/axon-analytics/event',{method:'POST',headers:{origin:'https://demo.example.com'},body:JSON.stringify(event)}); expect(res.status).toBe(204);
    res=await app.request('/api/domains/demo/analytics/remove',{method:'POST'}); expect(res.status).toBe(200);
  } finally {store.close();rmSync(root,{recursive:true,force:true});initHostStorage();setHostUser(previousUser);}
});


test('Next layout installation works and ambiguous project mapping is rejected', async () => {
  const root=mkdtempSync(path.join(tmpdir(),'axon-stat-next-')); mkdirSync(path.join(root,'app'));
  const file=path.join(root,'app/layout.tsx'), original='export default function Layout({children}) { return <html><body>{children}</body></html> }'; writeFileSync(file,original);
  const previousUser=HOST_USER; initHostStorage(root); setHostUser(userInfo().username); const store=new AnalyticsStore(path.join(root,'data'));
  const domain:DomainMapping={id:'next',subdomain:'next',fullDomain:'next.example.com',target:'http://localhost:3333',port:3333,projectName:'next',processType:'process',createdAt:''};
  const project:Project={id:'next',name:'next',cwd:root,type:'node',autoDetect:false,running:{pid:1,ports:[3333],startedAt:''}};
  let projects=[project]; const deps={domains:()=>[domain],projects:async()=>projects,ip:()=> '192.0.2.1',directory:root,origin:'https://ports.example.com',verify:async()=>({verified:false,reason:'fixture'})};
  const app=new Hono(); registerAnalyticsAdmin(app,deps,store);
  try {
    projects=[project,{...project,id:'other'}]; let res=await app.request('/api/domains/next/analytics/install',{method:'POST'}); expect(res.status).toBe(409); expect(readFileSync(file,'utf8')).toBe(original);
    projects=[project]; res=await app.request('/api/domains/next/analytics/install',{method:'POST'}); expect(res.status).toBe(200); expect(readFileSync(file,'utf8')).toContain('{/* axon-analytics:next */}');
    res=await app.request('/api/domains/next/analytics/remove',{method:'POST'}); expect(res.status).toBe(200); expect(readFileSync(file,'utf8')).toBe(original);
  } finally {store.close();rmSync(root,{recursive:true,force:true});initHostStorage();setHostUser(previousUser);}
});

test('detects a listening process or a Docker bind mount and installs in a framework template', async () => {
  const root=mkdtempSync(path.join(tmpdir(),'axon-stat-source-'));
  mkdirSync(path.join(root,'public'));
  const file=path.join(root,'public/index.html'), original='<html><head></head><body>demo</body></html>'; writeFileSync(file,original);
  const previousUser=HOST_USER; initHostStorage(root); setHostUser(userInfo().username); const store=new AnalyticsStore(path.join(root,'data'));
  const domain:DomainMapping={id:'demo',subdomain:'demo',fullDomain:'demo.example.com',target:'http://localhost:3333',port:3333,projectName:'demo',processType:'process',createdAt:''};
  const deps={domains:()=>[domain],projects:async()=>[],processes:async()=>[{cwd:root,ports:[3333]} as any],dockerRoots:async()=>[root],ip:()=> '192.0.2.1',directory:root,origin:'https://ports.example.com',verify:async()=>({verified:false,reason:'fixture'})};
  const app=new Hono();registerAnalyticsAdmin(app,deps,store);
  try {
    let res=await app.request('/api/domains/demo/analytics/install',{method:'POST'}); expect(res.status).toBe(200);
    res=await app.request('/api/domains/demo/analytics/remove',{method:'POST'}); expect(res.status).toBe(200); expect(readFileSync(file,'utf8')).toBe(original);
    domain.processType='docker'; res=await app.request('/api/domains/demo/analytics/install',{method:'POST'}); expect(res.status).toBe(200);
    res=await app.request('/api/domains/demo/analytics/remove',{method:'POST'}); expect(res.status).toBe(200); expect(readFileSync(file,'utf8')).toBe(original);
  } finally {store.close();rmSync(root,{recursive:true,force:true});initHostStorage();setHostUser(previousUser);}
});

test('installs and removes an inline script in a unique Astro layout', async () => {
  const root=mkdtempSync(path.join(tmpdir(),'axon-stat-astro-')); mkdirSync(path.join(root,'src/layouts'),{recursive:true});
  const file=path.join(root,'src/layouts/Base.astro'), original='---\nconst title = "Demo";\n---\n<html><head><title>{title}</title></head><body><slot /></body></html>';writeFileSync(file,original);
  const previousUser=HOST_USER;initHostStorage(root);setHostUser(userInfo().username);const store=new AnalyticsStore(path.join(root,'data'));
  const domain:DomainMapping={id:'astro',subdomain:'astro',fullDomain:'astro.example.com',target:'http://localhost:3333',port:3333,projectName:'astro',processType:'process',createdAt:''};
  const project:Project={id:'astro',name:'astro',cwd:root,type:'node',framework:'Astro',autoDetect:false,running:{pid:1,ports:[3333],startedAt:''}};
  const deps={domains:()=>[domain],projects:async()=>[project],ip:()=> '192.0.2.1',directory:root,origin:'https://ports.example.com',verify:async()=>({verified:false,reason:'fixture'})};const app=new Hono();registerAnalyticsAdmin(app,deps,store);
  try {let res=await app.request('/api/domains/astro/analytics/install',{method:'POST'});expect(res.status).toBe(200);expect(readFileSync(file,'utf8')).toContain('<script is:inline defer');res=await app.request('/api/domains/astro/analytics/remove',{method:'POST'});expect(res.status).toBe(200);expect(readFileSync(file,'utf8')).toBe(original);}
  finally{store.close();rmSync(root,{recursive:true,force:true});initHostStorage();setHostUser(previousUser);}
});

test('reports background Astro publication and prevents removal while it runs', async () => {
  const root=mkdtempSync(path.join(tmpdir(),'axon-stat-publish-'));mkdirSync(path.join(root,'src/layouts'),{recursive:true});
  writeFileSync(path.join(root,'src/layouts/Base.astro'),'<html><head></head><body><slot /></body></html>');
  const previousUser=HOST_USER;initHostStorage(root);setHostUser(userInfo().username);const store=new AnalyticsStore(path.join(root,'data'));
  const domain:DomainMapping={id:'astro',subdomain:'astro',fullDomain:'astro.example.com',target:'http://localhost:3333',port:3333,projectName:'astro',processType:'process',createdAt:''};
  let finish!: (result:{ok:boolean}) => void;
  const deps={domains:()=>[domain],projects:async()=>[],processes:async()=>[{cwd:root,ports:[3333],cmd:'node astro.mjs preview --port 3333'} as any],ip:()=>'',directory:root,origin:'https://ports.example.com',verify:async()=>({verified:true,reason:'fixture'}),publish:async()=>new Promise<{ok:boolean}>(resolve=>{finish=resolve})};
  const app=new Hono();registerAnalyticsAdmin(app,deps,store);
  try {
    let res=await app.request('/api/domains/astro/analytics/install',{method:'POST'});expect((await res.json() as any).pending).toBe(true);
    res=await app.request('/api/domains/astro/analytics');expect((await res.json() as any).publication.state).toBe('running');
    res=await app.request('/api/domains/astro/analytics/remove',{method:'POST'});expect(res.status).toBe(409);
    finish({ok:false});await Bun.sleep(5);
    res=await app.request('/api/domains/astro/analytics');expect((await res.json() as any).publication.state).toBe('attention');
    res=await app.request('/api/domains/astro/analytics/publish',{method:'POST'});expect((await res.json() as any).pending).toBe(true);
    finish({ok:true});await Bun.sleep(5);
    res=await app.request('/api/domains/astro/analytics');expect((await res.json() as any).publication.state).toBe('done');
  } finally {store.close();rmSync(root,{recursive:true,force:true});initHostStorage();setHostUser(previousUser);}
});

test('recognizes a production Express server serving a Vite dist directory', async () => {
  const root=mkdtempSync(path.join(tmpdir(),'axon-stat-vite-'));mkdirSync(path.join(root,'server'));
  writeFileSync(path.join(root,'index.html'),'<html><head></head><body></body></html>');
  writeFileSync(path.join(root,'server/index.ts'),`if (process.env.NODE_ENV === "production") {const staticRoot=process.env.STATIC_DIRECTORY || "dist";app.use(express.static(staticRoot));}`);
  const previousUser=HOST_USER;initHostStorage(root);setHostUser(userInfo().username);const store=new AnalyticsStore(path.join(root,'data'));
  const domain:DomainMapping={id:'vite',subdomain:'vite',fullDomain:'vite.example.com',target:'http://localhost:3333',port:3333,projectName:'vite',processType:'process',createdAt:''};
  let kind='', production=false;const deps={domains:()=>[domain],projects:async()=>[],processes:async()=>[{pid:123,cwd:root,ports:[3333],cmd:'node --import tsx server/index.ts'} as any],productionProcess:async()=>production,ip:()=>'',directory:root,origin:'https://ports.example.com',verify:async()=>({verified:true,reason:'fixture'}),publish:async(entry:{kind:string})=>{kind=entry.kind;return {ok:true}}};
  const app=new Hono();registerAnalyticsAdmin(app,deps,store);
  try{
    let res=await app.request('/api/domains/vite/analytics/install',{method:'POST'});expect((await res.json() as any).pending).toBeUndefined();expect(kind).toBe('');
    res=await app.request('/api/domains/vite/analytics/remove',{method:'POST'});expect(res.status).toBe(200);
    production=true;res=await app.request('/api/domains/vite/analytics/install',{method:'POST'});expect((await res.json() as any).pending).toBe(true);await Bun.sleep(5);expect(kind).toBe('vite');expect(store.publication('vite')?.state).toBe('done');
  }
  finally{store.close();rmSync(root,{recursive:true,force:true});initHostStorage();setHostUser(previousUser);}
});
