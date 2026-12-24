import {expect, test} from 'bun:test';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,utimesSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

function fixture() {
  const base=mkdtempSync(path.join(tmpdir(),'axon-publish-')),root=path.join(base,'project'),bin=path.join(base,'bin');
  mkdirSync(path.join(root,'src/layouts'),{recursive:true});mkdirSync(path.join(root,'public'));mkdirSync(path.join(root,'dist'));mkdirSync(bin);
  const entry=path.join(root,'src/layouts/Base.astro');
  writeFileSync(entry,'<html><head><script data-axon-domain="fixture"></script></head></html>');
  writeFileSync(path.join(root,'package.json'),JSON.stringify({scripts:{build:'astro build'},dependencies:{astro:'1'}}));
  writeFileSync(path.join(root,'public/old.txt'),'old');writeFileSync(path.join(root,'dist/index.html'),'previous build');
  const future=new Date(Date.now()+10000);utimesSync(path.join(root,'dist/index.html'),future,future);
  const script=path.resolve('src/analytics-build-host.py');
  const invoke=(extra:Record<string,unknown>={})=>{const proc=Bun.spawnSync(['python3',script,JSON.stringify({root,entry,domain:'fixture',action:'install',...extra})],{env:{...process.env,PATH:bin+':'+process.env.PATH}});return JSON.parse(proc.stdout.toString());};
  const pnpm=(code:string)=>writeFileSync(path.join(bin,'pnpm'),'#!/bin/sh\n'+code+'\n',{mode:0o755});
  const systemctl=(code:number)=>writeFileSync(path.join(bin,'systemctl'),'#!/bin/sh\necho "$@" >> '+JSON.stringify(path.join(base,'restart.log'))+'\nexit '+code+'\n',{mode:0o755});
  const restarts=()=>{try{return readFileSync(path.join(base,'restart.log'),'utf8')}catch{return ''}};
  return {base,root,entry,invoke,pnpm,systemctl,restarts,cleanup:()=>rmSync(base,{recursive:true,force:true})};
}

// A live process proves the (pid, starttime, cgroup) identity the publisher
// validates before trusting service metadata; the cgroup leaf stands in for
// a real systemd unit name.
function servingProcess() {
  const proc=Bun.spawn(['sleep','120']);
  const stat=readFileSync(`/proc/${proc.pid}/stat`,'utf8');
  const start=Number(stat.slice(stat.lastIndexOf(')')+2).split(' ')[19]);
  const cgroup=(readFileSync(`/proc/${proc.pid}/cgroup`,'utf8').trim().split('\n').pop() as string);
  return {proc,service:{unit:cgroup.slice(cgroup.lastIndexOf('/')+1),pid:proc.pid,start}};
}

test('publishes a validated build atomically and preserves the former build',()=>{
  const f=fixture();try{
    mkdirSync(path.join(f.root,'dist/_astro'));writeFileSync(path.join(f.root,'dist/_astro/old-hash.js'),'old asset');
    f.pnpm('cp src/layouts/Base.astro "$5/index.html"');
    const result=f.invoke();expect(result.ok).toBe(true);
    expect(readFileSync(path.join(f.root,'dist/index.html'),'utf8')).toContain('data-axon-domain="fixture"');
    expect(readFileSync(path.join(result.backup,'index.html'),'utf8')).toBe('previous build');
    expect(readFileSync(path.join(f.root,'dist/_astro/old-hash.js'),'utf8')).toBe('old asset');
  }finally{f.cleanup();}
});

test('does not publish after its AXON owner exits',()=>{
  const f=fixture();try{
    f.pnpm('cp src/layouts/Base.astro "$5/index.html"');
    const result=f.invoke({ownerPid:99999999,ownerStart:'1'});expect(result.ok).toBe(false);expect(result.message).toContain('se reinició');
    expect(readFileSync(path.join(f.root,'dist/index.html'),'utf8')).toBe('previous build');
  }finally{f.cleanup();}
});

test('failed builds and concurrent source changes preserve the public build',()=>{
  const f=fixture();try{
    f.pnpm('exit 1');expect(f.invoke().ok).toBe(false);expect(readFileSync(path.join(f.root,'dist/index.html'),'utf8')).toBe('previous build');
    f.pnpm('cp src/layouts/Base.astro "$5/index.html"; printf changed > public/old.txt');expect(f.invoke().ok).toBe(false);expect(readFileSync(path.join(f.root,'dist/index.html'),'utf8')).toBe('previous build');
  }finally{f.cleanup();}
});

test('does not publish unrelated changes in an unversioned project',()=>{
  const f=fixture();try{
    f.pnpm('cp src/layouts/Base.astro "$5/index.html"');const future=new Date(Date.now()+20000);utimesSync(path.join(f.root,'public/old.txt'),future,future);
    expect(f.invoke().ok).toBe(false);expect(readFileSync(path.join(f.root,'dist/index.html'),'utf8')).toBe('previous build');
  }finally{f.cleanup();}
});

