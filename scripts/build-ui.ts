import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fingerprintAssets } from './fingerprint-assets';

const result=await Bun.build({entrypoints:['public/ui-components.source.js'],outdir:'public/vendor',naming:'axon-ui.js',target:'browser',minify:true,conditions:['browser','production'],define:{'process.env.NODE_ENV':'"production"'}});
if(!result.success){for(const log of result.logs)console.error(log);process.exit(1);}
await mkdir('public/vendor/webawesome',{recursive:true});
await cp('node_modules/@awesome.me/webawesome/dist/styles','public/vendor/webawesome/styles',{recursive:true});

// Terminal engine: xterm.js 6 and its addons (UMD globals), locked by the
// lockfile. Loaded only when a terminal or the log viewer opens.
await cp('node_modules/@xterm/xterm/lib/xterm.js', 'public/vendor/xterm.js');
await cp('node_modules/@xterm/xterm/css/xterm.css', 'public/vendor/xterm.css');
for (const addon of ['fit', 'webgl', 'unicode11', 'search', 'clipboard']) {
  await cp(`node_modules/@xterm/addon-${addon}/lib/addon-${addon}.js`, `public/vendor/xterm-addon-${addon}.js`);
}
await cp('node_modules/@xterm/xterm/LICENSE', 'public/vendor/xterm.LICENSE');

// Ship the locked PDF engine, worker and optional font/image data locally.
// They are not requested until a document is opened.
await cp('node_modules/pdfjs-dist/build/pdf.min.mjs', 'public/vendor/pdf.js');
await cp('node_modules/pdfjs-dist/build/pdf.worker.min.mjs', 'public/vendor/pdf.worker.js');
for (const folder of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) {
  await cp('node_modules/pdfjs-dist/' + folder, 'public/vendor/pdf/' + folder, { recursive: true });
}
await cp('node_modules/pdfjs-dist/LICENSE', 'public/vendor/pdf/LICENSE');
// pdf-lib serializes annotation objects; loaded only when annotations are saved.
await cp('node_modules/pdf-lib/dist/pdf-lib.esm.min.js', 'public/vendor/pdf-lib.js');
await cp('node_modules/pdf-lib/LICENSE.md', 'public/vendor/pdf-lib.LICENSE.md');

// A shared standards-based Markdown parser, loaded only for Markdown readers.
const markdown = await Bun.build({entrypoints:['public/markdown.source.js'],outdir:'public/vendor',naming:'markdown.js',target:'browser',minify:true});
if(!markdown.success){for(const log of markdown.logs)console.error(log);process.exit(1);}
await writeFile('public/vendor/markdown.LICENSE.txt', (await Promise.all(['markdown-it', 'markdown-it-task-lists'].map(async name => name + '\n' + await readFile('node_modules/' + name + '/LICENSE', 'utf8')))).join('\n\n'));

// Browser/CDN caches can keep assets for hours — even past a deploy. Every
// ?v= reference to a shipped file gets a content-derived URL on each build;
// manual bumps proved lossy and a stale asset under a recycled version
// string is worse than no version at all.
await fingerprintAssets('public');
const shell=await readFile('public/index.html','utf8');

// The service-worker cache name tracks the shipped asset set: a changed build
// means a changed sw.js, which means a clean cache on activation — no
// cross-version asset mixing is possible.
const swOriginal=await readFile('public/sw.js','utf8');
const swSrc=swOriginal.replace(/const CACHE = 'axon-[^']*'/,"const CACHE = 'axon-__CACHE_STAMP__'");
// A silent no-op here would ship a stale cache name across releases.
if(swSrc===swOriginal)throw new Error("public/sw.js: `const CACHE = 'axon-…'` stamp point not found; refusing to ship an unversioned service-worker cache");
const stamp=createHash('sha256').update(shell).update(swSrc).digest('hex').slice(0,12);
await writeFile('public/sw.js',swSrc.replace('axon-__CACHE_STAMP__',`axon-${stamp}`));
console.log(`Local Web Awesome bundle: ${result.outputs[0].size} bytes`);
