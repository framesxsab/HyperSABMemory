// Embedded as a local browser script. All workspace text goes through esc or textContent.
export const client = String.raw`
const $=id=>document.getElementById(id);
$('skip').onclick=e=>{e.preventDefault();$('main').focus()};
const icons={
 Overview:'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
 Memories:'M12 3 2 8l10 5 10-5z M2 12l10 5 10-5 M2 16l10 5 10-5',
 Tasks:'M9 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-9 M8 11l4 4L22 4',
 Continuity:'M3 4v6h6 M3 10a9 9 0 1 1 1 7 M12 7v5l4 2',
 History:'M6 3v6m0 6v6M3 12a3 3 0 1 0 6 0 3 3 0 1 0-6 0 M13 5h8m-8 7h8m-8 7h8',
 Diagnostics:'M2 12h5l3-9 5 18 3-9h4',
 Settings:'M3 6h9m4 0h5M3 18h4m4 0h10M12 6a2 2 0 1 0 4 0 2 2 0 1 0-4 0M7 18a2 2 0 1 0 4 0 2 2 0 1 0-4 0',
 menu:'M3 4h18v16H3z M9 4v16',refresh:'M20 4v6h-6M4 20v-6h6M20 10a8 8 0 0 0-15-2m-1 6a8 8 0 0 0 15 2',
 folder:'M3 5h7l2 3h9v12H3z',arrow:'M4 12h16m-6-6 6 6-6 6',
 branch:'M6 3v12m0 0a3 3 0 1 0 0 6 3 3 0 1 0 0-6m12-6a3 3 0 1 0 0-6 3 3 0 1 0 0 6zM6 15Q18 15 18 9',
 user:'M8 8a4 4 0 1 0 8 0 4 4 0 1 0-8 0M4 21v-2a7 5 0 0 1 16 0v2',
 alert:'M12 3 2 21h20z M12 9v5m0 3v.2',flag:'M5 21V4c5-4 9 4 15 0v10c-6 4-10-4-15 0',
 lock:'M5 10h14v11H5z M8 10V7a4 4 0 1 1 8 0v3',copy:'M8 8h12v13H8zM4 16V3h12',
 file:'M5 3h9l5 5v13H5zM14 3v6h5M9 13h6m-6 4h4',
 decision:'M12 2 2 12l10 10 10-10zM8 12l3 3 5-6',bug:'M5 5l14 14M19 5 5 19',
 clock:'M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0 M12 7v5l3 2'
};
const icon=name=>'<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="'+(Object.hasOwn(icons,name)?icons[name]:icons.file)+'"/></svg>';
const pages=['Overview','Memories','Tasks','Continuity','History','Diagnostics','Settings'];
const nav=n=>'<a href="#'+n+'" aria-label="'+n+'" title="'+n+'">'+icon(n)+'<span>'+n+'</span></a>';
$('nav').innerHTML=pages.slice(0,-1).map(nav).join('');
$('prefs').innerHTML=nav('Settings');
$('toggle').innerHTML=icon('menu');
$('refresh-now').innerHTML=icon('refresh');
$('folder').innerHTML=icon('folder');
$('privacy').innerHTML=icon('lock')+'<span>Local only · No telemetry</span>';
const link=(name,label)=>'<a class="link" href="#'+name+'">'+label+icon('arrow')+'</a>';
const panel=(title,html,right='',cls='')=>'<section class="panel '+cls+'"><div class="head between"><h2>'+title+'</h2>'+right+'</div>'+html+'</section>';
const empty=text=>'<div class="empty">'+text+'</div>';
const entry=(symbol,html,end='')=>'<div class="entry">'+icon(symbol)+'<div>'+html+'</div>'+end+'</div>';
const when=value=>value&&!isNaN(Date.parse(value))?new Date(value).toLocaleString(undefined,{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'}):'Unknown time';
const time=v=>'<time>'+esc(when(v))+'</time>';
const tag=s=>'<span class="tag">'+esc(String(s).replaceAll('_',' '))+'</span>';
const code=s=>'<code>'+esc(s)+'</code>';
const plural=(n,w)=>n+' '+w+(n===1?'':'s');
const cap=s=>s?s[0].toUpperCase()+s.slice(1):'';
const facts=a=>(a||[]).map(x=>'<p>'+esc(x)+'</p>').join('');
const cmd=s=>'<div class="command">'+code(s)+'<button data-copy="'+esc(s)+'">'+icon('copy')+'Copy</button></div>';
const pref=(k,v)=>{try{if(v!==undefined)localStorage.setItem('hsm.'+k,v);return localStorage.getItem('hsm.'+k)}catch{return null}};
const dark=matchMedia('(prefers-color-scheme: dark)'),mobile=matchMedia('(max-width:900px)');
let theme=pref('theme')||'system',pollTimer,tab,version=0,noticeTimer,query='',category='',state='',offset=0,taskOffset=0,selected='',traceId='',delay,first=true;
let data={},errors=[];
const tone=()=>document.documentElement.dataset.tone=theme==='system'?(dark.matches?'dark':'light'):theme;
tone();dark.addEventListener('change',tone);
const toggle=$('auto-refresh-toggle');
toggle.checked=pref('auto')==='true';
document.body.classList.toggle('small',pref('small')==='true');
function drawer(open=false){
 document.body.classList.toggle('open',mobile.matches&&open);
 $('scrim').hidden=!mobile.matches||!open;
 $('frame').inert=mobile.matches&&open;
 $('toggle').setAttribute('aria-expanded',String(mobile.matches?open:!document.body.classList.contains('small')));
 if(open&&mobile.matches)document.querySelector('aside a').focus();
}
drawer();mobile.addEventListener('change',()=>drawer());
$('toggle').onclick=()=>{if(!mobile.matches)pref('small',String(document.body.classList.toggle('small')));drawer(true)};
function dismiss(){drawer();$('toggle').focus()}
$('scrim').onclick=dismiss;
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&document.body.classList.contains('open'))dismiss()});
function notify(s){$('notice').textContent=s;clearTimeout(noticeTimer);noticeTimer=setTimeout(()=>$('notice').textContent='',4000)}
const get=async url=>{const res=await fetch(url,{cache:'no-store'});if(!res.ok)throw Error();return res.json()};
const endpoints={status:'/api/status',context:'/api/context',tasks:'/api/tasks',history:'/api/history',graph:'/api/graph',swarm:'/api/swarm'};
const routes={Overview:['status','recovery','tasks','context'],Memories:['memories'],Tasks:['tasks'],Continuity:['recovery','tasks'],History:['history'],Diagnostics:['context','tasks','traces','graph','swarm'],Settings:['status']};
async function refresh(){
 const ticket=++version;
 const keys=[...new Set([...routes[tab],...(!data.status?['status']:[])])];
 $('refresh-now').disabled=true;
 const pending=keys.map(async key=>{
   if(key==='traces')return loadTraces()
   if(key==='recovery')return loadRecovery();
   if(key==='memories')return get('/api/memories?'+new URLSearchParams({q:query,category,state,offset}));
   if(key==='tasks'&&(tab==='Tasks'||selected))return get('/api/tasks?offset='+taskOffset);
   return get(endpoints[key]);
 });
 const results=await Promise.allSettled(pending);
 if(ticket!==version)return;
 errors=[];
 results.forEach((r,i)=>{const k=keys[i];if(r.status==='fulfilled')data[k]=r.value;else{delete data[k];errors.push(k)}});
 $('refresh-now').disabled=false;
 $('workspace').textContent=data.status?.workspace?.split(/[\\/]/).pop()||'Workspace';
 $('updated').textContent=errors.length?'Partial refresh':'Updated '+new Date().toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'});
 render();
}
function syncPolling(){
 clearInterval(pollTimer);
 if(toggle.checked&&!document.hidden)pollTimer=setInterval(()=>{if(!document.hidden&&!$('refresh-now').disabled&&!$('confirm').open)refresh()},10000);
}
toggle.onchange=()=>{pref('auto',String(toggle.checked));syncPolling();if(tab==='Settings')render()};
$('refresh-now').onclick=refresh;
document.addEventListener('visibilitychange',()=>{syncPolling();if(!document.hidden&&toggle.checked)refresh()});
function route(){
 drawer();clearTimeout(delay);
 tab=pages.find(n=>location.hash==='#'+n)||'Overview';
 if(tab!=='Continuity')selected='';
 if(!selected)taskOffset=0;
 document.title=tab+' · HyperSABMemory';
 document.querySelectorAll('aside a').forEach(a=>{if(a.hash==='#'+tab)a.setAttribute('aria-current','page');else a.removeAttribute('aria-current')});
 $('title').textContent=tab;
 $('body').innerHTML=empty('Loading workspace…');
 $('sub').textContent='';if(!first)$('title').focus();first=false;loadData();
}
function budget(){
 const c=data.context;
 if(!c)return panel('Context budget',empty('Context unavailable.'));
 const percent=Math.round(c.tokens/c.ceiling*100);
 return '<section class="panel pad budget"><div class="between"><h2>Context budget</h2>'+icon('Diagnostics')+'</div><div class="usage"><b>'+esc(c.tokens)+'</b><small>/ '+esc(c.ceiling)+' tokens</small><strong>'+percent+'%</strong></div><div class="meter" aria-hidden="true">'+Array.from({length:32},(_,i)=>'<i class="'+(i<Math.round(percent*.32)?'used':'')+'"></i>').join('')+'</div><small>Estimated workspace header · '+(c.tokens<=c.ceiling?(c.ceiling-c.tokens)+' tokens left':'over budget')+'</small></section>';
}
function overview(){
 const r=data.recovery,o=r?.observed||{},tasks=data.tasks?.tasks||[],task=tasks.find(t=>t.shortId===r?.activeTaskShortId);
 const attention=[];
 if(o.leaseStatus==='expired')attention.push(entry('clock','<h3>Lease expired</h3><p>Reclaim the task before saving progress.</p>'));
 if(r?.snapshotStatus==='corrupt')attention.push(entry('alert','<h3>Recovery snapshot unreadable</h3>'));
 if(r?.staleSources?.length)attention.push(entry('alert','<h3>Changed sources</h3>'+r.staleSources.map(code).join('<br>')));
 for(const b of [...o.blockers||[],...o.openIssues||[]])attention.push(entry('flag','<h3>Open issue</h3><p>'+esc(b)+'</p>'));
 const action=task?.staleSources.length?'Review '+task.staleSources.join(', ')+' before continuing.':task?.nextAction||o.nextActions?.[0];
 const hero='<section class="panel pad focus"><div class="between"><span class="label">Current objective</span>'+ (task?tag(task.leaseStatus==='expired'?'Lease expired':task.state):'')+'</div><h2 class="hero">'+esc(o.objective||(!r?'Recovery unavailable':!data.tasks||data.tasks.unavailable?'Task list unavailable':data.tasks.activeCount?'Choose a task to continue':'Start a task in this workspace'))+'</h2>'+
 (task?'<div class="meta"><span>'+icon('user')+esc(task.owner||'Unclaimed')+'</span> · '+code(task.shortId)+' · Revision '+task.revision+'</div>':'')+
 (o.objective?'<div class="next"><h3>'+icon('arrow')+'Next action</h3>'+esc(action||'Record a next action at your next checkpoint.')+'</div><div class="actions"><a class="primary" href="#Continuity">Review handoff '+icon('arrow')+'</a><a class="plain" href="#Tasks">View tasks</a></div>':
 !data.tasks||data.tasks.unavailable?'<p>Refresh to retry loading tasks.</p>':data.tasks.activeCount?'<p>Select an objective to inspect its handoff.</p>'+link('Tasks','Choose task'):r?'<p>Save your objective and next step so another session can pick up the work.</p>'+cmd('hypersabmemory task start --help'):'')+'</section>';
 const recent=(data.status?.records||[]).slice(0,4).map(m=>entry(m.tag,tag(m.tag)+'<p>'+esc(m.text)+'</p>','<time>'+esc(m.date)+'</time>')).join('');
 return '<div class="grid overview"><div class="stack">'+hero+panel('Recent memories',recent||empty('Saved facts and decisions will appear here.'),link('Memories','View all'))+'</div><div class="stack">'+budget()+panel('Needs attention',attention.join('')||empty(r?'No issues reported for this session.':'Session state unavailable.'),link('Continuity','Inspect'),'attention')+activity(tasks)+'</div></div>';
}
function activity(tasks){
 const events=tasks.flatMap(t=>t.relay||[]).sort((a,b)=>Date.parse(b.at)-Date.parse(a.at)).slice(0,4);
 return panel('Task activity',events.map(e=>entry('clock',esc(e.agent)+' · '+esc(e.action)+'<br><small>Revision '+esc(e.revision)+'</small>',time(e.at))).join('')||empty('No checkpoints recorded.'),link('History','History'));
}

function select(id,label,items,current){
 return '<select id="'+id+'" aria-label="'+label+'">'+items.map(([v,n])=>'<option value="'+esc(v)+'" '+(v===current?'selected':'')+'>'+esc(n)+'</option>').join('')+'</select>';
}
function pager(start,len,total,size){
 return '<div class="between pad"><small>'+ (len? (start+1)+'–'+(start+len)+' of ':'')+total+' results</small><div class="actions">'+(start?'<button data-page="'+Math.max(0,start-size)+'">Previous</button>':'')+(start+len<total?'<button data-page="'+(start+size)+'">Next</button>':'')+'</div></div>';
}
function evidenceStatusText(s){
 return s==='current'?'Current':s==='modified'?'Modified':s==='missing'?'Missing':s==='unavailable'?'Unavailable':s==='omitted'?'Status omitted':'No captured digest';
}
function evidenceStatusClass(s){
 return s==='current'?'ev-current':s==='modified'||s==='missing'?'ev-alert':'ev-muted';
}
function applicabilityNote(x){
 if(x.freshness==='unknown')return 'No captured evidence. Decision applicability has not been assessed.';
 if(x.freshness==='current')return 'Supporting evidence bytes match. Decision applicability has not been assessed.';
 const checks=Array.isArray(x.fileChecks)?x.fileChecks:[];
 const reasons=[];
 if(checks.some(c=>c.status==='modified')||((!checks.length||x.checksTruncated)&&x.freshness==='modified'))reasons.push('changed');
 if(checks.some(c=>c.status==='missing')||((!checks.length||x.checksTruncated)&&x.freshness==='missing'))reasons.push('is missing');
 if(checks.some(c=>c.status==='unavailable')||((!checks.length||x.checksTruncated)&&x.freshness==='unavailable'))reasons.push('is unavailable');
 if(!reasons.length)return 'Requires review because supporting evidence changed or is unavailable.';
 const summary=reasons.length===1?reasons[0]:reasons.length===2?reasons[0]+' or '+reasons[1]:reasons.slice(0,-1).join(', ')+', or '+reasons[reasons.length-1];
 return 'Requires review because supporting evidence '+summary+'.';
}
function memoryEvidence(x){
 const paths=Array.isArray(x.paths)?x.paths:[];
 const checks=Array.isArray(x.fileChecks)?x.fileChecks:null;
 const isDecision=x.tag==='decision';
 let evidenceHtml='';
 if(checks&&checks.length){
  const byIdx=new Map(checks.map(c=>[c.pathIndex,c.status]));
  const rows=paths.map((p,i)=>{
   const st=byIdx.has(i)?byIdx.get(i):(x.checksTruncated?'omitted':'unpinned');
   return '<li class="ev-row"><code>'+esc(p)+'</code><span class="ev-state '+evidenceStatusClass(st)+'">'+esc(evidenceStatusText(st))+'</span></li>';
  });
  evidenceHtml='<ul class="ev-list" aria-label="Supporting evidence">'+rows.join('')+'</ul>';
  if(x.checksTruncated)evidenceHtml+='<p class="ev-note">Partial per-file coverage: some evidence references could not be shown unambiguously. Aggregate state covers all references.</p>';
 }else if(x.checksTruncated){
  evidenceHtml=(paths.length?facts(paths):'')+'<p class="ev-note">Per-file coverage incomplete: evidence references could not be mapped unambiguously. Aggregate state: '+esc(evidenceStatusText(x.freshness))+'.</p>';
 }else if(x.freshness==='unknown'){
  evidenceHtml=(paths.length?facts(paths):'')+'<p class="ev-note">No captured evidence.</p>';
 }else{
  evidenceHtml=(paths.length?facts(paths):'')+'<p class="ev-note">Per-file status unavailable from this response (aggregate: '+esc(evidenceStatusText(x.freshness))+').</p>';
 }
 return '<h3>'+(isDecision?'Decision':'Record')+'</h3><p>'+esc(x.text)+'</p>'+
  '<h3>Supporting evidence</h3>'+evidenceHtml+
  '<h3>'+(isDecision?'Decision applicability':'Evidence review')+'</h3><p class="ev-note">'+esc(applicabilityNote(x))+'</p>';
}
function memories(){
 const m=data.memories;
 if(!m)return empty('Memory history unavailable.');
 return '<div class="filters"><input type="search" id="query" placeholder="Search memories and paths" aria-label="Search memories" value="'+esc(query)+'">'+select('category','Category',[['','All categories'],...m.categories.map(c=>[c,c])],category)+select('state','Memory state',[['','All states'],['active','Active'],['superseded','Superseded'],['archived','Archived']],state)+'</div>'+
 panel('Memory history',m.records.map(x=>'<details data-key="'+esc(x.id)+'"><summary>'+icon(x.tag)+'<div style="flex:1"><div class="between">'+tag(x.tag)+time(x.timestamp)+'</div><p>'+esc(x.text)+'</p><small>'+esc(cap(x.state))+' · Evidence '+esc(x.freshness)+(x.freshness==='unknown'?'':' (bytes only)')+'</small></div></summary><div class="details">'+memoryEvidence(x)+'<h3>Metadata</h3><p>'+code(x.id)+'</p>'+facts(x.tags)+'</div></details>').join('')||empty(query||category||state?'No matches. Try another search or filter.':'No saved memories yet. Use hypersabmemory remember --help to get started.'),'')+pager(offset,m.records.length,m.total,24);
}
function files(t){
 return (t.alerts||[]).map(a=>'<p>'+tag(a.status==='DRIFTED'?'Changed':a.status)+' '+code(a.path)+'</p>').join('')||'<p>No captured sources.</p>';
}
function tasks(){
 const t=data.tasks;
 if(!t||t.unavailable)return empty('Task records unavailable. Check the local task ledger.');
 return '<div id="tasks-card" class="stack">'+t.tasks.map(row=>'<section class="panel pad"><div class="between">'+tag(row.state)+time(row.updatedAt)+'</div><h2 class="hero">'+esc(row.goal)+'</h2><div class="meta">'+code(row.shortId)+' · Revision '+row.revision+' · '+esc(row.owner||'No owner')+' · Lease '+esc(row.leaseStatus)+'</div>'+
 '<div class="next">'+esc(row.nextAction||'No next action recorded.')+'</div><div class="between"><span>'+plural(row.blockerCount,'blocker')+' · '+plural(row.openIssueCount,'open issue')+' · '+plural(row.staleSourceCount,'changed source')+'</span><button data-task="'+esc(row.shortId)+'">Handoff '+icon('arrow')+'</button></div>'+
 '<details data-key="'+esc(row.shortId)+'"><summary>Sources and checkpoints</summary>'+files(row)+'<p>Lease generation '+row.leaseGeneration+(row.leaseExpiresAt?' · Expires '+when(row.leaseExpiresAt):'')+'</p>'+
 row.relay.map(e=>'<p>'+time(e.at)+' · '+esc(e.agent)+' · '+esc(e.action)+' · r'+e.revision+'</p>').join('')+
 row.quarantine.map(q=>'<p>'+esc(q.status)+' · '+esc(q.hypothesis)+' · '+esc(q.reason)+'</p>').join('')+'</details></section>').join('')+
 (!t.totalCount?empty('No tasks yet.')+cmd('hypersabmemory task start --help'):'')+pager(taskOffset,t.tasks.length,t.totalCount,8)+'</div>';
}
function continuity(){
 const r=data.recovery;
 if(!r)return empty('Recovery snapshot unavailable.');
 const o=r.observed||{};
 const safeSelected=safeTaskId(selected);
 const activeId=safeTaskId(r.activeTaskId);
 const task=data.tasks?.tasks.find(t=>t.shortId===r.activeTaskShortId);
 const matchesSelected=!safeSelected||(activeId&&activeId.toLowerCase().startsWith(safeSelected.toLowerCase()));
 const commands=cmd('hypersabmemory recover'+(safeSelected?' --task '+safeSelected:''))+
 (activeId&&matchesSelected?cmd('hypersabmemory handoff --surgical --task '+activeId):'');
 return '<div class="stack" id="recovery-card"><section class="panel pad"><div class="between"><h2>Session recovery</h2>'+link('Tasks','Choose task')+'</div>'+renderRecoveryCard(r,safeSelected)+'</section>'+
 panel('Handoff commands','<div class="details">'+commands+'</div>')+
 panel('Source checks','<div class="details">'+(task?files(task):facts(r.staleSources)||'Select a task to see its source checks.')+'</div>')+
 panel('Recorded decisions and work','<div class="details">'+(facts([...(o.decisions||[]),...(o.completedWork||[])])||'Nothing recorded yet.')+'</div>')+'</div>';
}
function historyView(){
 return panel('Recent Git checkpoints',(data.history||[]).map((h,i)=>'<details data-key="'+esc(h.hash)+'"><summary>'+icon('branch')+'<div><h3>'+esc(h.message)+'</h3><small>'+esc(h.date)+' · '+code(h.hash)+'</small></div></summary><div class="details"><div class="actions"><button data-diff="'+esc(h.hash)+'">Compare with HEAD</button><button class="danger" data-reset="'+esc(h.hash)+'">Roll back…</button></div><pre hidden></pre></div></details>').join('')||empty('No Git checkpoints available. Open a repository with commits to inspect its history.'));
}
function inspector(){
 return '<section class="panel pad" id="inspector"><h2>Context inspector</h2><p>Run a current read. Only counts and local result numbers appear here.</p>'+
 '<form id="inspect"><label>Read<select name="route">'+['dashboard','query','memory','graph','query_evidence','task_grounded_query','idle','full','list','list_ranked','handoff'].map(r=>'<option>'+r+'</option>').join('')+'</select></label>'+
 '<label>Query<input name="query" maxlength="512" autocomplete="off"></label><label>Task ID<input name="taskId" maxlength="512" autocomplete="off"></label><label>Expected ID<input name="expected" maxlength="512" autocomplete="off"></label><button type="submit">Inspect</button></form>'+
 '<div id="inspection" role="status">Choose a read and enter a query. Full and handoff need no query.</div></section>';
}
$('body').addEventListener('submit',async e=>{
 if(e.target.id!=='inspect')return;
 e.preventDefault();
 const out=$('inspection'),btn=e.target.querySelector('button');
 btn.disabled=true;out.textContent='Inspecting current workspace...';
 try{
  const body=Object.fromEntries(Array.from(new FormData(e.target)).filter(pair=>pair[1]));
  const response=await fetch('/api/inspect',{method:'POST',headers:{'Content-Type':'application/json','x-hypersabmemory':'dashboard'},body:JSON.stringify(body)});
  const r=await response.json();
  if(!response.ok){out.textContent=r.delivered?.next||'Check the query and task ID for this read.';return}
  if(r.outcome==='READ_FAILED'){out.textContent='Read unavailable. Check workspace health and task ID.';return}
  const d=r.delivered;
  out.innerHTML='<div class="between"><strong>'+esc(r.outcome)+'</strong><small>'+r.durationMs.toFixed(2)+' ms &middot; '+d.estimatedTokens+' estimated tokens</small></div><p>'+esc(d.next)+'</p>'+
   r.stages.map(s=>'<details><summary>'+esc(s.stage)+' &middot; '+s.atMs.toFixed(2)+' ms'+(s.candidates!=null?' &middot; '+s.candidates+' candidates':'')+(s.reason?' &middot; '+esc(s.reason):'')+'</summary>'+
   (s.rows?'<p>'+esc(s.precedence)+'</p><table><thead><tr><th>Rank</th><th>Member</th><th>Path hit</th><th>Raw</th><th>Adjusted</th></tr></thead><tbody>'+s.rows.map(row=>'<tr><td>'+row.rank+'</td><td>'+row.member+'</td><td>'+(row.exactPath?'Yes':'No')+'</td><td>'+row.raw.toFixed(3)+'</td><td>'+row.adjusted.toFixed(3)+'</td></tr>').join('')+'</tbody></table>':'')+
   '<pre>'+esc(JSON.stringify(s,null,2))+'</pre></details>').join('')+
   '<details><summary>Output membership</summary><pre>'+esc(JSON.stringify(d,null,2))+'</pre></details>'+(r.truncated?'<small>Details truncated</small>':'');
 }catch{out.textContent='Inspector unavailable. Retry after checking the dashboard connection.'}
 finally{btn.disabled=false}
});
function diagnostics(){
 const g=data.graph,s=data.swarm;
 const traces=data.traces?.traces||[];
 const picker=select('trace','Filter traces',[['','All recent tasks'],...traces.map(t=>[t.shortId,t.shortId])],traceId);
 return '<div class="stack">'+inspector()+budget()+'<details class="panel" data-key="context"><summary>Context header</summary><div class="details"><pre>'+esc(data.context?.header||'Unavailable')+'</pre></div></details>'+
 panel('Task measurements',(data.tasks?.tasks||[]).map(t=>entry('Tasks',code(t.shortId)+'<p>'+t.estimatedTokens+' capsule tokens · '+plural(t.receipt.verifiedPins,'verified pin')+' · '+t.staleSourceCount+' changed</p><small>'+t.receipt.estimatedColdReadTokensAvoided+' estimated tokens avoided · '+t.receipt.recoveryMs+' ms recovery</small>')).join('')||empty('No task measurements.'))+
 '<section class="panel pad" id="relay-trace-timeline"><div class="between"><h2>Execution traces</h2>'+picker+'</div>'+renderTraceTimeline(data.traces,traceId)+'</section>'+
 panel('Structural graph',g?.nodes.length?'<div class="details">'+g.nodes.map(n=>'<p>'+code(n.name)+' · '+esc(n.type)+' '+esc((n.dependencies||[]).join(', '))+'</p>').join('')+'</div>':empty('No indexed graph available.'),g?'<small>'+g.nodes.length+' nodes · '+g.edges.length+' edges</small>':'')+
 '<section id="swarm-card">'+panel('Swarm coordination',s?(s.fileLocks.map(l=>entry('lock',code(l.filePath)+'<p>'+esc(l.sessionId)+' · '+when(l.expiresAt)+'</p>')).join('')+s.broadcasts.map(b=>entry('file',esc(b.message),time(b.createdAt))).join('')||empty('No locks or broadcasts.')):empty('Unavailable.'))+'</section></div>';
}
function settings(){
 return panel('Appearance and refresh',entry('Settings','<label for="theme">Theme</label>',select('theme','Theme',[['system','System'],['light','Light'],['dark','Dark']],theme))+entry('refresh','Refresh every 10 seconds<p class="muted">Paused while this tab is hidden.</p>','<input type="checkbox" aria-label="Automatic refresh" id="auto" '+(toggle.checked?'checked':'')+'>'))+
 '<br>'+panel('Workspace',entry('folder',code(data.status?.workspace||'Unavailable'))+entry('lock','Loopback only · No external telemetry')+entry('branch','Storage: '+esc(data.status?.storageBackend==='fts5'?'SQLite FTS5 (experimental)':'JSON (default)'))+entry('branch',esc(data.status?.graph||'Graph unavailable'))+entry('Diagnostics','Check local integrations in the workspace terminal'+cmd('hypersabmemory doctor')));
}
function render(){
 const area=$('body'),active=document.activeElement;
 const opened=new Set(Array.from(area.querySelectorAll('details[open]'),e=>e.dataset.key));
 const focused=active.closest('details')?.dataset.key;
 const cursor=active.id==='query'?active.selectionStart:null;
 const r=data.recovery,freshActiveClaim=isFreshCleanActiveClaim(r);
 $('sub').textContent=({Overview:freshActiveClaim?'Active lease held — not yet released.':r?.uncleanTerminationDetected?'Last session interrupted · Review the handoff before continuing.':'Your latest objective, source checks and workspace activity.',Memories:'Search recorded knowledge and inspect its supporting files.',Tasks:'Review ownership, next actions and checkpoint revisions.',Continuity:'Inspect the last session before resuming work.',History:'Compare recent commits or restore a tracked checkpoint.',Diagnostics:'Inspect context, execution evidence and agent coordination.',Settings:'Preferences are stored in this browser.'})[tab];
 $('error').hidden=!errors.length;
 $('error').textContent=errors.length?'Unable to update '+errors.join(', ')+'. Use Refresh to retry.':'';
 $('branch').textContent=r?.observed?.git?.branch||'';
 const existing=tab==='Diagnostics'&&$('inspector');
 area.innerHTML=({Overview:overview,Memories:memories,Tasks:tasks,Continuity:continuity,History:historyView,Diagnostics:diagnostics,Settings:settings})[tab]();
 if(existing){$('inspector').replaceWith(existing);if(existing.contains(active))active.focus({preventScroll:true})}
 for(const el of area.querySelectorAll('details[data-key]')){
  el.open=opened.has(el.dataset.key);
  if(focused===el.dataset.key)el.querySelector('summary').focus({preventScroll:true});
 }
 if(active.id&&area.contains($(active.id)))$(active.id).focus({preventScroll:true});
 if(cursor!=null&&$('query'))$('query').setSelectionRange(cursor,cursor);
}
$('body').addEventListener('input',e=>{
 if(e.target.id==='query'){query=e.target.value;offset=0;clearTimeout(delay);delay=setTimeout(refresh,180)}
});
$('body').addEventListener('change',e=>{
 const {id,value}=e.target;
 if(id==='theme'){theme=value;pref('theme',value);tone()}
 if(id==='auto'){toggle.checked=e.target.checked;toggle.onchange()}
 if(id==='trace'){traceId=value;render()}
 if(id==='state'||id==='category'){if(id==='state')state=value;else category=value;offset=0;refresh()}
});
$('body').addEventListener('click',async e=>{
 const b=e.target.closest('button');if(!b)return;
 const d=b.dataset;
 if(d.copy){try{await navigator.clipboard.writeText(d.copy);notify('Command copied')}catch{notify('Select the command to copy it manually.')}}
 if(d.task){selected=d.task;location.hash='Continuity'}
 if(d.page){if(tab==='Tasks')taskOffset=Number(d.page);else offset=Number(d.page);refresh();window.scrollTo(0,0)}
 if(d.diff){
  const pre=b.closest('.details').querySelector('pre');pre.hidden=false;pre.textContent='Comparing…';
  try{const diff=await get('/api/diff?hash='+encodeURIComponent(d.diff));pre.textContent=diff.stat||'No changes against HEAD.'}
  catch{pre.textContent='Comparison unavailable. Try again.'}
 }
 if(d.reset){$('hash').textContent=d.reset;$('confirm').showModal();$('cancel').focus()}
});
$('rollback').onclick=async()=>{
 const hash=$('hash').textContent;
 $('rollback').disabled=true;
 try{
  const res=await fetch('/api/rollback',{method:'POST',headers:{'Content-Type':'application/json','x-hypersabmemory':'dashboard'},body:JSON.stringify({hash})});
  const result=await res.json();if(!result.ok){notify(result.error||"Rollback refused. Check the Git workspace.");return}
  notify('Restored '+hash);await refresh();
 }catch{notify('Rollback failed. Check the Git workspace.')}
 finally{$('rollback').disabled=false;$('confirm').close()}
};
window.addEventListener('hashchange',route);
$('nav').parentElement.addEventListener('click',e=>{if(e.target.closest('a')){drawer();if(e.target.closest('a').hash===location.hash)$('title').focus()}});
$('cancel').onclick=()=>$('confirm').close();
syncPolling();route();
`;