test('refuses server builds and keeps the previous build',()=>{
  const f=fixture();try{
    f.pnpm('mkdir -p "$5/server"; cp src/layouts/Base.astro "$5/index.html"');
    const result=f.invoke();expect(result.ok).toBe(false);expect(result.message).toContain('servidor compilado');
    expect(readFileSync(path.join(f.root,'dist/index.html'),'utf8')).toBe('previous build');
  }finally{f.cleanup();}
});

test('refuses source links that cannot be checked for unrelated changes',()=>{
  const f=fixture();try{
    symlinkSync(f.base,path.join(f.root,'src/external'));
    f.pnpm('cp src/layouts/Base.astro "$5/index.html"');
    const result=f.invoke();expect(result.ok).toBe(false);expect(result.message).toContain('enlaces');
    expect(readFileSync(path.join(f.root,'dist/index.html'),'utf8')).toBe('previous build');
  }finally{f.cleanup();}
});

test('publishes a supported Vite build after its type check',()=>{
  const f=fixture();try{
    writeFileSync(path.join(f.root,'package.json'),JSON.stringify({scripts:{build:'tsc --noEmit && vite build'},devDependencies:{vite:'1'}}));
    f.pnpm('if [ "$2" = tsc ]; then exit 0; fi; cp src/layouts/Base.astro "$5/index.html"');
    const future=new Date(Date.now()+10000);utimesSync(path.join(f.root,'dist/index.html'),future,future);
    const result=f.invoke({kind:'vite'});expect(result.ok).toBe(true);
    expect(readFileSync(path.join(f.root,'dist/index.html'),'utf8')).toContain('data-axon-domain="fixture"');
  }finally{f.cleanup();}
});

test('still refuses adapter projects that no unit serves',()=>{
  const f=fixture();try{
    writeFileSync(path.join(f.root,'package.json'),JSON.stringify({scripts:{build:'astro build'},dependencies:{astro:'1','@astrojs/cloudflare':'1'}}));
    f.pnpm('cp src/layouts/Base.astro "$5/index.html"');
    const result=f.invoke();expect(result.ok).toBe(false);expect(result.message).toContain('adaptador');
    expect(readFileSync(path.join(f.root,'dist/index.html'),'utf8')).toBe('previous build');
  }finally{f.cleanup();}
});

test('refuses a build when the serving unit no longer matches',()=>{
  const f=fixture();f.systemctl(0);try{
    f.pnpm('cp src/layouts/Base.astro "$5/index.html"');
    const result=f.invoke({service:{unit:'gone.service',pid:99999999,start:1}});
    expect(result.ok).toBe(false);expect(result.message).toContain('no se pudo confirmar');
    expect(readFileSync(path.join(f.root,'dist/index.html'),'utf8')).toBe('previous build');
    expect(f.restarts()).toBe('');
  }finally{f.cleanup();}
});

test('publishes a static build for a serving unit without restarting it',()=>{
  if (!Bun.which('bwrap')) return;
  const f=fixture();const live=servingProcess();f.systemctl(0);try{
    f.pnpm('cp src/layouts/Base.astro "$5/index.html"');
    const result=f.invoke({service:live.service});expect(result.ok).toBe(true);expect(result.restart).toBe('none');
    expect(readFileSync(path.join(f.root,'dist/index.html'),'utf8')).toContain('data-axon-domain="fixture"');
    expect(f.restarts()).toBe('');
  }finally{live.proc.kill();f.cleanup();}
});

test('publishes an adapter build for a serving unit and restarts it',()=>{
  if (!Bun.which('bwrap')) return;
  const f=fixture();const live=servingProcess();f.systemctl(0);try{
    writeFileSync(path.join(f.root,'package.json'),JSON.stringify({scripts:{build:'astro build'},dependencies:{astro:'1','@astrojs/cloudflare':'1'}}));
    f.pnpm('mkdir -p "$5/client"; cp src/layouts/Base.astro "$5/client/index.html"; printf worker > "$5/_worker.js"');
    const result=f.invoke({service:live.service});expect(result.ok).toBe(true);expect(result.restart).toBe('done');
    expect(readFileSync(path.join(f.root,'dist/client/index.html'),'utf8')).toContain('data-axon-domain="fixture"');
    expect(readFileSync(path.join(f.root,'dist/_worker.js'),'utf8')).toBe('worker');
    expect(readFileSync(path.join(result.backup,'index.html'),'utf8')).toBe('previous build');
    expect(f.restarts()).toContain('restart '+live.service.unit);
  }finally{live.proc.kill();f.cleanup();}
});

test('keeps the published build but reports a failed unit restart',()=>{
  if (!Bun.which('bwrap')) return;
  const f=fixture();const live=servingProcess();f.systemctl(1);try{
    writeFileSync(path.join(f.root,'package.json'),JSON.stringify({scripts:{build:'astro build'},dependencies:{astro:'1','@astrojs/cloudflare':'1'}}));
    f.pnpm('mkdir -p "$5/client"; cp src/layouts/Base.astro "$5/client/index.html"');
    const result=f.invoke({service:live.service});expect(result.ok).toBe(true);expect(result.restart).toBe('failed');
    expect(readFileSync(path.join(f.root,'dist/client/index.html'),'utf8')).toContain('data-axon-domain="fixture"');
  }finally{live.proc.kill();f.cleanup();}
});
