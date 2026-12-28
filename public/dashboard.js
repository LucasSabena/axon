/* AXON — Home: real recent files, saved locations and agent activity. */
(() => {
  'use strict';
  const main=document.querySelector('main.content');
  const sec=document.createElement('section');sec.id='tab-dashboard';sec.className='tab-content dashboard';
  const empty=(text)=>`<p class="home-empty">${esc(text)}</p>`;
  const vital=(id,label,ic)=>`<span class="home-vital" data-vital="${id}"><span class="home-vital-name">${icon(ic)}${label}</span><b id="home-${id}">—</b><i class="home-vital-bar" aria-hidden="true"><i></i></i></span>`;
  sec.innerHTML=`<header class="home-heading"><div><h1>Inicio</h1><p class="home-server"><span id="home-vitals-status" role="status">Conectando con el servidor…</span><span id="home-ip" hidden></span><span id="home-load" hidden></span></p></div>
      <div class="home-actions" role="group" aria-label="Acciones rápidas"><button class="btn-secondary" id="home-search">${icon('search')} Buscar archivos</button><button class="btn-primary" id="home-upload">${icon('upload')} Subir</button><button class="icon-btn" id="home-refresh" aria-label="Actualizar" title="Actualizar">${icon('refresh-cw')}</button></div></header>
    <a class="home-vitals" href="/salud" aria-label="Estado del servidor. Ver salud">${vital('cpu','CPU','cpu')}${vital('ram','Memoria','memory-stick')}${vital('disk','Disco','hard-drive')}${vital('temp','Temperatura','thermometer')}</a>
    <nav class="home-resume" id="home-resume" aria-label="Continuar trabajando"></nav>
    <section class="home-section"><div class="home-section-title"><h2>Últimos archivos</h2><a href="/biblioteca?type=recent">Ver todo ${icon('arrow-right')}</a></div><div id="home-files" class="home-strip" aria-live="polite">${'<span class="home-tile home-tile-wait"></span>'.repeat(8)}</div></section>
    <div class="home-columns"><section class="home-section"><div class="home-section-title"><h2>Abiertos recientemente</h2><a href="/archivos" data-resume>Archivos ${icon('arrow-right')}</a></div><div id="home-opened" class="home-list"></div></section>
    <section class="home-section"><div class="home-section-title"><h2>Actividad del servidor</h2><a href="/logs">Registros ${icon('arrow-right')}</a></div><div id="home-events" class="home-list" aria-live="polite">${empty('Cargando actividad…')}</div></section>
    <section class="home-section"><div class="home-section-title"><h2>Cambios de agentes</h2><a href="/agentes">Ver todos ${icon('arrow-right')}</a></div><div id="home-agents" class="home-list" aria-live="polite">${empty('Cargando actividad…')}</div></section></div>
    <div id="home-links-slot"></div>
    <section class="host-disks-panel" data-host-disks aria-label="Discos del servidor"></section>`;
  if(main)main.prepend(sec);
  const settingsSec=document.createElement('section');settingsSec.id='tab-settings';settingsSec.className='tab-content';
  const settings=document.querySelector('#settings-modal');
  if(settings&&main){settings.classList.remove('modal');settings.classList.add('settings-page');settingsSec.append(settings);main.append(settingsSec);}
  const storageRead=(key,fallback)=>{try{return JSON.parse(localStorage.getItem(key)) || fallback;}catch{return fallback;}};
  const storedRecent=storageRead('axon:recent-files:v1',[]);
  const recent=Array.isArray(storedRecent)?storedRecent.filter(r=>r && typeof r.url==='string' && /^\/(?!\/)/.test(r.url)):[];
  window.AxonRecent={clear(){recent.length=0;localContent();},add(entry){const index=recent.findIndex(r=>r.url===entry.url);if(index>=0)recent.splice(index,1);recent.unshift({...entry,t:Date.now()});recent.splice(20);try{localStorage.setItem('axon:recent-files:v1',JSON.stringify(recent));}catch{}}};
  const sectionIcon={files:'folder-open',library:'images',agents:'bot',ports:'plug',projects:'folder-git-2',docker:'container',domains:'globe',terminal:'terminal',navegador:'globe',programs:'package',store:'store',metrics:'chart-line',logs:'scroll-text',ops:'heart-pulse',scripts:'code',compose:'layers',settings:'settings',storage:'hard-drive',backups:'archive',audit:'history',access:'key-round',desktop:'monitor',temp:'timer-reset'};
  const eventIcon={alert:'triangle-alert',domain:'globe',file:'file',job:'list-checks',auth:'key-round',system:'server',info:'info',agent:'bot'};
  const eventKind={alert:'Alerta',domain:'Dominio',file:'Archivos',job:'Tarea',auth:'Acceso a AXON',system:'Sistema',info:'Aviso',agent:'Agente'};
  const navUrl=(s,p)=>window.AxonNavigation?.url?.(s,p)||'#';
  const safeUrl=(r)=>window.AxonNavigation?.sections?.[r?.section] ? navUrl(r.section,r.params) : null;
  const row=(href,title,detail,time,ic='file',thumb='')=>`<a class="home-row" href="${esc(href)}"><span class="home-row-icon">${thumb?`<img src="${esc(thumb)}" alt="" loading="lazy">`:icon(ic)}</span><span class="home-row-main"><b>${esc(title)}</b><small title="${esc(detail)}">${esc(detail)}</small></span>${time?`<time title="${esc(new Date(time).toLocaleString('es-AR'))}">${esc(relTime(time))}</time>`:''}</a>`;
  const kindIcon={video:'film',audio:'music',image:'image'};
  const tile=it=>`<a class="home-tile" href="${esc(navUrl('library',{type:'all',item:it.id}))}" title="${esc(it.p)}"><span class="home-tile-art">${it.th>=1?`<img src="/api/library/thumb/${encodeURIComponent(it.id)}?k=${encodeURIComponent(it.tk)}" alt="" decoding="async">`:icon(kindIcon[it.k]||'file-text')}${it.k==='video'?`<i aria-hidden="true">${icon('play')}</i>`:''}</span><b>${esc(it.n)}</b><time>${esc(relTime(it.m))}</time></a>`;
  function localContent(){
    const n=window.AxonNavigation;if(!n)return;
    const saved=n.saved();
    const pinned=['files','agents'];
    const extra=Object.keys(saved).filter(s=>s!=='dashboard'&&!pinned.includes(s)&&n.sections[s]).sort((a,b)=>(saved[b]?.t||0)-(saved[a]?.t||0));
    const resumeList=[...new Set([...pinned,...extra])].filter(s=>n.sections[s]).slice(0,3+Math.min(3,extra.length));
    sec.querySelector('#home-resume').innerHTML=resumeList.map(s=>{
      const last=saved[s], p=last?new URL(last.url,location.origin).searchParams:null;
      const detail=s==='files'?(p?.get('path') || 'Explorar el servidor'):s==='library'?(p?.get('q') || p?.get('value') || ({all:'Todos los archivos',recent:'Recientes',fav:'Favoritos',shares:'Compartidos'}[p?.get('type')]) || 'Fotos, videos y documentos'):s==='agents'?(p?.get('id') || 'Agentes, skills y MCPs'):([...(p?.values()||[])][0] || (last?.t?'Abierto '+relTime(last.t):'Abrir'));
      return `<a class="home-resume-link" href="${esc(last?.url || n.url(s))}" data-resume>${icon(sectionIcon[s] || 'box')}<span><b>${esc(s==='library'?'Biblioteca':n.sections[s][1])}</b><small title="${esc(detail)}">${esc(detail)}</small></span></a>`;
    }).join('');
    sec.querySelector('#home-opened').innerHTML=recent.length?recent.slice(0,5).map(r=>row(r.url,r.name,r.path,r.t,sectionIcon[r.section])).join(''):empty('Cuando abras un archivo, lo vas a encontrar acá para volver con un clic.');
    refreshIcons();
  }
  const vitalsStatus=sec.querySelector('#home-vitals-status');
  function vitalsError(){vitalsStatus.textContent='Sin datos del servidor';vitalsStatus.dataset.state='warn';}
  function updateVitals(s){
    if(!s||typeof s!=='object'){vitalsError();return;}
    const temps=Object.values(s.temperatures||{}).filter(Number.isFinite),hottest=temps.length?Math.round(Math.max(...temps)):NaN;
    // Devuelve si el valor ya pide atención; la barra usa --at (0 a 1).
    const put=(id,value,unit,warn,bad)=>{
      const box=sec.querySelector(`[data-vital="${id}"]`),ok=Number.isFinite(value);
      sec.querySelector('#home-'+id).textContent=ok?value+unit:'—';
      box.style.setProperty('--at',ok?Math.min(1,Math.max(0,value/100)):0);box.dataset.level=!ok?'none':value>=bad?'bad':value>=warn?'warn':'ok';
      return ok&&value>=bad;
    };
    const strained=[put('cpu',s.cpuPercent,'%',75,95),put('ram',s.memoryPercent,'%',80,93),put('disk',s.diskPercent,'%',80,92),put('temp',hottest,'°C',82,96)].some(Boolean);
    vitalsStatus.textContent=strained?'El servidor necesita atención':'Todo en orden';vitalsStatus.dataset.state=strained?'warn':'ok';
    const line=(id,text)=>{const el=sec.querySelector('#'+id);el.hidden=!text;el.textContent=text;};
    const load=(Array.isArray(s.loadAverage)?s.loadAverage:[]).filter(Number.isFinite).map(v=>v.toFixed(2)).join('  ');
    line('home-ip',s.ip||'');line('home-load',load?'Carga '+load:'');
  }
  // Medidores en vivo mientras Inicio está a la vista.
  let vitalsTimer=null;
  const readVitals=()=>api('/api/stats').then(r=>updateVitals(r?.stats)).catch(vitalsError);
  function watchVitals(){clearInterval(vitalsTimer);vitalsTimer=setInterval(()=>{if(!document.hidden)readVitals();},5000);}
  function renderFeed(list){
    const changes=list.filter(e=>e.type==='agent');
    if(changes.length)sec.querySelector('#home-agents').innerHTML=changes.slice(0,6).map(e=>row(safeUrl(e.target) || '/agentes',e.title,'Cambio guardado desde Axon',e.t,'bot')).join('');
    // Los repetidos seguidos (varios accesos, el mismo aviso) van en una sola línea.
    const feed=[];
    for(const e of list){if(e.type==='agent')continue;const last=feed.at(-1);if(last&&last.type===e.type&&last.title===e.title){last.times++;continue;}if(feed.length===6)break;feed.push({...e,times:1});}
    sec.querySelector('#home-events').innerHTML=feed.length?feed.map(e=>row(safeUrl(e.target) || (e.type==='alert'?'/salud':e.type==='domain'?'/dominios':'/logs'),e.title,(e.detail || eventKind[e.type] || e.type)+(e.times>1?` · ${e.times} veces`:''),e.t,eventIcon[e.type]||'activity')).join(''):empty('No hay actividad reciente.');
    refreshIcons();
  }
  // "Actividad del servidor" se actualiza en vivo vía SSE; se abre al entrar a
  // la sección y se cierra al salir (leave).
  let eventStream=null;
  function watchEvents(){
    if(eventStream||typeof EventSource==='undefined')return;
    eventStream=new EventSource('/api/events/stream');
    eventStream.addEventListener('change',async()=>{
      if(!sec.classList.contains('active'))return;
      try{const d=await api('/api/events?limit=24');if(Array.isArray(d?.events))renderFeed(d.events);}catch{/* el feed es best-effort */}
    });
  }
  let loading=0;
  async function loadHome(){
    const ticket=++loading;localContent();readVitals();
    const results=await Promise.allSettled([api('/api/library/recent?limit=12'),api('/api/events?limit=24'),api('/api/agents/activity')]);
    if(ticket!==loading)return;
    const [files,events,agents]=results;
    const items=files.status==='fulfilled'&&Array.isArray(files.value?.items)?files.value.items:null;
    sec.querySelector('#home-files').innerHTML=items===null?empty('No se pudieron cargar los archivos. Podés reintentar con Actualizar.'):items.length?items.map(tile).join(''):empty('Todavía no hay archivos indexados. Agregá carpetas desde Biblioteca.');
    const list=events.status==='fulfilled'&&Array.isArray(events.value?.events)?events.value.events:null;
    if(list)renderFeed(list);else sec.querySelector('#home-events').innerHTML=empty('No se pudo cargar la actividad.');
    if(!list||!list.some(e=>e.type==='agent')){
      const backups=agents.status==='fulfilled'&&Array.isArray(agents.value?.backups)?agents.value.backups:[];
      sec.querySelector('#home-agents').innerHTML=backups.length?backups.slice(0,5).map(b=>row(navUrl('agents',{id:b.agentId,tab:'config'}),b.agentName,'Respaldo: '+b.source,b.mtime,'history')).join(''):empty('Los cambios que guardes en agentes van a aparecer acá.');
    }
    refreshIcons();
  }
  sec.querySelector('#home-refresh').addEventListener('click',loadHome);
  const goSection=async url=>{try{return await window.AxonNavigation?.go?.(url,{remember:true})===true;}catch{return false;}};
  sec.querySelector('#home-upload').addEventListener('click',async()=>{if(!await goSection('/archivos'))return;document.querySelector('#fm-file-input')?.click();});
  sec.querySelector('#home-search').addEventListener('click',async()=>{if(!await goSection('/biblioteca'))return;document.querySelector('#lib-q')?.focus();});
  window.AxonPages ||= {};
  window.AxonPages.dashboard={restore(){watchEvents();watchVitals();return loadHome();},leave(){clearInterval(vitalsTimer);eventStream?.close();eventStream=null;}};
  document.addEventListener('axon:link-copied',()=>toast('Enlace copiado','ok','',2000));
})();
