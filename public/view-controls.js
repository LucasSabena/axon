(() => {
  'use strict';
  // Filters operate on the current snapshot and survive live refreshes.
  for (const [section, label] of [['ports','puertos, proceso o carpeta'],['projects','proyecto o carpeta'],['docker','contenedor o imagen'],['domains','dominio o destino'],['programs','programa o herramienta']]) {
    const sec=document.querySelector(`#tab-${section}`); if(!sec||section==='programs')continue;
    const bar=document.createElement('div'); bar.className='view-tools';
    bar.innerHTML=`<input type="search" class="filter-input" aria-label="Buscar ${label}" placeholder="Buscar ${label}…"><select aria-label="Filtrar ${section}">${section==='programs'?'<option value="all">Todos los programas</option><option value="installed">Instalados</option><option value="updates">Con actualizaciones</option><option value="available">Disponibles</option>':section==='docker'||section==='projects'?'<option value="all">Todos los estados</option><option value="running">En ejecución</option><option value="stopped">Detenidos</option>':'<option value="all">Todos</option>'}</select><span class="last-updated" role="status"></span>`;
    sec.querySelector('.section-header').after(bar);
    const input=bar.querySelector('input'), select=bar.querySelector('select');
    function filter(){
      const query=input.value.trim().toLocaleLowerCase('es-AR');
      const rows=[...sec.querySelectorAll(section==='programs'?'.program-card':`#${section}-table tbody > tr:not([data-ui-skeleton])`)];
      let shown=0;
      rows.forEach(row=>{
        const text=row.textContent.toLocaleLowerCase('es-AR');
        const state=select.value;
        const running=row.querySelector('.badge-status-running') || /\brunning\b|corriendo/.test(text);
        const match=!query || text.includes(query);
        const stateMatch=state==='all'||state==='installed'&&!row.classList.contains('program-off')||state==='available'&&row.classList.contains('program-off')||state==='updates'&&row.classList.contains('has-update')||state==='running'&&running||state==='stopped'&&!running;
        row.hidden=!match||!stateMatch;if(!row.hidden)shown++;
      });
      bar.querySelector('[role=status]').textContent=query||select.value!=='all'?`${shown} coincidencias`:'';
    }
    input.addEventListener('input',filter); select.addEventListener('change',filter);
    const target=sec.querySelector(section==='programs'?'#programs-grid':`#${section}-table tbody`);
    if(target)new MutationObserver(filter).observe(target,{childList:true,subtree:false});
    if(['projects','docker','domains'].includes(section)){
      const refresh=document.createElement('button'); refresh.className='btn-secondary'; refresh.title='Actualizar'; refresh.setAttribute('aria-label',`Actualizar ${section}`); refresh.innerHTML=icon('refresh-cw');
      refresh.addEventListener('click',()=>AxonUI.busy(refresh,async()=>{
        // Domain statuses are cached server-side (30s TTL) — bust the cache
        // first so the reload below reflects a real probe, not stale data.
        if(section==='domains')await api('/api/domains/status?fresh=1').catch(()=>{});
        return loaders[section]();
      }));bar.append(refresh);
    }
  }
  const progress=document.createElement('div');progress.className='section-progress hidden';progress.id='section-progress';progress.setAttribute('role','status');progress.innerHTML=`${icon('loader','spin')} <span>Cargando datos…</span>`;
  document.querySelector('main.content').prepend(progress);
  document.addEventListener('axon:section',e=>{
    const section=e.detail;
    const sec=document.querySelector(`#tab-${section}`);
    const empty=!sec?.querySelector('tbody tr, .program-card, .software-row, .software-source, .lib-tile, .fm-row, .agent-row');
    if(!['ports','projects','docker','domains','programs'].includes(section)){progress.classList.add('hidden');return;}
    progress.classList.toggle('hidden',!empty);
    const target=sec.querySelector('tbody, #programs-grid');
    if(target){const o=new MutationObserver(()=>{progress.classList.add('hidden');o.disconnect();});o.observe(target,{childList:true});setTimeout(()=>{o.disconnect();progress.classList.add('hidden');},90_000);}
  });
  const browserForm=document.querySelector('#browser-address');
  browserForm.addEventListener('submit',async e=>{
    e.preventDefault();
    const input=browserForm.querySelector('input'),text=input.value.trim();if(!text)return;
    // "localhost:3000" and "github.com" are enough, like in any browser.
    const url=/^[a-z][a-z0-9+.-]*:\/\//i.test(text)?text:/^(localhost|\d{1,3}(\.\d{1,3}){3})(:|\/|$)/i.test(text)?'http://'+text:'https://'+text;
    browserForm.classList.add('is-busy');
    try{if(await openInServerBrowser(url)){input.value='';input.blur();}}finally{browserForm.classList.remove('is-busy');}
  });
  refreshIcons();
})();
