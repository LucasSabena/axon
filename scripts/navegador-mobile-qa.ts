/** Read-only mobile QA of the noVNC viewer against production. Simulates phones whose
 * H.264 decoder never answers (that used to block noVNC forever); only opens its own session. */
import {chromium,devices} from 'playwright';
import {createSession} from '../src/auth';
import {execFileSync} from 'node:child_process';
import {mkdir} from 'node:fs/promises';
const origin='https://ports.binaryserver.com.ar';
const output=process.env.AXON_QA_OUTPUT||'/tmp/axon-navegador-qa';await mkdir(output,{recursive:true});
const username=execFileSync('sudo',['-n','python3','-c','import json; print(json.load(open("data/config.json"))["auth"]["username"])'],{encoding:'utf8'}).trim();
const browser=await chromium.launch({headless:true,channel:'chrome'});
let failed=false;
try{
  await Promise.all((['normal','decoder-hang'] as const).map(async mode=>{
    const context=await browser.newContext({...devices['Pixel 7']});
    await context.addCookies([{name:'axon_session',value:await createSession(username),url:origin,httpOnly:true,secure:true,sameSite:'Lax'}]);
    if(mode==='decoder-hang')await context.addInitScript(()=>{
      (window as any).VideoDecoder=class{static isConfigSupported(){return Promise.resolve({supported:true});}configure(){}decode(){}flush(){return new Promise(()=>{});}close(){}};
      (window as any).EncodedVideoChunk=class{};
    });
    const page=await context.newPage(),errors:string[]=[];
    page.on('pageerror',e=>errors.push(e.message));
    const start=Date.now();
    await page.goto(origin+'/navegador');
    // Polling with evaluate: the app's CSP blocks waitForFunction's eval.
    let connected=false;
    while(!connected&&Date.now()-start<30000){
      connected=await page.evaluate(()=>!!(document.querySelector('#browser-frame') as HTMLIFrameElement|null)
        ?.contentDocument?.documentElement.classList.contains('noVNC_connected')).catch(()=>false);
      if(!connected)await page.waitForTimeout(250);
    }
    const ms=Date.now()-start;
    await page.waitForTimeout(2500);
    const state=await page.evaluate(()=>{const f=document.querySelector('#browser-frame') as HTMLIFrameElement,i=document.querySelector('#browser-live-img') as HTMLImageElement;
      const r=f.getBoundingClientRect();
      return {html:f.contentDocument?.documentElement.className,frame:[r.width,r.height],live:!(document.querySelector('#browser-live') as HTMLElement).hidden,liveWidth:i.naturalWidth,status:document.querySelector('#browser-state')?.textContent};});
    await page.screenshot({path:`${output}/mobile-${mode}.png`});
    console.log(mode,'connected:',connected,ms+'ms',JSON.stringify(state),'errors:',JSON.stringify(errors));
    if(!connected||errors.length||state.live)failed=true;
    await context.close();
  }));
}finally{await browser.close();}
if(failed)process.exit(1);
console.log('Navegador mobile QA OK');
