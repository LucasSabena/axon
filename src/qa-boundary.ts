import type { Hono } from 'hono';
import { lstat,readFile,realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
export async function qaRoot():Promise<string|null>{
 const input=process.env.AXON_QA_ROOT;if(!input)return null;
 const resolved=await realpath(input);const s=await lstat(input);
 if(resolved!==input||s.isSymbolicLink()||s.uid!==process.getuid?.()||(s.mode&0o077)||path.dirname(input)!==tmpdir()||!path.basename(input).startsWith('axon-polish-qa-'))throw new Error('QA necesita una fixture privada y dedicada');
 if((await readFile(path.join(input,'.axon-qa-owned'),'utf8'))!=='isolated-qa-v1')throw new Error('QA sin marcador de propiedad');
 if(path.dirname(process.env.CONFIG_PATH||'')!==input)throw new Error('QA no puede usar configuración externa');
 return input;
}
export function registerQaBoundary(app:Hono,root:string|null){
 if(!root)return;
 app.use('*',async(c,next)=>{
  const p=c.req.path;
  if(p.startsWith('/p/')||p.startsWith('/ws/')||(p.startsWith('/api/browser')&&p!=='/api/browser/status'))return c.json({ok:false,error:'QA: acceso operativo bloqueado'},403);
  if(!['GET','HEAD'].includes(c.req.method)){
   const safe=/^\/api\/(login|logout|home\/links|home\/import(?:-preview)?|storage\/scans(?:\/[^/]+\/cancel)?|storage\/exclusions|storage\/plans|maintenance\/migrations\/[^/]+\/(compare|evidence))$/.test(p);
   // These operations only consume server-side items from the owned QA home.
   // The QA server exposes no writable route capable of changing their metadata.
   const fixtureFile=/^\/api\/files\/(create|write|mkdir|rename|copy|trash|restore|upload-batch|upload(?:\/init|\/[^/]+(?:\/finish)?)?)$/.test(p);
   const fixtureTransfer=/^\/api\/(files\/(transfers(?:\/plans|\/[^/]+\/(?:execute|recover))?|copyjob(?:\/[^/]+)?)|storage\/plans\/[^/]+\/(execute|cancel|recover))$/.test(p);
   const fixtureTrash=/^\/api\/storage\/trash\/(restore|migration-plans(?:\/[^/]+\/(?:execute|recover))?)$/.test(p);
   const fixtureCatalog=p==='/api/file-catalog'||p==='/api/fans'||p==='/api/usb';
   const fixtureSessions=/^\/api\/sessions\/(revoke-others|[^/]+(?:\/revoke)?)$/.test(p);
   const fixtureLibrary=/^\/api\/library\/(favorite|shares|collections|rescan|sync|settings|resolve|upload-links(?:\/cleanup|\/[^/]+)?|upload(?:\/init|\/[^/]+(?:\/finish)?)?)$/.test(p);
   // Upload-only folder links write into a folder under the owned QA fixture.
   const fixtureUploadLink=/^\/u\/[^/]+\/(?:unlock|up(?:\/init|\/[^/]+(?:\/finish)?)?)$/.test(p);
   // Conversion only stages root-validated fixture bytes in a private cache.
   const fixtureDocuments=/^\/api\/(files\/document|files\/drag-links|library\/document\/[^/]+)$/.test(p);
   const fixtureProject=/^\/api\/projects$/.test(p);
   const fixtureAgentDoc=p==='/api/agent-docs/create';
   // Icon assignments and uploads only write the QA-owned AXON cache.
   const fixtureSoftwareIcons=/^\/api\/software\/icons\/[^/]+(?:\/upload)?$/.test(p);
   // Account metadata and launcher writes use the QA-owned home. Logins remain
   // blocked: they would run real agent binaries and contact external accounts.
   const fixtureAccounts=/^\/api\/agent-accounts\/(codex|claude)(?:\/(activate|rename|install|delete))?$/.test(p)
     || p==='/api/agent-accounts/claude/cancel-login'; // The lock owner must belong to the fixture's launcher.
   const fixturePlatform=/^\/api\/(access\/tokens(?:\/[^/]+(?:\/rotate)?)?|project-hub\/[^/]+\/(diagnose|bindings)|backups\/(recovery-kit|policies(?:\/[^/]+(?:\/run)?)?|jobs\/[^/]+\/(restore|verify)))$/.test(p);
   // Onboarding and credential routes only write files inside the QA data dir.
   const fixtureDisks=/^\/api\/storage\/disks\/(visibility|plans(?:\/[^/]+\/execute)?)$/.test(p);
   const fixtureOnboarding=/^\/api\/(onboarding\/(setup|complete|dismiss|check|reset)|auth\/(password|totp\/(setup|enable|disable)|passkey\/login\/(options|verify)|passkeys(?:\/(options|verify|[A-Za-z0-9_-]+))?))$/.test(p);
   if(!safe&&!fixtureSessions&&!fixtureCatalog&&!fixtureTrash&&!fixtureTransfer&&!fixtureFile&&!fixtureLibrary&&!fixtureUploadLink&&!fixtureDocuments&&!fixtureAccounts&&!fixturePlatform&&!fixtureProject&&!fixtureAgentDoc&&!fixtureSoftwareIcons&&!fixtureOnboarding&&!fixtureDisks)return c.json({ok:false,error:'QA: mutación de host bloqueada por el servidor; usá pruebas con fixtures inyectadas'},403);
  }
  await next();
 });
}
