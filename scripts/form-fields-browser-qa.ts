import {createRequire} from 'node:module';
import {mkdir,writeFile} from 'node:fs/promises';
const {chromium}=createRequire(process.env.AXON_QA_PLAYWRIGHT_ENTRY || require.resolve('playwright/package.json'))('playwright');
// Ningún campo fuera de los formularios de cuenta puede parecer usuario o contraseña,
// y el ojo del login tiene que quedar dentro de su campo.
const base=process.env.AXON_QA_ORIGIN||'http://127.0.0.1:3459';
const out=process.env.AXON_QA_OUTPUT||'/tmp/axon-form-fields-qa';await mkdir(out,{recursive:true});
const browser=await chromium.launch({headless:true,...(process.env.AXON_QA_BROWSER_CHANNEL?{channel:process.env.AXON_QA_BROWSER_CHANNEL}:{})});
const check=(ok:unknown,message:string)=>{if(!ok)throw new Error(message);};
const report:any={eye:[],sections:[],dialogs:[]};
try{
  const context=await browser.newContext({viewport:{width:1440,height:900}});
  const page=await context.newPage();await page.goto(base);await page.locator('#password-toggle svg').waitFor();
  for(const width of [1440,768,390,320]){
    await page.setViewportSize({width,height:844});
    const eye=await page.evaluate(()=>{const box=(s:string)=>document.querySelector(s)!.getBoundingClientRect(),i=box('#password'),b=box('#password-toggle'),v=box('#password-toggle svg');return {off:Math.abs(v.y+v.height/2-i.y-i.height/2),inside:b.top>=i.top&&b.bottom<=i.bottom&&b.right<=i.right};});
    check(eye.off<1&&eye.inside,`Eye out of its field at ${width}: ${JSON.stringify(eye)}`);report.eye.push({width,...eye});
  }
  const login=await context.request.post(base+'/api/login',{data:{username:'qa',password:'axon-local-qa'},headers:{Origin:base}});check(login.ok(),'QA login failed');
  const scan=()=>{const all=[...document.querySelectorAll<HTMLInputElement>('input,textarea')].filter(el=>!['checkbox','radio','hidden','file','range','color'].includes(el.type));
    const outside=all.filter(el=>!el.closest('[data-credentials]')),name=(el:HTMLInputElement)=>el.id||el.name||el.placeholder;
    return {fields:all.length,loose:all.filter(el=>el.type==='password'&&!el.form).map(name),open:outside.filter(el=>!el.autocomplete||(/^(off|new-password)$/.test(el.autocomplete)&&el.dataset.bwignore!=='true')).map(name),login:outside.filter(el=>/username|current-password/.test(el.autocomplete)).map(name)};};
  const sections=['','puertos','programas','proyectos','docker','dominios','archivos','biblioteca','agentes','scripts','logs','almacenamiento','configuracion'];
  await Promise.all([0,1,2,3].map(async lane=>{
    const tab=await context.newPage();
    for(const section of sections.filter((_,i)=>i%4===lane)){
      await tab.goto(`${base}/${section}`);await tab.waitForFunction(()=>(window as any).AxonNavigation?.ready);await tab.waitForTimeout(800);
      const result=await tab.evaluate(scan);report.sections.push({section,...result});
      check(result.fields>0&&!result.loose.length&&!result.open.length&&!result.login.length,`/${section}: ${JSON.stringify(result)}`);
    }
    await tab.close();
  }));
  // Los diálogos de credenciales son formularios: Enter no recarga y Cancelar no envía.
  await page.setViewportSize({width:1440,height:900});await page.goto(base);await page.waitForFunction(()=>(window as any).AxonNavigation?.ready);
  await page.evaluate(()=>{(window as any).stillHere=true;});
  for(const [id,field,cancel] of [['passkey','passkey-name','passkey-cancel'],['totp','totp-password','totp-cancel'],['password','password-confirm','password-cancel']]){
    await page.evaluate(id=>document.querySelector(`#${id}-modal`)!.classList.remove('hidden'),id);
    check(await page.locator(`#${id}-form [data-account-user]`).inputValue()==='qa',`${id}: account missing`);
    check(!await page.locator(`#${id}-form [data-account-user]`).isVisible(),`${id}: helper field is visible`);
    const url=page.url();await page.locator('#'+field).focus();await page.keyboard.press('Enter');
    await page.waitForFunction(id=>!!document.querySelector(`#${id}-error`)!.textContent!.trim(),id);
    check(page.url()===url&&await page.evaluate(()=>(window as any).stillHere===true),`${id}: Enter reloaded the page`);
    await page.screenshot({path:`${out}/${id}.png`});
    await page.locator('#'+cancel).click();await page.locator(`#${id}-modal`).waitFor({state:'hidden'});report.dialogs.push(id);
  }
  report.passed=true;console.log(JSON.stringify(report));
}catch(error){report.error=String(error);await writeFile(out+'/failure.json',JSON.stringify(report,null,2));throw error;}
finally{await writeFile(out+'/report.json',JSON.stringify(report,null,2));await browser.close();}
