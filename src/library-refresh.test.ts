import { expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';

test('a burst of new files is read in batches, survives a restart and leaves an unchanged index alone', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'axon-library-refresh-'));
  const sourceRoot = path.dirname(new URL(import.meta.url).pathname);
  // Counts its runs and reports a size for every path it receives.
  await mkdir(path.join(dir, '.local/bin'), { recursive: true });
  await writeFile(path.join(dir, '.local/bin/exiftool'), `#!/usr/bin/env python3
import json,os,sys,time
files=[l for l in sys.stdin.read().split('\\n') if l]
with open(os.environ['HOME']+'/exif.log','a') as log: log.write(str(len(files))+'\\n')
time.sleep(.1)
print(json.dumps([{'SourceFile':f,'ImageWidth':640,'ImageHeight':480} for f in files]))
`);
  await chmod(path.join(dir, '.local/bin/exiftool'), 0o755);
  const code = `
    import assert from 'node:assert/strict';
    import {mkdir,writeFile,readFile,stat,rename} from 'node:fs/promises';
    import {Hono} from ${JSON.stringify(path.resolve('node_modules/hono/dist/index.js'))};
    import {initHostStorage} from ${JSON.stringify(path.join(sourceRoot, 'host-storage.ts'))};
    const root=process.env.AXON_QA_ROOT,media=root+'/media',index=root+'/library/index.json';
    await mkdir(media+'/fotos',{recursive:true});await mkdir(root+'/library',{recursive:true});
    if(process.env.FASE==='1')await writeFile(root+'/library/state.json',JSON.stringify({roots:[media],uploadRoot:root+'/subidas',shareBase:'',favorites:[],collections:[],shares:[]}));
    initHostStorage(root);
    const {registerLibraryRoutes}=await import(process.env.AXON_LIBRARY_TEST_MODULE||${JSON.stringify(path.join(sourceRoot, 'library.ts'))});
    const app=new Hono();registerLibraryRoutes(app);
    const list=async()=>(await app.request('/api/library')).json();
    const until=async(check)=>{const end=Date.now()+9000;for(;;){const d=await list();if(check(d))return d;if(Date.now()>end)throw new Error('timeout: '+JSON.stringify({count:d.items.length,w:d.items.filter(i=>i.w).length}));await Bun.sleep(40);}};
    const runs=async()=>(await readFile(root+'/exif.log','utf8').catch(()=>'')).trim().split('\\n').filter(Boolean).map(Number);
    await until(d=>d.scannedAt&&!d.scanning&&d.directories.length>=2);
    if(process.env.FASE==='1'){
      await Promise.all(Array.from({length:150},(_,i)=>writeFile(media+'/fotos/'+i+'.png','x'+i)));
      const d=await until(d=>d.items.filter(i=>i.w===640&&i.h===480).length===150);
      assert.equal(new Set(d.items.map(i=>i.id)).size,150);
      const burst=await runs();
      // The index lands on disk complete and valid.
      const end=Date.now()+9000;let saved;
      do{await Bun.sleep(100);saved=JSON.parse(await readFile(index,'utf8').catch(()=>'{"items":[]}'));}while(saved.items.filter(i=>i.w).length<150&&Date.now()<end);
      assert.equal(saved.items.filter(i=>i.w===640).length,150);assert.ok(saved.scannedAt>0);
      console.log(JSON.stringify({runs:burst.length,files:burst.reduce((a,b)=>a+b,0)}));
    }else{
      const before=await runs();
      let d=await list();assert.equal(d.items.filter(i=>i.w===640).length,150);
      assert.equal((await runs()).length,before.length);
      await Bun.sleep(700); // The first scan after a start may save once.
      const saved=(await stat(index)).mtimeMs,rev=d.revision;
      await app.request('/api/library/rescan?wait=1',{method:'POST'});await Bun.sleep(700);
      assert.equal((await stat(index)).mtimeMs,saved);assert.equal((await list()).revision,rev);
      await rename(media+'/fotos/0.png',media+'/fotos/renombrada.png');
      d=await until(d=>d.items.some(i=>(i.n||i.p||'').includes('renombrada')&&i.w===640)&&d.items.length===150);
      console.log(JSON.stringify({reread:(await runs()).length-before.length}));
    }
    process.exit(0);
  `;
  const run = async (phase: string) => {
    const child = Bun.spawn(['bun', '--no-env-file', '--eval', code], { env: { ...process.env, HOME: dir, FASE: phase, AXON_LIBRARY_SAVE_MS: '300', CONFIG_PATH: path.join(dir, 'config.json'), AXON_QA_ROOT: dir, HOST_USER: userInfo().username, SESSION_SECRET: crypto.randomUUID() }, stdout: 'pipe', stderr: 'pipe' });
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
    try {
      const [out, error, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      expect(status, error).toBe(0);
      return JSON.parse(out.trim().split('\n').at(-1)!);
    } finally { clearTimeout(timer); }
  };
  try {
    const burst = await run('1');
    if (process.env.AXON_LIBRARY_TEST_MODULE) console.log('ráfaga', burst);
    expect(burst.runs).toBeLessThan(15);
    expect((await run('2')).reread).toBeLessThanOrEqual(2);
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 60_000);
