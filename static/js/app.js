
let selectedFiles = [];
let localDirHandle = null;        // 图片产物点选的本地文件夹
let videoLocalDirHandle = null;   // 视频产物点选的本地文件夹（各自独立）
const taskCards = {};
const handledDone = new Set();   // 已触发过完成通知的任务（避免重复弹窗/重复下载）
const handledFailed = new Set(); // 已触发过失败通知的任务（浏览器通知去重）
const historicalIds = new Set(); // 页面加载时已存在的任务（不重复弹通知）
const reburnWatch = new Set();   // 已提交、正在等后台重烧完成的任务（完成后单独提示一次）
const aigenWatch = new Set();    // 已提交、正在等后台生图完成的任务（完成后填入结果网格）
let cfgCache = {};
let allTasks = [];               // 最近一次拉取的全部任务（用于分页）
let etaCache = {};               // 每个运行任务的「估算总时长」缓存（按 percent 变化刷新）
const selectedIds = new Set();   // 全局勾选的任务 id（跨页保留）
let pageSize = 20;
let currentPage = 1;

/* 任务信息显示方式：卡片（默认） / 列表。仅切换容器布局，卡片 DOM 与更新逻辑完全复用。 */
let taskViewMode = 'card';
try{ const _tv=localStorage.getItem('gy_task_view'); if(_tv==='list'||_tv==='card') taskViewMode=_tv; }catch(e){}
function syncTaskViewChrome(){
  const wrap=document.getElementById('tasks'); if(!wrap) return;
  const isList = taskViewMode==='list';
  wrap.classList.toggle('task-grid', !isList);
  wrap.classList.toggle('task-list', isList);
  let head=wrap.querySelector('.task-head');
  if(isList && !head){
    head=document.createElement('div');
    head.className='task-head';
    head.innerHTML='<span></span><span>任务</span><span>状态</span><span>文件数</span><span>创建时间</span><span>在线下载</span><span>排队 / 剩余</span><span>操作</span>';
    wrap.insertBefore(head, wrap.firstChild);
  }else if(!isList && head){ head.remove(); }
  document.querySelectorAll('.tv-switch .tv-btn').forEach(b=>{
    b.classList.toggle('on', b.dataset.taskview===taskViewMode);
  });
}
function setTaskView(mode){
  taskViewMode = (mode==='list') ? 'list' : 'card';
  try{ localStorage.setItem('gy_task_view', taskViewMode); }catch(e){}
  syncTaskViewChrome();
  renderTasks();
  toast(taskViewMode==='list' ? '已切换为列表视图' : '已切换为卡片视图', 'info');
}
/* 全局调度状态：由 /api/tasks 响应头带回（管理员并发数 / 正在执行 / 全局排队 / 我的排队） */
let queueInfo = {concurrency:2, max:5, active:0, waiting:0, my:0};

/* ---------- 当前用户：只认服务端会话，前端不再自造 uid ---------- */
let currentUser = {id:'', username:'', role:'guest', must_change_password:false};
let systemInitialized = false;
function isGuest(){ return currentUser.role==='guest'; }
function isAdmin(){ return currentUser.role==='admin'; }

/* ---------- 刷新后回到上次操作的位置 ----------
   记录用户最后一次主动切换的位置（工具 / 任务筛选 / 视频步骤 / 素材步骤 / 模板中心 tab）；
   刷新时恢复，退出登录时清除，重登录统一回到「任务管理」。
   恢复期间 restoringView=true，避免程序化切换把记录回写覆盖。 */
const LAST_VIEW_KEY = 'gy_last_view';
let restoringView = false;
function saveLastView(v){
  if(restoringView) return;
  try{ localStorage.setItem(LAST_VIEW_KEY, JSON.stringify(v||{})); }catch(e){}
}
function clearLastView(){ try{ localStorage.removeItem(LAST_VIEW_KEY); }catch(e){} }
function restoreLastView(){
  let v=null;
  try{ v=JSON.parse(localStorage.getItem(LAST_VIEW_KEY)||'null'); }catch(e){ v=null; }
  if(!v || !v.kind) return;                       // 首次使用：保持默认「格式转换」
  restoringView=true;
  try{
    const guest=isGuest();
    if(v.kind==='tpl'){
      if(guest){ activateTool('convert', false, true); return; }   // 游客不可进模板中心
      openTemplateCenter(['image','video','ai'].includes(v.tab)?v.tab:'image', true);
      return;
    }
    let tool=v.tool||'convert';
    if(!document.getElementById('panel-'+tool)) tool='convert';
    if(guest && ['general','ai','users','material'].includes(tool)) tool='convert';
    if(tool==='tasks') taskFilter=['queue','running','done'].includes(v.filter)?v.filter:'';
    activateTool(tool, false, true);
    if(tool==='tasks'){
      syncTaskMenu(); syncTaskTabs(); renderTasks(); updateTaskCounts();
      // 手机端刷新后展开的导航菜单会把任务面板顶到首屏之外：自动收起并定位到任务管理
      if(MOBILE_LAYOUT()) focusWorkspace('tasks', true);
    }
    else if(tool==='video' && v.step==='v' && v.n>=1 && v.n<=9){
      const btn=document.querySelector('#menu button[data-vstep="'+v.n+'"]');
      if(btn) btn.classList.add('active');
      if(v.n<=8) toggleVStep(v.n);
    }
    else if(tool==='material' && v.step==='m' && v.n>=1 && v.n<=5){
      document.querySelectorAll('#menu button[data-mstep]').forEach(b=>
        b.classList.toggle('active', parseInt(b.dataset.mstep,10)===v.n));
      if(matOpenStep!==v.n) toggleMatStep(v.n);
    }
  }finally{ restoringView=false; }
}

/* ---------- 菜单切换（四大分组） ---------- */
// 仅图片工具共用执行区（素材添加 + 开始图片批处理）；其余面板自带内容，不显示执行区
const IMAGE_TOOLS = ['convert','crop','watermark','resize','text'];
function applyToolVisibility(tool){
  const exec = document.getElementById('exec-image');
  if(exec) exec.style.display = IMAGE_TOOLS.includes(tool) ? 'block' : 'none';
}
// 任务管理：''=全部，queue=排队中，running=进行中，done=已完成（含失败/已取消等终态）
let taskFilter = '';
const TASK_FILTER_LABEL = {queue:'排队中', running:'进行中', done:'已完成'};
function taskBucket(t){
  const s = String(t.status||'').toLowerCase();
  if(['pending','queued','waiting','queue'].includes(s)) return 'queue';
  if(['running','processing','paused','uploading'].includes(s)) return 'running';
  return 'done';
}
let starOnly = false;
let tplFilterId = '';
function _taskStatusOf(t){
  const s=String((t&&t.status)||'').toLowerCase();
  if(['pending','queued','waiting','queue'].includes(s)) return 'queue';
  if(['running','processing'].includes(s)) return 'running';
  return s || taskBucket(t);
}
function visibleTasks(){
  let list = allTasks;
  if(taskFilter) list = list.filter(t=>taskBucket(t)===taskFilter);
  if(starOnly) list = list.filter(t=>!!t.starred);
  if(tplFilterId) list = list.filter(t=>String(t.template_id||'')===tplFilterId);
  const kw=(document.getElementById('taskSearch')?.value||'').trim().toLowerCase();
  if(kw) list=list.filter(t=>String(t.label||'').toLowerCase().includes(kw)||String(t.id||'').toLowerCase().includes(kw));
  const st=document.getElementById('taskStatus')?.value||'';
  if(st) list=list.filter(t=>_taskStatusOf(t)===st);
  const from=document.getElementById('taskDateFrom')?.value||'';
  const to=document.getElementById('taskDateTo')?.value||'';
  if(from||to) list=list.filter(t=>{
    const day=String(t.created_at||'').slice(0,10);
    return (!from||day>=from)&&(!to||day<=to);
  });
  return list;
}
function onTaskFilters(){ currentPage=1; renderTasks(); }
function resetTaskFilters(){
  ['taskSearch','taskStatus','taskDateFrom','taskDateTo'].forEach(id=>{
    const el=document.getElementById(id); if(el) el.value='';
  });
  onTaskFilters();
}
function onStarFilter(){ starOnly=!!document.getElementById('starOnly')?.checked; onTaskFilters(); }
function onTplFilter(){ tplFilterId=document.getElementById('tplFilter')?.value||''; onTaskFilters(); }
function fillTplFilter(){
  const sel=document.getElementById('tplFilter'); if(!sel) return;
  const cur=sel.value;
  const ids=[...new Set(allTasks.map(t=>t.template_id).filter(Boolean))];
  const names={};
  (window.__textTplList||[]).forEach(t=>{names[t.id]=t.name;});
  (window.__videoTplList||[]).forEach(t=>{names[t.id]=t.name;});
  // 模板中心可能尚未加载，或工程包从别的机器导入后本机已无该模板：
  // 用任务记录里随包保存的 template_name 兜底，避免下拉只显示一串 id。
  const taskNames={};
  allTasks.forEach(t=>{ if(t.template_id&&t.template_name) taskNames[t.template_id]=t.template_name; });
  sel.innerHTML='<option value="">全部模板</option>'+ids.map(id=>
    '<option value="'+esc(id)+'">'+esc(names[id]||taskNames[id]||id.slice(0,8))+'</option>').join('');
  sel.value=ids.includes(cur)?cur:'';
}
function taskCounts(){
  const c={all:allTasks.length, queue:0, running:0, done:0};
  allTasks.forEach(t=>{ c[taskBucket(t)]++; });
  return c;
}
/* ---------- 全局 FIFO 排队展示（本机 / 在线用户共用管理员设置的并发数） ---------- */
function fmtTaskDate(v){
  const s=String(v||''); if(!s) return '';
  const m=s.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}` : s.slice(0,16).replace('T',' ');
}
function myQueuedTasks(){
  const uid=String(currentUser.id||'');
  return allTasks.filter(t=>t.queued && !t._upload && (!uid || String(t.owner_id||'')===uid));
}
function renderQueueBar(){
  const bar=document.getElementById('taskQueueBar'); if(!bar) return;
  if(isGuest()){ bar.style.display='none'; return; }
  const mine=myQueuedTasks();
  const n=Number(queueInfo.my||0) || mine.length;
  const waiting=Number(queueInfo.waiting||0), active=Number(queueInfo.active||0);
  const c=Number(queueInfo.concurrency||2), mx=Number(queueInfo.max||5);
  let nearest=null;
  mine.forEach(t=>{ const a=Number(t.queue_ahead)||0; if(nearest===null || a<nearest) nearest=a; });
  bar.style.display = (n>0 || waiting>0) ? '' : 'none';
  const title=document.getElementById('qbTitle'), sum=document.getElementById('qbSummary'), wait=document.getElementById('qbWait');
  if(title) title.textContent='我的排队任务 '+n+' 个';
  if(sum) sum.textContent='· 全局并发 '+c+'/'+mx+'（管理员设置）· 正在执行 '+active+' · 全局排队 '+waiting+' · 按提交顺序先进先出';
  if(wait){
    if(nearest===null) wait.textContent='当前没有排队任务，可直接提交';
    else if(nearest>0) wait.textContent='前面有 '+nearest+' 位排队，请稍等…';
    else wait.textContent='即将轮到你的任务，请稍等…';
  }
}
function updateTaskCounts(){
  const c=taskCounts();
  [['all',c.all],['queue',c.queue],['running',c.running],['done',c.done]].forEach(([k,v])=>{
    const el=document.getElementById('tfN_'+k);
    if(el && el.textContent!==String(v)){
      el.textContent=v;
      el.classList.remove('bump'); void el.offsetWidth; el.classList.add('bump'); // 数值变化才轻微脉冲
    }
  });
  // 侧栏「任务管理」上的未完成数量角标（任务面板不再常驻，便于一眼看到有活要跑）
  const badge=document.getElementById('taskBadge');
  if(badge){
    const active=c.queue+c.running;
    badge.textContent=active;
    badge.title=active ? ('未完成：进行中 '+c.running+' · 排队中 '+c.queue) : '';
    badge.style.display=active ? '' : 'none';
  }
  renderTaskDash(c);
}
/* 任务仪表盘：环形完成率 + 四态占比卡 + 堆叠分布条；数值不变时不重复写 DOM */
function renderTaskDash(c){
  const all=c.all, q=c.queue, r=c.running, d=c.done;
  const share=n=> all ? Math.round(n/all*100) : 0;
  const rate=all ? Math.round(d/all*100) : 0;
  const ring=document.getElementById('tdRing');
  if(ring) ring.style.strokeDashoffset=(314.159*(1-rate/100)).toFixed(2);
  const set=(id,v)=>{ const el=document.getElementById(id); if(el && el.textContent!==String(v)) el.textContent=v; };
  set('tdRate', rate+'%');
  set('tdDoneOf', d+' / '+all);
  set('tdLive', (q+r) ? ((q+r)+' 个待处理 · 进行中 '+r+' / 排队 '+q) : '暂无待处理任务');
  set('tdLq', q); set('tdLr', r); set('tdLd', d);
  const cards={
    all:    {p:100,      sub:'共 '+all+' 个任务'},
    queue:  {p:share(q), sub:'等待处理'},
    running:{p:share(r), sub:'正在处理'},
    done:   {p:share(d), sub:'已出结果'}
  };
  Object.entries(cards).forEach(([k,v])=>{
    set('tdPct_'+k, v.p+'%');
    set('tdSub_'+k, v.sub);
    const bar=document.getElementById('tdBar_'+k);
    if(bar) bar.style.width=v.p+'%';
  });
  [['queue',q],['running',r],['done',d]].forEach(([k,v])=>{
    const seg=document.getElementById('tdSeg_'+k);
    if(seg) seg.style.width=(all ? (v/all*100) : 0)+'%';
  });
  // 「排队中」卡片：同时给出我的排队数与全局排队数
  const qsub=document.getElementById('tdSub_queue');
  if(qsub){
    const my=myQueuedTasks().length, gw=Number(queueInfo.waiting||0);
    qsub.textContent=(my?('我的排队 '+my+' · '):'')+'全局排队 '+gw;
  }
  const runCard=document.querySelector('.td-card[data-tf="running"]');
  if(runCard) runCard.classList.toggle('live', r>0);
  const liveDot=document.querySelector('.td-gauge-live i');
  if(liveDot) liveDot.style.display=(q+r) ? '' : 'none';
}
function syncTaskTabs(){
  document.querySelectorAll('#taskTabs .tf-tab').forEach(b=>b.classList.toggle('on', (b.dataset.tf||'')===taskFilter));
  const note=document.getElementById('taskScopeNote');
  if(note){
    const c=taskCounts();
    note.textContent=(taskFilter?TASK_FILTER_LABEL[taskFilter]:'全部任务')
      +' · 共 '+c.all+' 个 · 已完成 '+c.done+' · 待处理 '+(c.queue+c.running);
  }
}
// 面板内筛选标签变化时同步（保留旧调用点）
function updateTaskFilterTag(){ syncTaskTabs(); updateTaskCounts(); }
function syncTaskMenu(){
  document.querySelectorAll('#menu button[data-taskfilter]').forEach(b=>{
    b.classList.toggle('active', !!taskFilter && b.dataset.taskfilter===taskFilter);
  });
  const head=document.querySelector('.menu-group[data-group="tasks"] .menu-group-head');
  if(head) head.classList.toggle('on', !taskFilter);
}
function openTasksPanel(filter, fromMenu){
  taskFilter = filter || '';
  currentPage = 1;
  activateTool('tasks');
  syncTaskMenu(); syncTaskTabs(); renderTasks(); updateTaskCounts();
  if(fromMenu) focusWorkspace('panel');
}
function setTaskFilter(f, fromMenu){
  const next = f || '';
  // 菜单子项再次点击 = 取消筛选、回到全部（保留原有交互习惯）
  const eff = (fromMenu && next && next===taskFilter) ? '' : next;
  taskFilter = eff;
  currentPage = 1;
  activateTool('tasks');
  syncTaskMenu(); syncTaskTabs(); renderTasks(); updateTaskCounts();
  if(fromMenu){
    focusWorkspace('panel');
    toast(taskFilter ? ('已筛选：'+TASK_FILTER_LABEL[taskFilter]) : '已显示全部任务','info');
  }
}
// 任务管理分组标题：点标题 = 查看全部任务；点右侧箭头 = 收起 / 展开
function onTaskMenuHead(ev){
  if(ev && ev.target && ev.target.classList.contains('mg-arrow')){ toggleMenuGroup('tasks'); return; }
  openTasksPanel('', true);
}
/* ---------- 左侧菜单：折叠状态记忆 ----------
   默认只展开「当前所在分组」，不再一次性全展开；用户手动展开 / 收起后写入 localStorage，
   刷新或重登录都按上次状态恢复。移动端整块菜单的展开 / 收起同样记忆。
   恢复视图期间（restoringView）不写状态，避免程序化切换覆盖用户偏好。 */
const MENU_STATE_KEY = 'gy_menu_state';
let menuStateLoaded = false;
function readMenuState(){
  try{ return JSON.parse(localStorage.getItem(MENU_STATE_KEY)||'null')||null; }catch(e){ return null; }
}
function writeMenuState(st){ try{ localStorage.setItem(MENU_STATE_KEY, JSON.stringify(st)); }catch(e){} }
function currentMenuGroup(){
  const act=document.querySelector('#menu button.active');
  if(act){ const g=act.closest('.menu-group'); if(g) return g.dataset.group||''; }
  const id=(document.querySelector('.panel.active')||{}).id||'';
  if(id==='panel-tasks'||id==='panel-notify') return 'tasks';
  if(id==='panel-template-center') return 'tplcenter';
  if(id==='panel-material') return 'material';
  if(id==='panel-video') return 'video';
  if(['panel-general','panel-ai','panel-users','panel-recycle','panel-backup'].includes(id)) return 'system';
  if(['panel-guide','panel-update','panel-about'].includes(id)) return 'about';
  return 'image';
}
function applyMenuGroups(map){
  const cur=currentMenuGroup();
  document.querySelectorAll('#menu .menu-group').forEach(g=>{
    const v=map?map[g.dataset.group]:undefined;
    // 无记忆 / 新增分组：只展开当前所在分组
    const open=(v===undefined)?(g.dataset.group===cur):!!v;
    g.classList.toggle('collapsed',!open);
  });
}
function persistMenuGroups(){
  const st=readMenuState()||{}, map={};
  document.querySelectorAll('#menu .menu-group').forEach(g=>{
    map[g.dataset.group]=!g.classList.contains('collapsed');
  });
  st.groups=map;
  writeMenuState(st);
  menuStateLoaded=true;
}
function setAllMenuGroups(open){
  document.querySelectorAll('#menu .menu-group').forEach(g=>g.classList.toggle('collapsed',!open));
  persistMenuGroups();
  toast(open?'已展开全部分组':'已收起全部分组','info');
}
function setMenuGroupsSmart(){
  applyMenuGroups(null);
  persistMenuGroups();
  toast('已只展开当前所在分组','info');
}
function restoreMenuState(){
  const st=readMenuState();
  menuStateLoaded=!!(st && st.groups && typeof st.groups==='object');
  applyMenuGroups(menuStateLoaded?st.groups:null);
  setMobileMenu(!(st && st.mobile==='closed' && MOBILE_LAYOUT()), false);
}
function toggleMenuGroup(g){
  const el = document.querySelector('.menu-group[data-group="'+g+'"]');
  if(!el) return;
  el.classList.toggle('collapsed');
  persistMenuGroups();
}
/* ---------- 移动端：点菜单 → 收起菜单 + 直达操作区 ---------- */
function MOBILE_LAYOUT(){ return window.matchMedia('(max-width:920px)').matches; }
function currentToolLabel(){
  const b=document.querySelector('#menu button.active');
  if(b) return (b.textContent||'').replace(/\s+/g,'').trim();
  // 任务管理等分组型入口没有 data-tool 按钮，改从当前激活面板标题取名
  const p=document.querySelector('.panel.active');
  const h=p && p.querySelector('h2');
  return h ? (h.textContent||'').replace(/\s+/g,'').trim() : '功能导航';
}
function setMobileMenu(open, persist){
  const card=document.getElementById('sideMenu');
  if(!card) return;
  card.classList.toggle('menu-collapsed', !open);
  const t=document.querySelector('#sideMenuTitle .sm-toggle');
  if(t) t.textContent = open ? '收起 ▴' : '展开 ▾';
  const lab=document.getElementById('mobileNavLabel');
  if(lab) lab.textContent = currentToolLabel();
  // 记住移动端整块菜单的展开 / 收起；恢复视图或初始化恢复时不写
  if(persist!==false && !restoringView){
    const st=readMenuState()||{};
    st.mobile=open?'open':'closed';
    writeMenuState(st);
  }
}
function toggleMobileMenu(){
  if(!MOBILE_LAYOUT()) return;           // 桌面端三列并排，标题不参与折叠
  const card=document.getElementById('sideMenu');
  if(card) setMobileMenu(card.classList.contains('menu-collapsed'));
}
function openMobileMenu(){
  setMobileMenu(true);
  const card=document.getElementById('sideMenu');
  requestAnimationFrame(()=>{ if(card && card.scrollIntoView) card.scrollIntoView({behavior:'smooth',block:'start'}); });
}
// target: 'panel' 内容面板 / 'tasks' 任务管理面板 / 具体 DOM（视频步骤）
function focusWorkspace(target, instant){
  if(!MOBILE_LAYOUT()) return;           // 桌面端左右两栏并排，点了就能看到，无需滚动
  setMobileMenu(false);                  // 先把 21 项菜单收起，操作区自然上移
  const el = target==='tasks' ? document.getElementById('panel-tasks')
           : target==='panel' ? document.getElementById('mainPanel')
           : target;
  // 刷新恢复视图用即时定位（避免平滑动画未完成就停在半路）；菜单点击仍用平滑滚动
  requestAnimationFrame(()=>{ if(el && el.scrollIntoView) el.scrollIntoView({behavior:instant?'auto':'smooth',block:'start'}); });
}
function activateTool(tool, fromMenu, skipPersist){
  // 离开模板中心时，把临时挂载的编辑器归还工作区，避免编辑态残留
  if(typeof tcRestoreEditors==='function') tcRestoreEditors();
  document.querySelectorAll('#menu button').forEach(x=>x.classList.remove('active'));
  document.querySelectorAll('.panel').forEach(p=>p.classList.remove('active'));
  const btn = document.querySelector('#menu button[data-tool="'+tool+'"]');
  if(btn) btn.classList.add('active');
  const panel = document.getElementById('panel-'+tool);
  if(panel) panel.classList.add('active');
  applyToolVisibility(tool);
  if(tool==='ai') loadAiStatus();
  if(tool==='aigen'){ fillAgFonts(); if(!document.getElementById('ag_model').options.length || document.getElementById('ag_model').options.length<2) populateAiModelSelectors(); else onAgModelChange(); }
  if(tool==='users') openUsersPanel();
  if(tool==='recycle') loadRecycleList();
  if(tool==='notify') loadNotifyPanel();
  if(tool==='backup') resumeBackupJob();
  if(tool==='update'){ loadUpdateStatus(false); loadUpdateInstallStatus(); }
  // 注意：不在面板切换时重复扫描 hint。通知列表/选题库/脚本列表里的 .hint 是异步渲染的动态状态
  // （数量、webhook 结果等），补调用会把它们误包装成 ? 图标。静态说明只需在启动时包装一次。
  if(fromMenu) focusWorkspace('panel');
  if(!skipPersist) saveLastView({kind:'tool', tool:tool, filter:(tool==='tasks'?(taskFilter||''):'')});
}
function gotoVideoStep(n){
  activateTool('video');
  const btn = document.querySelector('#menu button[data-vstep="'+n+'"]');
  if(btn) btn.classList.add('active');
  if(n<=8 && vOpenStep!==n) toggleVStep(n);
  const el = n<=8 ? document.getElementById('vStep'+n) : document.querySelector('#panel-video .vsubmit');
  if(MOBILE_LAYOUT()) focusWorkspace(el);
  else if(el && el.scrollIntoView) el.scrollIntoView({behavior:'smooth',block:'center'});
  saveLastView({kind:'tool', tool:'video', step:'v', n:parseInt(n,10)});
}
document.querySelectorAll('#menu button[data-tool]').forEach(b=>{
  const t = b.dataset.tool;
  // 「我的空间」必须走 openSpace('') 才会真正加载目录列表；其余工具直接切换面板
  b.onclick = ()=> (t==='space' ? openSpace('', true) : activateTool(t, true));
});
document.querySelectorAll('#menu button[data-taskfilter]').forEach(b=>{
  b.onclick = ()=>setTaskFilter(taskFilter===b.dataset.taskfilter ? '' : b.dataset.taskfilter, true);
});
document.querySelectorAll('#menu button[data-vstep]').forEach(b=>{
  b.onclick = ()=>gotoVideoStep(parseInt(b.dataset.vstep,10));
});
// 从账户设置等浮层跳转到指定工具面板（先关闭浮层再激活菜单）
function switchTool(tool){
  const ov = document.getElementById('authOverlay');
  if(ov) ov.style.display = 'none';
  activateTool(tool, true);
}
applyToolVisibility('convert');
document.getElementById('crop_mode').onchange = e=>{
  document.getElementById('crop_free_row').style.display = e.target.value==='free' ? 'flex':'none';
};

/* ---------- 本地目录选择（图片 / 视频各自独立） ---------- */
/* 注：pickBtn / pickVideoBtn 等按钮已随目录点选 UI 移除，此处保留兼容判空 */
if(!('showDirectoryPicker' in window)){
  ['pickBtn','pickVideoBtn'].forEach(id=>{
    const b = document.getElementById(id);
    if(b){ b.textContent='📁 点选(不支持)'; b.disabled=true; b.style.opacity=.5;
      b.onclick=()=>alert('当前浏览器不支持点选本地目录，请直接在输入框填写本机路径（推荐使用 Chrome / Edge）。'); }
  });
}
async function pickLocalDir(isVideo){
  try{
    const h = await window.showDirectoryPicker();
    if(!h) return;
    if(isVideo){
      const vn = document.getElementById('localVideoDirName');
      if(!vn) return;
      videoLocalDirHandle = h;
      vn.textContent = h.name;
      document.getElementById('localVideoDirWrap').style.display='flex';
      toast('已选择视频本地目录：'+h.name,'ok');
    }else{
      const pn = document.getElementById('localDirName');
      if(!pn) return;
      localDirHandle = h;
      pn.textContent = h.name;
      document.getElementById('localDirWrap').style.display='flex';
      toast('已选择图片本地目录：'+h.name,'ok');
    }
  }catch(e){ /* 用户取消 */ }
}
const _pb = document.getElementById('pickBtn');
if(_pb) _pb.onclick = ()=>pickLocalDir(false);
const _pvb = document.getElementById('pickVideoBtn');
if(_pvb) _pvb.onclick = ()=>pickLocalDir(true);

/* ---------- 文件添加 ---------- */
function addFiles(fileList){
  const all = Array.from(fileList);
  if(!all.length) return;
  const arr = all.filter(f=>/^image\//.test(f.type) || IMG_EXT.test(f.name));
  if(!arr.length){ if(all.length) toast('图片加文字仅支持图片文件（png/jpg/jpeg/bmp/livp/heic）','warn'); return; }
  selectedFiles = selectedFiles.concat(arr);
  renderFileList();
}
let imgFileUrls = [];   // 图片素材缩略图 objectURL 池，重绘时统一回收
function renderFileList(){
  const el = document.getElementById('filelist');
  imgFileUrls.forEach(u=>{ try{ URL.revokeObjectURL(u); }catch(e){} }); imgFileUrls=[];
  if(!selectedFiles.length){
    el.className='filelist';
    el.innerHTML='<div class="empty">尚未选择文件</div>';
  } else {
    el.className='filelist wm-filelist';
    el.innerHTML = selectedFiles.map((f,i)=>{
      const u=URL.createObjectURL(f); imgFileUrls.push(u);
      return `<div class="wm-thumb" title="点击框选水印位置：${escapeHtml(f.name)}" onclick="openWmPicker(${i})"><img src="${u}" alt=""><span>${escapeHtml(f.name)}</span></div>`;
    }).join('');
  }
  const c = document.getElementById('imgCount');
  if(c) c.textContent = (selectedFiles?selectedFiles.length:0) + (spaceSel.image?spaceSel.image.length:0);
  updateBatchTplHint('image');
}

/* ============ 去水印：框选区域交互（相对坐标，可跨尺寸批量） ============ */
let wmRegions = [];       // 共享区域 [{x,y,w,h}]，应用到所有图片
let wmPerFile = {};       // {文件名小写: [{x,y,w,h}]} 逐图专属，优先于共享
let wmDraft = [];         // 当前拖拽草稿框
let wmPickerItems = [];   // [{name, key, url, own}]
let wmPickerIndex = 0;
let wmDragStart = null;

function wmKey(name){ return String(name||'').split(/[\\/]/).pop().toLowerCase(); }
function wmCloneRects(arr){ return (arr||[]).map(r=>({x:r.x,y:r.y,w:r.w,h:r.h})); }

function openWmPicker(index){
  const items=[];
  selectedFiles.forEach(f=>items.push({name:f.name,key:wmKey(f.name),url:URL.createObjectURL(f),own:true}));
  (spaceSel.image||[]).forEach(x=>{
    const nm=x.name || String(x.rel||'').split('/').pop();
    items.push({name:nm,key:wmKey(nm),url:'/api/space/file?path='+encodeURIComponent(x.rel)+'&inline=1',own:false});
  });
  if(!items.length){ toast('请先添加图片素材','warning'); return; }
  wmPickerItems.forEach(it=>{ if(it.own) try{ URL.revokeObjectURL(it.url); }catch(e){} });
  wmPickerItems=items;
  wmPickerIndex=Math.max(0,Math.min(index||0,items.length-1));
  wmDraft=[];
  wmEnsureDragBound();
  renderWmPickerList(); loadWmPickerImage();
  document.getElementById('wmPickerMask').style.display='flex';
}
function closeWmPicker(){
  wmPickerItems.forEach(it=>{ if(it.own) try{ URL.revokeObjectURL(it.url); }catch(e){} });
  wmPickerItems=[]; wmDraft=[]; wmEyeMode=false;
  const _pb=document.getElementById('wmPickColorBtn'); if(_pb) _pb.textContent='💧 吸取背景色';
  const _cw=document.getElementById('wmCanvasWrap'); if(_cw) _cw.style.cursor='';
  document.getElementById('wmPickerMask').style.display='none';
  autoSaveConfig();
}
function renderWmPickerList(){
  const el=document.getElementById('wmPickerList'); if(!el) return;
  el.innerHTML=wmPickerItems.map((it,i)=>{
    const n=(wmPerFile[it.key]||[]).length;
    return `<div class="wm-pick-item ${i===wmPickerIndex?'on':''}" onclick="wmPickImage(${i})"><img src="${it.url}" alt=""><span title="${escapeHtml(it.name)}">${escapeHtml(it.name)}</span>${n?`<b class="wm-done">已框${n}</b>`:''}</div>`;
  }).join('');
}
function wmPickImage(i){ wmDraft=[]; wmPickerIndex=i; renderWmPickerList(); loadWmPickerImage(); }
function loadWmPickerImage(){
  const it=wmPickerItems[wmPickerIndex]; if(!it) return;
  const img=document.getElementById('wmCanvasImg');
  img.onload=()=>{ wmDrawRects(); };
  img.src=it.url;
  wmDrawRects(); wmUpdateHint();
}
function wmDrawRects(){
  const wrap=document.getElementById('wmCanvasWrap'); if(!wrap) return;
  wrap.querySelectorAll('.wm-sel-done').forEach(n=>n.remove());
  const it=wmPickerItems[wmPickerIndex];
  const per=it?(wmPerFile[it.key]||[]):[];
  (wmRegions||[]).concat(per).forEach(r=>{
    const d=document.createElement('div'); d.className='wm-sel-done';
    d.style.left=(r.x*100)+'%'; d.style.top=(r.y*100)+'%';
    d.style.width=(r.w*100)+'%'; d.style.height=(r.h*100)+'%';
    wrap.appendChild(d);
  });
  const sel=document.getElementById('wmSel');
  if(wmDraft.length){
    const r=wmDraft[wmDraft.length-1]; sel.style.display='block';
    sel.style.left=(r.x*100)+'%'; sel.style.top=(r.y*100)+'%';
    sel.style.width=(r.w*100)+'%'; sel.style.height=(r.h*100)+'%';
  } else sel.style.display='none';
}
function wmUpdateHint(){
  const el=document.getElementById('wmCoordHint'); if(!el) return;
  const it=wmPickerItems[wmPickerIndex];
  const per=it?(wmPerFile[it.key]||[]):[];
  const r=wmDraft[wmDraft.length-1];
  el.textContent=(r?('当前草稿 x='+(r.x*100).toFixed(1)+'% y='+(r.y*100).toFixed(1)+'% 宽='+(r.w*100).toFixed(1)+'% 高='+(r.h*100).toFixed(1)+'%　·　'):'')
    +'共享区域 '+(wmRegions||[]).length+' 个 · 本图专属 '+per.length+' 个';
}
function wmApplyShared(){
  if(!wmDraft.length){ toast('请先在图片上拖拽画框','warning'); return; }
  wmRegions=wmRegions.concat(wmCloneRects(wmDraft));
  wmDraft=[]; wmDrawRects(); wmUpdateHint(); wmRefreshRegionList(); autoSaveConfig();
  toast('已应用到全部图片','ok');
}
function wmApplyCurrent(){
  if(!wmDraft.length){ toast('请先在图片上拖拽画框','warning'); return; }
  const it=wmPickerItems[wmPickerIndex]; if(!it) return;
  wmPerFile[it.key]=(wmPerFile[it.key]||[]).concat(wmCloneRects(wmDraft));
  wmDraft=[]; wmDrawRects(); wmUpdateHint(); wmRefreshRegionList(); renderWmPickerList(); autoSaveConfig();
  toast('已设置为此图专属区域','ok');
}
function wmUndoDraft(){ wmDraft=[]; wmDrawRects(); wmUpdateHint(); }
function wmDelRegion(kind,i){
  if(kind==='shared') wmRegions.splice(i,1);
  else { const k=decodeURIComponent(kind); if((wmPerFile[k]||[]).length) wmPerFile[k].splice(i,1); }
  wmRefreshRegionList(); wmDrawRects(); wmUpdateHint(); renderWmPickerList(); autoSaveConfig();
}
function clearWmRegions(){
  if(!confirm('确认清空所有框选区域？')) return;
  wmRegions=[]; wmPerFile={}; wmDraft=[];
  wmRefreshRegionList(); wmDrawRects(); wmUpdateHint(); renderWmPickerList(); autoSaveConfig();
  toast('已清空框选','ok');
}
function wmRefreshRegionList(){
  const el=document.getElementById('wmRegionList'); if(!el) return;
  const tags=[];
  (wmRegions||[]).forEach((r,i)=>tags.push(`<span class="wm-region-tag">全局${i+1} ${(r.x*100).toFixed(0)},${(r.y*100).toFixed(0)} ${(r.w*100).toFixed(0)}×${(r.h*100).toFixed(0)}<a href="javascript:void(0)" onclick="wmDelRegion('shared',${i})">×</a></span>`));
  Object.keys(wmPerFile||{}).forEach(k=>(wmPerFile[k]||[]).forEach((r,i)=>tags.push(`<span class="wm-region-tag">${escapeHtml(k)} ${(r.x*100).toFixed(0)},${(r.y*100).toFixed(0)}<a href="javascript:void(0)" onclick="wmDelRegion('${encodeURIComponent(k)}',${i})">×</a></span>`)));
  el.innerHTML=tags.length?tags.join(''):'尚未框选';
}
function wmOnModeChange(){
  const box=document.getElementById('wmRegionBox');
  if(box) box.style.display=(document.getElementById('wm_mode').value==='region'?'block':'none');
  wmOnAlgoChange();
}
function wmOnAlgoChange(){
  const box=document.getElementById('wmColorBox');
  if(box) box.style.display=(document.getElementById('wm_algorithm').value==='solid'?'block':'none');
}
function wmSyncHexFromText(){
  const t=document.getElementById('wm_fill_color_hex'), c=document.getElementById('wm_fill_color');
  if(!t||!c) return;
  let v=(t.value||'').trim();
  if(/^#[0-9a-fA-F]{6}$/.test(v)) c.value=v;          // 完整色值同步到取色器
  else if(/^#[0-9a-fA-F]{3}$/.test(v)) c.value='#'+v[1]+v[1]+v[2]+v[2]+v[3]+v[3];
}
function wmSyncTextFromPicker(){
  const t=document.getElementById('wm_fill_color_hex'), c=document.getElementById('wm_fill_color');
  if(t&&c) t.value=c.value.toUpperCase();
}
/* 吸色：从框选图片上取水印旁边背景色，填入遮盖色 */
let wmEyeMode=false;
function wmToggleEyedropper(){
  wmEyeMode=!wmEyeMode;
  const b=document.getElementById('wmPickColorBtn');
  if(b) b.textContent=wmEyeMode?'💧 吸色中·点击图片':'💧 吸取背景色';
  const wrap=document.getElementById('wmCanvasWrap');
  if(wrap) wrap.style.cursor=wmEyeMode?'crosshair':'';
  const h=document.getElementById('wmEyeHint');
  if(h) h.textContent=wmEyeMode?'吸色模式已开启：点击图片上水印旁边的干净区域取色（再次点按钮退出）。':'「吸取背景色」开启后，点击图片上水印旁边的干净区域即可自动填入遮盖色（配合「选色融合」算法使用）。';
}
function wmPickColorAt(e){
  const img=document.getElementById('wmCanvasImg'); if(!img||!img.complete||!img.naturalWidth){ toast('图片尚未加载完成','warning'); return; }
  const rect=img.getBoundingClientRect();
  const px=Math.floor((e.clientX-rect.left)/rect.width*img.naturalWidth);
  const py=Math.floor((e.clientY-rect.top)/rect.height*img.naturalHeight);
  try{
    const cv=document.createElement('canvas'); cv.width=img.naturalWidth; cv.height=img.naturalHeight;
    const ctx=cv.getContext('2d'); ctx.drawImage(img,0,0);
    const d=ctx.getImageData(Math.max(0,Math.min(px,cv.width-1)),Math.max(0,Math.min(py,cv.height-1)),1,1).data;
    const hex='#'+[d[0],d[1],d[2]].map(v=>v.toString(16).padStart(2,'0')).join('').toUpperCase();
    document.getElementById('wm_fill_color').value=hex;
    document.getElementById('wm_fill_color_hex').value=hex;
    document.getElementById('wm_algorithm').value='solid';
    wmOnAlgoChange(); autoSaveConfig();
    toast('已取色 '+hex+'，已切换到选色融合','ok');
    wmEyeMode=false;
    const b=document.getElementById('wmPickColorBtn'); if(b) b.textContent='💧 吸取背景色';
    const wrap=document.getElementById('wmCanvasWrap'); if(wrap) wrap.style.cursor='';
  }catch(err){
    toast('此图片无法取色（跨域限制），请用系统取色工具手动输入色值','warning');
  }
}
/* 拖拽画框：弹窗 DOM 在脚本之后，故首次打开时再绑定（只绑一次） */
let wmDragBound=false;
function wmEnsureDragBound(){
  if(wmDragBound) return;
  const wrap=document.getElementById('wmCanvasWrap'); if(!wrap) return;
  wmDragBound=true;
  const pos=e=>{
    const rect=document.getElementById('wmCanvasImg').getBoundingClientRect();
    if(!rect.width||!rect.height) return null;
    return {x:Math.min(Math.max((e.clientX-rect.left)/rect.width,0),1),
            y:Math.min(Math.max((e.clientY-rect.top)/rect.height,0),1)};
  };
  wrap.addEventListener('mousedown',e=>{
    if(e.button!==0) return;
    if(wmEyeMode){ wmPickColorAt(e); e.preventDefault(); return; }   // 吸色模式：取色不画框
    wmDragStart=pos(e); if(wmDragStart) e.preventDefault();
  });
  window.addEventListener('mousemove',e=>{
    if(!wmDragStart) return;
    const p=pos(e); if(!p) return;
    wmDraft=[{x:Math.min(wmDragStart.x,p.x),y:Math.min(wmDragStart.y,p.y),
              w:Math.abs(p.x-wmDragStart.x),h:Math.abs(p.y-wmDragStart.y)}];
    wmDrawRects(); wmUpdateHint();
  });
  window.addEventListener('mouseup',()=>{
    if(!wmDragStart) return;
    wmDragStart=null;
    if(wmDraft.length && (wmDraft[0].w<0.005 || wmDraft[0].h<0.005)) wmDraft=[];
    wmDrawRects(); wmUpdateHint();
  });
}
function clearImageFiles(){
  selectedFiles = []; spaceSel.image = [];
  ['fileInput','dirInput'].forEach(id=>{ const el=document.getElementById(id); if(el) el.value=''; });
  renderFileList(); renderSpaceSel('image');
}
function escapeHtml(s){return s.replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));}

/* ============ 模板共享标识（全应用统一，一眼可辨） ============
   后端 template_public 已提供 shared / is_mine / can_edit / owner / owner_name：
   · 自己共享出去（或管理员可编辑的共享模板）→ 🤝 已共享
   · 别人共享给我、只读                      → 🔒 他人共享
   · 存量系统预置公共模板（owner=system）    → 🌐 公共模板
   下拉 option 只能放纯文本，用等价文字前缀；模板中心卡片用彩色徽标。 */
function tplShareKind(t){
  if(!t || !t.shared) return '';
  if(t.owner==='system' || t.owner_name==='系统预置') return 'public';
  return t.can_edit===false ? 'from' : 'share';
}
function tplSharePrefix(t){
  return {share:'🤝【共享】', from:'🔒【他人共享】', public:'🌐【公共】'}[tplShareKind(t)] || '';
}
function tplShareBadge(t){
  const k=tplShareKind(t);
  if(k==='share')  return '<span class="tc-badge share" title="已共享给其他用户，他人可选用">🤝 已共享</span>';
  if(k==='from')   return '<span class="tc-badge from" title="由其他用户共享给我，只读">🔒 他人共享</span>';
  if(k==='public') return '<span class="tc-badge public" title="系统预置公共模板，所有人可用">🌐 公共模板</span>';
  return '';
}
function tplAttr(s){return String(s==null?'':s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
/* 下拉 option 统一文本：标识前缀 + 模板名 + 规格等后缀 */
function tplOptionLabel(t, suffix){ return tplSharePrefix(t)+escapeHtml(String((t&&t.name)||'未命名'))+(suffix||''); }

/* ---------- 视频加工：转场效果库（中文名 + 分组） ---------- */
const FX_COMMON = [
  ['fade','淡入淡出'], ['dissolve','溶解'], ['fadeblack','黑场'], ['fadewhite','白场'],
  ['slideleft','左滑'], ['slideright','右滑'], ['slideup','上滑'], ['slidedown','下滑'],
  ['wipeleft','左擦除'], ['wiperight','右擦除'], ['wipeup','上擦除'], ['wipedown','下擦除'],
  ['circleopen','圆形展开'], ['circleclose','圆形收拢'], ['rectcrop','矩形裁切'], ['zoomin','放大推近'],
];
const FX_MORE = [
  ['fadegrays','灰度淡入'], ['fadefast','快速淡入'], ['fadeslow','慢速淡入'],
  ['distance','距离'], ['radial','辐射'], ['pixelize','像素化'], ['hblur','模糊过渡'],
  ['wipetl','左上擦除'], ['wipetr','右上擦除'], ['wipebl','左下擦除'], ['wipebr','右下擦除'],
  ['smoothleft','平滑左移'], ['smoothright','平滑右移'], ['smoothup','平滑上移'], ['smoothdown','平滑下移'],
  ['circlecrop','圆形裁切'], ['horzopen','横向展开'], ['horzclose','横向收拢'],
  ['vertopen','纵向展开'], ['vertclose','纵向收拢'],
  ['diagtl','左上对角'], ['diagtr','右上对角'], ['diagbl','左下对角'], ['diagbr','右下对角'],
  ['hlslice','横切片'], ['hrslice','横切片2'], ['vuslice','竖切片'], ['vdslice','竖切片2'],
  ['hlwind','横向风'], ['hrwind','横向风2'], ['vuwind','纵向风'], ['vdwind','纵向风2'],
  ['squeezeh','横向挤压'], ['squeezev','纵向挤压'],
  ['coverleft','左覆盖'], ['coverright','右覆盖'], ['coverup','上覆盖'], ['coverdown','下覆盖'],
  ['revealleft','左揭示'], ['revealright','右揭示'], ['revealup','上揭示'], ['revealdown','下揭示'],
];
const FX_ALL = FX_COMMON.concat(FX_MORE);
let fxSelected = new Set();       // 空集合 = 未选择 → 后端默认 fade

function renderFx(){
  const chip = ([v,label])=>`<span class="fx${fxSelected.has(v)?' on':''}" data-fx="${v}" onclick="fxToggle('${v}')" title="${v}"><span class="tick">${fxSelected.has(v)?'✓':''}</span>${label}</span>`;
  document.getElementById('vFxCommon').innerHTML = FX_COMMON.map(chip).join('');
  document.getElementById('vFxMore').innerHTML = FX_MORE.map(chip).join('');
  updateFxHint();
}
function fxToggle(v){
  if(fxSelected.has(v)) fxSelected.delete(v); else fxSelected.add(v);
  renderFx(); updateVStat();
}
function fxSelectAll(){ fxSelected = new Set(FX_ALL.map(x=>x[0])); renderFx(); updateVStat(); toast('已选择全部 '+FX_ALL.length+' 种转场效果','ok'); }
function fxClear(){ fxSelected.clear(); renderFx(); updateVStat(); }
function fxToggleMore(){
  const w = document.getElementById('vFxMoreWrap');
  const open = w.style.display === 'none';
  w.style.display = open ? 'block' : 'none';
  document.getElementById('vFxToggle').textContent = open ? '收起效果 ▴' : '更多效果 ▾';
}
function updateFxHint(){
  const n = fxSelected.size;
  const el = document.getElementById('vFxHint');
  if(!el) return;
  el.innerHTML = n
    ? `已选 <b style="color:var(--blue)">${n}</b> 种 · 每个转场点随机取用，相邻不重复`
    : '未选择 → 使用默认 <b style="color:var(--blue)">fade</b>（淡入淡出）';
}

/* ---------- 视频加工：素材 / 封面池（共用同一套缩略图网格体验） ---------- */
let videoFiles = [];
let coverFiles = [];
let voiceFiles = [];        // 配音音频（与脚本条目按序号一一对应）
let scriptEntries = [];     // [{audio:File|null, subtitle:'', title:'', source:'manual'|'ai'}]
let bgmFiles = [];          // 背景乐池（每条成品视频分配一首，互不重复）
let videoTemplates = [];    // 视频模板列表
let vtEditingId = null;     // 正在编辑的视频模板 id
let vOpenStep = 0;          // 0 = 全部收起；1..8 = 当前展开的流程步骤
const IMG_EXT = /\.(png|jpe?g|bmp|livp|heic)$/i;
const VID_EXT = /\.(mp4|mov|mkv|avi|wmv|flv)$/i;
const srcUrls = [];      // 素材缩略图 objectURL 池
const coverUrls = [];    // 封面缩略图 objectURL 池

/* ---------- 工作区「从空间添加」：空间来源素材（与浏览器 File 并列提交） ---------- */
// 每项结构：{rel, name}；rel 为「我的空间」下的相对路径（可为目录，后端递归展开）
const spaceSel = { video: [], cover: [], voice: [], bgm: [], image: [], live: [], aigen: [] };

function pickFromSpace(cat, kinds, mode){
  openSpacePicker(kinds, async (rels)=>{
    if(cat==='matcover'){ matAddCoverFromSpace(rels); return; }
    // 字幕 / 标题文本：在线用户从「我的空间」读取文件内容，本地用户才走本地文件选择器
    if(cat==='scripttxt'||cat==='titletxt'){ await importTextFromSpace(cat, rels); return; }
    const kindArr = String(kinds||'').split(',').map(s=>s.trim()).filter(Boolean);
    const ks = encodeURIComponent(kindArr.join(','));
    for(const r of rels){
      const isDir = _spPickKind[r]==='dir';
      if(isDir){
        // 目录：展开为真实文件，避免只存一个「文件夹」引用，
        // 导致工作区里看不到实际图片、计数也错当成 1 个。
        try{
          const resp = await fetch(`/api/space/expand?path=${encodeURIComponent(r)}&kinds=${ks}`);
          const j = await resp.json().catch(()=>({}));
          const items = (j.items||[]);
          if(!items.length){ toast(`目录「${r}」内没有可导入的${cat==='image'?'图片':''}素材，已跳过`, 'warn'); continue; }
          items.forEach(it=>{
            if(!spaceSel[cat].some(x=>x.rel===it.rel)) spaceSel[cat].push({rel:it.rel, name:it.name, dir:false});
          });
        }catch(e){ toast('目录展开失败：'+e.message, 'warn'); }
      }else{
        if(!spaceSel[cat].some(x=>x.rel===r)) spaceSel[cat].push({rel:r, name:String(r).split('/').pop(), dir:false});
      }
    }
    // 提示实际导入了多少个文件
    const n = spaceSel[cat].filter(x=>!x.dir).length;
    if(rels.length) toast(`已从空间加入 ${n} 个文件`, 'ok');
    renderSpaceSel(cat);
    if(cat==='video'){ renderVideoFileList(); updateVStat(); }
    else if(cat==='cover'){ renderCoverGrid(); updateVStat(); }
    else if(cat==='voice'){ applySpaceVoices(); }
    else if(cat==='bgm'){ renderBgmGrid(); updateVStat(); }
    else if(cat==='image'){ renderFileList(); }
    else if(cat==='live'){ renderLiveGrid(); updateLiveStat(); }
    else if(cat==='aigen'){ renderAgRefGrid(); updateAgStat(); }
  }, mode);
}
const SP_SEL_BOX = { video:'vSrcSpace', cover:'vCoverSpace', voice:'vVoiceSpace',
  bgm:'vBgmSpace', image:'imgSpace', live:'lSpace', aigen:'agSpace' };
function renderSpaceSel(cat){
  const el = document.getElementById(SP_SEL_BOX[cat]); if(!el) return;
  const arr = spaceSel[cat] || [];
  if(!arr.length){ el.style.display='none'; el.innerHTML=''; return; }
  el.style.display='';
  // AI 生图的参考图编号要接在本地图之后（后端 refs 顺序：files 先、server_paths 后），
  // 这样角标「图N」与提示词里的 @图N 始终对得上。
  const isAg = (cat === 'aigen');
  const agOffset = isAg ? ((typeof agRefs !== 'undefined' && agRefs) ? agRefs.length : 0) : 0;
  const hasMat = arr.some(x=>String(x.rel||'').startsWith('mat:'));
  el.innerHTML = `<div class="sp-sel-hint">${hasMat?'以下来自「文案包」/「我的空间」：':'以下来自「我的空间」：'}</div>` + arr.map((x,i)=>{
    let thumb;
    const isMat = String(x.rel||'').startsWith('mat:');
    // 文案包物料走素材接口预览，空间素材走空间文件接口，避免 mat: 引用出现破图
    const src = isMat
      ? '/api/material/asset/'+encodeURIComponent(String(x.rel).slice(4))
      : '/api/space/file?path='+encodeURIComponent(x.rel)+'&inline=1';
    if(x.dir){
      thumb = '📁';
    }else{
      const isImg = /\.(png|jpe?g|bmp|livp|heic)$/i.test(x.name);
      const isVid = /\.(mp4|mov|mkv|avi|wmv|flv)$/i.test(x.name);
      const isAud = /\.(mp3|wav|ogg|flac|aac)$/i.test(x.name);
      thumb = isImg
        ? `<img src="${src}" loading="lazy">`
        : (isVid
          ? `<video src="${src}#t=0.1" muted playsinline preload="metadata"></video>`
          : (isAud ? '🎵' : '📄'));
    }
    const badge = isAg
      ? `<span class="badge" style="background:#c0392b;color:#fff;font-weight:700" title="提示词里用 @图${agOffset+i+1} 引用这张">图${agOffset+i+1}</span>`
      : `<span class="badge gold">${isMat?'文案包':'空间'}</span>`;
    return `<div class="cover-item sp-sel-item"><div class="thumb">${thumb}${badge}</div>`
      + `<button class="rm" onclick="removeSpaceSel('${cat}',${i})" title="移除">×</button>`
      + `<div class="fname" title="${spEsc(x.rel)}">${spEsc(x.name)}</div>`
      + (x.dir?'<div class="fmeta">目录（将导入其中全部素材）</div>':'') + `</div>`;
  }).join('');
}
function removeSpaceSel(cat, i){
  spaceSel[cat].splice(i,1);
  renderSpaceSel(cat);
  if(cat==='video'){ renderVideoFileList(); updateVStat(); }
  else if(cat==='cover'){ renderCoverGrid(); updateVStat(); }
  else if(cat==='voice'){ applySpaceVoices(); }
  else if(cat==='bgm'){ renderBgmGrid(); updateVStat(); }
  else if(cat==='image'){ renderFileList(); }
  else if(cat==='live'){ renderLiveGrid(); updateLiveStat(); }
}
/* 按访问来源切换素材添加方式（服务端 /api/space/info 的 local_client 判定）：
   - 服务器本机用户（含管理员本机登录）：按钮保持本地导入，直接读本机磁盘；
   - 在线用户（局域网其它电脑）：「从文件添加」→「从空间文件添加」、
     「从目录添加」→「从空间目录添加」，点击弹出空间选择器（文件/目录模式）。
   spaceState.local === false 时才切换（服务端明确告知非本机），未知时保持本地态。 */
function applySpaceModeUI(){
  const online = !!(spaceState && spaceState.local === false);
  document.querySelectorAll('.local-upload[data-space-cat]').forEach(btn=>{
    // 首次触碰时记下原始文案与点击行为，供切回本机态时恢复
    if(!btn._spTouched){
      btn._spTouched = true;
      btn._origLabel = btn.textContent;
      btn._origClick = btn.onclick;
    }
    if(online){
      btn.textContent = btn.dataset.spaceOnlineLabel
        ? btn.dataset.spaceOnlineLabel
        : String(btn._origLabel)
          .replace('从文件添加','从空间文件添加')
          .replace('从目录添加','从空间目录添加')
          .replace('从目录导入','从空间目录导入');
      btn.onclick = function(){
        pickFromSpace(btn.dataset.spaceCat,
                      (btn.dataset.spaceKinds||'file').split(','),
                      btn.dataset.spaceMode||'file');
      };
    }else{
      btn.textContent = btn._origLabel;
      btn.onclick = btn._origClick;
    }
  });
  document.querySelectorAll('.lan-only-hint').forEach(e=>{ e.style.display = online ? '' : 'none'; });
}

function isVideoFile(f){ return /^video\//.test(f.type) || VID_EXT.test(f.name); }
function releaseUrls(pool){
  pool.forEach(u=>{ try{ URL.revokeObjectURL(u); }catch(e){} });
  pool.length = 0;
}
/** 素材区与封面区共用：缩略图预览 + 单个移除 + 序号 + 文件名，objectURL 统一回收 */
function renderThumbGrid(elId, files, pool, kind, rmFn, emptyHtml){
  const el = document.getElementById(elId);
  if(!el) return;
  releaseUrls(pool);
  if(!files.length){ el.innerHTML = emptyHtml || ''; return; }
  el.innerHTML = files.map((f,i)=>{
    const url = URL.createObjectURL(f); pool.push(url);
    const vid = isVideoFile(f);
    const heic = /\.(heic|heif)$/i.test(f.name);
    const livp = /\.(livp)$/i.test(f.name);
    // 视频用 <video> 显示首帧（#t=0.1 定位），HEIC / LIVP 浏览器无法预览用徽标占位，图片用 <img>
    const media = vid
      ? `<video src="${url}#t=0.1" muted playsinline preload="metadata"></video><span class="badge">▶ 视频</span>`
      : (heic
        ? `<span class="badge">HEIC 图片</span>`
        : livp
        ? `<span class="badge">LIVP 实况</span>`
        : `<img src="${url}" alt="">`);
    return `<div class="cover-item"><div class="thumb">${media}<div class="idx">${kind} ${i+1}</div></div>`
      + `<button class="rm" onclick="${rmFn}(${i})" title="移除">×</button>`
      + `<div class="fname" title="${escapeHtml(f.name)}">${escapeHtml(f.name)}</div></div>`;
  }).join('');
}

function addVideoFiles(fileList){
  const all = Array.from(fileList);
  const arr = all.filter(f=>/^image\/|^video\//.test(f.type) || IMG_EXT.test(f.name) || VID_EXT.test(f.name));
  if(!arr.length){ if(all.length) toast('素材仅支持图片或视频文件','warn'); return; }
  videoFiles = videoFiles.concat(arr);
  renderVideoFileList(); updateVStat();
}
function renderVideoFileList(){
  renderThumbGrid('vSrcGrid', videoFiles, srcUrls, '素材', 'removeVideoFile',
    '<div class="empty" style="grid-column:1/-1">尚未选择素材</div>');
  const hint = document.getElementById('vSrcHint');
  if(!hint) return;
  const nv = videoFiles.filter(isVideoFile).length, ni = videoFiles.length - nv;
  if(!videoFiles.length){
    hint.textContent = '尚未选择素材；混剪保持「图片 + 视频」两类：图片 png/jpg/jpeg/bmp/livp/heic，视频 mp4/mov/mkv/avi/wmv/flv；视频素材会自动去除原声。';
  }else if(videoFiles.length === 1 && nv === 1){
    hint.innerHTML = `<span style="color:#c47f00">当前只有 1 条视频素材，属于单素材合成；如需「各取一段混剪」，再多加至少 1 条视频或图片即可（每组 ≥2 条视频即自动各取一段、每段 ≥5 秒）。</span>`;
  }else{
    hint.textContent = `已添加 ${videoFiles.length} 个素材（图片 ${ni} / 视频 ${nv}）`
      + (nv ? `；视频先去原声再混剪${nv >= 2 ? `，将从 ${nv} 条视频各取一段（每段 ≥5 秒）合成` : ''}。` : '。');
  }
  updateBatchTplHint('video');
}
function removeVideoFile(i){ videoFiles.splice(i,1); renderVideoFileList(); updateVStat(); }
function clearVideoFiles(){ videoFiles = []; spaceSel.video = []; renderVideoFileList(); renderSpaceSel('video'); updateVStat(); }

function addCoverFiles(fileList){
  const all = Array.from(fileList);
  const arr = all.filter(f=>/^image\//.test(f.type) || IMG_EXT.test(f.name));
  if(!arr.length){ if(all.length) toast('封面仅支持图片文件','warn'); return; }
  coverFiles = coverFiles.concat(arr);
  renderCoverGrid(); updateVStat();
}
function removeCoverFile(i){ coverFiles.splice(i,1); renderCoverGrid(); updateVStat(); }
function clearCoverFiles(){ coverFiles = []; spaceSel.cover = []; renderCoverGrid(); renderSpaceSel('cover'); updateVStat(); }
function renderCoverGrid(){
  renderThumbGrid('vCoverGrid', coverFiles, coverUrls, '封面', 'removeCoverFile');
  const hint = document.getElementById('vCoverHint');
  if(hint) hint.textContent = coverFiles.length
    ? '已添加现成封面，将作为片头定格合入视频（自动适配画幅、无黑边），关键帧设置将被忽略。'
    : '封面将作为片头定格合入视频内部，不再单独导出图片。';
}

/* 拖拽：素材区 / 封面区各自独立 */
function bindDrop(zoneId, handler){
  const z = document.getElementById(zoneId);
  if(!z) return;
  z.addEventListener('dragover', e=>{ e.preventDefault(); z.style.borderColor='var(--blue)'; z.style.background='#eef4ff'; });
  z.addEventListener('dragleave', e=>{ z.style.borderColor=''; z.style.background=''; });
  z.addEventListener('drop', e=>{
    e.preventDefault(); z.style.borderColor=''; z.style.background='';
    handler(e.dataTransfer.files);
  });
}

/* 实时统计：素材 / 视频 / 封面 / 转场 / 预计时长 */
function updateVStat(){
  const el = document.getElementById('vStat');
  if(!el) return;
  const num = (id,d)=>{ const v=parseFloat(document.getElementById(id).value); return isNaN(v)?d:v; };
  const vc = Math.max(1, parseInt(document.getElementById('v_count').value,10)||1);
  const nc = coverFiles.length;
  const mixMode = (document.getElementById('v_mix_mode')||{}).value || 'repeat';
  const isRepeat = mixMode === 'repeat';
  // repeat：每条成品视频都用上全部素材各 1 段；unique：素材均分到各条
  const per = isRepeat ? Math.max(1, videoFiles.length)
                       : (vc ? Math.max(1, Math.ceil(videoFiles.length / vc)) : 1);
  const t = num('v_tdur', 0.5);
  const mode = document.getElementById('v_dur_strategy').value;
  const cd = num('v_cover_dur', 1);
  const target = num('v_target',30);
  const hasCover = nc > 0 || document.getElementById('v_cover').value !== 'none';
  // 含视频素材时，后端保证每段不少于 5 秒；repeat 模式段时长由目标总时长反算
  const hasVideo = videoFiles.some(isVideoFile);
  const clipSet = num('v_clip',5);
  const dMin = hasVideo ? Math.max(5, clipSet) : clipSet;
  let clipEff, body;
  if(isRepeat){
    const base = Math.max(dMin, target);
    clipEff = per > 1 ? Math.max(dMin, (base + (per-1)*t)/per) : base;
    // 若设定的总时长小于「每段 ≥5 秒 × 段数」的物理下限，成品会按下限略长
    body = Math.max(target, per * clipEff - (per-1) * t);
  }else{
    clipEff = dMin;
    body = mode === 'fixed' ? per * clipEff - (per-1) * t : target;
  }
  const total = body + (hasCover ? cd : 0);
  let coverTag;
  if(!nc) coverTag = `<span>片头封面：<b>${document.getElementById('v_cover').value==='none'?'不添加':'按关键帧合入'}</b></span>`;
  else if(nc >= vc) coverTag = `<span class="ok">片头封面：<b>${nc}</b> 张 · 每条不同 ✓</span>`;
  else coverTag = `<span class="warn">封面仅 <b>${nc}</b> 张 / <b>${vc}</b> 条视频，将循环复用（建议补足 ${vc} 张）</span>`;
  el.innerHTML =
    `<span>素材：<b>${videoFiles.length}</b> 个</span>`+
    `<span>产出：<b>${vc}</b> 条视频</span>`+
    `<span>每条约：<b>${per}</b> 段${isRepeat?'（全部素材各 1 段）':''}</span>`+
    `<span>每段：<b>${isRepeat ? clipEff.toFixed(1)+' 秒（由总时长反算）'
       : (mode==='fixed' ? (hasVideo && clipEff > clipSet ? clipSet+' 秒 → 实际 '+clipEff+' 秒' : clipEff+' 秒') : '按总时长分配')}</b></span>`+
    `<span>转场：<b>${fxSelected.size || 1}</b> 种${fxSelected.size?'（随机）':'（默认 fade）'}</span>`+
    `<span>预计每条：<b>${total.toFixed(1)}</b> 秒${hasCover?`（含片头 ${cd}s）`:''}</span>`+
    `<span>脚本：<b>${scriptEntries.length}</b> 套${scriptEntries.length?'（配音+字幕）':''}</span>`+
    `<span>背景乐：<b>${bgmFiles.length}</b> 首</span>`+
    coverTag;
  updateVStepSums({per, mode, total, clipEff, isRepeat});
}

/* 折叠步骤标题上的实时摘要：收起状态也能一眼看到每步配置 */
function updateVStepSums(info){
  const set=(n,txt)=>{ const el=document.getElementById('vSum'+n); if(el) el.textContent=txt; };
  const num=(id,d)=>{ const el=document.getElementById(id); const v=parseFloat(el&&el.value); return isNaN(v)?d:v; };
  const vc=Math.max(1, parseInt((document.getElementById('v_count')||{}).value,10)||1);
  const nv = videoFiles.filter(isVideoFile).length;
  set(1, videoFiles.length ? `${videoFiles.length} 个素材（图 ${videoFiles.length-nv} / 视频 ${nv}）` : '未添加');
  set(2, coverFiles.length
      ? `${coverFiles.length} 张封面 · 停留 ${document.getElementById('v_cover_dur').value}s`
      : `按关键帧(${document.getElementById('v_cover').value==='none'?'不添加片头':document.getElementById('v_cover').selectedOptions[0].textContent})`);
  const chk = validateScripts();
  set(3, scriptEntries.length
      ? `${scriptEntries.length} 套脚本 · ${chk.ok?'配音/字幕一一对应 ✓':'有缺项，请检查'}`
      : '未添加（成品无配音/字幕）');
  const tplSel=document.getElementById('v_template');
  set(4, (tplSel && tplSel.value && tplSel.selectedOptions[0]) ? tplSel.selectedOptions[0].textContent : '内置默认模板');
  set(5, bgmFiles.length ? `${bgmFiles.length} 首背景乐 · 音量 ${document.getElementById('v_bgm_vol').value}%` : '未添加');
  set(6, `${document.getElementById('v_aspect').value} · ${document.getElementById('v_res').value.toUpperCase()} · ${info.isRepeat?'总长 '+num('v_target',30)+'s · 重复取不同片段':(info.mode==='fixed'?'每段 '+(info.clipEff||num('v_clip',5))+'s':'总长 '+num('v_target',30)+'s')} · ${vc} 条`);
  set(7, `${fxSelected.size ? fxSelected.size+' 种随机' : '默认 fade'} · ${num('v_tdur',0.5)}s`);
  const mvEl = document.getElementById('v_motion');
  set(8, `模糊 ${num('v_blur',25)} · ${document.getElementById('v_cover').value==='none'?'不添加片头':'关键帧片头'} · 图片运镜 ${mvEl.selectedOptions[0].textContent.replace('（默认）','')}`);
}
function toggleVStep(n){
  vOpenStep = (vOpenStep === n) ? 0 : n;
  for(let i=1;i<=8;i++){
    const el=document.getElementById('vStep'+i);
    if(el) el.classList.toggle('open', i===vOpenStep);
  }
}
function onVideoDurStrategy(){
  const mode = document.getElementById('v_dur_strategy').value;
  // 两个输入框始终可手动编辑，仅用底色与提示区分当前生效的那一个
  const clip = document.getElementById('v_clip'), target = document.getElementById('v_target');
  clip.style.opacity = mode === 'fixed' ? '1' : '.55';
  target.style.opacity = mode === 'proportional' ? '1' : '.55';
  const note = document.getElementById('v_target_note');
  if(note) note.textContent = mode === 'fixed' ? '（指定每段模式，此项不生效）' : '（按比例模式生效）';
  updateVStat();
}
function collectVideoConfig(){
  const num = (id, d)=>{ const v = parseFloat(document.getElementById(id).value); return isNaN(v) ? d : v; };
  return {
    video: {
      aspect: document.getElementById('v_aspect').value,
      resolution: document.getElementById('v_res').value,
      duration_strategy: document.getElementById('v_dur_strategy').value,
      target_duration: num('v_target', 30),
      clip_duration: num('v_clip', 5),
      transition: 'fade',
      transitions: Array.from(fxSelected),
      transition_duration: num('v_tdur', 0.5),
      blur_sigma: num('v_blur', 25),
      cover: document.getElementById('v_cover').value,
      cover_duration: num('v_cover_dur', 1),
      video_count: num('v_count', 1),
      mix_mode: (document.getElementById('v_mix_mode')||{}).value || 'repeat',
      reshuffle: ((document.getElementById('v_reshuffle')||{}).value || '1') === '1',
      short_video_mode: document.getElementById('v_short_mode').value,
      motion: document.getElementById('v_motion').value,
      // 配音 + 字幕（脚本）：与 FormData 里的 voices 按序号一一对应
      // cover_copy：从素材包导入时携带，用于合成完成后附带「脚本文案.txt」
      scripts: scriptEntries.map(x=>({subtitle:String(x.subtitle||'').trim(),
                                      title:String(x.title||'').trim(),
                                      cover_copy:String(x.coverCopy||'').trim(),
                                      source:x.source||'manual'})),
      template_id: document.getElementById('v_template').value,
      voice_volume: num('v_voice_vol', 100)/100,
      bgm_volume: num('v_bgm_vol', 20)/100,
      bgm_fade: num('v_bgm_fade', 0.6),
      originality_enabled: document.getElementById('orig_enabled').checked,
      originality_k: Math.max(2, parseInt(document.getElementById('orig_k').value,10)||2),
    }
  };
}

/* ---------- 合成预设（只存参数，按用户隔离） ---------- */
function presetMsg(txt, isErr){ const e=document.getElementById('v_preset_msg'); if(e){e.textContent=txt||'';e.style.color=isErr?'#c0392b':'';} }
async function loadVideoPresets(){
  if(isGuest()) return;
  try{
    const r=await fetch('/api/presets'); const j=await r.json().catch(()=>({}));
    const sel=document.getElementById('v_preset'); if(!sel) return;
    const cur=sel.value;
    sel.innerHTML='<option value="">— 选择已保存的预设 —</option>';
    (j.data||[]).forEach(p=>{
      const o=document.createElement('option'); o.value=p.id;
      o.textContent=p.name+(p.summary?('（'+p.summary+'）'):''); sel.appendChild(o);
    });
    sel.value=cur;
  }catch(e){}
}
function openSavePreset(){ const i=document.getElementById('v_preset_name'); if(i)i.value=''; const o=document.getElementById('savePresetOverlay'); if(o)o.style.display='flex'; }
function closeSavePreset(){ const o=document.getElementById('savePresetOverlay'); if(o)o.style.display='none'; }
async function doSavePreset(){
  const name=((document.getElementById('v_preset_name')||{}).value||'').trim();
  if(!name){ toast('请填写预设名称','error'); return; }
  try{
    const r=await fetch('/api/presets',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({name:name,config:collectVideoConfig()})});
    const j=await r.json().catch(()=>({}));
    if(!j.ok){ toast('保存失败：'+((j.error&&j.error.message)||j.error||'未知原因'),'error'); return; }
    closeSavePreset(); await loadVideoPresets(); presetMsg('已保存预设「'+name+'」'); toast('预设已保存','ok');
  }catch(e){ toast('保存失败：'+(e.message||e),'error'); }
}
async function applyVideoPreset(){
  const pid=(document.getElementById('v_preset')||{}).value||'';
  if(!pid){ toast('请先选择预设','info'); return; }
  try{
    const r=await fetch('/api/presets/'+encodeURIComponent(pid)); const j=await r.json().catch(()=>({}));
    if(!j.ok){ toast('载入失败：'+((j.error&&j.error.message)||j.error||'未知'),'error'); return; }
    const v=(((j.data||{}).config)||{}).video||{};
    const set=(id,val)=>{const e=document.getElementById(id); if(e && val!==undefined && val!==null) e.value=val;};
    set('v_aspect',v.aspect); set('v_res',v.resolution); set('v_dur_strategy',v.duration_strategy);
    set('v_target',v.target_duration); set('v_clip',v.clip_duration); set('v_tdur',v.transition_duration);
    set('v_blur',v.blur_sigma); set('v_cover',v.cover); set('v_cover_dur',v.cover_duration);
    set('v_count',v.video_count); set('v_mix_mode',v.mix_mode); set('v_short_mode',v.short_video_mode);
    set('v_reshuffle',v.reshuffle?'1':'0'); set('v_motion',v.motion);
    set('v_voice_vol',Math.round((v.voice_volume!==undefined?v.voice_volume:1)*100));
    set('v_bgm_vol',Math.round((v.bgm_volume!==undefined?v.bgm_volume:0.2)*100));
    set('v_bgm_fade',v.bgm_fade);
    if(Array.isArray(v.transitions)){ fxSelected=new Set(v.transitions.map(String)); if(typeof renderFx==='function') renderFx(); }
    // 模板样式仍以模板中心为准：仅当该模板仍存在时才选中，否则提示
    if(v.template_id){ const sel=document.getElementById('v_template');
      const opt=sel && Array.from(sel.options).find(o=>o.value===v.template_id);
      if(opt) sel.value=v.template_id; else presetMsg('原模板已不存在，字幕样式请重新选择',true);
    }
    if(typeof syncVtLabels==='function'){ ['sub','title'].forEach(p=>{ if(typeof syncVtLabels==='function') try{syncVtLabels(p);}catch(e){} }); }
    presetMsg('已载入预设「'+(j.data.name||'')+'」，请核对各步骤参数'); toast('预设已载入','ok');
  }catch(e){ toast('载入失败：'+(e.message||e),'error'); }
}
async function delVideoPreset(){
  const pid=(document.getElementById('v_preset')||{}).value||'';
  if(!pid){ toast('请先选择预设','info'); return; }
  if(!confirm('确定删除这个合成预设？仅删除参数配置，不影响任何素材。')) return;
  try{
    const r=await fetch('/api/presets/'+encodeURIComponent(pid),{method:'DELETE'});
    const j=await r.json().catch(()=>({}));
    if(!j.ok){ toast('删除失败：'+((j.error&&j.error.message)||j.error||'未知'),'error'); return; }
    await loadVideoPresets(); presetMsg('预设已删除'); toast('已删除','ok');
  }catch(e){ toast('删除失败：'+(e.message||e),'error'); }
}

/* ---------- 字幕时间轴微调（只重烧字幕） ---------- */
let sbCtx={tid:'',idx:0,timeline:[],outputUrl:''};
function openSubtitleEditor(tid, idx){
  const t=allTasks.find(x=>x.id===tid)||{};
  const v=(((t.meta||{}).videos)||[])[idx]||{};
  const tl=(v.script||{}).subtitle_timeline||[];
  if(!tl.length){ toast('该成品没有可微调的字幕','info'); return; }
  if(!(v.script||{}).reburn_ready){ toast('该任务缺少无字幕底片，无法只重烧字幕（请重新合成）','info'); return; }
  sbCtx={tid:tid, idx:idx, timeline:tl.map(x=>({start:+x.start||0,end:+x.end||0,text:x.text||''})),
         outputUrl:'/api/output/'+encodeURIComponent((t.outputs||[])[idx]||'')+'?tid='+encodeURIComponent(tid)};
  const title=document.getElementById('subEditorTitle'); if(title) title.textContent='字幕微调 · '+(tid)+' · 第'+(idx+1)+'条';
  const wrap=document.getElementById('sbVideoWrap');
  if(wrap) wrap.innerHTML='<video controls playsinline preload="metadata" style="max-width:100%;max-height:38vh;border-radius:8px" src="'+sbCtx.outputUrl+'"></video>';
  renderSbRows();
  const o=document.getElementById('subtitleEditorOverlay'); if(o)o.style.display='flex';
}
function closeSubtitleEditor(){
  const wrap=document.getElementById('sbVideoWrap'); if(wrap) wrap.querySelectorAll('video').forEach(v=>v.pause());
  const o=document.getElementById('subtitleEditorOverlay'); if(o)o.style.display='none';
}
function renderSbRows(){
  const box=document.getElementById('sbRows'); if(!box) return;
  box.innerHTML=sbCtx.timeline.map((x,i)=>
    '<div style="display:flex;gap:8px;align-items:center;margin-bottom:6px;padding:6px 8px;border:1px solid var(--line);border-radius:8px;flex-wrap:wrap">'+
      '<b style="min-width:26px;color:var(--blue)">'+(i+1)+'</b>'+
      '<span style="flex:1;min-width:120px;font-size:calc(12px*var(--fs))">'+escHtml(x.text)+'</span>'+
      '起点 <input type="number" step="0.1" min="0" value="'+x.start+'" data-i="'+i+'" data-k="start" style="width:76px" onchange="sbEdit(this)">'+
      '终点 <input type="number" step="0.1" min="0" value="'+x.end+'" data-i="'+i+'" data-k="end" style="width:76px" onchange="sbEdit(this)">'+
    '</div>').join('');
}
function sbEdit(el){
  const i=+el.getAttribute('data-i'), k=el.getAttribute('data-k');
  const val=parseFloat(el.value); if(isNaN(val)) return;
  sbCtx.timeline[i][k]=val;
}
function sbShiftAll(delta){
  sbCtx.timeline.forEach(x=>{ x.start=Math.max(0,+(x.start+delta).toFixed(2)); x.end=+(x.end+delta).toFixed(2); });
  renderSbRows();
}
function escHtml(s){ return String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
async function saveSubtitleTimeline(){
  const btn=document.getElementById('sbSaveBtn');
  if(btn && btn.disabled) return;                 // 防重复点击
  const setBusy=(on,txt)=>{ if(!btn)return; btn.disabled=on;
    btn.textContent=txt; btn.style.opacity=on?'.6':''; };
  setBusy(true,'提交中…');
  const tid=sbCtx.tid;
  try{
    const r=await fetch('/api/tasks/'+encodeURIComponent(tid)+'/subtitle/reburn',{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({output_index:sbCtx.idx,timeline:sbCtx.timeline})});
    const j=await r.json().catch(()=>({}));
    if(!j.ok){
      setBusy(false,'保存并重烧字幕');              // 校验失败：恢复按钮，留在编辑器里改
      toast('重烧失败：'+((j.error&&j.error.message)||j.error||'未知'),'error'); return;
    }
    // 已提交后台：登记监视，交给任务卡片显示排队/进度/完成状态
    reburnWatch.add(tid);
    closeSubtitleEditor();                         // 立即关闭，用户可在任务卡片看进度
    toast('已提交字幕重烧，可在任务卡片查看进度', 'ok');
    setBusy(false,'保存并重烧字幕');
    await pollTasks();                             // 立刻拉一次，卡片进入「排队中」
  }catch(e){
    setBusy(false,'保存并重烧字幕');
    toast('重烧失败：'+(e.message||e),'error');
  }
}

/* ---------- 视频任务提交：上传阶段可见化 ----------
   后端要收完整个 multipart 才会注册任务，多个视频素材体积大时，
   「点提交 → 任务出现在列表」之间会有一段空窗。这里先插入本地占位卡片并显示
   上传进度，只有后端真正返回 200 才提示「已提交」，避免出现
   「提示在排队、列表里却没有任何任务」的错觉。 */
const uploadPlaceholders = {};   // pid -> 虚拟任务（仅用于列表展示）
const uploadXhrs = {};           // pid -> XMLHttpRequest

function bytesText(n){
  return n > 1024*1024 ? (n/1024/1024).toFixed(1)+' MB'
                       : Math.max(1, Math.round(n/1024))+' KB';
}
function showUploadPlaceholder(label, n){
  const pid = 'upload-'+Date.now().toString(36);
  uploadPlaceholders[pid] = {id:pid, kind:'video', status:'pending',
    stage:'正在上传素材… 0%', total:n, processed:0, percent:0,
    outputs:[], label:label, _upload:true};
  allTasks.unshift(uploadPlaceholders[pid]);
  renderTasks();
  return pid;
}
function setUploadProgress(pid, pct){
  const p=uploadPlaceholders[pid]; if(!p) return;
  p.stage='正在上传素材… '+pct+'%';
  const tag=document.getElementById('tag-'+pid);
  if(tag) tag.textContent=p.stage;
}
function finishUploadPlaceholder(pid){
  delete uploadPlaceholders[pid]; delete uploadXhrs[pid];
  pollTasks();
}
function dropSelectedUploads(){
  for(const pid of Object.keys(uploadPlaceholders)){
    if(selectedIds.has(pid)){
      selectedIds.delete(pid);
      const x=uploadXhrs[pid]; if(x){ try{ x.abort(); }catch(_){} }
      delete uploadPlaceholders[pid]; delete uploadXhrs[pid];
    }
  }
}
function uploadVideoTask(fd, pid){
  return new Promise((resolve,reject)=>{
    const xhr=new XMLHttpRequest();
    uploadXhrs[pid]=xhr;
    xhr.open('POST','/api/tasks/video');
    if(xhr.upload){
      xhr.upload.onprogress=(e)=>{
        if(e.lengthComputable) setUploadProgress(pid, Math.min(99,Math.round(e.loaded/e.total*100)));
      };
    }
    xhr.onload=()=>{
      let j={}; try{ j=JSON.parse(xhr.responseText||'{}'); }catch(_){}
      if(xhr.status>=200 && xhr.status<300 && !j.error) resolve(j);
      else reject(new Error(j.detail||j.error||('HTTP '+xhr.status+'（服务未接受任务）')));
    };
    xhr.onerror=()=>reject(new Error('网络中断或服务不可达，素材未上传完成'));
    xhr.ontimeout=()=>reject(new Error('上传超时，请检查素材体积或网络后重试'));
    xhr.send(fd);
  });
}

/* 批量套模板：同一配置深拷贝；按选择顺序注册，最多两个上传请求同时进行 */
function updateBatchTplHint(kind){
  const checked=!!document.getElementById(kind==='image'?'imgBatchTpl':'vidBatchTpl')?.checked;
  const n=kind==='image'?(selectedFiles.length+spaceSel.image.length):(videoFiles.length+spaceSel.video.length);
  const hint=document.getElementById(kind==='image'?'imgBatchTplHint':'vidBatchTplHint');
  if(hint) hint.textContent=checked
    ?(n>=2?'共'+n+'个素材，将生成'+n+'个独立任务，共享当前文字/样式配置':'已选'+n+'个素材；批量套模板至少需要 2 个素材')
    :'开启后每个素材生成一个独立任务；图片多行文案按当前配置复用。';
}
function _batchErrorText(j){
  const e=(j&&j.error)||{};
  return String(e.message||j.detail||j.message||('HTTP 请求未返回有效任务'));
}
async function _submitBatchTpl(kind,items,buildFd,onSuccess,btnId,resultId){
  const btn=document.getElementById(btnId);
  if(!btn || btn.disabled) return;
  const n=items.length;
  if(n<2){ toast('批量套模板至少需要 2 个素材','error'); return; }
  const baseConfig=kind==='image'?collectImage():collectVideoConfig();
  if(kind==='video') baseConfig.video.video_count=1;
  const succeeded=[], failed=[];
  let next=0, active=0;
  btn.disabled=true; const old=btn.textContent; btn.textContent='批量提交中…';
  const result=document.getElementById(resultId); if(result) result.textContent='准备提交 '+n+' 个独立任务…';
  async function worker(){
    while(next<n){
      const index=next++, item=items[index];
      active++;
      try{
        const config=JSON.parse(JSON.stringify(baseConfig));
        const fd=buildFd(item,config);
        const r=await fetch(kind==='image'?'/api/tasks/image':'/api/tasks/video',{method:'POST',body:fd});
        const j=await r.json().catch(()=>({}));
        if(!r.ok || !j || j.ok===false || !j.task_id) throw new Error(_batchErrorText(j));
        succeeded.push({item,task_id:String(j.task_id)}); onSuccess(item);
      }catch(e){ failed.push({item,reason:e.message||'提交失败'}); }
      finally{ active--; }
    }
  }
  try{
    await Promise.all([worker(),worker()]); // 固定两名 worker，注册顺序与素材顺序一致
    const summary='成功 '+succeeded.length+'、失败 '+failed.length
      +'；task_id：'+(succeeded.map(x=>x.task_id).join('、')||'无');
    if(result) result.textContent=summary+(failed.length?'；失败素材：'+failed.map(x=>x.item.name+'（'+x.reason+'）').join('；'):'');
    toast(summary,failed.length?'error':'ok');
    await pollTasks();
  }finally{
    btn.disabled=false; btn.textContent=old;
    if(kind==='image') renderFileList(); else { renderVideoFileList(); updateVStat(); }
  }
}
function _imageBatchFd(item,config){
  const fd=new FormData();
  if(item.file) fd.append('files',item.file,item.file.name);
  else fd.append('server_paths',JSON.stringify([item.rel]));
  fd.append('config',JSON.stringify(config));
  return fd;
}
async function startImageBatchTpl(){
  if(spaceSel.image.some(x=>x.dir)){ toast('批量套模板请选择具体图片文件，暂不支持空间目录（目录会展开为多个素材）','error'); return; }
  const items=[...selectedFiles.map(file=>({file,name:file.name})),
    ...spaceSel.image.map(x=>({rel:x.rel,name:x.name||x.rel}))];
  await _submitBatchTpl('image',items,_imageBatchFd,
    item=>{ selectedFiles=selectedFiles.filter(f=>f!==item.file);
      spaceSel.image=spaceSel.image.filter(x=>x.rel!==item.rel); },
    'imgSubmitBtn','imgBatchResult');
}
function _videoBatchFd(item,config){
  const fd=new FormData();
  if(item.file) fd.append('files',item.file,item.file.name);
  else fd.append('server_paths',JSON.stringify([item.rel]));
  coverFiles.forEach(f=>fd.append('covers',f,f.name));
  const relVoices=scriptEntries.map(x=>(x.audio&&x.audio.__rel)?x.audio.__rel:null);
  const usingServerVoices=relVoices.some(v=>!!v) || spaceSel.voice.length>0;
  scriptEntries.forEach(x=>{ if(!usingServerVoices && x.audio && x.audio.name && !x.audio.__rel) fd.append('voices',x.audio,x.audio.name); });
  bgmFiles.forEach(f=>fd.append('bgm',f,f.name));
  if(spaceSel.cover.length) fd.append('server_covers',JSON.stringify(spaceSel.cover.map(x=>x.rel)));
  if(usingServerVoices) fd.append('server_voices',JSON.stringify(relVoices));
  if(spaceSel.bgm.length) fd.append('server_bgm',JSON.stringify(spaceSel.bgm.map(x=>x.rel)));
  fd.append('config',JSON.stringify(config));
  return fd;
}
async function startVideoBatchTpl(){
  if(spaceSel.video.some(x=>x.dir)){ toast('批量套模板请选择具体图片或视频文件，暂不支持空间目录（目录会展开为多个素材）','error'); return; }
  if(spaceSel.voice.length && spaceSel.voice.length!==scriptEntries.length){ toast('空间配音数量与脚本数量不一致，请先补齐','error'); return; }
  const chk=validateScripts();
  if(!chk.ok){ toast(chk.msg,'error'); return; }
  const items=[...videoFiles.map(file=>({file,name:file.name})),
    ...spaceSel.video.map(x=>({rel:x.rel,name:x.name||x.rel}))];
  await _submitBatchTpl('video',items,_videoBatchFd,
    item=>{ videoFiles=videoFiles.filter(f=>f!==item.file);
      spaceSel.video=spaceSel.video.filter(x=>x.rel!==item.rel); },
    'vidSubmitBtn','vidBatchResult');
}

async function startVideoTask(){
  if(document.getElementById('vidBatchTpl')?.checked) return startVideoBatchTpl();
  const totalVid = videoFiles.length + spaceSel.video.length;
  if(!videoFiles.length && !spaceSel.video.length){ alert('请先添加图片或视频素材（本地或将「我的空间」素材通过「从空间添加」取用）'); return; }
  // repeat 模式每条成品视频都用上全部素材、各取不同片段，不受「素材数 ≥ 产出条数」限制；
  // unique 模式（素材均分）才需要保证每条至少分到 1 个素材。
  const vc = Math.max(1, parseInt(document.getElementById('v_count').value,10)||1);
  const mixMode = (document.getElementById('v_mix_mode')||{}).value || 'repeat';
  if(mixMode !== 'repeat' && totalVid < vc){ alert(`素材只有 ${totalVid} 个，少于要产出的 ${vc} 条视频（每条至少需 1 个素材）。请减少视频数量、补充素材，或改用「重复取不同片段」。`); return; }
  const totalCovers = coverFiles.length + spaceSel.cover.length;
  if(totalCovers && totalCovers < vc){
    if(!confirm(`已添加 ${totalCovers} 张封面，少于要产出的 ${vc} 条视频。\n\n继续合成将循环复用封面（相邻视频保证不同），无法做到每条完全不一样。\n建议补足 ${vc} 张后再合成。\n\n仍要继续吗？`)) return;
  }
  // 空间配音：数量须与脚本一致
  if(spaceSel.voice.length && spaceSel.voice.length !== scriptEntries.length){
    if(vOpenStep!==3) toggleVStep(3);
    alert(`空间配音 ${spaceSel.voice.length} 个与脚本 ${scriptEntries.length} 条数量不一致：请让两者数量相等（第 N 个配音 ↔ 第 N 条脚本）。`); return;
  }
  // 配音与字幕必须一一对应；不通过时展开 ③ 方便直接补齐
  const chk = validateScripts();
  if(!chk.ok){
    if(vOpenStep!==3) toggleVStep(3);
    alert(chk.msg+'\n\n可在「③ 配音 + 字幕（脚本）」中补齐缺项，或点「清空脚本」改为无配音无字幕。');
    return;
  }
  if(scriptEntries.length && scriptEntries.length < vc){
    if(!confirm(`已添加 ${scriptEntries.length} 套脚本，少于要产出的 ${vc} 条视频。\n\n继续合成将循环复用脚本（第 N 条视频用第 N 套，超出后从头复用）。\n建议补足 ${vc} 套后再合成。\n\n仍要继续吗？`)) return;
  }
  const fd = new FormData();
  videoFiles.forEach(f=>fd.append('files', f, f.name));
  coverFiles.forEach(f=>fd.append('covers', f, f.name));
  // 服务端引用配音（我的空间 rel / 文案包 mat: 引用）与本地上传配音互斥。
  // 只要任意一条脚本带 __rel，就整体走 server_voices，避免在线用户上传本地文件被后端拦截。
  const relVoices = scriptEntries.map(x=>(x.audio&&x.audio.__rel)?x.audio.__rel:null);
  const usingServerVoices = relVoices.some(v=>!!v) || spaceSel.voice.length>0;
  scriptEntries.forEach(x=>{ if(!usingServerVoices && x.audio && x.audio.name && !x.audio.__rel) fd.append('voices', x.audio, x.audio.name); });
  bgmFiles.forEach(f=>fd.append('bgm', f, f.name));
  // 空间来源素材（可含目录，后端递归展开）；mat: 前缀指向文案包内已存在的服务端物料
  if(spaceSel.video.length) fd.append('server_paths', JSON.stringify(spaceSel.video.map(x=>x.rel)));
  if(spaceSel.cover.length) fd.append('server_covers', JSON.stringify(spaceSel.cover.map(x=>x.rel)));
  if(usingServerVoices) fd.append('server_voices', JSON.stringify(relVoices));
  if(spaceSel.bgm.length) fd.append('server_bgm', JSON.stringify(spaceSel.bgm.map(x=>x.rel)));
  fd.append('config', JSON.stringify(collectVideoConfig()));
  const allFiles=[...videoFiles, ...coverFiles,
                  ...scriptEntries.map(x=>x.audio).filter(Boolean), ...bgmFiles];
  const bytes=allFiles.reduce((s,f)=>s+(f&&f.size||0),0);
  const sizeTxt=bytesText(bytes);
  const pid=showUploadPlaceholder(`视频合成 · ${totalVid} 个素材（本地 ${videoFiles.length} + 空间 ${spaceSel.video.length}）`, totalVid);
  toast(`正在提交 ${totalVid} 个素材（本地 ${videoFiles.length} + 空间 ${spaceSel.video.length}），上传完成后任务才进入处理队列`, 'info');
  try{
    const j = await uploadVideoTask(fd, pid);
    setUploadProgress(pid,100);
    finishUploadPlaceholder(pid);
    toast(`任务已提交（${j.task_id}），开始处理`, 'ok');
    // 清空已选素材 / 封面 / 脚本 / 背景乐（任务已带走字节），并回收缩略图 objectURL
    clearVideoFiles(); clearCoverFiles(); clearScripts(); clearBgmFiles();
    spaceSel.video=[]; spaceSel.cover=[]; spaceSel.voice=[]; spaceSel.bgm=[];
    renderSpaceSel('video'); renderSpaceSel('cover'); renderSpaceSel('voice'); renderSpaceSel('bgm');
    pollTasks();
  }catch(e){
    const p=uploadPlaceholders[pid];
    if(p){ p.status='failed'; p.stage='提交失败'; p.log=e.message; p._upload=false; }
    delete uploadXhrs[pid];
    renderTasks();
    toast('提交失败：'+e.message, 'error');
  }
}
/* ---------- 视频加工：配音 + 字幕（脚本，一一对应） ---------- */
const AUDIO_EXT = /\.(mp3|wav|ogg|flac|aac)$/i;
const TXT_EXT = /\.(txt|srt|md|ssr|ass|webvtt|vtt|doc|docx)$/i;
function isAudioFile(f){ return /^audio\//.test(f.type) || AUDIO_EXT.test(f.name); }
function linesOf(id){
  const el=document.getElementById(id);
  return ((el && el.value)||'').split('\n').map(s=>s.trim()).filter(Boolean);
}
function ensureScriptEntries(){
  const subs=linesOf('v_script_text'), titles=linesOf('v_title_text');
  // 空间配音优先：若已选空间配音，则按索引绑定，不再用本地 voiceFiles 覆盖
  const n=Math.max(voiceFiles.length, subs.length, titles.length, scriptEntries.length,
                   spaceSel.voice ? spaceSel.voice.length : 0);
  while(scriptEntries.length<n) scriptEntries.push({audio:null, subtitle:'', title:'', source:'manual'});
  if(spaceSel.voice && spaceSel.voice.length){
    const m=Math.min(spaceSel.voice.length, scriptEntries.length);
    for(let i=0;i<scriptEntries.length;i++){
      scriptEntries[i].audio = (i<m) ? {__rel: spaceSel.voice[i].rel} : null;
    }
  }else if(voiceFiles.length){
    scriptEntries.forEach((e,i)=>{ e.audio = voiceFiles[i] || null; });
  }
  // 没有本地配音时（配音来自「我的空间」或文案包，audio 为 {__rel} 服务端引用），
  // 保留现有引用，不要被空的 voiceFiles 覆盖成 null。
  return {subs, titles};
}
function applySpaceVoices(){
  // 空间配音与脚本按索引一一对应；选中后立即清空本地配音，避免两套来源混淆。
  // 先按配音数量补齐脚本条目，支持「先加配音、后填字幕」的顺序（否则条目数为 0 会被判不一致）。
  voiceFiles = [];
  const need=Math.max(spaceSel.voice.length, scriptEntries.length);
  while(scriptEntries.length<need) scriptEntries.push({audio:null, subtitle:'', title:'', source:'manual'});
  scriptEntries.forEach(e=>{ e.audio = null; });
  const n=Math.min(spaceSel.voice.length, scriptEntries.length);
  for(let i=0;i<n;i++) scriptEntries[i].audio = {__rel: spaceSel.voice[i].rel};
  renderSpaceSel('voice');
  if(typeof renderScriptGrid==='function') renderScriptGrid();
  updateVStat();
  const hint=document.getElementById('vVoiceSpaceHint');
  if(hint){
    if(spaceSel.voice.length && spaceSel.voice.length !== scriptEntries.length){
      hint.style.display=''; hint.textContent =
        `空间配音 ${spaceSel.voice.length} 个，与脚本 ${scriptEntries.length} 条数量不一致：请让两者数量相等（第 N 个配音 ↔ 第 N 条脚本）。`;
    } else hint.style.display='none';
  }
}
function addVoiceFiles(fileList){
  const all=Array.from(fileList||[]);
  const arr=all.filter(isAudioFile);
  if(!arr.length){ if(all.length) toast('配音仅支持音频文件','warn'); return; }
  // 一旦添加本地配音，则放弃空间配音来源（二者互斥，避免索引错乱）
  if(spaceSel.voice && spaceSel.voice.length){ spaceSel.voice=[]; renderSpaceSel('voice'); }
  voiceFiles=voiceFiles.concat(arr);
  const {subs,titles}=ensureScriptEntries();
  scriptEntries.forEach((e,i)=>{
    if(!e.subtitle && subs[i]) e.subtitle=subs[i];
    if(!e.title && titles[i]) e.title=titles[i];
  });
  renderScriptGrid(); updateVStat();
}
function applyScriptText(){
  const {subs}=ensureScriptEntries();
  scriptEntries.forEach((e,i)=>{ e.subtitle = subs[i] || ''; });
  renderScriptGrid(); updateVStat();
  toast('已应用 '+subs.length+' 行字幕文本到脚本','ok');
}
function applyTitleText(){
  const {titles}=ensureScriptEntries();
  scriptEntries.forEach((e,i)=>{ e.title = titles[i] || ''; });
  renderScriptGrid(); updateVStat();
  toast('已应用 '+titles.length+' 行顶部标题到脚本','ok');
}
function setScriptField(i,k,v){
  if(!scriptEntries[i]) return;
  scriptEntries[i][k]=v;
  updateScriptHint(); updateVStat();
}
function removeScript(i){
  scriptEntries.splice(i,1);
  if(spaceSel.voice.length){
    // 空间/服务端引用配音：同步移除对应项并按新索引重新绑定，避免 __rel 被清空
    if(spaceSel.voice.length>i) spaceSel.voice.splice(i,1);
    scriptEntries.forEach((e,j)=>{ e.audio = spaceSel.voice[j] ? {__rel:spaceSel.voice[j].rel} : (e.audio&&e.audio.__rel ? e.audio : null); });
    renderSpaceSel('voice');
  }else if(voiceFiles.length){
    if(voiceFiles.length>i) voiceFiles.splice(i,1);
    scriptEntries.forEach((e,j)=>{ e.audio=voiceFiles[j]||null; });
  }
  // 配音来自文案包（服务端 mat: 引用）时：只删该条，保留其余条目的引用
  renderScriptGrid(); updateVStat();
}
function clearScripts(){
  voiceFiles=[]; spaceSel.voice=[]; scriptEntries=[];
  const a=document.getElementById('v_script_text'), b=document.getElementById('v_title_text');
  if(a) a.value=''; if(b) b.value='';
  ['vVoiceFileInput','vVoiceDirInput','vScriptTxtInput','vTitleTxtInput'].forEach(id=>{ const el=document.getElementById(id); if(el) el.value=''; });
  renderScriptGrid(); renderSpaceSel('voice'); updateVStat();
}
/* 一条脚本的配音可能是：本地 File、{__rel} 空间引用、{__rel:'mat:...'} 文案包引用。
   只按 voiceFiles.length 判断会把后两种误判成「没配音」，导致在线用户反复被要求重传。*/
function hasVoiceRef(e){
  const a=e && e.audio;
  if(!a) return false;
  if(typeof a.__rel==='string' && a.__rel) return true;   // 空间 / 文案包服务端引用
  return !!(a.name && (a.size!==undefined || a instanceof File));
}
function validateScripts(){
  if(!scriptEntries.length && !voiceFiles.length) return {ok:true, msg:'', count:0};
  const n=scriptEntries.length;
  const voiceCount=scriptEntries.filter(hasVoiceRef).length;
  // 全部无配音但有字幕 = 纯字幕模式（后端 check_script_pairs 同样允许），不再误判为「请重传配音」
  if(voiceCount===0){
    const noText=scriptEntries.filter(e=>!String(e.subtitle||'').trim()).length;
    if(noText) return {ok:false, count:n,
      msg:'纯字幕模式（无配音）：'+n+' 条脚本中有 '+noText+' 条缺少字幕文本，请补齐后再提交。'};
    return {ok:true, count:n, msg:n+' 条脚本（纯字幕，无配音）'};
  }
  const bad=scriptEntries.filter(e=>!hasVoiceRef(e) || !String(e.subtitle||'').trim()).length;
  if(bad) return {ok:false, count:n,
    msg:'配音与字幕需一一对应：共 '+voiceCount+' 个配音、'+n+' 条脚本，其中 '+bad+' 条缺少配音或字幕文本。请在脚本表格补齐后再提交。'};
  return {ok:true, count:n, msg:n+' 套脚本，配音与字幕一一对应 ✓'};
}
function renderScriptGrid(){
  const el=document.getElementById('vScriptGrid'); if(!el) return;
  if(!scriptEntries.length){
    el.innerHTML='<div class="empty" style="padding:12px 0">尚未添加脚本；可批量添加配音音频 + 粘贴字幕文本</div>';
    updateScriptHint(); return;
  }
  el.innerHTML='<div class="script-head"><span>#</span><span>配音音频</span><span>字幕文本（可编辑）</span><span>顶部标题（可选）</span><span></span></div>'+
    scriptEntries.map((e,i)=>{
    const missA=!e.audio, missS=!String(e.subtitle||'').trim();
    let an, atitle;
    if(missA){ an='✗ 缺配音'; atitle='缺少配音音频'; }
    else if(e.audio.__rel){ an='📁 '+String(e.audio.__rel).split('/').pop(); atitle='来自我的空间：'+e.audio.__rel; }
    else { an=escapeHtml(e.audio.name); atitle=escapeHtml(e.audio.name); }
    return '<div class="script-row">'
      +'<span class="no">'+(i+1)+'</span>'
      +'<span class="audio-name '+(missA?'miss':'')+'" title="'+atitle+'">'+an+'</span>'
        +'<input type="text" class="'+(missS?'miss-input':'')+'" value="'+escapeHtml(e.subtitle||'')+'" placeholder="字幕文本，必填" oninput="setScriptField('+i+',\'subtitle\',this.value)">'
        +'<input type="text" value="'+escapeHtml(e.title||'')+'" placeholder="顶部标题，可选" oninput="setScriptField('+i+',\'title\',this.value)">'
        +'<button class="rm" onclick="removeScript('+i+')" title="移除该条">×</button>'
      +'</div>';
    }).join('');
  updateScriptHint();
}
function updateScriptHint(){
  const el=document.getElementById('vScriptHint'); if(!el) return;
  const chk=validateScripts();
  if(!scriptEntries.length){
    el.textContent='配音与字幕一一对应：第 N 个配音音频 ↔ 第 N 条字幕文本；未添加脚本时成品保持无配音、无字幕。';
    return;
  }
  el.innerHTML=chk.ok
    ? '<span class="script-ok">✓ '+escapeHtml(chk.msg)+'</span> · 一条成品视频使用一套脚本，脚本不足时将循环复用并提示。'
    : '<span class="script-bad">✗ '+escapeHtml(chk.msg)+'</span>';
}
/* .txt / .srt 文本统一解析：跳过空行、srt 序号与时间轴 */
function parseScriptLines(t){
  const lines=[];
  String(t||'').split(/\r?\n/).forEach(l=>{
    const s=l.trim();
    if(!s || /^\d+$/.test(s)) return;                              // srt 序号
    if(/^\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->/.test(s)) return;   // srt 时间轴
    lines.push(s);
  });
  return lines;
}
/* 在线用户：字幕 / 标题从「我的空间」读取文本内容（可勾选单个文本或整个目录） */
async function importTextFromSpace(cat, rels){
  const lines=[]; let files=0;
  for(const r of rels){
    let items=[{rel:r, name:String(r).split('/').pop()}];
    if(_spPickKind[r]==='dir'){
      try{
        const resp=await fetch(`/api/space/expand?path=${encodeURIComponent(r)}&kinds=text`);
        const j=await resp.json().catch(()=>({}));
        items=j.items||[];
      }catch(e){ continue; }
    }
    for(const it of items){
      if(!TXT_EXT.test(it.name||it.rel)) continue;
      try{
        const resp=await fetch(`/api/space/file?path=${encodeURIComponent(it.rel)}&inline=1`);
        if(!resp.ok) continue;
        files++;
        lines.push(...parseScriptLines(await resp.text()));
      }catch(e){ /* 单个文本读取失败：跳过 */ }
    }
  }
  if(!lines.length){ toast('空间里没有可导入的 .txt / .srt 文本','warn'); return; }
  const isTitle = cat==='titletxt';
  const box=document.getElementById(isTitle?'v_title_text':'v_script_text');
  if(box) box.value=lines.join('\n');
  if(isTitle) applyTitleText(); else applyScriptText();
  toast(`已从空间 ${files} 个文本导入 ${lines.length} 条${isTitle?'顶部标题':'字幕'}`,'ok');
}
async function importScriptText(fileList){
  const files=Array.from(fileList||[]).filter(f=>TXT_EXT.test(f.name));
  if(!files.length){ toast('字幕脚本仅支持文本格式（txt/srt/md/ssr/ass/webvtt/vtt/doc/docx）','warn'); return; }
  const lines=[];
  for(const f of files) lines.push(...parseScriptLines(await f.text()));
  document.getElementById('v_script_text').value=lines.join('\n');
  applyScriptText();
  toast('已从 '+files.length+' 个文本导入 '+lines.length+' 条字幕','ok');
}
async function importTitleText(fileList){
  const files=Array.from(fileList||[]).filter(f=>TXT_EXT.test(f.name));
  if(!files.length){ toast('顶部标题仅支持文本格式（txt/srt/md/ssr/ass/webvtt/vtt/doc/docx）','warn'); return; }
  const lines=[];
  for(const f of files) lines.push(...parseScriptLines(await f.text()));
  document.getElementById('v_title_text').value=lines.join('\n');
  applyTitleText();
  toast('已从 '+files.length+' 个文本导入 '+lines.length+' 条顶部标题','ok');
}
/* ---------- 视频加工：背景乐池 ---------- */
function addBgmFiles(fileList){
  const all=Array.from(fileList||[]);
  const arr=all.filter(isAudioFile);
  if(!arr.length){ if(all.length) toast('背景乐仅支持音频文件','warn'); return; }
  bgmFiles=bgmFiles.concat(arr);
  renderBgmList(); updateVStat();
}
function removeBgm(i){ bgmFiles.splice(i,1); renderBgmList(); updateVStat(); }
function clearBgmFiles(){
  bgmFiles=[]; spaceSel.bgm=[];
  ['vBgmFileInput','vBgmDirInput'].forEach(id=>{ const el=document.getElementById(id); if(el) el.value=''; });
  renderBgmList(); renderSpaceSel('bgm'); updateVStat();
}
function renderBgmList(){
  const el=document.getElementById('vBgmList'); if(!el) return;
  el.innerHTML=bgmFiles.length
    ? bgmFiles.map((f,i)=>'<div class="bgm-item"><span class="no">'+(i+1)+'</span><span class="nm" title="'+escapeHtml(f.name)+'">🎵 '+escapeHtml(f.name)+'</span><button class="rm" onclick="removeBgm('+i+')" title="移除">×</button></div>').join('')
    : '';
  const hint=document.getElementById('vBgmHint'); if(!hint) return;
  const vc=Math.max(1,parseInt((document.getElementById('v_count')||{}).value,10)||1);
  if(!bgmFiles.length) hint.textContent='背景乐会循环铺满全片，每条成品视频分配一首且互不重复。';
  else if(bgmFiles.length>=vc) hint.innerHTML='<span class="script-ok">✓ '+bgmFiles.length+' 首背景乐 / '+vc+' 条视频，每条不同</span>';
  else hint.innerHTML='<span class="script-bad">仅 '+bgmFiles.length+' 首 / '+vc+' 条视频，将循环复用</span>';
}

/* ---------- 视频加工：视频模板（字幕 / 顶部标题样式，参考图片加文字模板） ---------- */
function vtStyleFields(p,label){
  const id=k=>'vt_'+p+'_'+k;
  return '<fieldset class="vt-group"><legend>'+label+'</legend>'
    +'<div class="row"><div><label>字体</label><select id="'+id('font')+'" class="vt-font"></select></div>'
    +'<div><label>文字颜色</label><input type="color" id="'+id('color')+'" class="color-input"></div></div>'
    +'<div class="row"><div><label>字体样式</label>'+fsButtons('vt_'+p)+'</div>'
    +'<div><label>对齐方式</label><select id="'+id('anchor')+'"><option value="center">居中</option><option value="left">左对齐</option><option value="right">右对齐</option></select></div></div>'
    +'<label>字号（占画面高度 <span class="val" id="'+id('size_val')+'">4%</span>）</label>'
    +'<input type="range" id="'+id('size')+'" min="2" max="15" step="0.5" value="4" class="rng">'
    +'<div class="row"><div><label>水平位置 <span class="val" id="'+id('x_val')+'">50%</span></label><input type="range" id="'+id('x')+'" min="0" max="100" value="50" class="rng"></div>'
    +'<div><label>垂直位置 <span class="val" id="'+id('y_val')+'">86%</span></label><input type="range" id="'+id('y')+'" min="0" max="100" value="86" class="rng"></div></div>'
    +'<div class="row"><div><label>描边 px（0=无）</label><input type="number" id="'+id('stroke')+'" value="2" min="0" max="20"></div>'
    +'<div><label>描边颜色</label><input type="color" id="'+id('stroke_color')+'" class="color-input"></div></div>'
    +'<div class="row"><div><label>阴影 px（0=无）</label><input type="number" id="'+id('shadow')+'" value="0" min="0" max="20"></div>'
    +'<div><label>阴影颜色</label><input type="color" id="'+id('shadow_color')+'" class="color-input"></div></div>'
    +'<label>字体透明度 <span class="val" id="'+id('opacity_val')+'">100%</span></label>'
    +'<input type="range" id="'+id('opacity')+'" min="10" max="100" value="100" class="rng">'
    +'</fieldset>';
}
function vtDefaults(p){
  const defFont=defaultFontName()||'系统默认';
  return p==='sub'
    ? {font:defFont,color:'#FFFFFF',bold:false,italic:false,underline:false,weight:'400',anchor:'center',size:4,x:50,y:86,stroke:2,stroke_color:'#000000',shadow:0,shadow_color:'#000000',opacity:100}
    : {font:defFont,color:'#FFD700',bold:false,italic:false,underline:false,weight:'400',anchor:'center',size:6,x:50,y:7,stroke:2,stroke_color:'#3A2410',shadow:0,shadow_color:'#000000',opacity:100};
}
function fillVtFonts(){
  const opts=FONTS.length?FONTS:[{name:defaultFontName()||'系统默认',label:(defaultFontName()||'系统默认')+'（默认字体）',is_default:true}];
  document.querySelectorAll('.vt-font').forEach(sel=>{
    const cur=sel.value;
    sel.innerHTML=opts.map(f=>'<option value="'+escapeHtml(f.name)+'" '+(f.is_default?'selected':'')+'>'+escapeHtml(f.label||f.name)+'</option>').join('');
    if(cur && opts.some(f=>f.name===cur)) sel.value=cur;
  });
}
function buildVtStyleFields(){
  const el=document.getElementById('vtStyleFields'); if(!el) return;
  el.innerHTML=vtStyleFields('sub','① 字幕样式（按配音时长逐句显示）')+vtStyleFields('title','② 顶部标题样式（贯穿全片）');
  fillVtFonts();
  loadFonts().then(fillVtFonts);   // 异步补拉最新字体列表
  if(!el._bound){
    el._bound=true;
    ['input','change'].forEach(ev=>el.addEventListener(ev,e=>{
      const m=(e.target.id||'').match(/^vt_(sub|title)_/);
      if(m){ syncVtLabels(m[1]); scheduleVtPreview(); }
    }));
    // 字体样式 B/I/U 按钮只切换 class、不触发 input/change，需单独监听 click 才能刷新预览
    el.addEventListener('click',e=>{
      if(/^vt_(sub|title)_(bold|italic|underline)$/.test(e.target.id||'')) scheduleVtPreview();
    });
  }
}
function vtG(p,k){ const el=document.getElementById('vt_'+p+'_'+k); return el?el.value:''; }
function vtS(p,k,v){ const el=document.getElementById('vt_'+p+'_'+k); if(el) el.value=v; }
function syncVtLabels(p){
  const set=(k,txt)=>{ const el=document.getElementById('vt_'+p+'_'+k+'_val'); if(el) el.textContent=txt; };
  set('size',vtG(p,'size')+'%'); set('x',vtG(p,'x')+'%');
  set('y',vtG(p,'y')+'%'); set('opacity',vtG(p,'opacity')+'%');
}
function fillVtStyle(p,s){
  const d=vtDefaults(p); s=s||{};
  const m={font:s.font||d.font,color:normHex(s.color||d.color),
    anchor:s.anchor||d.anchor,
    size:Math.round(((s.size_ratio)||(d.size/100))*200)/2,
    x:Math.round(((s.pos&&s.pos.x!=null)?s.pos.x:d.x/100)*100),
    y:Math.round(((s.pos&&s.pos.y!=null)?s.pos.y:d.y/100)*100),
    // 注意：描边/阴影的 0 表示「无」，是合法值，不能用 || 回退（0 会被当假值覆盖成默认值）
    stroke:(s.stroke&&s.stroke.width!=null)?s.stroke.width:d.stroke,
    stroke_color:normHex((s.stroke&&s.stroke.color)||d.stroke_color),
    shadow:(s.shadow&&s.shadow.width!=null)?s.shadow.width:d.shadow,
    shadow_color:normHex((s.shadow&&s.shadow.color)||d.shadow_color),
    opacity:Math.round((s.opacity||1)*100)};
  Object.keys(m).forEach(k=>vtS(p,k,m[k]));
  const fs=fsFromStyle(Object.assign({},d,s)); setFsBtns('vt_'+p, fs.bold, fs.italic, fs.underline);
  syncVtLabels(p);
}
function collectVtStyle(p){
  const strokeW=parseInt(vtG(p,'stroke'),10)||0, shadowW=parseInt(vtG(p,'shadow'),10)||0;
  const bold=fsOn('vt_'+p,'bold'), italic=fsOn('vt_'+p,'italic'), underline=fsOn('vt_'+p,'underline');
  return {
    font:vtG(p,'font'), color:vtG(p,'color'), bold:bold, italic:italic, underline:underline,
    weight:bold?700:400,
    stroke:strokeW<=0?{width:0}:{width:strokeW,color:vtG(p,'stroke_color')},
    shadow:shadowW<=0?{width:0}:{width:shadowW,color:vtG(p,'shadow_color'),blur:Math.max(1,Math.round(shadowW*1.5))},
    opacity:(parseInt(vtG(p,'opacity'),10)||100)/100,
    pos:{x:(parseInt(vtG(p,'x'),10)||0)/100, y:(parseInt(vtG(p,'y'),10)||0)/100},
    anchor:vtG(p,'anchor'), size_ratio:(parseFloat(vtG(p,'size'))||6)/100,
  };
}
function collectVtTemplate(){
  return {
    name:(document.getElementById('vtpl_name').value||'').trim()||'未命名视频模板',
    spec:document.getElementById('vtpl_spec').value,
    subtitle_enabled:document.getElementById('vt_sub_on').checked,
    title_enabled:document.getElementById('vt_title_on').checked,
    subtitle:collectVtStyle('sub'), title:collectVtStyle('title'),
  };
}
async function loadVideoTemplates(){
  try{
    videoTemplates=await (await fetch('/api/video-templates')).json();
    const sel=document.getElementById('v_template'), cur=sel.value;
    sel.innerHTML='<option value="">— 内置默认模板 —</option>'+
      videoTemplates.map(t=>'<option value="'+tplAttr(t.id)+'">'+tplOptionLabel(t,'（'+escapeHtml(t.spec||'')+'）')+'</option>').join('');
    if(cur) sel.value=cur;
    updateVStat();
    fillMatSelectors();   // 文案生产⑤的视频模板下拉同步最新列表
  }catch(e){}
}
function openVtCreator(tpl){
  vtEditingId=tpl?tpl.id:null;
  document.getElementById('v_creatorTitle').textContent=tpl?'编辑视频模板':'新建视频模板';
  document.getElementById('v_creator').style.display='block';
  buildVtStyleFields();
  document.getElementById('vtpl_name').value=tpl?(tpl.name||''):'';
  document.getElementById('vtpl_spec').value=(tpl&&tpl.spec)||document.getElementById('v_aspect').value||'9:16';
  document.getElementById('vt_sub_on').checked=tpl?(tpl.subtitle_enabled!==false):true;
  document.getElementById('vt_title_on').checked=tpl?(tpl.title_enabled!==false):true;
  fillVtStyle('sub',tpl?tpl.subtitle:null);
  fillVtStyle('title',tpl?tpl.title:null);
  const vsh=document.getElementById('vtpl_shared'); if(vsh) vsh.checked = tpl ? !!tpl.shared : false;
  updatePvSpec('vtpl');
  updateVtPreview();
}
let vtPreviewTimer=null;
function scheduleVtPreview(){ clearTimeout(vtPreviewTimer); vtPreviewTimer=setTimeout(updateVtPreview,250); }
async function updateVtPreview(){
  if(!document.getElementById('vt_sub_size')) return;   // 创建器尚未构建
  const fd=new FormData();
  fd.append('style',JSON.stringify(collectVtTemplate()));
  fd.append('spec',document.getElementById('vtpl_spec').value);
  fd.append('subtitle_text',document.getElementById('vtpl_sub_demo').value||'这里显示字幕内容');
  fd.append('title_text',document.getElementById('vtpl_title_demo').value||'视频顶部标题');
  const bgEl=document.getElementById('vtpl_bg'), bg=bgEl&&bgEl.files[0];
  if(bg) fd.append('bg',bg);
  try{
    const r=await fetch('/api/video-templates/preview',{method:'POST',body:fd});
    if(r.ok){
      const b=await r.blob(), img=document.getElementById('vtpl_preview'), u=URL.createObjectURL(b);
      if(img.src) URL.revokeObjectURL(img.src);
      img.src=u;
      const eh=document.getElementById('vtpl_pv_empty'); if(eh) eh.style.display='none';
    }
  }catch(e){}
}
async function saveVideoTemplate(){
  const payload=collectVtTemplate();
  const vsh=document.getElementById('vtpl_shared'); payload.shared=!!(vsh&&vsh.checked);
  if(vtEditingId) payload.id=vtEditingId;
  try{
    const r=await fetch('/api/video-templates',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
    const j=await r.json();
    if(!r.ok || j.ok===false){ toast((j.error&&j.error.message)||'无权保存该模板','error'); return; }
    document.getElementById('v_creator').style.display='none';
    await refreshAllTemplateViews();
    if(j.template) document.getElementById('v_template').value=j.template.id;
    updateVStat();
    tcRestoreEditors();
    toast('视频模板已保存：'+payload.name,'ok');
  }catch(e){ toast('保存失败：'+e.message,'error'); }
}
async function editVideoTemplate(id){
  try{
    const r=await fetch('/api/video-templates/'+encodeURIComponent(id));
    const t=await r.json();
    if(!r.ok || t.error){ tcRestoreEditors(); toast((t.error&&t.error.message)||'无法编辑该模板','error'); return; }
    openVtCreator(t);
  }catch(e){ toast('读取模板失败：'+e.message,'error'); }
}
async function delVideoTemplate(id){
  if(!confirm('确定删除该视频模板？此操作不可恢复。')) return;
  const r=await fetch('/api/video-templates/'+encodeURIComponent(id),{method:'DELETE'});
  const j=await r.json().catch(()=>({}));
  if(!r.ok || j.ok===false){ toast((j.error&&j.error.message)||'无权删除该模板','error'); return; }
  await refreshAllTemplateViews(); toast('模板已删除','ok');
}
function initVideoTemplatePanel(){
  // 工作区只「编辑 / 新建」，删除统一收归模板中心（与 AI 提示词模板一致）
  document.getElementById('v_tpl_edit').addEventListener('click',()=>{
    const sel=document.getElementById('v_template');
    if(!sel.value){ toast('请先选择一个视频模板再点「编辑」（内置默认模板不可编辑）','warning'); return; }
    const t=(videoTemplates||[]).find(x=>x.id===sel.value);
    if(t && t.can_edit===false){ toast('该模板由他人共享，只读；如需修改请到「模板中心」','warning'); return; }
    editVideoTemplate(sel.value);
  });
  document.getElementById('v_tpl_new').addEventListener('click',()=>{
    const c=document.getElementById('v_creator');
    if(c.style.display==='block' && !vtEditingId){ tcCloseEditor('v_creator'); return; }
    openVtCreator(null);
  });
  document.getElementById('vtpl_cancel').addEventListener('click',()=>{ tcCloseEditor('v_creator'); });
  document.getElementById('vtpl_save').addEventListener('click',saveVideoTemplate);
  ['vtpl_name','vtpl_spec','vtpl_sub_demo','vtpl_title_demo','vtpl_bg','vt_sub_on','vt_title_on'].forEach(id=>{
    const el=document.getElementById(id); if(!el) return;
    el.addEventListener('input',scheduleVtPreview);
    el.addEventListener('change',scheduleVtPreview);
  });
  document.getElementById('v_template').addEventListener('change',updateVStat);
}

/* 初始化视频面板：所有流程步骤默认收起，只保留步骤标题与实时摘要 */
renderFx();
onVideoDurStrategy();
bindDrop('vDrop', addVideoFiles);
bindDrop('vCoverDrop', addCoverFiles);
bindDrop('vBgmDrop', addBgmFiles);
renderVideoFileList();
renderCoverGrid();
renderScriptGrid();
renderBgmList();
initVideoTemplatePanel();
loadVideoTemplates();
loadVideoPresets();
updateVStat();

/* ---------- 文案生产：①选题 → ②脚本 → ③配音 → ④封面 → ⑤素材包 ---------- */
let matState = {libraries:[], scripts:[], covers_src:[], covers_out:[], projects:[]};
let matOpenStep = 0;                 // 0=全部收起；1..5=当前展开步骤
const matVoiceSel = new Set();       // ③ 中勾选待配音的脚本 id
const matProjSel = new Set();        // ⑤ 中勾选进入素材包的脚本 id
const matLib2Sel = new Set();        // ② 中勾选要生成脚本的选题 id
const matScriptDelSel = new Set();   // ② 中勾选待删除的脚本 id
window.__matVoicesCache = {};        // mat 配音模型 → 角色列表

function matAsset(name){ return '/api/material/asset/'+encodeURIComponent(name); }

async function matRefresh(){
  if(isGuest()) return;
  try{
    const r = await fetch('/api/material/state');
    const j = await r.json().catch(()=>({}));
    if(j.ok){ matState = j.data || matState; renderMatAll(); }
  }catch(e){ /* 静默 */ }
}

function gotoMaterialStep(n){
  activateTool('material');
  document.querySelectorAll('#menu button[data-mstep]').forEach(b=>
    b.classList.toggle('active', parseInt(b.dataset.mstep,10)===n));
  if(matOpenStep!==n) toggleMatStep(n);
  const el = document.getElementById('mStep'+n);
  if(MOBILE_LAYOUT()) focusWorkspace(el);
  else if(el && el.scrollIntoView) el.scrollIntoView({behavior:'smooth',block:'center'});
  saveLastView({kind:'tool', tool:'material', step:'m', n:parseInt(n,10)});
}
function toggleMatStep(n){
  matOpenStep = (matOpenStep===n) ? 0 : n;
  for(let i=1;i<=5;i++){
    const el=document.getElementById('mStep'+i);
    if(el) el.classList.toggle('open', i===matOpenStep);
  }
}
document.querySelectorAll('#menu button[data-mstep]').forEach(b=>{
  b.onclick = ()=>gotoMaterialStep(parseInt(b.dataset.mstep,10));
});

function renderMatAll(){
  fillMatSelectors();
  renderMatTopics();
  renderMatScripts();
  renderMatVoices();
  renderMatCovers();
  renderMatProjects();
  matLoadLib2Topics();
  updateMatSums();
}

/* 下拉框统一回填（保留当前选择）：选题库 / 封面模板 / 视频模板 / 素材包 */
function fillMatSelectors(){
  const keep = (sel, val)=>{ if(val) sel.value = val; };
  const lib = document.getElementById('mat_lib2');
  if(lib){
    const cur = lib.value;
    lib.innerHTML = '<option value="">— 请先生成/选择选题库 —</option>'+
      matState.libraries.map(l=>{
        const total=(l.topics||[]).length, unused=(l.topics||[]).filter(t=>!t.used).length;
        return `<option value="${l.id}">${escapeHtml(l.name)}（共 ${total} · 剩 ${unused} 未用）</option>`;
      }).join('');
    if(cur && matState.libraries.some(l=>l.id===cur)) lib.value=cur;
    else if(!cur && matState.libraries.length===1) lib.value=matState.libraries[0].id;
  }
  fillMatCoverTpl();
  const vt = document.getElementById('mat_proj_vtpl');
  if(vt){
    const cur = vt.value;
    vt.innerHTML = '<option value="">— 不指定 —</option>'+
      videoTemplates.map(t=>`<option value="${tplAttr(t.id)}">${tplOptionLabel(t,`（${escapeHtml(t.spec||'')}）`)}</option>`).join('');
    if(cur) vt.value=cur;
  }
  const vp = document.getElementById('v_project');
  if(vp){
    const cur = vp.value;
    vp.innerHTML = '<option value="">— 选择素材包，一键导入物料（封面/配音/字幕/标题）—</option>'+
      matState.projects.map(p=>{
        const vc=(p.script_ids||[]).length;
        return `<option value="${p.id}">${escapeHtml(p.name)}（脚本 ${vc} · 配音 ${p.voice_ready||0} · 封面 ${(p.cover_ids||[]).length}）</option>`;
      }).join('');
    if(cur && matState.projects.some(p=>p.id===cur)) vp.value=cur;
  }
}
function fillMatCoverTpl(){
  const sel = document.getElementById('mat_cover_tpl');
  if(!sel) return;
  const cur = sel.value;
  const list = window.__textTplList || [];
  sel.innerHTML = '<option value="">— 请选择封面模板 —</option>'+
    list.map(t=>`<option value="${tplAttr(t.id)}">${tplOptionLabel(t,`（${escapeHtml((t.style||{}).spec||'')}${tplRegionTag(t)}）`)}</option>`).join('');
  if(cur && list.some(t=>t.id===cur)) sel.value=cur;
}

function updateMatSums(){
  const set=(n,txt)=>{ const el=document.getElementById('mSum'+n); if(el) el.textContent=txt; };
  const libs=matState.libraries||[], scripts=matState.scripts||[];
  const topics=libs.reduce((s,l)=>s+(l.topics||[]).length,0);
  const unused=libs.reduce((s,l)=>s+(l.topics||[]).filter(t=>!t.used).length,0);
  set(1, libs.length ? `${libs.length} 个库 · ${topics} 个选题（剩 ${unused} 未用）` : '未生成');
  set(2, scripts.length ? `${scripts.length} 条脚本 · 配音 ${scripts.filter(s=>(s.voice||{}).file).length}` : '未生成');
  const src=(matState.covers_src||[]).length, out=(matState.covers_out||[]).length;
  set(4, (src||out) ? `底图 ${src} 张 · 封面 ${out} 张` : '未添加');
  set(5, (matState.projects||[]).length ? `${matState.projects.length} 个素材包` : '未创建');
}

/* ① 选题库 */
function renderMatTopics(){
  const box = document.getElementById('matLibList'); if(!box) return;
  const libs = matState.libraries||[];
  box.innerHTML = libs.map(l=>{
    const total=(l.topics||[]).length, unused=(l.topics||[]).filter(t=>!t.used).length;
    const chips=(l.topics||[]).map(t=>
      `<span class="mtopic${t.used?' used':''}" title="${t.used?'已用于脚本创作（避免重复）':'未使用'}">${escapeHtml(t.text)}</span>`).join('');
    return `<div class="mlib">
      <div class="mlib-head">
        <b title="${escapeHtml(l.prompt||'')}">${escapeHtml(l.name||'选题库')}</b>
        <span class="hint" style="margin:0">共 ${total} 个 · 剩余 ${unused} 未用</span>
        <span class="mlib-acts">
          <a class="lnk" href="javascript:void(0)" onclick="matResetUsed('${l.id}')">重置已用</a>
          <a class="lnk danger" href="javascript:void(0)" onclick="matDelLib('${l.id}')">删除</a>
        </span>
      </div>
      <div class="mtopics">${chips}</div>
    </div>`;
  }).join('') || '<div class="empty">还没有选题库：输入提示词点「生成选题库」</div>';
}
async function matGenTopics(){
  if(isGuest()){ toast('请先登录','warning'); return; }
  if(!needAiFeature('video_script','AI 选题 / 脚本')) return;
  const prompt=(document.getElementById('mat_topic_prompt').value||'').trim();
  if(!prompt){ toast('请先输入选题提示词','warning'); return; }
  const count=Math.max(1,Math.min(50,parseInt(document.getElementById('mat_topic_count').value,10)||10));
  const model=(document.getElementById('mat_topic_model').value||'').trim();
  const btn=document.getElementById('mat_topic_btn'), msg=document.getElementById('mat_topic_msg');
  btn.disabled=true; msg.textContent='AI 正在生成选题库…';
  try{
    const r=await fetch('/api/material/topics/generate',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({prompt,count,model_id:model})});
    const j=await r.json().catch(()=>({}));
    if(j.ok){ matState=j.data; renderMatAll(); toast('选题库已生成','ok'); msg.textContent=''; }
    else{ msg.textContent=''; toast(j.error||'生成失败','error'); }
  }catch(e){ msg.textContent=''; toast('生成失败：'+e.message,'error'); }
  btn.disabled=false;
}
async function matResetUsed(lid){
  const r=await fetch('/api/material/topics/'+encodeURIComponent(lid)+'/reset-used',{method:'POST'});
  const j=await r.json().catch(()=>({}));
  if(j.ok){ matState=j.data; renderMatAll(); toast('已重置：全部选题恢复为未使用','ok'); }
  else toast(j.error||'操作失败','error');
}
async function matDelLib(lid){
  if(!confirm('确定删除该选题库？此操作不可恢复。')) return;
  const r=await fetch('/api/material/topics/'+encodeURIComponent(lid),{method:'DELETE'});
  const j=await r.json().catch(()=>({}));
  if(j.ok){ matState=j.data; renderMatAll(); toast('选题库已删除','ok'); }
  else toast(j.error||'删除失败','error');
}

/* ② 脚本 */
function renderMatScripts(){
  const box=document.getElementById('matScriptGrid'); if(!box) return;
  const scripts=matState.scripts||[];
  const validIds=new Set(scripts.map(s=>s.id));
  [...matScriptDelSel].forEach(id=>{ if(!validIds.has(id)) matScriptDelSel.delete(id); });
  if(!scripts.length){
    box.innerHTML='<div class="empty">还没有脚本：选择选题库后点「生成脚本」</div>';
    return;
  }
  const selCount=scripts.filter(s=>matScriptDelSel.has(s.id)).length;
  const allChecked=selCount===scripts.length;
  const toolbar=`<div class="ms-toolbar">
      <label class="ms-all"><input type="checkbox" ${allChecked?'checked':''} onchange="matToggleScriptDelAll(this.checked)"> 全选</label>
      <a class="lnk" href="javascript:void(0)" onclick="matInvertScriptDel()">反选</a>
      <button class="ms-del need-login" type="button" onclick="matDelSelectedScripts()">🗑 批量删除选中（<span class="ms-count">${selCount}</span>）</button>
      <span class="hint" style="margin:0">已选 ${selCount} / ${scripts.length}</span>
    </div>`;
  const head='<div class="mrow mhead"><span class="msel"></span><span>#</span><span>选题</span><span>口播脚本（字幕·点击展开编辑）</span><span>视频标题</span><span>封面文案</span><span></span></div>';
  box.innerHTML=toolbar+head+scripts.map((s,i)=>
    `<div class="mrow">
      <span class="msel"><input type="checkbox" ${matScriptDelSel.has(s.id)?'checked':''} onchange="matToggleScriptDel('${s.id}',this.checked)"></span>
      <span class="no">${i+1}</span>
      <span class="topic" title="${escapeHtml(s.topic_text||'')}">${escapeHtml(s.topic_text||'')}</span>
      <textarea class="sub-edit" rows="1" placeholder="口播脚本，必填" onfocus="this.rows=5" onblur="this.rows=1;matEditScript('${s.id}','subtitle',this.value)" oninput="autoGrowSub(this)">${escapeHtml(s.subtitle||'')}</textarea>
      <input type="text" value="${escapeHtml(s.title||'')}" placeholder="视频标题" onchange="matEditScript('${s.id}','title',this.value)">
      <input type="text" value="${escapeHtml(s.cover_copy||'')}" placeholder="封面文案（多区域用 | 分段）" onchange="matEditScript('${s.id}','cover_copy',this.value)">
      <button class="rm" onclick="matDelScript('${s.id}')" title="删除该条">×</button>
    </div>`).join('');
}
function updateScriptDelBar(){
  const box=document.getElementById('matScriptGrid'); if(!box) return;
  const scripts=matState.scripts||[];
  const selCount=scripts.filter(s=>matScriptDelSel.has(s.id)).length;
  const allChk=box.querySelector('.ms-all input');
  if(allChk) allChk.checked = scripts.length>0 && selCount===scripts.length;
  box.querySelectorAll('.ms-count').forEach(el=>el.textContent=selCount);
  const hint=box.querySelector('.ms-toolbar .hint');
  if(hint) hint.textContent=`已选 ${selCount} / ${scripts.length}`;
}
function matToggleScriptDel(sid, checked){
  if(checked) matScriptDelSel.add(sid); else matScriptDelSel.delete(sid);
  updateScriptDelBar();
}
function matToggleScriptDelAll(on){
  (matState.scripts||[]).forEach(s=>{ if(on) matScriptDelSel.add(s.id); else matScriptDelSel.delete(s.id); });
  renderMatScripts();
}
function matInvertScriptDel(){
  (matState.scripts||[]).forEach(s=>{ if(matScriptDelSel.has(s.id)) matScriptDelSel.delete(s.id); else matScriptDelSel.add(s.id); });
  renderMatScripts();
}
async function matDelSelectedScripts(){
  if(isGuest()){ toast('请先登录','warning'); return; }
  const ids=[...matScriptDelSel];
  if(!ids.length){ toast('请先勾选要删除的脚本','warning'); return; }
  if(!confirm('确定批量删除选中的 '+ids.length+' 条脚本（含其配音）？此操作不可恢复。')) return;
  try{
    const r=await fetch('/api/material/scripts',{method:'DELETE',headers:{'Content-Type':'application/json'},body:JSON.stringify({ids})});
    const j=await r.json().catch(()=>({}));
    if(j.ok){
      matState=j.data;
      ids.forEach(id=>{ matScriptDelSel.delete(id); matVoiceSel.delete(id); matProjSel.delete(id); });
      renderMatAll();
      toast('已批量删除 '+ids.length+' 条脚本','ok');
    }else toast(j.error||'批量删除失败','error');
  }catch(e){ toast('批量删除失败：'+e.message,'error'); }
}
function autoGrowSub(el){ el.style.height='auto'; el.style.height=(el.scrollHeight)+'px'; }
async function matGenScripts(){
  if(isGuest()){ toast('请先登录','warning'); return; }
  if(!needAiFeature('video_script','AI 选题 / 脚本')) return;
  const lid=document.getElementById('mat_lib2').value;
  if(!lid){ toast('请先生成或选择选题库','warning'); return; }
  const ids=[...matLib2Sel];
  if(!ids.length){ toast('请先在选题清单中勾选要生成脚本的选题','warning'); return; }
  const prompt=(document.getElementById('mat_script_prompt').value||'').trim();
  const model=(document.getElementById('mat_script_model').value||'').trim();
  const btn=document.getElementById('mat_script_btn'), msg=document.getElementById('mat_script_msg');
  btn.disabled=true;
  try{
    msg.textContent='AI 正在为勾选的 '+ids.length+' 个选题生成脚本…';
    const r=await fetch('/api/material/scripts/generate-one',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({library_id:lid, topic_ids:ids, prompt, model_id:model})});
    const j=await r.json().catch(()=>({}));
    if(j.ok){
      matState=j.data; matLib2Sel.clear(); renderMatAll();
      toast('脚本生成完成：当前共 '+(matState.scripts||[]).length+' 条','ok');
    }else{
      toast(j.error||'生成失败','error');
      if(j.data){ matState=j.data; renderMatAll(); }
    }
  }catch(e){ toast('生成失败：'+e.message,'error'); }
  btn.disabled=false; msg.textContent='';
}
/* ② 选题清单勾选：切换选题库时渲染，勾选哪些就为哪些生成脚本 */
function matLoadLib2Topics(){
  const lid=document.getElementById('mat_lib2').value;
  const box=document.getElementById('matLib2Topics');
  if(!box) return;
  if(!lid){ box.innerHTML=''; updateLib2Count(); return; }
  const lib=(matState.libraries||[]).find(l=>l.id===lid);
  if(!lib){ box.innerHTML=''; updateLib2Count(); return; }
  const topics=lib.topics||[];
  if(!topics.length){ box.innerHTML='<div class="empty">该选题库暂无选题</div>'; updateLib2Count(); return; }
  box.innerHTML=topics.map(t=>
    `<label class="mtopic ${t.used?'used':''}">
      <input type="checkbox" data-tid="${t.id}" ${t.used?'disabled':''} ${matLib2Sel.has(t.id)?'checked':''}
        onchange="matToggleLib2Topic(this)">
      <span class="mt-text">${escapeHtml(t.text||'')}</span>
      ${t.used?'<span class="mstat-ok">已用</span>':''}
    </label>`).join('');
  updateLib2Count();
}
function matToggleLib2Topic(el){
  const id=el.getAttribute('data-tid');
  if(!id) return;
  if(el.checked) matLib2Sel.add(id); else matLib2Sel.delete(id);
  updateLib2Count();
}
function matToggleLib2Topics(on){
  const lid=document.getElementById('mat_lib2').value;
  const lib=(matState.libraries||[]).find(l=>l.id===lid);
  if(!lib) return;
  (lib.topics||[]).forEach(t=>{ if(t.used) return; if(on) matLib2Sel.add(t.id); else matLib2Sel.delete(t.id); });
  matLoadLib2Topics();
}
function updateLib2Count(){
  const el=document.getElementById('mat_lib2_count');
  if(!el) return;
  const lid=document.getElementById('mat_lib2').value;
  const lib=(matState.libraries||[]).find(l=>l.id===lid);
  if(!lib){ el.textContent=''; return; }
  const unused=(lib.topics||[]).filter(t=>!t.used).length;
  el.textContent=`已勾选 ${matLib2Sel.size} 个 · 未用选题 ${unused} 个`;
}
async function matEditScript(sid, k, v){
  try{
    const r=await fetch('/api/material/scripts/'+encodeURIComponent(sid),{method:'POST',
      headers:{'Content-Type':'application/json'},body:JSON.stringify({[k]:v})});
    const j=await r.json().catch(()=>({}));
    if(j.ok){ matState=j.data; renderMatScripts(); renderMatVoices(); toast('已保存','ok'); }
    else toast(j.error||'保存失败','error');
  }catch(e){ toast('保存失败：'+e.message,'error'); }
}
async function matDelScript(sid){
  if(!confirm('确定删除该条脚本（及其配音）？')) return;
  const r=await fetch('/api/material/scripts/'+encodeURIComponent(sid),{method:'DELETE'});
  const j=await r.json().catch(()=>({}));
  if(j.ok){ matState=j.data; matScriptDelSel.delete(sid); matVoiceSel.delete(sid); matProjSel.delete(sid); renderMatAll(); toast('脚本已删除','ok'); }
  else toast(j.error||'删除失败','error');
}

/* ③ 配音 */
async function onMatTtsChange(){
  const sel=document.getElementById('mat_tts_voice');
  if(!sel) return;
  sel.innerHTML=voiceOptions([], '— 模型默认 —');
  const mid=(document.getElementById('mat_tts_model').value||'').trim();
  if(!mid) return;
  if(window.__matVoicesCache[mid]){
    sel.innerHTML=voiceOptions(window.__matVoicesCache[mid], '— 模型默认 —');
    return;
  }
  try{
    const r=await fetch('/api/ai/models/'+encodeURIComponent(mid)+'/voices',{method:'POST'});
    const j=await r.json();
    const vs=(j.ok&&j.data&&j.data.voices)||[];
    if(vs.length){ window.__matVoicesCache[mid]=vs; sel.innerHTML=voiceOptions(vs,'— 模型默认 —'); }
  }catch(e){ /* 静默 */ }
}
async function previewMatVoice(){
  const vid=(document.getElementById('mat_tts_voice').value||'').trim();
  if(!vid){ toast('请先选择配音角色','warning'); return; }
  const mid=(document.getElementById('mat_tts_model').value||'').trim();
  if(!mid){ toast('请先在上方选择配音模型','warning'); return; }
  const au=document.getElementById('mat_tts_audio');
  toast('正在合成试听…','info');
  try{
    const r=await fetch('/api/ai/tts',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({model_id:mid, voice_id:vid, text:'别急，你看——雨停了，风里有青草香，我们出发吧！'})});
    const ct=r.headers.get('content-type')||'';
    if(!r.ok||ct.includes('application/json')){
      const j=await r.json().catch(()=>({}));
      toast('试听失败：'+((j.error&&j.error.message)||'上游返回异常'),'error'); return;
    }
    const b=await r.blob();
    if(au){ au.src=URL.createObjectURL(b); au.style.display='block'; au.play().catch(()=>{}); }
  }catch(e){ toast('试听失败：'+e.message,'error'); }
}
function renderMatVoices(){
  const box=document.getElementById('matVoiceGrid'); if(!box) return;
  const scripts=matState.scripts||[];
  if(!scripts.length){
    box.innerHTML='<div class="empty">还没有脚本：先在「②脚本创作」生成</div>';
    return;
  }
  box.innerHTML=scripts.map((s,i)=>{
    const v=s.voice||{};
    const hasV=!!v.file;
    const stat=hasV
      ? `<span class="mstat-ok" title="${escapeHtml(v.generated_at||'')}">✓ 已配音${v.stale?'（脚本已改，建议重配）':''}</span>`
      : (v.error ? `<span class="mstat-bad" title="${escapeHtml(v.error)}">✗ ${escapeHtml(String(v.error).slice(0,26))}</span>`
                 : '<span class="hint" style="margin:0">— 未配音</span>');
    return `<div class="mvrow">
      <input type="checkbox" ${matVoiceSel.has(s.id)?'checked':''} onchange="matToggleVoiceSel('${s.id}',this.checked)">
      <span class="mv-no">${i+1}</span>
      <span class="mv-text" title="${escapeHtml(s.subtitle||'')}">${escapeHtml(s.subtitle||'')}</span>
      ${stat}
      ${hasV?`<audio class="mv-audio" controls preload="none" src="${matAsset(v.file)}"></audio>`:'<span></span>'}
    </div>`;
  }).join('');
}
function matToggleVoiceSel(sid, on){
  if(on) matVoiceSel.add(sid); else matVoiceSel.delete(sid);
}
function matCheckAllVoices(on){
  (matState.scripts||[]).forEach(s=>{
    if(on) matVoiceSel.add(s.id); else matVoiceSel.delete(s.id);
  });
  renderMatVoices();
}
async function matGenVoices(){
  if(isGuest()){ toast('请先登录','warning'); return; }
  if(!needAiFeature('video_tts','AI 配音')) return;
  const ids=[...matVoiceSel];
  if(!ids.length){
    // 没勾选时默认帮用户勾上「未配音」的脚本
    const pend=(matState.scripts||[]).filter(s=>!(s.voice||{}).file).map(s=>s.id);
    if(!pend.length){ toast('所有脚本都已配音；如需重配请先勾选','info'); return; }
    pend.forEach(id=>matVoiceSel.add(id));
    renderMatVoices();
    toast('已自动勾选 '+pend.length+' 条未配音脚本，点「为选中脚本生成配音」开始','info');
    return;
  }
  const model=(document.getElementById('mat_tts_model').value||'').trim();
  const voice=(document.getElementById('mat_tts_voice').value||'')||null;
  const btn=document.getElementById('mat_voice_btn'), msg=document.getElementById('mat_voice_msg');
  btn.disabled=true;
  let ok=0, fail=0, lastErr='';
  try{
    for(let i=0;i<ids.length;i++){
      msg.textContent=`正在合成配音 ${i+1}/${ids.length}…`;
      try{
        const r=await fetch('/api/material/voices/generate-one',{method:'POST',headers:{'Content-Type':'application/json'},
          body:JSON.stringify({script_id:ids[i],model_id:model,voice_id:voice})});
        const j=await r.json().catch(()=>({}));
        if(j.ok){ ok++; matVoiceSel.delete(ids[i]); }
        else{ fail++; lastErr=j.error||'未知错误'; }
        if(j.data){ matState=j.data; renderMatVoices(); }
      }catch(e){ fail++; lastErr=e.message; }
    }
  }finally{ btn.disabled=false; msg.textContent=''; }
  renderMatAll();
  toast(`配音完成：成功 ${ok} 条${fail?('，失败 '+fail+' 条：'+lastErr):''}`, fail?'warning':'ok');
}

/* ④ 封面 */
/* 在线用户：从「我的空间」选底图（后端按 rel 展开目录并入库封面底图池） */
async function matAddCoverFromSpace(rels){
  if(isGuest()){ toast('请先登录','warning'); return; }
  if(!rels || !rels.length){ return; }
  const fd = new FormData();
  fd.append('space_files', JSON.stringify(rels));
  toast('正在从空间添加 '+rels.length+' 项底图…','info');
  try{
    const r = await fetch('/api/material/covers/upload',{method:'POST',body:fd});
    const j = await r.json().catch(()=>({}));
    if(j.ok){ matState=j.data; renderMatCovers(); updateMatSums(); toast('已从空间添加底图','ok'); }
    else toast(j.error||'添加失败','error');
  }catch(e){ toast('添加失败：'+e.message,'error'); }
}
async function matAddCoverSrc(fileList){
  if(isGuest()){ toast('请先登录','warning'); return; }
  const arr=Array.from(fileList||[]).filter(f=>/^image\//.test(f.type)||IMG_EXT.test(f.name));
  if(!arr.length){ toast('封面底图仅支持图片文件','warn'); return; }
  const fd=new FormData();
  arr.forEach(f=>fd.append('files',f,f.name));
  toast('正在上传 '+arr.length+' 张底图…','info');
  try{
    const r=await fetch('/api/material/covers/upload',{method:'POST',body:fd});
    const j=await r.json().catch(()=>({}));
    if(j.ok){ matState=j.data; renderMatCovers(); updateMatSums(); toast('已上传 '+arr.length+' 张底图','ok'); }
    else toast(j.error||'上传失败','error');
  }catch(e){ toast('上传失败：'+e.message,'error'); }
  const fi1=document.getElementById('matCoverFileInput'), fi2=document.getElementById('matCoverDirInput');
  if(fi1) fi1.value=''; if(fi2) fi2.value='';
}
function renderMatCovers(){
  const sg=document.getElementById('matCoverSrcGrid'), og=document.getElementById('matCoverOutGrid');
  const srcs=matState.covers_src||[], outs=matState.covers_out||[];
  if(sg){
    sg.innerHTML=srcs.length ? srcs.map((c,i)=>
      `<div class="cover-item"><div class="thumb"><img src="${matAsset(c.file)}" loading="lazy" alt=""><div class="idx">底图 ${i+1}</div></div>`
      +`<button class="rm" onclick="matDelCoverSrc('${c.id}')" title="移除">×</button>`
      +`<div class="fname" title="${escapeHtml(c.name||'')}">${escapeHtml(c.name||'')}</div></div>`).join('')
      : '<div class="empty" style="grid-column:1/-1">尚未上传底图</div>';
  }
  if(og){
    og.innerHTML=outs.length ? outs.map((c,i)=>
      `<div class="cover-item"><div class="thumb clickable" onclick="openCoverBig('${matAsset(c.file)}','${escapeHtml((c.copy||'').replace(/'/g,"\\'"))}','${escapeHtml(c.file)}')"><img src="${matAsset(c.file)}" loading="lazy" alt="点击查看大图"><div class="idx">封面 ${i+1}</div></div>`
      +`<button class="rm" onclick="matDelCoverOut('${c.id}')" title="移除">×</button>`
      +`<div class="fname" title="${escapeHtml(c.copy||'')}">${escapeHtml(c.copy||'')}</div></div>`).join('')
      : '<div class="empty" style="grid-column:1/-1">尚未生成封面</div>';
  }
  const msg=document.getElementById('mat_cover_msg');
  const scripts=matState.scripts||[];
  const ready=scripts.filter(s=>(s.cover_copy||'').trim() && (s.voice||{}).file).length;
  if(msg) msg.textContent=`当前 ${ready} 条脚本「已配音且带封面文案」将生成封面 · 底图 ${srcs.length} 张（不足时按顺序循环）`;
  updateMatProjSelCount();
}
async function matGenCovers(){
  if(isGuest()){ toast('请先登录','warning'); return; }
  const tid=document.getElementById('mat_cover_tpl').value;
  if(!tid){ toast('请先选择封面模板','warning'); return; }
  const btn=document.getElementById('mat_cover_btn');
  btn.disabled=true;
  try{
    const r=await fetch('/api/material/covers/generate',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({template_id:tid})});
    const j=await r.json().catch(()=>({}));
    if(j.ok){ matState=j.data; renderMatCovers(); updateMatSums();
      toast('已生成 '+((matState.covers_out||[]).length)+' 张封面（按脚本封面文案顺序）','ok'); }
    else toast(j.error||'生成失败','error');
  }catch(e){ toast('生成失败：'+e.message,'error'); }
  btn.disabled=false;
}
async function matDelCoverSrc(cid){
  const r=await fetch('/api/material/covers/src/'+encodeURIComponent(cid),{method:'DELETE'});
  const j=await r.json().catch(()=>({}));
  if(j.ok){ matState=j.data; renderMatCovers(); updateMatSums(); }
}
async function matClearCoverSrc(){
  if(!(matState.covers_src||[]).length) return;
  if(!confirm('确定清空全部封面底图？')) return;
  const r=await fetch('/api/material/covers/src/clear',{method:'POST'});
  const j=await r.json().catch(()=>({}));
  if(j.ok){ matState=j.data; renderMatCovers(); updateMatSums(); toast('底图已清空','ok'); }
}
async function matDelCoverOut(cid){
  const r=await fetch('/api/material/covers/out/'+encodeURIComponent(cid),{method:'DELETE'});
  const j=await r.json().catch(()=>({}));
  if(j.ok){ matState=j.data; renderMatCovers(); updateMatSums(); }
}
async function matClearCoverOut(){
  if(!(matState.covers_out||[]).length) return;
  if(!confirm('确定清空全部已生成的封面？')) return;
  const r=await fetch('/api/material/covers/out/clear',{method:'POST'});
  const j=await r.json().catch(()=>({}));
  if(j.ok){ matState=j.data; renderMatCovers(); updateMatSums(); toast('封面已清空','ok'); }
}

/* ⑤ 素材包 */
function matProjScriptReady(s){
  const hasVoice=!!(s.voice||{}).file;
  const hasCover=(matState.covers_out||[]).some(c=>c.script_id===s.id);
  return {hasVoice, hasCover, ready:hasVoice&&hasCover};
}
function matProjToggle(sid, on){
  if(on) matProjSel.add(sid); else matProjSel.delete(sid);
  updateMatProjSelCount();
}
function matProjSelAll(on){
  const scripts=matState.scripts||[];
  if(on){ scripts.forEach(s=>matProjSel.add(s.id)); toast('已全选 '+scripts.length+' 条脚本','ok'); }
  else{ matProjSel.clear(); toast('已全不选','ok'); }
  renderMatProjects();
}
function matProjInvert(){
  (matState.scripts||[]).forEach(s=>{ if(matProjSel.has(s.id)) matProjSel.delete(s.id); else matProjSel.add(s.id); });
  renderMatProjects();
}
function matProjSelReady(){
  matProjSel.clear();
  (matState.scripts||[]).forEach(s=>{ if(matProjScriptReady(s).ready) matProjSel.add(s.id); });
  renderMatProjects();
  const n=matProjSel.size;
  if(!n) toast('暂无「脚本+配音+封面」齐套条目：请先在 ③配音生成 / ④封面制作 补齐','warning');
  else toast('已选中 '+n+' 条齐套脚本','ok');
}
function updateMatProjSelCount(){
  const el=document.getElementById('matProjSelCount'); if(!el) return;
  const scripts=matState.scripts||[];
  const ids=new Set(scripts.map(s=>s.id));
  [...matProjSel].forEach(id=>{ if(!ids.has(id)) matProjSel.delete(id); });
  let n=0, ready=0, coverMatched=0;
  scripts.forEach(s=>{
    if(!matProjSel.has(s.id)) return;
    n++;
    const r=matProjScriptReady(s);
    if(r.ready) ready++;
    if(r.hasCover) coverMatched++;
  });
  el.textContent=`已选 ${n} / ${scripts.length} · 齐套 ${ready}`;
  const note=document.getElementById('mat_proj_cover_note');
  if(note) note.textContent=`使用已生成的封面（选中脚本匹配 ${coverMatched} 张 / 共 ${(matState.covers_out||[]).length} 张）`;
}
function renderMatProjects(){
  const sb=document.getElementById('matProjScripts'); if(!sb) return;
  const scripts=matState.scripts||[];
  if(!scripts.length){
    sb.innerHTML='<div class="empty">还没有脚本：先在「②脚本创作」生成</div>';
  }else{
    sb.innerHTML=scripts.map((s,i)=>{
      const r=matProjScriptReady(s);
      const stat=r.ready
        ? '<span class="mstat-ok" title="脚本+配音+封面齐全">✓ 齐套</span>'
        : `<span class="mstat-bad" title="缺少的物料">缺 ${[!r.hasVoice?'配音':'',!r.hasCover?'封面':''].filter(Boolean).join('/')}</span>`;
      return `<div class="mvrow">
        <input type="checkbox" ${matProjSel.has(s.id)?'checked':''} onchange="matProjToggle('${s.id}',this.checked)">
        <span class="mv-no">${i+1}</span>
        <span class="mv-text" title="${escapeHtml(s.subtitle||'')}">${escapeHtml((s.subtitle||'').slice(0,60))}</span>
        ${stat}<span></span>
      </div>`;
    }).join('');
  }
  updateMatProjSelCount();
  const box=document.getElementById('matProjList'); if(!box) return;
  const projs=matState.projects||[];
  box.innerHTML=projs.length ? projs.map(p=>
    `<div class="mproj">
      <span class="pn">${escapeHtml(p.name)}</span>
      <span class="pm">脚本 ${(p.script_ids||[]).length} · 配音 ${p.voice_ready||0}/${(p.script_ids||[]).length} · 封面 ${(p.cover_ids||[]).length} · ${escapeHtml((p.created_at||'').replace('T',' ').slice(0,16))}</span>
      <span class="pa">
        <a class="lnk" href="javascript:void(0)" onclick="matImportProject('${p.id}')">导入到视频创作</a>
        <a class="lnk danger" href="javascript:void(0)" onclick="matDelProject('${p.id}')">删除</a>
      </span>
    </div>`).join('') : '<div class="empty">还没有素材包：勾选脚本后点「打包文案」</div>';
}
async function matCreateProject(){
  if(isGuest()){ toast('请先登录','warning'); return; }
  const ids=[...matProjSel];
  if(!ids.length){ toast('请先勾选要进入素材包的脚本','info'); return; }
  const name=(document.getElementById('mat_proj_name').value||'').trim();
  const use_covers=document.getElementById('mat_proj_use_covers').checked;
  const template_id=document.getElementById('mat_proj_vtpl').value||'';
  const btn=document.getElementById('mat_proj_btn'), msg=document.getElementById('mat_proj_msg');
  const chosen=(matState.scripts||[]).filter(s=>ids.includes(s.id));
  const ready=chosen.filter(s=>matProjScriptReady(s).ready).length;
  const t0=Date.now();
  if(btn) btn.disabled=true;
  if(msg) msg.textContent=`⏳ 正在打包勾选的 ${chosen.length} 条脚本（齐套 ${ready}）…`;
  const ticker=setInterval(()=>{
    if(msg) msg.textContent='⏳ 正在生成素材包…（已用时 '+Math.round((Date.now()-t0)/1000)+' 秒，请稍候）';
  },1000);
  try{
    const r=await fetch('/api/material/projects',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({name,script_ids:ids,use_covers,template_id})});
    const j=await r.json().catch(()=>({}));
    if(j.ok){
      const p=(j.data.projects||[])[0]||{};
      matState=j.data; matProjSel.clear(); renderMatAll();
      document.getElementById('mat_proj_name').value='';
      if(msg) msg.textContent='✓ 素材包已创建，可在「视频创作 → ①添加素材」一键导入';
      toast(`素材包已创建：脚本 ${(p.script_ids||[]).length} 条 · 配音 ${p.voice_ready||0} · 封面 ${(p.cover_ids||[]).length} 张（仅打包勾选的脚本）`,'ok');
    }else{ if(msg) msg.textContent='✗ '+(j.error||'创建失败'); toast(j.error||'创建失败','error'); }
  }catch(e){ if(msg) msg.textContent='✗ 创建失败：'+e.message; toast('创建失败：'+e.message,'error'); }
  finally{ clearInterval(ticker); if(btn) btn.disabled=false; }
}
async function matDelProject(pid){
  if(!confirm('确定删除该素材包？（只删除素材包配置，脚本/配音/封面物料保留）')) return;
  const r=await fetch('/api/material/projects/'+encodeURIComponent(pid),{method:'DELETE'});
  const j=await r.json().catch(()=>({}));
  if(j.ok){ matState=j.data; renderMatAll(); toast('素材包已删除','ok'); }
  else toast(j.error||'删除失败','error');
}

/* 素材包 → 视频创作一键导入：把封面/配音/字幕/标题加载进视频工作区 */
async function importSelectedProject(){
  const pid=document.getElementById('v_project').value;
  if(!pid){ toast('请先选择要导入的素材包','info'); return; }
  matImportProject(pid);
}
async function matImportProject(pid){
  if(isGuest()){ toast('请先登录','warning'); return; }
  let d;
  try{
    const r=await fetch('/api/material/projects/'+encodeURIComponent(pid));
    const j=await r.json().catch(()=>({}));
    if(!j.ok){ toast(j.error||'读取素材包失败','error'); return; }
    d=j.data||{};
  }catch(e){ toast('读取素材包失败：'+e.message,'error'); return; }
  const scripts=d.scripts||[];
  if(!scripts.length){ toast('该素材包没有可用脚本','info'); return; }
  const voiced=scripts.filter(s=>s.voice_url);
  let useScripts=scripts;
  if(voiced.length>0 && voiced.length<scripts.length){
    // 配音与字幕必须一一对应：跳过未配音的脚本
    useScripts=voiced;
    toast(`素材包里有 ${scripts.length-voiced.length} 条脚本尚未配音，已连同其封面一并跳过（可回「文案生产 → ③配音生成」补齐后重新导入）`,'info');
  }else if(voiced.length===0){
    toast('该素材包的脚本均未配音：将按「纯字幕」模式导入','info');
  }
  if(scriptEntries.length||coverFiles.length||videoFiles.length||spaceSel.cover.length||spaceSel.voice.length){
    if(!confirm('导入素材包会替换当前已添加的脚本、配音与封面（素材不受影响）。确定继续？')) return;
    clearScripts(); clearCoverFiles();
  }
  toast('正在加载素材包物料…','info');
  let voiceN=0, coverN=0;
  for(const s of useScripts){
    // 文案包物料本就存放在服务端：统一用 `mat:<文件名>` 引用提交，不再 fetch 成浏览器
    // File 再上传。在线用户不会触发「请先上传到我的空间」拦截，本地用户也省去重复上传。
    // 封面按 script_id 一一对齐；跳过未配音脚本时其封面也一并跳过，数量严格一致。
    const cv=s.cover||null;
    const entry={audio:null, subtitle:String(s.subtitle||''), title:String(s.title||''),
                 coverCopy:String((cv&&cv.copy)||s.cover_copy||''), source:'material'};
    if(s.voice_url && s.voice_name){
      entry.audio={__rel:'mat:'+s.voice_name, __mat:true};
      voiceN++;
    }
    scriptEntries.push(entry);
    if(cv && cv.name){
      const rel='mat:'+cv.name;
      if(!spaceSel.cover.some(x=>x.rel===rel)) spaceSel.cover.push({rel, name:cv.name, dir:false});
      coverN++;
    }
  }
  if(d.template_id && videoTemplates.some(t=>t.id===d.template_id)){
    document.getElementById('v_template').value=d.template_id;
  }
  renderScriptGrid(); renderSpaceSel('cover'); renderCoverGrid(); updateVStat();
  gotoVideoStep(3);
  toast(`素材包「${d.name}」已导入：脚本 ${scriptEntries.length} 套（配音 ${voiceN}）· 封面 ${coverN} 张（服务端引用，无需上传）；请继续添加视频素材后合成`,'ok');
}

/* ---------- Live 图提取 ---------- */
let liveFiles = [];
const liveUrls = [];   // Live 文件缩略图 objectURL 池
const LIVE_IMG_EXT = /\.(png|jpe?g|bmp|livp|heic)$/i;
const LIVE_VID_EXT = /\.(mp4|mov|mkv|avi|wmv|flv)$/i;

function addLiveFiles(fileList){
  const all = Array.from(fileList);
  const arr = all.filter(f=>/^image\/|^video\//.test(f.type) || LIVE_IMG_EXT.test(f.name) || LIVE_VID_EXT.test(f.name));
  if(!arr.length){ if(all.length) toast('仅支持图片（含 HEIC/LIVP）或 mov/mp4 等视频文件','warn'); return; }
  liveFiles = liveFiles.concat(arr);
  renderLiveGrid(); updateLiveStat();
}
function removeLiveFile(i){ liveFiles.splice(i,1); renderLiveGrid(); updateLiveStat(); }
function clearLiveFiles(){ liveFiles = []; spaceSel.live = []; renderLiveGrid(); renderSpaceSel('live'); updateLiveStat(); }
function renderLiveGrid(){
  renderThumbGrid('lGrid', liveFiles, liveUrls, '文件', 'removeLiveFile',
    '<div class="empty" style="grid-column:1/-1">尚未选择 Live 图文件</div>');
}
/** 按文件名主干预估配对情况（与后端 plan_units 同规则） */
function livePairStats(){
  const stems = {};
  for(const f of liveFiles){
    const stem = f.name.replace(/\.[^.]+$/, '').toLowerCase();
    (stems[stem] = stems[stem] || {img:0, vid:0});
    if(LIVE_VID_EXT.test(f.name)) stems[stem].vid++;
    else stems[stem].img++;
  }
  let pairs=0, soloVid=0, soloImg=0, dup=0;
  for(const k of Object.keys(stems)){
    const s = stems[k];
    if(s.img>0 && s.vid>0) pairs++;
    else if(s.vid>0) soloVid++;
    else soloImg++;
    dup += Math.max(0, s.img-1) + Math.max(0, s.vid-1);
  }
  return {units: pairs+soloVid+soloImg, pairs, soloVid, soloImg, dup};
}
function collectLiveConfig(){
  return {
    format: document.getElementById('l_format').value,
    quality: parseInt(document.getElementById('l_quality').value)||90,
    max_size_mb: parseFloat(document.getElementById('l_maxsize').value)||3,
  };
}
function updateLiveStat(){
  const el = document.getElementById('lStat');
  if(!el) return;
  const st = livePairStats();
  const fmt = document.getElementById('l_format').value.toUpperCase();
  const mb = parseFloat(document.getElementById('l_maxsize').value)||3;
  let tag;
  if(!liveFiles.length) tag = '<span>尚未选择文件</span>';
  else tag = `<span>文件：<b>${liveFiles.length}</b> 个 → 预计提取 <b>${st.units}</b> 张</span>`
    + (st.pairs ? `<span class="ok">配对 Live 图：<b>${st.pairs}</b> 组 ✓</span>` : '')
    + (st.soloVid ? `<span>纯视频提帧：<b>${st.soloVid}</b> 个</span>` : '')
    + (st.dup ? `<span class="warn">同名重复：<b>${st.dup}</b> 个（将只取首个）</span>` : '')
    + `<span>输出：<b>${fmt}</b> · ≤<b>${mb}</b>M</span>`;
  el.innerHTML = tag;
}
async function startLiveTask(){
  if(!liveFiles.length && !spaceSel.live.length){ alert('请先添加 Live 图文件（本地或将「我的空间」素材通过「从空间添加」取用）'); return; }
  const fd = new FormData();
  liveFiles.forEach(f=>fd.append('files', f, f.name));
  if(spaceSel.live.length) fd.append('server_paths', JSON.stringify(spaceSel.live.map(x=>x.rel)));
  fd.append('config', JSON.stringify({live: collectLiveConfig()}));
  toast('正在提交 Live 图素材…', 'info');
  try{
    const r = await fetch('/api/tasks/live', {method:'POST', body: fd});
    const j = await r.json().catch(()=>({}));
    if(!r.ok){ toast('提交失败：'+(j.detail||j.error||'未知错误'), 'error'); return; }
    toast('Live 图提取任务已提交，开始处理', 'ok');
    clearLiveFiles();
    spaceSel.live=[]; renderSpaceSel('live');
    pollTasks();
  }catch(e){
    toast('提交异常：'+e.message, 'error');
  }
}
bindDrop('lDrop', addLiveFiles);
renderLiveGrid();
updateLiveStat();

/* ---------- 关于应用：版本状态、更新日志与检查周期 ---------- */
let updateStatusCache = null;
let updateChecking = false;
function fmtUpTime(s){
  if(!s) return '—';
  const d = new Date(s);
  if(isNaN(d.getTime())) return String(s);
  const p = n => String(n).padStart(2,'0');
  return d.getFullYear()+'-'+p(d.getMonth()+1)+'-'+p(d.getDate())+' '+p(d.getHours())+':'+p(d.getMinutes());
}
function upText(id,v){ const el=document.getElementById(id); if(el) el.textContent=v; }
function renderUpdateStatus(){
  const s=updateStatusCache; if(!s) return;
  const badge=document.getElementById('updateBadge');
  if(badge){
    badge.style.display = s.has_update ? 'inline-flex' : 'none';
    badge.title = s.has_update ? ('检测到新版本 v'+s.latest_version) : '';
  }
  // 分组标题上也挂一个，分组被收起时依然能看到新版本通知
  const gbadge=document.getElementById('updateGroupBadge');
  if(gbadge){
    gbadge.style.display = s.has_update ? '' : 'none';
    gbadge.title = s.has_update ? ('检测到新版本 v'+s.latest_version+'，展开「关于应用」查看') : '';
  }
  upText('upCurVer', s.current_version);
  upText('upRelDate', s.release_date);
  const pill=document.getElementById('upPill');
  if(pill){
    const cls={up_to_date:'ok',update_available:'new',off:'off',unknown:'unknown'}[s.status]||'unknown';
    const ic ={up_to_date:'✓ ',update_available:'🎉 ',off:'⏸ ',unknown:'ℹ️ '}[s.status]||'';
    pill.className='up-pill '+cls;
    pill.textContent=ic+s.status_label;
  }
  upText('upHint', s.status_hint + (s.check_error && s.status==='unknown' ? ('（'+s.check_error+'）') : ''));
  upText('upCycle', s.cycle_label);
  upText('upLatest', s.latest_version ? ('v'+s.latest_version) : '—');
  upText('upLast', s.last_checked_at ? fmtUpTime(s.last_checked_at) : '尚未检查');
  upText('upNext', s.next_check_at ? fmtUpTime(s.next_check_at) : '已关闭自动检查');
  const sel=document.getElementById('update_check_cycle');
  if(sel && document.activeElement!==sel) sel.value=s.cycle;
  const box=document.getElementById('upNewBox');
  if(box){
    box.style.display = s.has_update ? 'block' : 'none';
    if(s.has_update){
      upText('upNewVer', s.latest_version);
      upText('upNewName', s.release_name ? (' · '+s.release_name) : '');
      upText('upNewNotes', (s.release_notes||'暂无详细更新说明，请关注发布记录。')
        + (s.published_at ? ('\n发布时间：'+fmtUpTime(s.published_at)) : ''));
    }
  }
  const log=document.getElementById('upLog');
  if(log){
    const list=(s.changelog||[]);
    const cnt=document.getElementById('upLogCount'); if(cnt) cnt.textContent=list.length;
    log.innerHTML=list.map(v=>
      '<details class="up-log-item"><summary><span class="up-log-v">v'+escapeHtml(String(v.version))+'<span>'+escapeHtml(String(v.date))+'</span></span>'
      +'<span class="up-log-title">'+escapeHtml(String(v.title))+'</span></summary>'
      +'<div class="up-log-b"><ul>'
      +(v.items||[]).map(x=>'<li>'+escapeHtml(String(x))+'</li>').join('')+'</ul></div></details>').join('');
    log.querySelectorAll('details.up-log-item').forEach(d=>d.addEventListener('toggle',syncUpLogToggleBtn));
    syncUpLogToggleBtn();
  }
  // 开源仓库地址仅管理员可见：非管理员连整块都不渲染，静态页与接口都不下发地址
  const repoBox=document.getElementById('upRepoBox');
  const link=document.getElementById('upRepoLink');
  const repoVisible = !!s.repo_visible && !!s.repo_web;
  if(repoBox) repoBox.style.display = repoVisible ? '' : 'none';
  // 非管理员时连 DOM 文本与 href 一并清空，避免地址残留在页面源码里
  if(link){
    link.href = repoVisible ? s.repo_web : '#';
    link.textContent = repoVisible ? s.repo_web : '';
  }
  const cloneRow=document.getElementById('upRepoCloneRow'), cloneLink=document.getElementById('upRepoCloneLink');
  const cloneVisible = repoVisible && !!s.repo_url;
  if(cloneRow) cloneRow.style.display = cloneVisible ? '' : 'none';
  if(cloneLink){
    cloneLink.href = cloneVisible ? s.repo_url : '#';
    cloneLink.textContent = cloneVisible ? s.repo_url : '';
  }
}
function syncUpLogToggleBtn(){
  const btn=document.getElementById('upLogToggleAll'); if(!btn) return;
  const items=document.querySelectorAll('#upLog details.up-log-item');
  const allOpen=items.length>0 && Array.prototype.every.call(items,d=>d.open);
  btn.textContent=allOpen?'收起全部':'展开全部';
}
function toggleAllUpLogs(){
  const items=document.querySelectorAll('#upLog details.up-log-item');
  if(!items.length) return;
  const shouldOpen=!Array.prototype.every.call(items,d=>d.open);
  Array.prototype.forEach.call(items,d=>{ d.open=shouldOpen; });
  syncUpLogToggleBtn();
}
async function loadUpdateStatus(force){
  if(updateChecking) return;
  updateChecking=true;
  const btn=document.getElementById('upCheckBtn');
  if(force && btn){ btn.disabled=true; btn.innerHTML='<span class="up-spin"></span>正在检查…'; }
  try{
    const r=await fetch('/api/system/update-status'+(force?'?force=1':''));
    if(!r.ok) throw new Error('HTTP '+r.status);
    updateStatusCache=await r.json();
    renderUpdateStatus();
    if(force) toast(updateStatusCache.has_update ? ('发现新版本 v'+updateStatusCache.latest_version) : updateStatusCache.status_label,'ok');
  }catch(e){
    if(force) toast('检查失败，请稍后重试','warning');
  }finally{
    updateChecking=false;
    if(btn){ btn.disabled=false; btn.innerHTML='🔄 立即检查更新'; }
  }
}
async function checkUpdateNow(){
  // 竞态修复：必须串行。旧版两个请求并行，安装状态读的是 force=0 的旧缓存，
  // 于是「发现新版本」toast 出来了、安装按钮却还是 disabled，要刷新页面才同步。
  await loadUpdateStatus(true);      // 先联网检查并写入 update_status.json
  await loadUpdateInstallStatus();   // 再读安装状态，此时 can_install 与最新版本一致
}

/* ---------- 增量补丁包：安装 / 重启 / 模式 ----------
   安装只覆盖程序文件（不停服）；重启由后端空闲守护统一调度。
   重启期间服务会短暂中断，前端轮询直到恢复并显示结果。 */
let updInstallCache=null, updPolling=false, updRestartWatch=false, updRestartTries=0, updDoneSeen=false;

function updSetText(id, txt){ const el=document.getElementById(id); if(el) el.textContent=txt; }
function updShow(id, on){ const el=document.getElementById(id); if(el) el.style.display=on?'':'none'; }

async function loadUpdateInstallStatus(){
  try{
    const r=await fetch('/api/system/update-install-status',{cache:'no-store'});
    if(!r.ok){ if(r.status===403) updShow('upInstallBox',false); return; }
    updInstallCache=await r.json();
    renderUpdateInstall();
  }catch(e){
    // 服务重启期间会短暂断连：保留面板并继续轮询，让状态在恢复后自动刷新；
    // 仅在从未成功加载过（如游客/未登录）时隐藏。
    if(!updInstallCache) updShow('upInstallBox',false);
  }
}

const UP_STEPS=[
  {key:'check',    label:'检查版本',   phases:[]},
  {key:'download', label:'下载补丁',   phases:['downloading']},
  {key:'verify',   label:'校验补丁',   phases:['verifying']},
  {key:'apply',    label:'覆盖文件',   phases:['applying']},
  {key:'wait',     label:'等待重启',   phases:['pending_restart']},
  {key:'restart',  label:'重启生效',   phases:['restarting']},
  {key:'done',     label:'完成',       phases:['done']},
];
function fmtUpClock(iso){
  if(!iso) return '';
  const d=new Date(iso); if(isNaN(d.getTime())) return '';
  const p=n=>String(n).padStart(2,'0');
  return p(d.getHours())+':'+p(d.getMinutes())+':'+p(d.getSeconds());
}
function fmtBytes(n){
  n=Number(n)||0;
  if(n<1024) return n+' B';
  if(n<1024*1024) return (n/1024).toFixed(0)+' KB';
  return (n/1024/1024).toFixed(1)+' MB';
}
function renderUpSteps(s){
  const box=document.getElementById('upSteps'); if(!box) return;
  // 横向站点条：详情不占版面，完整文字放进 title，hover 可见（必须转义，错误文本可能含引号）
  const escUp=v=>String(v==null?'':v).replace(/&/g,'&amp;').replace(/</g,'&lt;')
    .replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  const hist=s.phase_history||{}, phase=s.phase||'idle';
  // 安装已启动（phase 离开 idle）才展示步骤条
  if(phase==='idle'){ box.classList.remove('on'); box.innerHTML=''; return; }
  box.classList.add('on');
  const phaseIdx={}; UP_STEPS.forEach((st,i)=>st.phases.forEach(p=>{phaseIdx[p]=i;}));
  // 进行中步：phase 命中的 step；失败时没有 step 叫 failed，
  // 取阶段历史里「最后到达的有效步」作为失败步。
  let curIdx=-1;
  UP_STEPS.forEach((st,i)=>{ if(st.phases.includes(phase)) curIdx=i; });
  if(phase==='failed'){
    UP_STEPS.forEach((st,i)=>{ if(st.phases.some(p=>hist[p])) curIdx=i; });
  }
  const allDone = phase==='done';
  const attempts=s.download_attempts||[];
  const html=UP_STEPS.map((st,i)=>{
    let cls='up-step', mark='○', detail='', time='';
    const finished = allDone || (i===0) || (curIdx>=0 && i<curIdx);
    const isFail = !allDone && phase==='failed' && i===curIdx;
    const isDoing = !allDone && !isFail && i===curIdx;
    if(isFail){ cls+=' fail'; mark='✕'; }
    else if(finished){ cls+=' done'; mark='✓'; }
    else if(isDoing){ cls+=' doing'; mark='●'; }
    const hitPhase=st.phases.find(p=>hist[p]);
    if(hitPhase) time=fmtUpClock(hist[hitPhase]);
    if(st.key==='check') detail=finished?('v'+(s.target_version||s.latest_version||'')):'等待';
    if(st.key==='download'){
      if(attempts.length){
        const a=attempts[0];
        detail=a.ok ? (fmtBytes(s.bytes_downloaded)+' / '+fmtBytes(s.bytes_total||s.bytes_downloaded)
                        +' · 来自 '+(a.name||s.source||'发布源'))
                    : ('下载失败：'+(a.error||'未知错误'));
      } else if(isDoing) detail='正在连接发布源…';
      else detail=finished?'已完成':'等待';
    }
    if(st.key==='verify') detail=finished?('校验通过 '+(s.files_total||0)+' 个文件'):(isDoing?'正在逐文件校验…':'等待');
    if(st.key==='apply') detail=(s.files_total)?('已覆盖 '+(s.files_done||0)+' / '+s.files_total+' 个文件'):(isDoing?'正在覆盖…':'等待');
    if(st.key==='wait') detail=finished?'已完成':((s.active||0)>0||(s.waiting||0)>0
      ?('执行中 '+(s.active||0)+' / 排队中 '+(s.waiting||0)):(isDoing?'等待队列空闲':'等待'));
    if(st.key==='restart') detail=finished?'应用已重启':(isDoing?'正在重启应用，页面将在恢复后自动刷新':'等待');
    if(st.key==='done') detail=finished?('当前版本 v'+(s.target_version||'')+'，页面自动刷新中'):'等待';
    return '<div class="'+cls+'" title="'+escUp(st.label+(time?' '+time:'')+'：'+detail)+'"><span class="up-step-dot">'+mark+'</span><span class="up-step-b">'
      +'<span class="up-step-t"><span class="up-step-name">'+st.label+'</span>'
      +(time?'<span class="up-step-time">'+time+'</span>':'')+'</span>'
      +'<span class="up-step-d">'+detail+'</span></span></div>';
  }).join('');
  box.innerHTML=html;
}

function renderUpdateInstall(){
  const s=updInstallCache; if(!s) return;
  const box=document.getElementById('upInstallBox');
  if(box) box.style.display=s.is_admin?'':'none';
  if(!s.is_admin) return;
  updSetText('upInsMode', s.mode_label + ' · ' + s.window_label);
  let line=s.phase_label||'';
  if(s.message && s.message!==line) line += ' — ' + s.message;
  if(s.pending_restart) line += '（执行中 '+s.active+' / 排队中 '+s.waiting+'）';
  updSetText('upInsState', line);
  updShow('upInsHint', !!s.hint);
  if(s.hint) updSetText('upInsHint', '⏳ ' + s.hint);
  updShow('upInsErr', !!s.error);
  if(s.error) updSetText('upInsErr', '⚠️ ' + s.error);

  renderUpSteps(s);
  // 重启成功后在线刷新版本状态：旧版 phase→done 只停轮询，缓存里的版本号永远是旧的，
  // 用户必须手动刷新浏览器才看到最新版信息。（真正的页面 reload 由 watchRestartRecovery 完成）
  if(s.phase==='done' && !updDoneSeen){ updDoneSeen=true; loadUpdateStatus(true); }
  if(s.phase!=='done' && s.phase!=='failed') updDoneSeen=false;

  const busyPhase=['downloading','verifying','applying','restarting'].includes(s.phase);
  const btn=document.getElementById('upInstallBtn');
  if(btn){
    btn.disabled=busyPhase || !s.can_install;
    btn.innerHTML=busyPhase?'<span class="up-spin"></span>处理中…':'⬇️ 安装更新';
    btn.title=s.can_install?'':(s.has_update?'该版本未提供增量补丁包':'当前已是最新版本');
  }
  updShow('upRestartBtn', !!s.pending_restart && !s.busy && s.can_restart!==false);
  updShow('upRollbackBtn', !!s.rollback_available);

  const selM=document.getElementById('update_install_mode');
  const selW=document.getElementById('update_auto_window');
  if(selM && document.activeElement!==selM) selM.value=s.mode;
  if(selW && document.activeElement!==selW) selW.value=s.window;

  // 安装进行中持续轮询；否则停止
  if(busyPhase || s.pending_restart){ startUpdateInstallPolling(); }
  else stopUpdateInstallPolling();
}

function startUpdateInstallPolling(){
  if(updPolling) return;
  updPolling=true;
  const tick=async()=>{
    if(!updPolling) return;
    await loadUpdateInstallStatus();
    if(!updPolling) return;
    const s=updInstallCache||{};
    // 自动重启路径：守护线程空闲自动重启时用户没点过按钮，靠轮询发现 restarting
    // 阶段后挂上统一 watcher，恢复后才能自动刷新页面（旧版只有手动点重启才 watch）。
    if(s.phase==='restarting') watchRestartRecovery();
    // busy 阶段 1 秒一刷（补丁下载→覆盖通常几秒完成，4 秒会整段跳过）；
    // 待重启 / 空闲 4 秒一刷，避免无谓请求。
    const busy=['downloading','verifying','applying','restarting'].includes(s.phase);
    setTimeout(tick, busy?1000:4000);
  };
  setTimeout(tick, 1000);
}
function stopUpdateInstallPolling(){ updPolling=false; }

async function doInstallUpdate(){
  if(!confirm('将下载并安装增量补丁包。安装过程不会停止服务、不影响正在执行的任务；补丁装好后会在任务队列空闲时自动重启生效。\n\n确定继续吗？')) return;
  try{
    const r=await fetch('/api/admin/update-install',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
    const j=await r.json();
    toast(j.message||(j.ok?'已开始安装':'无法开始安装'), j.ok?'ok':'warning');
    // 竞态修复：收到 ok 后无条件先读一次状态、再启动轮询，不依赖首次读到的 phase。
    // 旧版首次读到 idle 就 stop 轮询，导致下载→校验→覆盖全程无进度。
    if(r.ok && j.ok){
      await loadUpdateInstallStatus();
      startUpdateInstallPolling();
    }
  }catch(e){ toast('请求失败，请稍后重试','warning'); }
}

async function doRestartUpdate(){
  try{
    const r=await fetch('/api/admin/update-restart',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
    const j=await r.json();
    if(!j.ok){ toast(j.message||'暂时无法重启','warning'); await loadUpdateInstallStatus(); return; }
    toast('应用正在重启，页面会自动检测恢复','ok');
    watchRestartRecovery();
  }catch(e){ toast('请求失败，请稍后重试','warning'); }
}

function watchRestartRecovery(doneMsg){
  if(updRestartWatch) return;
  updRestartWatch=true; updRestartTries=0;
  const startedAt=Date.now();
  const tick=async()=>{
    updRestartTries++;
    try{
      // 先读重启标记：只有 restarted_at 落在本次 watch 启动之后，才确认这次断连
      // 是「更新引起的重启」，避免把普通网络抖动误判成更新成功。
      const rs=await fetch('/api/system/restart-status',{cache:'no-store'});
      if(rs.ok){
        const m=await rs.json();
        const mt=m.restarted_at ? Date.parse(String(m.restarted_at).replace(' ','T')) : 0;
        if(m.ok && mt && mt>=startedAt-8000){
          updRestartWatch=false;
          toast(doneMsg||('应用已重启，当前版本 v'+(m.target_version||'')+'，更新已生效'),'ok');
          location.reload();   // 自动刷新：代码已更新，旧页面缓存的静态资源必须重新加载
          return;
        }
      }
      // 兜底：标记接口尚未恢复时，用版本状态判断（当前=最新即重启后已生效）
      const r=await fetch('/api/system/update-status',{cache:'no-store'});
      if(r.ok){
        const v=await r.json();
        if(updRestartTries>=3 && v.current_version && v.current_version===v.latest_version){
          updRestartWatch=false;
          toast(doneMsg||('应用已重启，当前版本 v'+v.current_version+'，更新已生效'),'ok');
          location.reload();
          return;
        }
      }
    }catch(e){ /* 服务重启中，继续等 */ }
    if(updRestartTries>40){ updRestartWatch=false; toast('等待超时，请刷新页面确认更新结果','warning'); return; }
    setTimeout(tick, 2000);
  };
  setTimeout(tick, 2500);
}

async function doRollbackUpdate(){
  if(!confirm('将还原到补丁安装前的程序文件（需重启生效）。确定继续吗？')) return;
  try{
    const r=await fetch('/api/admin/update-rollback',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
    const j=await r.json();
    toast(j.message||(r.ok?'已回滚':'回滚失败'), r.ok?'ok':'warning');
    await loadUpdateInstallStatus();
  }catch(e){ toast('请求失败，请稍后重试','warning'); }
}

async function saveUpdateInstallMode(){
  const m=document.getElementById('update_install_mode'), w=document.getElementById('update_auto_window');
  if(!m||!w) return;
  try{
    const r=await fetch('/api/admin/update-install-mode',{method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({mode:m.value,window:w.value})});
    if(!r.ok){ toast('保存失败（仅管理员可修改）','warning'); return; }
    const j=await r.json();
    if(updInstallCache){ updInstallCache.mode=j.mode; updInstallCache.mode_label=j.mode_label;
      updInstallCache.window=j.window; updInstallCache.window_label=j.window_label;
      renderUpdateInstall(); }
    toast('更新安装方式已保存','ok');
  }catch(e){ toast('请求失败，请稍后重试','warning'); }
}

/* ---------- 开发者微信：官方二维码图片 + 微信号两种方式（不再生成二维码） ----------
   微信加好友二维码本质是微信服务器签名的名片链接，第三方无法凭微信号反向生成；
   普通文本二维码扫码也只显示文字。因此仅提供：
   official(管理员上传官方图) 可扫码直接添加；text(仅微信号) 展示文字供复制搜索。 */
let devWechatCache = {wechat:'', has_wechat:false, qr_mode:'none',
                      qr_can_add:false, has_official:false};
function devQrUrl(){ return '/api/public/developer-qr.png?t=' + Date.now(); }
function devQrEmptyHtml(txt){
  return '<div class="dv-qr-empty">'+escapeHtml(txt).replace(/\n/g,'<br>')+'</div>';
}
function devQrImgFail(img){
  const p=img.parentNode;
  if(p) p.innerHTML=devQrEmptyHtml('二维码加载失败，请稍后刷新重试');
}
function devQrImgTag(){
  return '<img src="'+devQrUrl()+'" alt="开发者微信二维码" onerror="devQrImgFail(this)">';
}
const DEV_QR_MODE = {
  official:{badge:'✓ 微信官方名片码 · 扫码可直接添加', ok:true,
    desc:'这是开发者从微信「我的二维码」保存并上传的官方名片码。打开微信 →「扫一扫」扫描左侧二维码，即可直接进入添加好友页面。',
    tip:'打开微信 →「扫一扫」扫描上方二维码，即可直接添加开发者为好友。'},
  text:{badge:'微信号 · 复制后搜索添加', ok:false,
    desc:'开发者填写了微信号，未上传官方二维码：请复制下方微信号，到微信「添加朋友 → 搜索」中查找添加。若管理员上传微信官方二维码，访客即可扫码直接添加。',
    tip:'开发者未上传二维码。请复制下方微信号，到微信「添加朋友 → 搜索」中查找；也可通过邮箱联系开发者。'},
  none:{badge:'暂未设置微信联系方式', ok:false,
    desc:'开发者暂未设置微信联系方式，可通过上方邮箱联系。管理员可在「系统设置 → 全局设置 → 开发者微信」上传官方二维码或填写微信号。',
    tip:'开发者暂未设置微信，可点下方「发送邮件」通过 mekbo@qq.com 联系。'},
};
function renderDevContact(){
  const d=devWechatCache, mode=d.qr_mode||'none', info=DEV_QR_MODE[mode]||DEV_QR_MODE.none;
  const has=mode!=='none', canAdd=!!d.qr_can_add;
  const display = d.wechat || '';
  // 开发者说：仅 official 显示二维码图片；text / none 显示文字空态
  const box=document.getElementById('dvQrBox');
  if(box) box.innerHTML = mode==='official' ? devQrImgTag()
    : devQrEmptyHtml(mode==='text' ? '未上传微信二维码\n复制右侧微信号去微信搜索添加' : '开发者暂未设置微信二维码\n可通过上方邮箱联系');
  const modeEl=document.getElementById('dvQrMode');
  if(modeEl){ modeEl.className='dv-qr-mode '+(info.ok?'ok':'warn'); modeEl.textContent=info.badge; }
  const desc=document.getElementById('dvQrDesc');
  if(desc) desc.textContent=info.desc;
  const wid=document.getElementById('dvWxId');
  if(wid) wid.textContent = display || '暂未设置';
  const lab=document.getElementById('dvWxLabel');
  if(lab) lab.textContent = '微信号';
  const cp=document.getElementById('dvWxCopy');
  if(cp) cp.style.display = display ? '' : 'none';
  // 联系浮层
  const pbox=document.getElementById('wxQrBox');
  if(pbox) pbox.innerHTML = mode==='official' ? devQrImgTag()
    : devQrEmptyHtml(mode==='text' ? '开发者未上传微信二维码\n请复制下方微信号添加' : '开发者暂未设置微信\n请通过邮箱联系');
  const pid=document.getElementById('wxQrId');
  if(pid) pid.textContent = display || '暂未设置开发者微信';
  const pcp=document.getElementById('wxQrCopy');
  if(pcp) pcp.style.display = display ? '' : 'none';
  const tip=document.getElementById('wxQrTip');
  if(tip) tip.textContent=info.tip;
  // 全局设置（仅管理员可见）
  const inp=document.getElementById('developer_wechat');
  if(inp && document.activeElement!==inp) inp.value=d.wechat||'';
  const fh=document.getElementById('devQrFileHint');
  if(fh) fh.innerHTML = d.has_official
    ? '✅ 已上传微信官方二维码图片，访客<b>扫码可直接添加好友</b>；点「删除图片」可撤销。'
    : '未上传官方二维码图片；访客只能复制微信号后手动搜索添加。';
  const st=document.getElementById('devWxState');
  if(st){
    st.className='dv-wx-state'+(has?'':' off');
    st.innerHTML = has
      ? '当前状态：<b>'+escapeHtml(info.badge)+'</b> · '+(canAdd?'访客用微信扫一扫即可直接添加好友':'访客需复制微信号后到微信搜索添加')
      : '当前状态：<b>未设置</b> · 「开发者说」不显示微信联系方式';
  }
}
async function loadDevContact(){
  try{
    const r=await fetch('/api/public/developer-contact');
    if(!r.ok) return;
    devWechatCache=await r.json();
    renderDevContact();
  }catch(e){ /* 离线时不打断其它功能 */ }
}
async function saveDeveloperWechat(){
  const wx=(document.getElementById('developer_wechat').value||'').trim();
  if(!wx && !devWechatCache.has_official){
    toast('请填写微信号，或使用方式一上传微信二维码','warning'); return;
  }
  try{
    const r=await fetch('/api/admin/developer-contact',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({wechat:wx})});
    const j=await r.json().catch(()=>({}));
    if(!r.ok){ toast(j.detail||'保存失败（仅管理员可设置）','error'); return; }
    devWechatCache=j; renderDevContact();
    toast(j.qr_can_add ? '已保存，访客扫码可直接添加微信好友' : '已保存微信号，访客复制后可搜索添加', j.qr_can_add?'ok':'warning');
  }catch(e){ toast('保存失败，请稍后重试','error'); }
}
async function deleteDeveloperWechat(){
  if(!confirm('确认删除微信号？若已上传官方二维码图片，图片会保留（可在上方单独删除）。')) return;
  try{
    const r=await fetch('/api/admin/developer-contact',{method:'DELETE'});
    const j=await r.json().catch(()=>({}));
    if(!r.ok){ toast(j.detail||'删除失败（仅管理员可删除）','error'); return; }
    devWechatCache=j; renderDevContact();
    toast('已删除微信号','ok');
  }catch(e){ toast('删除失败，请稍后重试','error'); }
}
async function uploadDevQrImage(){
  const f=document.getElementById('dev_qr_file');
  if(!f || !f.files || !f.files[0]){ toast('请先选择微信官方二维码图片','warning'); return; }
  const file=f.files[0];
  if(file.size>3*1024*1024){ toast('图片不能超过 3MB','warning'); return; }
  const dataUrl=await new Promise((resolve,reject)=>{
    const rd=new FileReader(); rd.onload=()=>resolve(rd.result); rd.onerror=()=>reject(new Error('读取失败'));
    rd.readAsDataURL(file);
  }).catch(()=>null);
  if(!dataUrl){ toast('图片读取失败','error'); return; }
  toast('正在上传并校验二维码图片…','info');
  try{
    const r=await fetch('/api/admin/developer-qr-image',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({image:dataUrl})});
    const j=await r.json().catch(()=>({}));
    if(!r.ok){ toast(j.detail||'上传失败（仅管理员可上传）','error'); return; }
    devWechatCache=j; renderDevContact(); f.value='';
    toast('已上传微信官方二维码，访客扫码可直接添加好友','ok');
  }catch(e){ toast('上传失败，请稍后重试','error'); }
}
async function deleteDevQrImage(){
  if(!confirm('确认删除已上传的微信官方二维码图片？删除后访客只能复制微信号手动搜索添加。')) return;
  try{
    const r=await fetch('/api/admin/developer-qr-image',{method:'DELETE'});
    const j=await r.json().catch(()=>({}));
    if(!r.ok){ toast(j.detail||'删除失败（仅管理员可删除）','error'); return; }
    devWechatCache=j; renderDevContact();
    toast('已删除官方二维码图片','ok');
  }catch(e){ toast('删除失败，请稍后重试','error'); }
}
function openWxQr(){
  loadDevContact();
  const pop=document.getElementById('wxQrPop');
  if(pop) pop.style.display='flex';
}
function closeWxQr(){
  const pop=document.getElementById('wxQrPop');
  if(pop) pop.style.display='none';
}
async function copyDevWechat(){
  const w=devWechatCache.wechat||'';
  if(!w){ toast('开发者暂未设置微信','warning'); return; }
  try{ await navigator.clipboard.writeText(w); toast('已复制：'+w,'ok'); }
  catch(e){ toast('复制失败，请手动选中文字复制','warning'); }
}

async function saveUpdateCycle(){
  const sel=document.getElementById('update_check_cycle'); if(!sel) return;
  if(isGuest()){ toast('请先登录再修改更新周期','warning'); return; }
  try{
    const r=await fetch('/api/system/update-cycle',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({cycle:sel.value})});
    const j=await r.json().catch(()=>({}));
    if(!r.ok){ toast(j.detail||'保存失败','error'); return; }
    toast('已设置为「'+j.cycle_label+'」','ok');
    if(updateStatusCache){
      updateStatusCache.cycle=j.cycle;
      updateStatusCache.cycle_label=j.cycle_label;
      updateStatusCache.cycle_days=j.cycle_days;
      renderUpdateStatus();
    }
    loadUpdateStatus(false);   // 异步补充服务端最新状态（正在检查时自动跳过）
  }catch(e){ toast('保存失败，请稍后重试','error'); }
}

/* ---------- 配置加载/保存 ---------- */
async function loadConfig(){
  try{
    // 游客读公开最小配置；登录用户读自己的合并配置（身份由 Cookie 决定）
    const r = await fetch(isGuest() ? '/api/public/config' : '/api/config');
    cfgCache = await r.json();
    const un = document.getElementById('user_name');
    if(un) un.value = currentUser.username || '';
    const c = cfgCache, img = c.image||{};
    const g=(o,d)=> (o&&o[d]!==undefined)?o[d]:d;
    document.getElementById('space_root').value = c.space_root||'全部作品';
    document.getElementById('space_img_out').value = c.space_img_out||'OutPut_Image';
    document.getElementById('space_vid_out').value = c.space_vid_out||'OutPut_Video';
    // 作品根目录名系统锁定（任何用户含管理员均不可修改）
    const sr = document.getElementById('space_root');
    let lm = false;
    if(sr){ lm = !!(c.server&&c.server.lan_mode); sr.readOnly = true; sr.title='作品根目录由系统创建并锁定，不可修改'; }
    // 同步局域网模式到空间状态，并据此隐藏工作区本地上传入口（防御：spaceState 尚未初始化时不报错）
    try{ spaceState.lan = lm; applySpaceModeUI(); }catch(e){}
    // 我的空间上传限制回填
    document.getElementById('space_upload_max_files').value = c.space_upload_max_files||10;
    document.getElementById('space_upload_max_total_mb').value = c.space_upload_max_total_mb||200;
    const _sps = parseInt(c.space_page_size,10); document.getElementById('space_page_size').value = [10,20,50].includes(_sps)?_sps:10;
    // 空间配额默认值回填（仅管理员面板可见）
    const _qa = document.getElementById('space_quota_admin_gb');
    if(_qa){ _qa.value = c.space_quota_admin_gb||50;
      const _qu = document.getElementById('space_quota_user_gb'); if(_qu) _qu.value = c.space_quota_user_gb||10; }
    // 产物输出路径：系统自动填写（只读展示推导结果，不提交、不接受修改）
    const _oroot = c.space_root||'全部作品';
    document.getElementById('output_dir').value =
      '我的空间 / <账户> / ' + _oroot + ' / ' + (c.space_img_out||'OutPut_Image')
      + '（图片） · ' + (c.space_vid_out||'OutPut_Video') + '（视频）';
    // Live 图提取设置回填（未保存过时用面板默认值）
    const lv = c.live||{};
    document.getElementById('l_format').value = lv.format||'jpg';
    document.getElementById('l_quality').value = (lv.quality!==undefined)?lv.quality:90;
    document.getElementById('l_maxsize').value = (lv.max_size_mb!==undefined)?lv.max_size_mb:3;
    updateLiveStat();
    // 回填真实产物目录（位于「我的空间 / <账户>」之下）
    const spp = document.getElementById('spacePathPreview');
    if(spp) spp.textContent = '当前产物路径：我的空间 / <账户> / '
      + _oroot + ' / ' + (c.space_img_out||'OutPut_Image')
      + '（图片） · ' + (c.space_vid_out||'OutPut_Video') + '（视频）';
    document.getElementById('concurrency').value = c.concurrency||2;
    document.getElementById('max_concurrency').value = c.max_concurrency||5;
    document.getElementById('preview_count').value = (c.preview_count!==undefined)?c.preview_count:1;
    const uc=document.getElementById('update_check_cycle');
    if(uc) uc.value=['week','month','off'].includes(c.update_check_cycle)?c.update_check_cycle:'week';
    // 使用指南里的本地服务端口（仅登录用户可见，游客由 need-login 隐藏）
    const gp=document.getElementById('guidePort');
    if(gp) gp.textContent = c.port || 2026;
    document.getElementById('orig_enabled').checked = (c.originality_enabled!==false);
    document.getElementById('orig_k').value = (c.originality_k||2);
    clampConcurrency();
    document.getElementById('conv_enabled').checked = g(img.convert,'enabled');
    document.getElementById('conv_format').value = g(img.convert,'format');
    document.getElementById('conv_quality').value = g(img.convert,'quality');
    document.getElementById('conv_maxsize').value = g(img.convert,'max_size_mb');
    document.getElementById('crop_enabled').checked = g(img.crop,'enabled');
    document.getElementById('crop_mode').value = g(img.crop,'mode');
    document.getElementById('crop_fw').value = g(img.crop,'free_w');
    document.getElementById('crop_fh').value = g(img.crop,'free_h');
    document.getElementById('wm_enabled').checked = g(img.watermark,'enabled');
    document.getElementById('wm_mode').value = g(img.watermark,'mode') || 'cover';
    document.getElementById('wm_algorithm').value = g(img.watermark,'algorithm') || 'blur';
    var _fc = g(img.watermark,'fill_color') || '#FFFFFF';
    document.getElementById('wm_fill_color').value = _fc;
    document.getElementById('wm_fill_color_hex').value = _fc.toUpperCase();
    var _cs = g(img.watermark,'color_strength'); if(_cs===undefined || _cs===null || _cs==='') _cs=60;
    document.getElementById('wm_color_strength').value = _cs;
    document.getElementById('wmStrengthVal').textContent = _cs+'%';
    wmRegions = wmCloneRects(img.watermark && img.watermark.regions);
    wmPerFile = JSON.parse(JSON.stringify((img.watermark && img.watermark.per_file) || {}));
    wmOnModeChange(); wmRefreshRegionList();
    document.getElementById('rz_enabled').checked = g(img.resize,'enabled');
    document.getElementById('rz_mode').value = g(img.resize,'mode');
    document.getElementById('rz_value').value = g(img.resize,'value');
    document.getElementById('tx_enabled').checked = g(img.text,'enabled');
    // 文案优先从本地存储恢复（刷新不丢），否则回退到已保存配置
    const _savedC = localStorage.getItem('gy_tx_content');
    document.getElementById('tx_content').value = (_savedC !== null ? _savedC : (g(img.text,'content')||''));
    // 模板：先拉取列表，再回填已保存的 template_id
    await loadFonts();
    await loadTemplates();
    const savedTpl = (img.text&&img.text.template_id)||'';
    if(savedTpl) document.getElementById('tx_template').value = savedTpl;
    document.getElementById('crop_free_row').style.display = document.getElementById('crop_mode').value==='free'?'flex':'none';
    populateAiModelSelectors();
    matRefresh();
    updateEnabledSummary();
    loadNotifySettings();
  }catch(e){ console.warn(e); }
}
/* ---------- 任务完成通知：浏览器 + webhook ---------- */
let notifySettingsCache={};
async function loadNotifySettings(){
  try{
    const j=await (await fetch('/api/notify/config')).json();
    if(!j.ok) return;
    notifySettingsCache=j.settings||{};
    const s=notifySettingsCache;
    const b=document.getElementById('nf_browser'); if(b) b.checked=s.browser!==false;
    const adminBlock=document.getElementById('notifyAdminOnly');
    if(adminBlock) adminBlock.style.display=isAdmin()?'block':'none';
    if(isAdmin()){
      const w=document.getElementById('nf_webhook_on'); if(w) w.checked=!!s.webhook_enabled;
      const u=document.getElementById('nf_webhook_url'); if(u) u.value=s.webhook_url||'';
      const sec=document.getElementById('nf_webhook_secret'); if(sec) sec.value='';
      const ev=s.webhook_events||['done','failed'];
      const d=document.getElementById('nf_evt_done'); if(d) d.checked=ev.includes('done');
      const f=document.getElementById('nf_evt_failed'); if(f) f.checked=ev.includes('failed');
    }
    updateNotifyPermHint();
  }catch(e){}
}
function updateNotifyPermHint(){
  const el=document.getElementById('nf_permission_hint'); if(!el) return;
  if(typeof Notification==='undefined'){ el.textContent='当前浏览器不支持通知 API'; return; }
  el.textContent='授权状态：'+({granted:'已授权',denied:'已拒绝（需在浏览器设置中恢复）',default:'未授权'}[Notification.permission]||'未知');
}
async function requestNotifyPermission(){
  if(typeof Notification==='undefined'){ toast('当前浏览器不支持通知','warning'); return; }
  const p=await Notification.requestPermission();
  updateNotifyPermHint();
  const b=document.getElementById('nf_browser'); if(p==='granted'&&b) b.checked=true;
  toast(p==='granted'?'浏览器通知已授权':'未获得通知授权',p==='granted'?'ok':'warning');
}
const NC_LOCAL_KEY='lf_notify_local_v1', NC_SEEN_KEY='lf_notify_seen_v1';
function _ncLoad(key){ try{ return JSON.parse(localStorage.getItem(key)||'[]')||[]; }catch(e){ return []; } }
function _ncSave(key,val){ try{ localStorage.setItem(key,JSON.stringify(val)); }catch(e){} }
function ncPush(t){
  try{
    const rows=_ncLoad(NC_LOCAL_KEY);
    rows.unshift({task_id:t.id,label:t.label||t.id,status:t.status==='done'?'done':'failed',
      at:new Date().toISOString().slice(0,19),outputs:(t.outputs||[]).length,loc:true});
    _ncSave(NC_LOCAL_KEY,rows.slice(0,100)); updateNotifyBadge();
  }catch(e){}
}
function ncKey(x){ return String(x.task_id||'')+'|'+String(x.status||''); }
function ncUnread(){
  const seen=new Set(_ncLoad(NC_SEEN_KEY));
  const local=_ncLoad(NC_LOCAL_KEY);
  const keys=new Set(local.map(ncKey));
  return local.filter(x=>!seen.has(ncKey(x))).length;
}
function updateNotifyBadge(){
  const b=document.getElementById('notifyBadge'); if(!b) return;
  const n=ncUnread();
  b.style.display=n?'flex':'none'; b.textContent=n>99?'99+':String(n);
}
async function openNotifyCenter(){
  switchTool('notify');
}
// 汇总服务端 webhook 日志与浏览器本地通知，去重后按时间倒序
async function fetchNotifyItems(){
  let remote=[];
  try{
    const j=await (await fetch('/api/notify/log')).json();
    remote=(j.items||[]).map(x=>({index:x.index,task_id:x.task_id,label:x.label||x.task_id,
      status:x.status,at:x.at,ok:!!x.ok,error:x.error||'',http:x.http||'',webhook:true}));
  }catch(e){}
  const localRows=_ncLoad(NC_LOCAL_KEY);
  // 带上本地数组下标，删除时才能精确定位这一条（按 ncKey 会误删同类通知）
  const local=localRows.map((x,i)=>Object.assign({},x,{_localIndex:i,webhook:false}));
  const localKeys=new Set(localRows.map(ncKey));
  return remote.filter(x=>!localKeys.has(ncKey(x))).concat(local)
    .sort((a,b)=>String(b.at||'').localeCompare(String(a.at||'')));
}
async function loadNotifyCenter(){
  const box=document.getElementById('ncList'); if(!box) return;
  box.innerHTML='<div class="hint">加载中…</div>';
  const items=await fetchNotifyItems();
  if(!items.length){ box.innerHTML='<div class="hint" style="padding:8px">暂无通知记录。任务完成 / 失败后会显示在这里。</div>'; updateNotifyBadge(); return; }
  box.innerHTML=items.map(x=>{
    const isDone=x.status==='done'||x.status==='test';
    const cls=isDone?'ok':'bad';
    const text=isDone?'完成':(x.status==='failed'?'失败':esc(String(x.status||'')));
    const detail=x.webhook?(x.ok?('webhook HTTP '+esc(String(x.http||'200'))):('webhook 失败：'+esc(String(x.error||'')))):
      ('浏览器通知 · '+((x.outputs||0))+' 个成品');
    const retryBtn=(x.webhook&&!x.ok&&x.index!==undefined)?
      '<button class="lnk" onclick="retryNotify('+Number(x.index)+')">重发</button>':'';
    const delBtn=x._localIndex!==undefined
      ? '<button class="lnk" onclick="deleteNotifyLocal('+Number(x._localIndex)+')">删除</button>'
      : (x.index!==undefined
        ? '<button class="lnk" onclick="deleteNotifyRemote('+Number(x.index)+')">删除</button>' : '');
    return '<div class="nc-row"><span class="nc-kind '+cls+'">'+text+'</span>'+
      '<span class="nc-name" title="'+esc(String(x.label||''))+'">'+esc(String(x.label||x.task_id||''))+
      ' <span class="hint">'+detail+'</span></span>'+
      '<span class="nc-at">'+esc(String(x.at||'').replace('T',' ').slice(0,16))+'</span>'+retryBtn+delBtn+'</div>';
  }).join('');
  _ncSave(NC_SEEN_KEY,items.map(ncKey).slice(0,200)); updateNotifyBadge();
}
async function retryNotify(index){
  try{
    const r=await fetch('/api/notify/retry',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({index})});
    const j=await r.json().catch(()=>({}));
    toast(j.ok?('已重发，HTTP '+(j.http||'200')):('重发失败：'+(j.error||'未知原因')),j.ok?'ok':'error');
    await loadNotifyCenter();
    if(document.getElementById('npList')) await loadNotifyPanel();
  }catch(e){ toast('重发失败：'+e,'error'); }
}

/* ---------- 通知消息管理页：分页 / 单条删除 / 批量删除 ---------- */
let notifyPage=1, notifyPageSize=10, notifyRows=[], notifySelected=new Set();
function _notifyKey(x){ return x._localIndex!==undefined ? ('L'+x._localIndex) : ('R'+x.index); }
function _notifySyncBar(){
  const boxes=[...document.querySelectorAll('#npList input[data-nkey]')];
  const all=document.getElementById('npSelectAll');
  if(all){
    all.checked=boxes.length>0 && boxes.every(b=>b.checked);
    all.indeterminate=boxes.some(b=>b.checked)&&!all.checked;
  }
  const del=document.getElementById('npBatchDelete');
  if(del) del.disabled=notifySelected.size===0;
}
function onNotifyChange(key,on){
  if(on) notifySelected.add(key); else notifySelected.delete(key);
  _notifySyncBar();
}
function toggleNotifyAll(on){
  document.querySelectorAll('#npList input[data-nkey]').forEach(b=>{
    b.checked=on;
    if(on) notifySelected.add(b.dataset.nkey); else notifySelected.delete(b.dataset.nkey);
  });
  _notifySyncBar();
}
function changeNotifyPage(d){
  const pages=Math.max(1,Math.ceil(notifyRows.length/notifyPageSize));
  notifyPage=Math.max(1,Math.min(pages,notifyPage+d));
  renderNotifyPage();
}
function onNotifyPageSize(){
  notifyPageSize=parseInt(document.getElementById('npPageSize')?.value)||10;
  notifyPage=1; renderNotifyPage();
}
function renderNotifyPage(){
  const box=document.getElementById('npList'); if(!box) return;
  const pages=Math.max(1,Math.ceil(notifyRows.length/notifyPageSize));
  notifyPage=Math.min(notifyPage,pages);
  const info=document.getElementById('npPageInfo');
  if(info) info.textContent='第 '+notifyPage+' / '+pages+' 页 · 共 '+notifyRows.length+' 条';
  const prev=document.getElementById('npPrev'), next=document.getElementById('npNext');
  if(prev) prev.disabled=notifyPage<=1;
  if(next) next.disabled=notifyPage>=pages;
  const start=(notifyPage-1)*notifyPageSize;
  const page=notifyRows.slice(start,start+notifyPageSize);
  const visible=new Set(page.map(_notifyKey));
  notifySelected=new Set([...notifySelected].filter(k=>visible.has(k)));
  if(!page.length){
    box.innerHTML='<div class="hint" style="padding:8px">暂无通知记录。任务完成 / 失败后会显示在这里。</div>';
    _notifySyncBar(); updateNotifyBadge(); return;
  }
  box.innerHTML=page.map(x=>{
    const k=_notifyKey(x);
    const isDone=x.status==='done'||x.status==='test';
    const cls=isDone?'ok':'bad';
    const text=isDone?'完成':(x.status==='failed'?'失败':esc(String(x.status||'')));
    const detail=x.webhook?(x.ok?('webhook HTTP '+esc(String(x.http||'200'))):('webhook 失败：'+esc(String(x.error||'')))):
      ('浏览器通知 · '+((x.outputs||0))+' 个成品');
    const retryBtn=(x.webhook&&!x.ok&&x.index!==undefined)?
      '<button class="lnk" onclick="retryNotify('+Number(x.index)+')">重发</button>':'';
    return '<div class="recycle-row">'+
      '<input type="checkbox" data-nkey="'+esc(k)+'"'+(notifySelected.has(k)?' checked':'')+' onchange="onNotifyChange(this.dataset.nkey,this.checked)">'+
      '<span class="nc-kind '+cls+'">'+text+'</span>'+
      '<span class="recycle-name" title="'+esc(String(x.label||''))+'">'+esc(String(x.label||x.task_id||''))+
      ' <span class="hint">'+detail+'</span></span>'+
      '<span class="recycle-time">'+esc(String(x.at||'').replace('T',' ').slice(0,16))+'</span>'+retryBtn+
      '<button class="lnk" data-nkey="'+esc(k)+'" onclick="deleteNotifyOne(this.dataset.nkey)">删除</button></div>';
  }).join('');
  _notifySyncBar();
  _ncSave(NC_SEEN_KEY,notifyRows.map(ncKey).slice(0,200));
  updateNotifyBadge();
}
async function loadNotifyPanel(){
  const box=document.getElementById('npList'); if(!box) return;
  box.innerHTML='<div class="hint">加载中…</div>';
  notifyRows=await fetchNotifyItems();
  renderNotifyPage();
}
function deleteNotifyLocal(i){
  const rows=_ncLoad(NC_LOCAL_KEY);
  const row=rows[Number(i)]; if(!row) return;
  const key=ncKey(row);
  rows.splice(Number(i),1); _ncSave(NC_LOCAL_KEY,rows);
  _ncSave(NC_SEEN_KEY,_ncLoad(NC_SEEN_KEY).filter(k=>k!==key));
  updateNotifyBadge();
  if(document.getElementById('npList')) loadNotifyPanel(); else loadNotifyCenter();
}
async function deleteNotifyRemote(index){
  try{
    const r=await fetch('/api/notify/delete',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({index:Number(index)})});
    const j=await r.json().catch(()=>({}));
    if(!r.ok||!j.ok){ toast('删除失败：'+(j.error||'未知原因'),'error'); return; }
    if(document.getElementById('npList')) await loadNotifyPanel(); else await loadNotifyCenter();
  }catch(e){ toast('删除失败：'+e,'error'); }
}
async function deleteNotifyOne(key){
  const x=notifyRows.find(r=>_notifyKey(r)===key);
  if(!x) return;
  if(x._localIndex!==undefined){ deleteNotifyLocal(x._localIndex); return; }
  if(x.index!==undefined) await deleteNotifyRemote(x.index);
}
async function batchDeleteNotify(){
  const picked=notifyRows.filter(r=>notifySelected.has(_notifyKey(r)));
  if(!picked.length){ toast('请先勾选要删除的通知','warning'); return; }
  if(!confirm('确定删除选中的 '+picked.length+' 条通知吗？此操作不可恢复。')) return;
  const localIdx=picked.filter(x=>x._localIndex!==undefined).map(x=>x._localIndex).sort((a,b)=>b-a);
  const remoteIdx=picked.filter(x=>x.index!==undefined).map(x=>x.index);
  if(localIdx.length){
    const rows=_ncLoad(NC_LOCAL_KEY);
    localIdx.forEach(i=>rows.splice(i,1));
    _ncSave(NC_LOCAL_KEY,rows);
    const gone=new Set(picked.filter(x=>x._localIndex!==undefined).map(ncKey));
    _ncSave(NC_SEEN_KEY,_ncLoad(NC_SEEN_KEY).filter(k=>!gone.has(k)));
  }
  if(remoteIdx.length){
    try{
      await fetch('/api/notify/delete-batch',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({indices:remoteIdx})});
    }catch(e){}
  }
  notifySelected.clear(); updateNotifyBadge();
  await loadNotifyPanel();
  toast('已删除 '+picked.length+' 条通知','ok');
}
async function clearNotifyAll(){
  if(!confirm('确定清空全部通知历史吗？此操作不可恢复。')) return;
  try{ await fetch('/api/notify/clear',{method:'POST'}); }catch(e){}
  _ncSave(NC_LOCAL_KEY,[]); _ncSave(NC_SEEN_KEY,[]);
  notifySelected.clear(); notifyPage=1;
  updateNotifyBadge();
  if(document.getElementById('ncList')) await loadNotifyCenter();
  if(document.getElementById('npList')) await loadNotifyPanel();
  toast('通知历史已清空','ok');
}
function browserNotify(t){
  try{
    ncPush(t);
    if(typeof Notification==='undefined'||Notification.permission!=='granted') return;
    if(notifySettingsCache.browser===false) return;
    const done=t.status==='done';
    const n=new Notification(done?'✅ 任务完成':'❌ 任务失败',{
      body:String(t.label||t.id)+' · '+((t.outputs||[]).length)+' 个成品',
      tag:'lf-'+t.id, icon:'/static/favicon.ico'
    });
    setTimeout(()=>{try{n.close();}catch(e){}},15000);
  }catch(e){}
}
async function saveNotifyConfig(){
  const payload={
    browser:!!document.getElementById('nf_browser')?.checked,
    webhook_enabled:!!document.getElementById('nf_webhook_on')?.checked,
    webhook_url:(document.getElementById('nf_webhook_url')?.value||'').trim(),
    webhook_secret:(document.getElementById('nf_webhook_secret')?.value||'').trim(),
    webhook_events:[...(document.getElementById('nf_evt_done')?.checked?['done']:[]),
                    ...(document.getElementById('nf_evt_failed')?.checked?['failed']:[])],
  };
  try{
    const j=await (await fetch('/api/notify/config',{method:'POST',
      headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)})).json();
    document.getElementById('nf_result').textContent=j.ok?'通知设置已保存':'保存失败：'+(j.error||'');
    toast(j.ok?'通知设置已保存':'保存失败',j.ok?'ok':'error');
    if(j.ok) loadNotifySettings();
  }catch(e){ toast('保存失败：'+e,'error'); }
}
async function testWebhook(){
  try{
    const j=await (await fetch('/api/notify/test',{method:'POST'})).json();
    document.getElementById('nf_result').textContent=j.ok?('测试成功，HTTP '+j.http):('测试失败：'+(j.error||''));
    toast(j.ok?'webhook 测试成功':'webhook 测试失败',j.ok?'ok':'error');
  }catch(e){ toast('测试失败：'+e,'error'); }
}

/* ---------- 一键备份与恢复（管理员） ---------- */
function _downloadBlob(blob,name){
  const a=document.createElement('a'); a.href=URL.createObjectURL(blob);
  a.download=name; document.body.appendChild(a); a.click();
  URL.revokeObjectURL(a.href); a.remove();
}
const BKP_JOB_KEY='lf_backup_job_v1';
let _bkpJob=null, _bkpPolling=false, _bkpStartedAt=0, _bkpRunToken=0;
let backupFilesPage=1, backupFilesPageSize=10, backupFilesPages=1;
function _bkpElapsed(){
  const s=Math.max(0,Math.floor((Date.now()-_bkpStartedAt)/1000));
  return s<60?(s+' 秒'):(Math.floor(s/60)+' 分 '+(s%60)+' 秒');
}
function _bkpNotify(title,body){
  toast(title, /失败|失效/.test(title)?'error':'ok');
  try{
    if(typeof Notification==='undefined'||Notification.permission!=='granted'||notifySettingsCache.browser===false) return;
    const n=new Notification(title,{body:String(body||''),tag:'lf-backup',icon:'/static/favicon.ico'});
    setTimeout(()=>{try{n.close();}catch(e){}},15000);
  }catch(e){}
}
function _bkpShow(title,note){
  _bkpStartedAt=Date.now();
  document.getElementById('backupJobBox').style.display='block';
  document.getElementById('backupJobTitle').textContent=title||'正在处理备份…';
  document.getElementById('backupJobNote').textContent=note||'任务在后台执行，可继续使用其它功能；完成后会发送通知。';
  document.getElementById('backupJobBar').style.width='0%';
  document.getElementById('backupJobPct').textContent='0%';
  document.getElementById('backupJobStage').textContent='准备中…';
  document.getElementById('backupDownloadBtn').style.display='none';
}
function _bkpSet(p){
  const pct=Math.max(0,Math.min(100,Number(p.percent)||0));
  document.getElementById('backupJobBar').style.width=pct+'%';
  document.getElementById('backupJobPct').textContent=pct+'%';
  document.getElementById('backupJobStage').textContent=(p.stage||'处理中…')+' · 已用时 '+_bkpElapsed();
}
function _bkpPersist(){
  try{ if(_bkpJob) localStorage.setItem(BKP_JOB_KEY,JSON.stringify(_bkpJob)); else localStorage.removeItem(BKP_JOB_KEY); }catch(e){}
}
function _bkpActive(){ return !!(_bkpJob&&!_bkpJob.done); }
function _bkpBegin(op,kind,filename){
  _bkpJob={op:op,kind:kind,filename:filename||'',done:false,notified:false,started_at:Date.now()};
  _bkpStartedAt=_bkpJob.started_at;
  _bkpShow(kind==='export'?'正在导出完整备份…':'正在从备份恢复…');
  _bkpPersist();
}
/* 通用轮询：不设固定次数上限。大备份可能超过十分钟，前端超时不代表后台停止。
   返回 {ok:true,...progress} 终态；仅服务端明确失败/过期时返回 {ok:false,error}。 */
async function pollBackupOp(op,token=0){
  while(true){
    if(token && token!==_bkpRunToken) return {ok:false,error:'已取消',cancelled:true};
    let j;
    try{
      const r=await fetch('/api/backup/progress?op='+encodeURIComponent(op));
      j=await r.json();
    }catch(e){
      document.getElementById('backupJobStage').textContent='连接中断，正在重连（后台任务不会被取消）· 已用时 '+_bkpElapsed();
      await new Promise(r=>setTimeout(r,1500)); continue;
    }
    if(!j.ok){
      const err=typeof j.error==='object'?(j.error&&j.error.message):j.error;
      return {ok:false,error:err||'操作不存在或已过期'};
    }
    _bkpSet(j);
    if(j.done){
      if(j.error) return {ok:false,error:j.error};
      return {ok:true,result:j.result||{},file:j.file||''};
    }
    await new Promise(r=>setTimeout(r,700));
  }
}
async function _bkpRun(job){
  if(_bkpPolling) return;
  _bkpPolling=true;
  const token=++_bkpRunToken;
  const res=await pollBackupOp(job.op,token);
  if(token!==_bkpRunToken) return;
  _bkpPolling=false;
  if(!res.ok){
    job.done=true; job.error=res.error; _bkpPersist();
    document.getElementById('backupJobTitle').textContent='备份任务失败';
    document.getElementById('backupJobStage').textContent=res.error;
    document.getElementById('backupResult').textContent='操作失败：'+res.error;
    if(!job.notified){ job.notified=true; _bkpPersist(); _bkpNotify('备份任务失败',res.error); }
    return;
  }
  job.done=true; job.result=res.result; job.notified=true; _bkpPersist();
  const isExport=job.kind==='export';
  document.getElementById('backupJobTitle').textContent=isExport?'备份已完成':'恢复已完成';
  document.getElementById('backupJobBar').style.width='100%';
  document.getElementById('backupJobPct').textContent='100%';
  document.getElementById('backupJobStage').textContent='已完成 · 已用时 '+_bkpElapsed();
  if(isExport){
    const r=job.result||{};
    job.filename=r.filename||job.filename;
    document.getElementById('backupDownloadBtn').style.display='inline-block';
    document.getElementById('backupResult').textContent='备份已生成：'+(job.filename||'')+'，大小 '+((r.bytes||0)/1048576).toFixed(1)+' MB，SHA256：'+(r.sha256||'');
    _bkpNotify('完整备份已完成','可点击「下载备份文件」保存到本地。');
    loadBackupFiles();
  }else{
    const r=job.result||{};
    let msg='恢复成功：写入 '+r.written+' 个文件，回滚点 '+r.rollback;
    if(Number(r.owner_mapped||0)) msg+='；已迁移 '+r.owner_mapped+' 个账号归属';
    if((r.accounts_created||[]).length) msg+='；已补建账号：'+(r.accounts_created||[]).join('、');
    const tp=r.temp_passwords||{};
    const tpkeys=Object.keys(tp);
    if(tpkeys.length) msg+='；临时密码（请尽快修改）：'+tpkeys.map(k=>k+'='+tp[k]).join('，');
    msg+='；请点击「🔁 重启系统」使恢复内容生效';
    document.getElementById('backupResult').textContent=msg;
    _bkpNotify('备份恢复已完成','请点击「重启系统」使恢复内容生效。');
  }
}
function resumeBackupJob(){
  if(!isAdmin()) return;
  if(!_bkpJob){
    try{ _bkpJob=JSON.parse(localStorage.getItem(BKP_JOB_KEY)||'null'); }catch(e){ _bkpJob=null; }
  }
  if(!_bkpJob){ loadBackupFiles(); return; }
  _bkpStartedAt=Number(_bkpJob.started_at)||Date.now();
  _bkpShow(_bkpJob.kind==='export'?'完整备份任务':'备份恢复任务','已恢复后台任务连接；可继续使用其它功能。');
  if(_bkpJob.done){
    const r=_bkpJob.result||{};
    document.getElementById('backupJobTitle').textContent=_bkpJob.error?'备份任务失败':(_bkpJob.kind==='export'?'备份已完成':'恢复已完成');
    document.getElementById('backupJobBar').style.width=_bkpJob.error?'0%':'100%';
    document.getElementById('backupJobPct').textContent=_bkpJob.error?'—':'100%';
    document.getElementById('backupJobStage').textContent=_bkpJob.error||'已完成';
    if(!_bkpJob.error&&_bkpJob.kind==='export') document.getElementById('backupDownloadBtn').style.display='inline-block';
    if(r.sha256) document.getElementById('backupResult').textContent=(r.filename?r.filename+' · ':'')+'备份大小 '+((r.bytes||0)/1048576).toFixed(1)+' MB，SHA256：'+r.sha256;
  }else{
    _bkpRun(_bkpJob);
  }
  loadBackupFiles();
}
async function exportBackup(){
  if(_bkpActive()){ toast('已有备份任务在后台执行，请等待完成','info'); return; }
  if(!confirm('导出完整备份？\n\n包含空间、配置、任务记录、模板与工程快照；模型密钥需单独导出。')) return;
  try{
    const j=await (await fetch('/api/backup/export',{method:'POST'})).json();
    if(!j.ok){ toast(j.error?.message||j.error||'提交导出失败','error'); return; }
    _bkpBegin(j.op,'export','');
    _bkpRun(_bkpJob);
  }catch(e){ toast('提交导出失败：'+e,'error'); }
}
function downloadBackupFile(name){
  if(!name) return;
  const a=document.createElement('a');
  a.href='/api/backup/file-download?name='+encodeURIComponent(name);
  a.download=name; document.body.appendChild(a); a.click(); a.remove();
}
function downloadBackup(){
  if(!_bkpJob||!_bkpJob.done||_bkpJob.kind!=='export') return;
  const n=_bkpJob.filename||(_bkpJob.result&&_bkpJob.result.filename)||'';
  if(/^backup_full_[0-9a-f]{32}\.zip$/.test(n)){ downloadBackupFile(n); return; }
  // 旧版任务或文件名缺失：改走 op 下载通道（同一服务进程内有效）
  const a=document.createElement('a');
  a.href='/api/backup/download?op='+encodeURIComponent(_bkpJob.op);
  a.download=n||'LightFrame_Backup.zip'; document.body.appendChild(a); a.click(); a.remove();
}
async function loadBackupFiles(){
  const box=document.getElementById('backupFileList'); if(!box) return;
  box.innerHTML='<div class="hint">加载中…</div>';
  try{
    const j=await (await fetch('/api/backup/files?page='+backupFilesPage+'&page_size='+backupFilesPageSize)).json();
    if(!j.ok){ box.innerHTML='<div class="hint">加载失败：'+esc(j.error||'未知错误')+'</div>'; return; }
    backupFilesPage=j.page; backupFilesPages=j.pages;
    document.getElementById('backupFilePageInfo').textContent='第 '+j.page+' / '+j.pages+' 页 · 共 '+j.total+' 个';
    document.getElementById('backupFilePrev').disabled=j.page<=1;
    document.getElementById('backupFileNext').disabled=j.page>=j.pages;
    if(!j.items.length){ box.innerHTML='<div class="hint">暂无备份文件。</div>'; return; }
    box.innerHTML=j.items.map(f=>'<div class="recycle-row">'+
      '<span class="recycle-name" title="'+esc(f.name)+'">'+esc(f.name)+'</span>'+
      '<span class="recycle-time">备份时间 '+esc(String(f.modified_at||'').replace('T',' '))+'</span>'+
      '<span class="recycle-time">'+((Number(f.bytes)||0)/1048576).toFixed(1)+' MB</span>'+
      '<button class="btn-ghost btn-sm" onclick="downloadBackupFile(\''+esc(f.name)+'\')">下载</button>'+
      '<button class="btn-ghost btn-sm" onclick="deleteBackupToRecycle(\''+esc(f.name)+'\')" style="color:#e5484d">删除</button>'+
      '</div>').join('');
  }catch(e){ box.innerHTML='<div class="hint">加载失败：'+esc(String(e))+'</div>'; }
}
/* 删除只是移入回收站；彻底删除统一在「系统设置 → 回收站」里操作 */
async function deleteBackupToRecycle(name){
  if(!name) return;
  if(!confirm('把该备份文件移入回收站？\n\n文件不会立即删除，可在「系统设置 → 回收站」恢复或彻底删除。')) return;
  try{
    const j=await (await fetch('/api/backup/files/recycle',{method:'POST',
      headers:{'Content-Type':'application/json'},body:JSON.stringify({name})})).json();
    toast(j.ok?'已移入回收站':(j.error||'删除失败'),j.ok?'ok':'error');
    await loadBackupFiles();
    if(typeof loadRecycleList==='function') loadRecycleList();
  }catch(e){ toast('删除失败：'+e,'error'); }
}
/* 恢复备份 / 导入密钥后一键重启系统：复用更新引擎的 detached 助手 + 自动拉起 */
async function restartSystem(){
  if(!confirm('重启系统？\n\n服务会短暂中断并自动拉起，页面会自动检测恢复。\n恢复备份 / 导入模型密钥后请执行此操作使其生效。')) return;
  try{
    const r=await fetch('/api/admin/system-restart',{method:'POST',
      headers:{'Content-Type':'application/json'},body:'{}'});
    const j=await r.json();
    if(!j.ok){ toast(j.message||'暂时无法重启','warning'); return; }
    toast('系统正在重启，页面会自动检测恢复','ok');
    watchRestartRecovery('系统已重启，页面已恢复连接');
  }catch(e){ toast('请求失败，请稍后重试','warning'); }
}
async function loadStorageHealth(){
  const box=document.getElementById('storageHealthBox'); if(!box) return;
  box.innerHTML='<div class="hint">正在扫描目录与产物引用…</div>';
  try{
    const j=await (await fetch('/api/backup/storage-health')).json();
    if(!j.ok){ box.innerHTML='<div class="hint">扫描失败：'+esc(j.error||'未知原因')+'</div>'; return; }
    const h=j.health||{};
    const rows=(h.groups||[]).map(g=>'<div class="recycle-row"><span class="recycle-name">'+esc(g.name)+'</span><span class="recycle-time">'+_bkpHuman(g.bytes)+' · '+(g.files||0)+' 文件</span></div>');
    rows.push('<div class="recycle-row"><span class="recycle-name">备份文件目录</span><span class="recycle-time">'+_bkpHuman((h.exports||{}).bytes)+' · '+((h.exports||{}).files||0)+' 文件</span></div>');
    rows.push('<div class="recycle-row"><span class="recycle-name">备份回收站</span><span class="recycle-time">'+_bkpHuman((h.recycle||{}).bytes)+' · '+((h.recycle||{}).files||0)+' 文件</span></div>');
    rows.push('<div class="recycle-row"><span class="recycle-name">预检暂存</span><span class="recycle-time">'+_bkpHuman((h.plan_staging||{}).bytes)+' · '+((h.plan_staging||{}).files||0)+' 文件</span></div>');
    if(h.orphan_count){
      rows.push('<div class="hint" style="margin:8px 0 4px;color:#c47f00">发现 '+h.orphan_count+' 个孤儿产物（'+_bkpHuman(h.orphan_bytes)+'），通常是「批量清除」只删任务记录、文件保留所致：</div>');
      rows.push('<div class="hint" style="line-height:1.7">'+(h.orphan_sample||[]).map(x=>esc(x.path)+' · '+_bkpHuman(x.bytes)).join('<br>')+'</div>');
    }else{
      rows.push('<div class="hint" style="margin-top:8px;color:#2e7d32">✓ 未发现孤儿产物</div>');
    }
    box.innerHTML=rows.join('');
  }catch(e){ box.innerHTML='<div class="hint">扫描失败：'+esc(String(e))+'</div>'; }
}
function onBackupFilePageSize(){ backupFilesPageSize=parseInt(document.getElementById('backupFilePageSize').value)||10; backupFilesPage=1; loadBackupFiles(); }
function changeBackupFilePage(d){ backupFilesPage=Math.max(1,Math.min(backupFilesPages,backupFilesPage+d)); loadBackupFiles(); }
async function exportSecrets(){
  if(!confirm('导出模型密钥文件？\n\n该文件含明文密钥，请妥善保管，不要随主备份传播。')) return;
  try{
    const r=await fetch('/api/backup/secrets');
    if(!r.ok){ const j=await r.json().catch(()=>({})); toast(j.error||'导出失败','error'); return; }
    _downloadBlob(await r.blob(),'LightFrame_Secrets.json');
    toast('密钥文件已导出，请妥善保管','ok');
  }catch(e){ toast('导出失败：'+e,'error'); }
}
let _bkpPlanToken='';
function _bkpHuman(n){ n=Number(n)||0; return n>=1073741824?(n/1073741824).toFixed(2)+' GB':(n>=1048576?(n/1048576).toFixed(1)+' MB':Math.ceil(n/1024)+' KB'); }
function closeBkpPlan(){
  document.getElementById('bkpPlanMask').style.display='none';
  _bkpPlanToken='';
}
async function restoreBackupFile(input){
  const f=input.files&&input.files[0]; if(!f) return; input.value='';
  if(_bkpActive()){ toast('已有备份任务在后台执行，请等待完成','info'); return; }
  document.getElementById('bkpPlanBody').textContent='正在上传并读取备份清单，请稍候…';
  document.getElementById('bkpPlanDetail').innerHTML='';
  document.getElementById('bkpPlanConfirm').disabled=true;
  document.getElementById('bkpPlanMask').style.display='flex';
  try{
    const fd=new FormData(); fd.append('file',f,f.name);
    const j=await (await fetch('/api/backup/plan',{method:'POST',body:fd})).json();
    if(!j.ok){
      closeBkpPlan();
      document.getElementById('backupResult').textContent='预检失败：'+(j.error||'');
      toast(j.error||'预检失败','error'); return;
    }
    _bkpPlanToken=j.token||'';
    _bkpRenderPlan(j.plan||{});
    document.getElementById('bkpPlanConfirm').disabled=false;
  }catch(e){
    closeBkpPlan(); toast('预检失败：'+e,'error');
  }
}
function _bkpRenderPlan(p){
  const esc2=window.esc?esc:(s=>String(s));
  const rows=[];
  rows.push('<div class="hint" style="margin:0 0 8px">备份时间：<b>'+esc2(String(p.created_at||'').replace('T',' '))+'</b> · 共 <b>'+(p.file_count||0)+'</b> 个文件 · <b>'+_bkpHuman(p.bytes)+'</b></div>');
  rows.push('<div class="hint" style="margin:0 0 8px">导出目录：'+esc2(String(p.old_base||'（早期备份包未记录）'))+'</div>');
  rows.push('<div class="hint" style="margin:0 0 10px">恢复目录：<b>'+esc2(String(p.target_base||''))+'</b>'+(p.need_remap?' · <span style="color:#c47f00">将重映射 '+((p.remap_count)||0)+' 个文本文件中的路径</span>':' · 同机恢复')+'</div>');
  if(p.conflict_count){
    rows.push('<div style="color:#c0392b;font-weight:700;margin-bottom:4px">将覆盖 '+p.conflict_count+' 个现有文件（'+_bkpHuman(p.conflict_bytes)+'）：</div>');
    rows.push('<div class="hint" style="margin:0 0 10px;line-height:1.7">'+(p.conflict_sample||[]).map(x=>esc2(String(x.path||''))).join('<br>')+((p.conflict_count>(p.conflict_sample||[]).length)?'<br>… 其余略':'')+'</div>');
  }else{
    rows.push('<div class="hint" style="margin:0 0 10px;color:#2e7d32">✓ 没有会被覆盖的现有文件</div>');
  }
  const g=p.groups||[];
  if(g.length){
    rows.push('<div style="font-weight:700;margin-bottom:4px">备份内容：</div>');
    rows.push('<div class="hint" style="margin:0 0 10px;line-height:1.7">'+g.map(x=>esc2(x.name)+' · '+(x.files||0)+' 文件 · '+_bkpHuman(x.bytes)).join('<br>')+'</div>');
  }
  const op=p.owner_plan||{};
  const oe=op.entries||[];
  if(oe.length){
    rows.push('<div style="font-weight:700;margin-bottom:4px;color:#c47f00">账号归属迁移（按用户名匹配当前账号，旧数据不会被当作身份凭据）：</div>');
    rows.push('<div class="hint" style="margin:0 0 10px;line-height:1.7">'+oe.map(x=>esc2(String(x.username||'旧账号'))+'：'+esc2(String(x.old_id||''))+' → '+esc2(String(x.new_id||''))).join('<br>')+'</div>');
  }
  if((op.missing_accounts||[]).length){
    rows.push('<div class="hint" style="margin:0 0 10px;color:#c47f00">将补建备份中的账号：'+(op.missing_accounts||[]).map(x=>esc2(String(x))).join('、')+'</div>');
  }
  if(p.unsafe_count){
    rows.push('<div style="color:#c0392b;font-weight:700;margin-bottom:6px">⚠ 有 '+p.unsafe_count+' 个越界条目将被跳过</div>');
  }
  rows.push('<div style="font-weight:700;margin-bottom:4px">提示：</div>');
  rows.push('<ul class="hint" style="margin:0;padding-left:18px;line-height:1.7">'+(p.warnings||[]).map(x=>'<li>'+esc2(String(x))+'</li>').join('')+'</ul>');
  document.getElementById('bkpPlanBody').innerHTML='确认以下预检结果；确认前<b>不会写入任何数据</b>。';
  document.getElementById('bkpPlanDetail').innerHTML=rows.join('');
}
async function confirmBkpRestore(){
  const btn=document.getElementById('bkpPlanConfirm'); if(btn.disabled) return;
  btn.disabled=true;
  const token=_bkpPlanToken;
  closeBkpPlan();
  _bkpShow('正在提交恢复…','备份文件已在预检时上传，后台将校验、生成回滚点并覆盖，可继续使用其它功能。');
  document.getElementById('backupJobStage').textContent='正在提交恢复任务…';
  try{
    const fd=new FormData(); if(token) fd.append('token',token);
    const j=await (await fetch('/api/backup/restore',{method:'POST',body:fd})).json();
    if(!j.ok){ document.getElementById('backupJobBox').style.display='none'; document.getElementById('backupResult').textContent='恢复失败：'+(j.error||''); toast(j.error||'提交恢复失败','error'); return; }
    _bkpBegin(j.op,'restore','');
    _bkpRun(_bkpJob);
  }catch(e){ document.getElementById('backupJobBox').style.display='none'; toast('恢复失败：'+e,'error'); }
}
async function importSecretsFile(input){
  const f=input.files&&input.files[0]; if(!f) return; input.value='';
  if(!confirm('导入模型密钥文件？将覆盖现有 config/secrets.json（会自动备份旧文件）；\n若文件内含模型定义，会一并迁移到当前账号，重启后生效。')) return;
  try{
    const fd=new FormData(); fd.append('file',f,f.name);
    const j=await (await fetch('/api/backup/secrets',{method:'POST',body:fd})).json();
    if(j.ok){
      let msg=j.message||'密钥已导入，请重启服务';
      if(Number(j.models_imported||0)) msg+='（模型 '+j.models_imported+' 个）';
      toast(msg,'ok');
      for(const w of (j.warnings||[])) toast(String(w),'info');
    }else{
      toast(j.error||'导入失败','error');
    }
  }catch(e){ toast('导入失败：'+e,'error'); }
}

function collectImage(){
  return {
    convert:{enabled:document.getElementById('conv_enabled').checked,
      format:document.getElementById('conv_format').value,
      quality:parseInt(document.getElementById('conv_quality').value)||90,
      max_size_mb:parseFloat(document.getElementById('conv_maxsize').value)||3},
    crop:{enabled:document.getElementById('crop_enabled').checked,
      mode:document.getElementById('crop_mode').value,
      free_w:parseInt(document.getElementById('crop_fw').value)||0,
      free_h:parseInt(document.getElementById('crop_fh').value)||0},
    watermark:{enabled:document.getElementById('wm_enabled').checked,
      mode:document.getElementById('wm_mode').value,
      algorithm:document.getElementById('wm_algorithm').value,
      fill_color:document.getElementById('wm_fill_color').value || '#FFFFFF',
      color_strength:parseInt(document.getElementById('wm_color_strength').value)||0,
      regions:wmCloneRects(wmRegions),
      per_file:JSON.parse(JSON.stringify(wmPerFile||{}))},
    resize:{enabled:document.getElementById('rz_enabled').checked,
      mode:document.getElementById('rz_mode').value,
      value:parseInt(document.getElementById('rz_value').value)||0},
    text:{enabled:document.getElementById('tx_enabled').checked,
      template_id:document.getElementById('tx_template').value,
      // 下拉文本带共享标识前缀，任务配置里只存模板「纯名称」，避免标识混进操作标签
      template_name:((window.__textTplList||[]).find(x=>x.id===document.getElementById('tx_template').value)||{}).name
        || (document.getElementById('tx_template').selectedOptions[0]||{}).textContent || '',
      content:document.getElementById('tx_content').value},
  };
}
/* 并发：并发数不得超过最高限制；改动上限时同步收敛输入框 */
function clampConcurrency(){
  const mx = document.getElementById('max_concurrency'), cc = document.getElementById('concurrency');
  if(!mx || !cc) return;
  const ceiling = Math.max(1, Math.min(16, parseInt(mx.value,10)||5));
  const cur = Math.max(1, parseInt(cc.value,10)||2);
  cc.max = ceiling;
  if(cur > ceiling){ cc.value = ceiling; }
  const hint = document.getElementById('concurrencyHint');
  if(hint) hint.textContent =
    `全局同时执行 ${Math.min(cur,ceiling)} 个任务（图片 / 视频 / Live 通用）；本机与在线用户共用此设置，`+
    `超出的任务按提交顺序先进先出排队，有任务完成即自动补位，任务管理里可看「我的排队数 / 前面有 xx 位排队」。`+
    `最高并发限制 ${ceiling}，并发数不会超过该值；保存后即时生效、无需重启。`;
}
function configPatch(){
  return {
    concurrency: Math.max(1, parseInt(document.getElementById('concurrency').value,10)||2),
    max_concurrency: Math.max(1, parseInt(document.getElementById('max_concurrency').value,10)||5),
    preview_count: Math.max(1, Math.min(6, parseInt(document.getElementById('preview_count').value,10)||1)),
    space_img_out: document.getElementById('space_img_out').value.trim() || 'OutPut_Image',
    space_vid_out: document.getElementById('space_vid_out').value.trim() || 'OutPut_Video',
    space_upload_max_files: Math.max(1, parseInt(document.getElementById('space_upload_max_files').value,10)||10),
    space_upload_max_total_mb: Math.max(1, parseInt(document.getElementById('space_upload_max_total_mb').value,10)||200),
    space_page_size: [10,20,50].includes(parseInt(document.getElementById('space_page_size').value,10)) ? parseInt(document.getElementById('space_page_size').value,10) : 10,
    space_quota_admin_gb: Math.max(1, parseInt(document.getElementById('space_quota_admin_gb').value,10)||50),
    space_quota_user_gb: Math.max(1, parseInt(document.getElementById('space_quota_user_gb').value,10)||10),
    originality_enabled: document.getElementById('orig_enabled').checked,
    originality_k: Math.max(2, parseInt(document.getElementById('orig_k').value,10)||2),
    image: collectImage(),
    live: collectLiveConfig(),
  };
}
async function saveConfig(){
  if(isGuest()){ toast('请先登录再保存设置','warning'); return; }
  clampConcurrency();
  const patch = configPatch();
  const r = await fetch('/api/config',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(patch)});
  if(!r.ok){ toast('保存失败，请确认已登录且具备权限','error'); return; }
  const hint = document.getElementById('userFileHint');
  if(hint) hint.textContent = '设置已保存' + (isAdmin() ? '（全局配置）' : '（个人加工参数；全局项仅管理员可修改）') + '。';
  toast('设置已保存' + (isAdmin() ? '（并发 '+patch.concurrency+'/'+patch.max_concurrency+' 即时生效）' : ''),'ok');
  updateEnabledSummary();
  // 输出目录名可能已改（磁盘目录由服务端原地改名）→ 刷新路径预览与空间列表
  try{
    const r2 = await fetch('/api/config'); cfgCache = await r2.json();
    const _oroot2 = cfgCache.space_root||'全部作品';
    const _pv = '当前产物路径：我的空间 / <账户> / '+_oroot2+' / '
      +(cfgCache.space_img_out||'OutPut_Image')+'（图片） · '+(cfgCache.space_vid_out||'OutPut_Video')+'（视频）';
    const spp2 = document.getElementById('spacePathPreview'); if(spp2) spp2.textContent = _pv;
    const od2 = document.getElementById('output_dir');
    if(od2) od2.value = '我的空间 / <账户> / '+_oroot2+' / '+(cfgCache.space_img_out||'OutPut_Image')
      +'（图片） · '+(cfgCache.space_vid_out||'OutPut_Video')+'（视频）';
    document.getElementById('space_img_out').value = cfgCache.space_img_out||'OutPut_Image';
    document.getElementById('space_vid_out').value = cfgCache.space_vid_out||'OutPut_Video';
    if(typeof spaceState !== 'undefined' && document.getElementById('panel-space')
       && document.getElementById('panel-space').style.display !== 'none'){
      loadSpaceList(false);
    }
  }catch(e){}
}
// 开关/关键项变更后静默自动保存（防抖），避免“手动关掉开关、刷新又自动打开”的问题
let _autoSaveTimer = null;
function autoSaveConfig(){
  if(_autoSaveTimer) clearTimeout(_autoSaveTimer);
  _autoSaveTimer = setTimeout(async ()=>{
    try{
      if(isGuest()) return;   // 游客仅浏览，不写任何配置
      const patch = configPatch();
      await fetch('/api/config',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(patch)});
      const hint = document.getElementById('userFileHint');
      if(hint) hint.textContent = '设置已自动保存。';
      updateEnabledSummary();
    }catch(e){ /* 自动保存失败不影响操作 */ }
  }, 400);
}
function updateEnabledSummary(){
  const i = collectImage();
  const on = [];
  if(i.convert.enabled) on.push('格式转换');
  if(i.crop.enabled) on.push('裁切');
  if(i.watermark.enabled) on.push('去水印');
  if(i.resize.enabled) on.push('缩放');
  if(i.text.enabled) on.push('图片加文字');
  document.getElementById('enabledSummary').textContent = on.length? ('本次将执行：'+on.join(' · ')) : '尚未启用任何功能（将仅原样输出）';
}

/* ---------- 任务（轮询驱动，刷新/断线不丢） ---------- */
async function startTask(){
  if(document.getElementById('imgBatchTpl')?.checked) return startImageBatchTpl();
  if(!selectedFiles.length && !spaceSel.image.length){ alert('请先添加文件或目录（本地或将「我的空间」素材通过「从空间添加」取用）'); return; }
  updateEnabledSummary();
  const fd = new FormData();
  selectedFiles.forEach(f=>fd.append('files', f, f.name));
  if(spaceSel.image.length) fd.append('server_paths', JSON.stringify(spaceSel.image.map(x=>x.rel)));
  fd.append('config', JSON.stringify(collectImage()));  // 携带当前 UI 勾选的图像处理配置
  try{
    await fetch('/api/tasks/image',{method:'POST',body:fd});
    selectedFiles = []; renderFileList();
    spaceSel.image=[]; renderSpaceSel('image');
    await pollTasks(); // 立即拉一次，马上出卡片
  }catch(e){ alert('提交失败：'+e); }
}

/* 成品质检徽标：黑段告警 / 字幕对齐方式提示。数据来源 t.qc 与 t.meta.videos[].script */
function updateQcBadge(t){
  const el=document.getElementById('qc-'+t.id);
  if(!el) return;
  if(!isDoneLike(t) || t._upload){ el.style.display='none'; return; }
  const qc=t.qc||{};
  const outs=qc.outputs||[];
  const warns=outs.filter(x=>x && x.status==='warn');
  const aligns=[];
  (((t.meta||{}).videos)||[]).forEach(v=>{const a=((v||{}).script||{}).subtitle_align; if(a) aligns.push(a);});
  let cls='qc-ok', text='✓ 质检通过', tip='画面与时长检测正常';
  if(warns.length){
    cls='qc-warn'; text='⚠ 质检提醒';
    tip=warns.map((w,i)=>'成品'+(i+1)+'：'+(w.note||'疑似黑屏')).join('\n');
  }else if(qc.status==='unknown'){
    cls='qc-muted'; text='质检跳过'; tip='本次未做画面质检';
  }
  if(aligns.length && aligns.indexOf('estimate')>=0){
    text+=' · 字幕估算'; tip+='\n字幕按估算对齐（未检测到停顿点），如有个别不同步可用「字幕微调」调整';
  }else if(aligns.length && aligns.every(a=>a==='pause_snap'||a==='manual')){
    text+=' · 字幕已校准';
  }
  el.className='tm-qc '+cls;
  el.textContent=text;
  el.title=tip;
  el.style.display='';
}
function isDoneLike(t){ return t && (t.status==='done'||t.status==='cancelled'); }

function ensureCard(tid){
  let card = taskCards[tid];
  if(card) return card;
  const wrap = document.getElementById('tasks');
  const empty = wrap.querySelector('.empty'); if(empty) empty.remove();
  card = document.createElement('div');
  card.className='task'; card.id='task-'+tid;
  const t0 = allTasks.find(x=>x.id===tid) || {};
  const label = t0.label || tid;
  card.innerHTML = `
    <div class="task-line">
      <input type="checkbox" class="sel" id="sel-${tid}" onchange="onSelChange('${tid}', this.checked)">
      <span class="task-id" title="${esc(label)}（任务ID: ${tid}）">${esc(label)}</span>
      <button class="lnk star-btn" id="star-${tid}" onclick="toggleStar('${tid}')" title="星标：在成品库中快速找到该任务">☆</button>
      <span class="tag" id="tag-${tid}">准备中</span>
      <span class="task-count"><span class="tc-pre">共处理 </span><b id="cnt-${tid}">0</b><span class="tc-post"> 个文件</span></span>
      <span class="task-fail" id="fail-${tid}" onclick="openTaskDiag('${tid}')" title="点击查看完整失败原因" style="display:none;cursor:pointer"></span>
      <span class="task-eta" id="eta-${tid}"></span>
      <span class="task-actions">
        <button class="lnk" id="view-${tid}" onclick="viewTask('${tid}')" title="查看任务产物">查看</button>
        <span class="sep">|</span>
        <button class="lnk pv" id="prev-${tid}" onclick="previewTask('${tid}')" style="display:none" title="在线预览成品效果（随机 2 个样例）">预览</button>
        <button class="lnk retry" id="retry-${tid}" onclick="retryTask('${tid}')" style="display:none" title="沿用原素材与配置重新执行，无需重新设置">重试</button>
        <button class="lnk" id="diag-${tid}" onclick="openTaskDiag('${tid}')" style="display:none" title="查看完整失败原因并复制诊断信息">详情</button>
        <button class="lnk" id="act-${tid}" onclick="togglePause('${tid}')">暂停</button>
        <button class="lnk" id="proj-${tid}" onclick="exportProject('${tid}')" style="display:none" title="导出工程包：配置+素材+脚本+配音+成品一起打包，可换机导入">工程包</button>
        <button class="lnk danger" onclick="deleteTask('${tid}')">删除</button>
      </span>
    </div>
    <div class="task-meta">
      <span class="tm-date" id="date-${tid}" title="任务创建日期"></span>
      <span class="tm-dl" id="dl-${tid}" title="在线用户打包下载该任务产物的次数；本机「打开目录」不计入"></span>
      <span class="tm-queue" id="queue-${tid}" title="全局先进先出队列位次"></span>
      <span class="tm-qc" id="qc-${tid}" style="display:none"></span>
    </div>`;
  taskCards[tid]=card;
  return card;
}

function updateCard(t){
  ensureCard(t.id);
  const tid=t.id, isDone=t.status==='done', isCancel=t.status==='cancelled', isPaused=t.status==='paused', isFailed=t.status==='failed';
  const set=(id,v)=>{const e=document.getElementById(id); if(e) e.textContent=v;};
  // 状态：文字描述（排队中 / 处理中 / 已暂停 / 完成 / 已取消），不再用进度条
  const tag=document.getElementById('tag-'+tid);
  if(tag){
    // 字幕重烧是原任务的二次操作：运行中显示重烧阶段，不套用「处理中」
    const reb = !!t.reburn_running;
    tag.textContent = isDone?'完成'
      :(isCancel?'已取消'
      :(isPaused?'已暂停'
      :(isFailed?'失败'
      :(t.status==='running'?(reb?'字幕重烧中':'处理中')
      :(reb?(t.stage||'字幕重烧排队中'):(t.stage||'准备中'))))));
    tag.className='tag'+(isDone?' done':(isCancel?' cancel':(isPaused?' pause':(isFailed?' fail':''))));
    tag.title = isFailed ? (t.stage||'处理失败') : '';
  }
  // 失败任务：直接把原因展示在卡片上（不必 hover 猜测），并保留完整文本到 title
  const failEl=document.getElementById('fail-'+tid);
  if(failEl){
    if(isFailed){
      const reason=String(t.log||t.stage||'处理失败');
      failEl.textContent='原因：'+reason;
      failEl.title=reason;
      failEl.style.display='';
    }else{
      failEl.textContent=''; failEl.style.display='none';
    }
  }
  // 操作按钮：进行中→暂停；已暂停→继续；完成/取消→隐藏（用「删除」彻底移除）
  const act=document.getElementById('act-'+tid);
  if(act){
    if(t._upload){ act.style.display='none'; }          // 上传占位卡片：不可暂停
    else if(t.kind==='video'){ act.style.display='none'; }   // 视频合成为原子操作，不支持中途暂停/继续
    else if(isDone || isCancel){ act.style.display='none'; }
    else if(isPaused){ act.textContent='继续'; act.style.display=''; }
    else { act.textContent='暂停'; act.style.display=''; }
  }
  // 失败任务：显示「重试」（沿用原素材与配置重新排队，不必回面板重新设置）
  const rbtn=document.getElementById('retry-'+tid);
  if(rbtn) rbtn.style.display = (isFailed && !t._upload) ? '' : 'none';
  const dbtn=document.getElementById('diag-'+tid);
  if(dbtn) dbtn.style.display = isFailed ? '' : 'none';
  // 查看按钮按访客位置分流：本机=打开目录，局域网=打包 zip 下载
  const vbtn=document.getElementById('view-'+tid);
  if(vbtn){
    const local = window.__isLocal !== false;
    const hasOut = (t.outputs||[]).length>0;
    vbtn.textContent = local ? '打开' : '下载';
    vbtn.title = local ? '在文件管理器中打开产物目录' : '把该任务产物打包为 zip 保存到本地';
    vbtn.style.display = (local || hasOut) ? '' : 'none';
  }
  // 有成品即可预览（本机与局域网通用，进行中也能预览已生成的部分）
  const pbtn=document.getElementById('prev-'+tid);
  if(pbtn) pbtn.style.display = ((t.outputs||[]).length>0 && !t._upload) ? '' : 'none';
  // 星标 / 工程包按钮
  const sbtn=document.getElementById('star-'+tid);
  if(sbtn){ sbtn.textContent=t.starred?'★':'☆'; sbtn.className='lnk star-btn'+(t.starred?' starred':''); sbtn.title=t.starred?'取消星标':'加星标（成品库快速查找）'; }
  const prbtn=document.getElementById('proj-'+tid);
  if(prbtn) prbtn.style.display = (isDone && (t.outputs||[]).length>0 && !t._upload) ? '' : 'none';
  // 成品质检提示：黑段 / 字幕对齐方式（仅提示，不影响产物）
  updateQcBadge(t);
  // 共处理 X 张图：完成后取产物数，进行中取已处理数，排队中取总数
  const outs=t.outputs||[];
  const n = outs.length ? outs.length : (t.processed || t.total || 0);
  set('cnt-'+tid, n);
  // 倒计时：基于「开始时间 + 进度百分比」估算剩余时间（每 700ms 轮询刷新）
  const etaEl=document.getElementById('eta-'+tid);
  if(etaEl){
    if(t.status==='running' && t.started_at && t.percent>0 && t.percent<100){
      const started=new Date(t.started_at).getTime();
      const elapsed=(Date.now()-started)/1000;
      if(t.percent>=5){
        // 仅在 percent advance 时重算「估算总时长」，避免在两段进度之间倒计时反向增大
        if(!etaCache[tid] || t.percent > etaCache[tid].pct){
          etaCache[tid]={ total: elapsed/(t.percent/100), pct: t.percent };
        }
        const remain=Math.max(0, etaCache[tid].total - elapsed);
        etaEl.textContent='预计剩余 '+fmtEta(remain);
        etaEl.style.display='';
      }else{
        etaEl.textContent='估算中…';
        etaEl.style.display='';
      }
    }else{
      etaCache[tid]=undefined;
      etaEl.textContent='';
      etaEl.style.display='none';
    }
  }
  // 第二行：创建日期 / 在线下载次数 / 排队位次（前面有几位）
  const dateEl=document.getElementById('date-'+tid);
  if(dateEl){
    const dt=fmtTaskDate(t.created_at);
    dateEl.textContent = dt ? ((taskViewMode==='list') ? dt.slice(5) : ('🕒 '+dt)) : '';
    dateEl.style.display=dt ? '' : 'none';
    dateEl.title='任务创建时间：'+(t.created_at||'—');
  }
  const dlEl=document.getElementById('dl-'+tid);
  if(dlEl){
    const n=Number(t.download_count)||0;
    dlEl.textContent = (taskViewMode==='list') ? ('下载 '+n+' 次') : ('⬇ 在线下载 '+n+' 次');
    dlEl.title='在线用户打包下载该任务产物的次数'+(t.last_download_at?('（最近 '+fmtTaskDate(t.last_download_at)+'）'):'')+'；本机「打开目录」不计入';
    dlEl.style.display=t._upload?'none':'';
  }
  const qEl=document.getElementById('queue-'+tid);
  if(qEl){
    if(t.queued && !t._upload){
      const ahead=Number(t.queue_ahead)||0, pos=Number(t.queue_pos)||1;
      const lv = taskViewMode==='list';
      qEl.textContent = lv
        ? (ahead>0 ? ('前 '+ahead+' 位排队') : '即将轮到')
        : (ahead>0 ? ('⏳ 前面有 '+ahead+' 位排队，请稍等…') : '⏳ 即将轮到该任务，请稍等…');
      qEl.title='全局队列第 '+pos+' 位 · 按提交顺序先进先出';
      qEl.style.display='';
    }else{
      qEl.textContent=''; qEl.style.display='none';
    }
  }
  const sel=document.getElementById('sel-'+tid);
  if(sel) sel.checked = selectedIds.has(tid);
}

/* 把秒数格式化为中文「X 分 Y 秒」/「Y 秒」 */
function fmtEta(sec){
  sec = Math.max(0, Math.round(sec));
  if(sec < 60) return sec+' 秒';
  const m = Math.floor(sec/60), s = sec%60;
  return s ? (m+' 分 '+s+' 秒') : (m+' 分');
}

/* ============ 打包下载：即时进度反馈 ============
   点击后立即弹出进度浮层，明确告知「任务已在执行」；压缩阶段展示已用时安抚文案，
   接收阶段按响应流的真实字节数显示百分比，完成/失败都有明确结论。 */
let zpBusy=false, zpTimer=null, zpStageTimer=null, zpStart=0, zpCurStage=1, zpPct=null;
function zpOpen(title, sub){
  if(zpBusy){ toast('已有打包任务在进行中，请稍候','info'); return false; }
  zpBusy=true; zpStart=Date.now(); zpCurStage=1; zpPct=null;
  document.getElementById('zp_title').textContent=title||'正在打包下载';
  document.getElementById('zp_sub').textContent=sub||'';
  document.getElementById('zp_close').style.display='none';
  document.getElementById('zp_note').textContent='打包在后台执行中，期间请勿关闭页面；完成后会自动开始下载。';
  const st=document.getElementById('zp_status');
  st.className='zp-status'; st.textContent='已收到请求，正在开始处理…';
  zpStage(1); zpBar(null);
  document.getElementById('zipProgress').style.display='flex';
  zpTimer=setInterval(zpTick,500);
  const btn=document.getElementById('zipBtn');
  if(btn){ btn.disabled=true; btn.dataset.zpOld=btn.textContent; btn.textContent='打包中…'; }
  return true;
}
function zpStage(n){
  zpCurStage=n;
  document.querySelectorAll('.zp-step').forEach(el=>{
    const k=Number(el.getAttribute('data-zp'));
    el.classList.toggle('done', k<n); el.classList.toggle('on', k===n);
    const dot=el.querySelector('.zp-dot'); if(dot) dot.textContent = k<n?'✓':String(k);
  });
}
function zpBar(pct){
  const bar=document.getElementById('zp_bar'), box=bar.parentElement;
  if(pct==null){ box.classList.add('indet'); bar.style.width=''; }
  else { box.classList.remove('indet'); bar.style.width=Math.max(0,Math.min(100,pct))+'%'; }
}
function zpTick(){
  if(!zpBusy) return;
  const st=document.getElementById('zp_status');
  if(!st || st.classList.contains('ok') || st.classList.contains('err')) return;
  const s=Math.max(0,Math.round((Date.now()-zpStart)/1000));
  if(zpCurStage>=3) st.textContent=(zpPct!=null?'正在接收压缩包… '+zpPct+'%':'正在接收压缩包…')+'（已用时 '+s+' 秒）';
  else if(s<3)  st.textContent='正在整理并读取产物文件…（已用时 '+s+' 秒）';
  else if(s<10) st.textContent='正在压缩打包，文件较多时需要一点时间…（已用时 '+s+' 秒）';
  else st.textContent='仍在处理中，已用时 '+s+' 秒，任务正常执行中，请勿关闭页面。';
}
function zpUnlock(){
  zpBusy=false;
  const btn=document.getElementById('zipBtn');
  if(btn){ btn.disabled=false; if(btn.dataset.zpOld) btn.textContent=btn.dataset.zpOld; }
}
function zpFinish(fname, size){
  clearInterval(zpTimer); zpTimer=null; clearTimeout(zpStageTimer);
  zpStage(4); zpBar(100);
  const st=document.getElementById('zp_status'); st.className='zp-status ok';
  st.textContent='✓ 已开始下载：'+fname+(size?'（'+size+'）':'');
  document.getElementById('zp_note').textContent='浏览器已收到压缩包，请到下载目录查看。';
  document.getElementById('zp_close').style.display='';
  zpUnlock();
  setTimeout(()=>{ if(!zpBusy) document.getElementById('zipProgress').style.display='none'; },2800);
}
function zpFail(msg){
  clearInterval(zpTimer); zpTimer=null; clearTimeout(zpStageTimer);
  zpBar(0);
  const st=document.getElementById('zp_status'); st.className='zp-status err';
  st.textContent='✗ '+(msg||'打包失败');
  document.getElementById('zp_note').textContent='可关闭本提示后重试；若反复失败，请检查产物目录是否可用。';
  document.getElementById('zp_close').style.display='';
  zpUnlock();
}
function zpClose(){
  clearInterval(zpTimer); zpTimer=null; clearTimeout(zpStageTimer);
  zpUnlock();
  document.getElementById('zipProgress').style.display='none';
}
async function zpReadBlob(r){
  const total=Number(r.headers.get('content-length')||0);
  if(!r.body || typeof r.body.getReader!=='function'){ zpBar(null); return r.blob(); }
  const reader=r.body.getReader(), chunks=[]; let got=0;
  zpBar(total?0:null);
  for(;;){
    const step=await reader.read();
    if(step.done) break;
    chunks.push(step.value); got+=(step.value.byteLength||step.value.length||0);
    if(total){ const p=Math.min(99,Math.round(got/total*100)); zpPct=p; zpBar(p); }
  }
  return new Blob(chunks,{type:'application/zip'});
}
function zpHuman(n){ return n>=1048576 ? (n/1048576).toFixed(1)+' MB' : (n/1024).toFixed(0)+' KB'; }
function zpSummarize(ids){
  let all=[]; try{ all=(typeof visibleTasks==='function')?visibleTasks():[]; }catch(e){}
  const ts=(ids&&ids.length)?all.filter(t=>ids.indexOf(t.id)>=0):all;
  const files=ts.reduce((n,t)=>n+((t.outputs||[]).length),0);
  return ((ids&&ids.length)?'已勾选 '+ts.length+' 个任务':'全部 '+ts.length+' 个任务')+' · 约 '+files+' 个产物文件';
}
function zpFileName(r, fallback){
  const cd=r.headers.get('Content-Disposition')||'';
  let m=cd.match(/filename\*=UTF-8''([^;]+)/);
  if(m){ try{ return decodeURIComponent(m[1]); }catch(e){} }
  m=cd.match(/filename="?([^";]+)"?/);
  return m?m[1]:fallback;
}
function zpSaveBlob(blob, fname){
  const u=URL.createObjectURL(blob), a=document.createElement('a');
  a.href=u; a.download=fname; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(()=>{ try{ URL.revokeObjectURL(u); }catch(e){} },30000);
}

/* 点击「查看」：本机用户→文件管理器打开产物目录；局域网用户→打包 zip 下载 */
async function viewTask(tid){
  const local = window.__isLocal !== false;
  if(local){ return openFolder(tid); }
  return downloadTaskZip(tid);
}

/* 单任务打包下载（局域网「下载」入口）：复用 /api/tasks/zip，只打包该任务 */
async function downloadTaskZip(tid){
  if(zpBusy){ toast('已有打包任务在进行中，请稍候','info'); return; }
  if(!zpOpen('正在打包任务产物','任务 '+tid+' 的产物文件')) return;
  try{
    zpStageTimer=setTimeout(()=>{ if(zpBusy && zpCurStage<3) zpStage(2); },1400);
    const r=await fetch('/api/tasks/zip',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify([tid])});
    clearTimeout(zpStageTimer);
    const ct=r.headers.get('content-type')||'';
    if(!r.ok || ct.includes('application/json')){
      const j=await r.json().catch(()=>({}));
      zpFail(j.error||j.detail||('服务返回 HTTP '+r.status)); return;
    }
    zpStage(3); zpPct=null;
    const blob=await zpReadBlob(r);
    const fname=zpFileName(r,'task_'+tid+'.zip');
    zpSaveBlob(blob,fname);
    zpFinish(fname,zpHuman(blob.size));
    toast('已开始下载：'+fname,'ok');
  }catch(e){ zpFail('下载失败：'+(e.message||e)); }
}

/* ---------- 成品预览（弹窗，随机 2 个样例） ---------- */
async function previewTask(tid){
  try{
    const r=await fetch('/api/tasks/'+encodeURIComponent(tid)+'/preview');
    const j=await r.json().catch(()=>({}));
    if(!j.ok){ toast((j.error&&j.error.message)||j.error||'该任务暂无成品','info'); return; }
    openTaskPreview(j.data||{}, tid);
  }catch(e){ toast('预览失败：'+(e.message||e),'error'); }
}
function openTaskPreview(data, tid){
  window.__pvTid = tid;
  const t = allTasks.find(x=>x.id===tid) || {};
  const kindName = {video:'视频', image:'图片', live:'Live提取'}[t.kind||data.kind] || '任务';
  document.getElementById('pvTaskTitle').textContent =
    (t.label||('任务 '+tid))+' · '+kindName+' · 共 '+data.total+' 个成品';
  const body=document.getElementById('pvModalBody');
  body.innerHTML='';
  let firstVideoIdx=-1;
  (data.items||[]).forEach(it=>{
    if(it.type==='video'){
      const v=document.createElement('video');
      v.controls=true; v.preload='metadata'; v.src=it.url; v.playsInline=true;
      v.title=it.name;
      body.appendChild(v);
      if(firstVideoIdx<0){
        // 由预览文件名反查这是第几个成品（outputs 与 meta.videos 同序）
        const outs=t.outputs||[];
        let found=outs.indexOf(it.name);
        if(found<0){
          try{ const u=new URL(it.url,location.href); const n=u.searchParams.get('name')||decodeURIComponent(u.pathname.split('/').pop()||'');
            found=outs.findIndex(o=>o===n||decodeURIComponent(o)===n); }catch(e){}
        }
        if(found<0) found=0;
        firstVideoIdx=found;
      }
    }else{
      const im=document.createElement('img');
      im.src=it.url; im.alt=it.name; im.loading='lazy'; im.title=it.name;
      body.appendChild(im);
    }
  });
  // 字幕微调按钮：视频任务始终可见；无底片/无时间轴时灰掉并说明原因（旧任务不再凭空消失）
  window.__pvIdx=firstVideoIdx;
  const sbBtn=document.getElementById('pvSubBtn');
  if(sbBtn){
    const sc=firstVideoIdx>=0 ? ((((t.meta||{}).videos||[])[firstVideoIdx]||{}).script||{}) : {};
    const isVideo=(t.kind||data.kind)==='video' && firstVideoIdx>=0;
    const hasMaster=!!sc.reburn_ready;               // 合成时保留的无字幕底片
    const hasTl=((sc.subtitle_timeline)||[]).length>0;
    const isReburning=!!t.reburn_running;             // 后台重烧进行中：锁定，禁止重复微调
    if(!isVideo){
      sbBtn.style.display='none'; sbBtn.onclick=null; // 图片 / Live 任务无字幕微调需求
    }else if(isReburning){
      const why='该成品正在重烧中，请等待任务结束后再微调';
      sbBtn.style.display=''; sbBtn.className='lnk gray'; sbBtn.style.cursor='not-allowed';
      sbBtn.title=why;
      sbBtn.onclick=function(){ toast(why,'info'); };
    }else if(hasMaster && hasTl){
      sbBtn.style.display=''; sbBtn.className='lnk'; sbBtn.style.cursor='';
      sbBtn.title='微调字幕出现时间，只重烧字幕不重合成视频';
      sbBtn.onclick=function(){ openSubtitleEditor(window.__pvTid||'', window.__pvIdx||0); };
    }else{
      const why=!hasMaster
        ? '该任务在字幕微调功能上线前合成，未保留无字幕底片；请重新合成一条视频后即可微调'
        : '该成品没有字幕时间轴，无法微调';
      sbBtn.style.display=''; sbBtn.className='lnk gray'; sbBtn.style.cursor='not-allowed';
      sbBtn.title=why;
      sbBtn.onclick=function(){ toast(why,'info'); }; // 点击也给出原因，不只靠 hover
    }
  }
  const ov=document.getElementById('previewOverlay');
  if(ov) ov.style.display='flex';
}
function closeTaskPreview(){
  const ov=document.getElementById('previewOverlay');
  if(ov) ov.style.display='none';
  const body=document.getElementById('pvModalBody');
  if(body){ body.querySelectorAll('video').forEach(v=>{ try{ v.pause(); }catch(e){} }); body.innerHTML=''; }
}
function rerollPreview(){ if(window.__pvTid) previewTask(window.__pvTid); }

/* 封面大图查看：点击系统生成的封面 → 弹窗显示大图 + 文案，便于校对 */
function openCoverBig(url, copy, name){
  const ov=document.getElementById('coverLightbox');
  const img=document.getElementById('coverBigImg');
  const cp=document.getElementById('coverBigCopy');
  if(img) img.src=url;
  if(cp){
    cp.textContent = (copy||'') + (name?('\n'+name):'');
    cp.style.whiteSpace='pre-wrap';
  }
  if(ov) ov.style.display='flex';
}
function closeCoverBig(){
  const ov=document.getElementById('coverLightbox');
  if(ov) ov.style.display='none';
  const img=document.getElementById('coverBigImg');
  if(img) img.src='';
}

/* 点击「查看」：直接在文件管理器中打开该任务的产物目录 */
async function openFolder(tid){
  try{
    const r = await fetch('/api/tasks/'+encodeURIComponent(tid)+'/open-folder', {method:'POST'});
    const j = await r.json().catch(()=>({}));
    if(j.ok){
      toast('已打开文件目录', 'ok');
    }else{
      toast(j.error || '无法打开目录', 'warn');
    }
  }catch(e){
    toast('打开目录失败：'+(e.message||e), 'warn');
  }
}

/* 重试失败任务：沿用创建时的素材与配置重新排队执行（视频整段重跑；图片/Live 从断点继续） */
let _taskDiagId='';
function openTaskDiag(tid){
  const t=allTasks.find(x=>x.id===tid); if(!t) return;
  _taskDiagId=tid;
  const lines=[
    '任务ID：'+t.id,
    '名称：'+(t.label||'—'),
    '类型：'+(t.kind||'—'),
    '状态：'+(t.status||'—'),
    '阶段：'+(t.stage||'—'),
    '创建时间：'+String(t.created_at||'').replace('T',' '),
    '所用模板：'+(t.template_name||t.template_id||'—'),
    '已处理 / 总数：'+(t.processed||0)+' / '+(t.total||0),
    '失败原因：'+String(t.log||t.error||t.stage||'—'),
  ];
  document.getElementById('taskDiagBody').textContent=lines.join('\n');
  document.getElementById('taskDiagMask').style.display='flex';
}
function closeTaskDiag(){ document.getElementById('taskDiagMask').style.display='none'; }
async function copyTaskDiag(){
  const txt=document.getElementById('taskDiagBody')?.textContent||'';
  try{
    await navigator.clipboard.writeText(txt); toast('诊断信息已复制','ok');
  }catch(e){
    try{
      const ta=document.createElement('textarea'); ta.value=txt; document.body.appendChild(ta);
      ta.select(); document.execCommand('copy'); ta.remove(); toast('诊断信息已复制','ok');
    }catch(e2){ toast('复制失败，请手动选择文本','error'); }
  }
}
async function retryTask(tid){
  try{
    toast('正在重新排队…','info');
    const r=await fetch('/api/tasks/'+encodeURIComponent(tid)+'/retry',{method:'POST'});
    const j=await r.json().catch(()=>({}));
    if(j.ok){
      // 字幕重烧的重试：登记监视，提示语对应「重新重烧」而非整段合成
      if(j.op==='reburn'){ reburnWatch.add(tid); toast('字幕重烧已重新排队','ok'); }
      else toast('任务 '+tid+' 已重新排队，将沿用原素材与配置继续执行','ok');
      handledDone.delete(tid);            // 允许重试成功后再触发一次完成通知
      await pollTasks();
    }else{
      const msg=(j.error&&j.error.message)||j.error||j.message||'未知原因';
      toast('无法重试：'+msg,'error');
    }
  }catch(e){ toast('重试请求失败：'+(e.message||e),'error'); }
}

async function onTaskDone(t){
  const names=t.outputs||[];
  // 图片 / 视频各自点选的本地文件夹互不干扰；未点选该类型则不同步
  const handle = (t.kind === 'video') ? videoLocalDirHandle : localDirHandle;
  if(handle && names.length){
    let ok=0;
    for(const n of names){ try{ await saveToLocalDir(n, handle, t.id); ok++; }catch(e){ console.warn('本地保存失败',n,e); } }
    toast(`任务 ${t.id} 完成：${names.length} 个文件${ok?('，已同步到本地「'+handle.name+'」'):''}`,'ok');
  }else{
    toast(`任务 ${t.id} 完成：${names.length} 个文件已保存`,'ok');
  }
  try{ if('Notification' in window && Notification.permission==='granted'){ new Notification('光影工坊 · 任务完成',{body:`${names.length} 个文件已处理完成`}); } }catch(e){}
}

async function pollTasks(){
  if(isGuest()){ allTasks=[]; renderTasks(); return; }  // 游客不请求任务列表
  try{
    const r=await fetch('/api/tasks');
    // 后端按访客 IP 标记本机/局域网：本机「查看=打开目录」，局域网「查看=下载 zip」
    window.__isLocal = (r.headers.get('X-Local-Client')==='1');
    // 全局调度状态（管理员并发数 / 正在执行 / 全局排队 / 我的排队）
    const num=h=>{ const v=parseInt(r.headers.get(h)||'',10); return Number.isFinite(v)?v:0; };
    queueInfo={
      concurrency:num('X-Queue-Concurrency')||2,
      max:num('X-Queue-Max')||5,
      active:num('X-Queue-Active'),
      waiting:num('X-Queue-Waiting'),
      my:num('X-Queue-My-Waiting')
    };
    const list=await r.json();
    allTasks = list.slice().reverse(); // 最新任务排在前面
    // 并入「上传中 / 上传失败」的本地占位卡片，保证上传阶段列表里也有任务信息
    for(const pid of Object.keys(uploadPlaceholders)) allTasks.unshift(uploadPlaceholders[pid]);
    // 检测本次新完成的任务 → 通知一次（全局，不受分页影响）
    for(const t of allTasks){
      // 字幕重烧监视独立于 handledDone：重烧复用原任务 tid，首次合成时已登记 handledDone，
      // 因此不能放在下面的 done 分支里，否则重烧完成永远不会提示。
      if(reburnWatch.has(t.id) && (t.status==='done' || t.status==='failed')){
        reburnWatch.delete(t.id);
        if(t.status==='done'){
          toast('字幕重烧完成，预览已更新', 'ok');
          if(window.__pvTid===t.id && typeof previewTask==='function'){
            document.getElementById('previewOverlay').style.display='none';
            setTimeout(()=>previewTask(t.id), 300);
          }
        }else{
          toast('字幕重烧失败：'+(t.log||t.stage||'未知'),'error');
        }
      }
      // AI 生图完成：在面板内填入结果缩略图（独立于 handledDone）
      if(aigenWatch.has(t.id) && (t.status==='done' || t.status==='failed')){
        aigenWatch.delete(t.id);
        if(t.status==='done'){
          toast('AI 生图完成，共 '+((t.outputs||[]).length)+' 张','ok');
          renderAgResults(t.id, t.outputs||[]);
        }else{
          toast('AI 生图失败：'+(t.log||t.stage||'未知'),'error');
        }
      }
      if(t.status==='done' && !handledDone.has(t.id)){
        handledDone.add(t.id);
        if(!historicalIds.has(t.id)){ await onTaskDone(t); browserNotify(t); }
      }
      // 失败任务：浏览器通知（去重，历史任务不弹）
      if(t.status==='failed' && !handledFailed.has(t.id)){
        handledFailed.add(t.id);
        if(!historicalIds.has(t.id)){ browserNotify(t); }
      }
    }
    renderTasks();
  }catch(e){}
}

/* 分页渲染：仅渲染当前页卡片，选择状态由 selectedIds 全局维护（跨页保留） */
function renderTasks(){
  const wrap = document.getElementById('tasks');
  syncTaskViewChrome();
  const list = visibleTasks();
  const total = list.length;
  const totalPages = Math.max(1, Math.ceil(total/pageSize));
  if(currentPage>totalPages) currentPage=totalPages;
  if(currentPage<1) currentPage=1;
  const start=(currentPage-1)*pageSize;
  const slice = list.slice(start, start+pageSize);
  const sliceIds = new Set(slice.map(t=>t.id));
  for(const tid of Object.keys(taskCards)){
    if(!sliceIds.has(tid)){ taskCards[tid].remove(); delete taskCards[tid]; }
  }
  if(!total){
    wrap.innerHTML='<div class="empty">'+(taskFilter
      ? '当前筛选「'+TASK_FILTER_LABEL[taskFilter]+'」下暂无任务；点上方「全部任务」卡片可查看所有任务。'
      : '暂无任务，添加素材后点击「开始图片批处理」或「开始合成视频」。')+'</div>';
    syncTaskViewChrome();   // innerHTML 清空后补回列表表头
  }else{
    const em = wrap.querySelector('.empty'); if(em) em.remove();
    slice.forEach(t=>{
      const card = ensureCard(t.id);
      // 必须先插入 DOM，updateCard 才能通过 getElementById 找到卡片内字段
      if(!card.isConnected) wrap.appendChild(card);
      updateCard(t);
    });
  }
  const pi=document.getElementById('pageInfo');
  if(pi) pi.textContent = currentPage+' / '+totalPages+'（共 '+total+' 条）';
  const pb=document.getElementById('prevBtn'); if(pb) pb.disabled = currentPage<=1;
  const nb=document.getElementById('nextBtn'); if(nb) nb.disabled = currentPage>=totalPages;
  syncSelAll();
  updateTaskFilterTag();
  renderQueueBar();
  fillTplFilter();
}

/* ---------- 任务清除 / 删除 ---------- */
// 单个任务「删除」：删除该任务对应文件 + 移除任务记录（删除前需确认）
async function deleteTask(tid){
  if(uploadPlaceholders[tid]){          // 上传中 / 上传失败的占位卡片：本地清理并中断上传
    const x=uploadXhrs[tid]; if(x){ try{ x.abort(); }catch(_){} }
    delete uploadPlaceholders[tid]; delete uploadXhrs[tid];
    selectedIds.delete(tid);
    await pollTasks(); return;
  }
  const t = allTasks.find(x=>x.id===tid);
  if(!confirm('将该任务移入回收站？\n\n产物会先移到回收站，可在任务面板「回收站」中恢复；确认无误后再彻底删除。')) return;
  try{
    const r=await fetch('/api/tasks/'+tid,{method:'DELETE'});
    const j=await r.json();
    if(j.trashed){ toast('已将任务 '+tid+' 移入回收站（可恢复）','ok'); }
    else { toast('任务不存在','info'); }
    await pollTasks();
  }catch(e){ alert('移入回收站失败：'+e); }
}

/* ---------- 成品库：星标 / 回收站 / 工程包 ---------- */
let libRecycleOpen=false;
async function toggleStar(tid){
  const t=allTasks.find(x=>x.id===tid); if(!t) return;
  const next=!t.starred;
  try{
    const r=await fetch('/api/tasks/'+encodeURIComponent(tid)+'/star',{method:'POST',
      headers:{'Content-Type':'application/json'},body:JSON.stringify({starred:next})});
    const j=await r.json().catch(()=>({}));
    if(!r.ok || !j.ok || j.starred!==next) throw new Error(j.error||('HTTP '+r.status));
    t.starred=next; updateCard(t);
    toast(next?'已加星标':'已取消星标','ok');
  }catch(e){ toast('星标操作失败：'+(e&&e.message?e.message:e),'error'); }
}
async function importProjectFile(input){
  const f=input.files&&input.files[0]; if(!f) return;
  input.value='';
  if(!confirm('从工程包导入？\n\n将校验文件完整性，并把其中的配置 / 素材 / 成品恢复到你的任务列表。')) return;
  toast('正在校验并导入工程包…','info');
  try{
    const fd=new FormData(); fd.append('file',f,f.name);
    const j=await (await fetch('/api/project/import',{method:'POST',body:fd})).json();
    if(j.ok){ toast('工程导入成功，已恢复 '+j.outputs+' 个成品','ok'); await pollTasks(); }
    else toast(j.error||'导入失败','error');
  }catch(e){ toast('导入失败：'+e,'error'); }
}
async function exportProject(tid){
  toast('正在打包工程，请稍候…','info');
  try{
    const r=await fetch('/api/project/'+encodeURIComponent(tid)+'/export');
    const ct=r.headers.get('Content-Type')||'';
    if(!r.ok || ct.indexOf('zip')<0){
      const j=await r.json().catch(()=>({}));
      toast(j.error||'导出失败：该任务无工程快照','error'); return;
    }
    const blob=await r.blob();
    const a=document.createElement('a'); a.href=URL.createObjectURL(blob);
    a.download='LightFrame_Project_'+tid+'.zip'; document.body.appendChild(a); a.click();
    URL.revokeObjectURL(a.href); a.remove();
    toast('工程包已导出','ok');
  }catch(e){ toast('导出失败：'+e,'error'); }
}
let recyclePage=1, recyclePageSize=10, recyclePages=1;
let recycleRows=[], recycleSelected=new Set();
function openRecyclePanel(){ switchTool('recycle'); }
function closeRecyclePanel(){ switchTool('tasks'); }
function _recycleKey(r){ return String(r.kind)+'::'+String(r.id); }
function _recycleSyncBar(){
  const boxes=[...document.querySelectorAll('#recycleList input[data-rkey]')];
  const checked=boxes.filter(b=>b.checked).length;
  const all=document.getElementById('recycleSelectAll');
  if(all){ all.checked=boxes.length>0&&checked===boxes.length; all.indeterminate=checked>0&&checked<boxes.length; }
  ['recycleBatchRestore','recycleBatchPurge'].forEach(id=>{
    const el=document.getElementById(id); if(el) el.disabled=checked===0;
  });
}
function toggleRecycleAll(on){
  document.querySelectorAll('#recycleList input[data-rkey]').forEach(b=>{
    b.checked=on;
    if(on) recycleSelected.add(b.dataset.rkey); else recycleSelected.delete(b.dataset.rkey);
  });
  _recycleSyncBar();
}
function toggleRecycleItem(el){
  if(el.checked) recycleSelected.add(el.dataset.rkey); else recycleSelected.delete(el.dataset.rkey);
  _recycleSyncBar();
}
/* 只提交当前页仍存在的选中项，避免翻页后把隐藏条目一起误操作 */
function _recyclePickedItems(){
  const keys=new Set(recycleSelected);
  return recycleRows.filter(r=>keys.has(_recycleKey(r))).map(r=>({kind:r.kind,id:r.id}));
}
/* 每日自动清理：仅管理员可请求，游客与普通用户不访问管理接口 */
let maintenanceBusy=false;
function _maintenanceMessage(j,fallback){
  const e=(j&&j.error)||{};
  return String(e.message||j.detail||fallback||'请求失败');
}
async function _maintenanceRequest(url,body){
  const r=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},
    body:body===undefined?undefined:JSON.stringify(body)});
  const j=await r.json().catch(()=>({}));
  if(!r.ok || !j || j.ok!==true) throw new Error(_maintenanceMessage(j,'HTTP '+r.status));
  return j;
}
function _renderMaintenance(j){
  const box=document.getElementById('maintenanceAdmin');
  if(!box) return;
  const allowed=!isGuest() && isAdmin();
  box.style.display=allowed?'':'none';
  if(!allowed || !j || j.ok!==true) return;
  const s=j.settings||{};
  document.getElementById('maintEnabled').checked=!!s.cleanup_enabled;
  document.getElementById('maintTime').value=s.cleanup_time||'03:00';
  document.getElementById('maintRunOnStart').checked=!!s.run_on_start;
  document.getElementById('maintKeepDays').value=Number(s.trash_keep_days)||30;
  const result=j.last_result||{};
  const counts='任务 '+Number(result.tasks_removed||0)+' · 任务文件 '+Number(result.task_files_removed||0)
    +' · 备份 '+Number(result.backups_removed||0)+' · 暂存 '+Number(result.stage_files_removed||0);
  const errors=(result.errors||[]).length?('；错误：'+result.errors.map(e=>String((e&&e.error)||e)).join('；')):'';
  const status=document.getElementById('maintenanceStatus');
  status.classList.toggle('err',!!(result.errors||[]).length);
  status.textContent='上次执行日期：'+(j.last_run_date||'无')+' · 结果：'+(result.ok?'成功':'失败或忙碌')
    +' · '+counts+errors+' · 运行状态：'+(j.active?'正在清理':'空闲');
}
async function loadMaintenanceStatus(){
  const box=document.getElementById('maintenanceAdmin');
  if(!box) return;
  if(isGuest() || !isAdmin()){ box.style.display='none'; return; }
  box.style.display='';
  try{
    const r=await fetch('/api/admin/maintenance/status');
    const j=await r.json().catch(()=>({}));
    if(!r.ok || !j || j.ok!==true) throw new Error(_maintenanceMessage(j,'HTTP '+r.status));
    _renderMaintenance(j);
  }catch(e){
    const status=document.getElementById('maintenanceStatus');
    status.classList.add('err'); status.textContent='清理状态加载失败：'+e.message;
  }
}
function _setMaintenanceBusy(on){
  maintenanceBusy=on;
  ['maintSaveBtn','maintRunBtn'].forEach(id=>{ const b=document.getElementById(id); if(b) b.disabled=on; });
}
async function saveMaintenanceConfig(){
  if(isGuest() || !isAdmin() || maintenanceBusy) return;
  const days=Number(document.getElementById('maintKeepDays').value);
  if(!Number.isInteger(days) || days<1 || days>3650){ toast('保留天数须为 1..3650 的整数','error'); return; }
  const body={cleanup_enabled:document.getElementById('maintEnabled').checked,
    cleanup_time:document.getElementById('maintTime').value,
    run_on_start:document.getElementById('maintRunOnStart').checked,trash_keep_days:days};
  _setMaintenanceBusy(true);
  try{
    await _maintenanceRequest('/api/admin/maintenance/config',body);
    toast('自动清理配置已保存','ok'); await loadMaintenanceStatus();
  }catch(e){ toast('保存失败：'+e.message,'error'); }
  finally{ _setMaintenanceBusy(false); }
}
async function runMaintenanceNow(){
  if(isGuest() || !isAdmin() || maintenanceBusy) return;
  if(!confirm('立即执行清理？超过保留天数的回收站条目与文件可能被永久删除。')) return;
  _setMaintenanceBusy(true);
  try{
    const j=await _maintenanceRequest('/api/admin/maintenance/run-now');
    const result=j.result||{};
    if(j.busy || result.busy){ toast('清理任务正在执行，请勿重复点击','info'); }
    else if(result.ok===false){ toast('立即清理失败：'+((result.errors||[]).join('；')||'服务端报告失败'),'error'); }
    else {
      const tasks=Number(result.tasks_removed||0), backups=Number(result.backups_removed||0);
      const staging=Number(result.stage_files_removed||0);
      const total=tasks+backups+staging;
      toast(total?('立即清理完成：任务 '+tasks+' 条，备份 '+backups+' 个，暂存文件 '+staging+' 个')
        :'立即清理已执行：没有符合保留天数的回收站条目',total?'ok':'info');
    }
    await loadMaintenanceStatus(); await loadRecycleList();
  }catch(e){ toast('立即清理失败：'+e.message,'error'); }
  finally{ _setMaintenanceBusy(false); }
}

async function loadRecycleList(){
  const box=document.getElementById('recycleList'); if(!box) return;
  if(!isGuest() && isAdmin()) loadMaintenanceStatus();
  else { const admin=document.getElementById('maintenanceAdmin'); if(admin) admin.style.display='none'; }
  box.innerHTML='<div class="hint">加载中…</div>';
  try{
    const j=await (await fetch('/api/recycle?page='+recyclePage+'&page_size='+recyclePageSize)).json();
    recycleRows=Array.isArray(j)?j:(j.items||[]);
    if(!Array.isArray(j)){
      recyclePage=j.page||1; recyclePages=j.pages||1;
      document.getElementById('recyclePageInfo').textContent='第 '+recyclePage+' / '+recyclePages+' 页 · 共 '+(j.total||0)+' 条';
      document.getElementById('recyclePrev').disabled=recyclePage<=1;
      document.getElementById('recycleNext').disabled=recyclePage>=recyclePages;
    }
    const visible=new Set(recycleRows.map(_recycleKey));
    recycleSelected=new Set([...recycleSelected].filter(k=>visible.has(k)));
    if(!recycleRows.length){ box.innerHTML='<div class="hint">回收站为空。删除的任务成品与备份文件会先放到这里，可恢复或彻底删除。</div>'; _recycleSyncBar(); return; }
    box.innerHTML=recycleRows.map(r=>{
      const k=_recycleKey(r), on=recycleSelected.has(k)?' checked':'';
      const tag='<span class="recycle-time" style="border:1px solid var(--line);border-radius:6px;padding:1px 6px">'+esc(r.type_label||'')+'</span>';
      const when=esc(String(r.deleted_at||'').slice(0,16).replace('T',' '));
      const extra=r.modified_at?' · 备份 '+esc(String(r.modified_at).slice(0,16).replace('T',' ')):'';
      return '<div class="recycle-row">'+
        '<input type="checkbox" data-rkey="'+esc(k)+'"'+on+' onchange="toggleRecycleItem(this)" style="width:15px;height:15px;flex:none">'+
        tag+
        '<span class="recycle-name" title="'+esc(String(r.label||r.id))+'">'+esc(String(r.label||r.id))+'</span>'+
        '<span class="recycle-time">'+when+extra+'</span>'+
        '<button class="btn-ghost btn-sm" onclick="restoreRecycle(\''+esc(r.kind)+'\',\''+esc(r.id)+'\')">恢复</button>'+
        '<button class="btn-ghost btn-sm" onclick="purgeRecycle(\''+esc(r.kind)+'\',\''+esc(r.id)+'\')" style="color:#e5484d">彻底删除</button>'+
        '</div>';
    }).join('');
    _recycleSyncBar();
  }catch(e){ box.innerHTML='<div class="hint">加载失败：'+esc(String(e))+'</div>'; }
}
function onRecyclePageSize(){ recyclePageSize=parseInt(document.getElementById('recyclePageSize').value)||10; recyclePage=1; loadRecycleList(); }
function changeRecyclePage(d){ recyclePage=Math.max(1,Math.min(recyclePages,recyclePage+d)); loadRecycleList(); }
/* 单条与批量共用同一后端接口，语义完全一致（按 owner_id 逐条校验） */
async function _recycleBatch(action,items,confirmMsg){
  if(confirmMsg&&!confirm(confirmMsg)) return false;
  try{
    const j=await (await fetch('/api/recycle/'+action,{method:'POST',
      headers:{'Content-Type':'application/json'},body:JSON.stringify({items})})).json();
    if(!j.ok){ toast(j.error||'操作失败','error'); return false; }
    const n=action==='restore'?(j.restored||0):(j.purged||0);
    toast('已'+(action==='restore'?'恢复':'彻底删除')+' '+n+' 项'+
      (j.failed&&j.failed.length?'，'+j.failed.length+' 项失败':''),'ok');
    recycleSelected.clear();
    await loadRecycleList(); await pollTasks();
    if(typeof isAdmin==='function'&&isAdmin()&&typeof loadBackupFiles==='function') loadBackupFiles();
    return true;
  }catch(e){ toast('操作失败：'+e,'error'); return false; }
}
async function restoreRecycle(kind,id){ await _recycleBatch('restore',[{kind,id}],''); }
async function purgeRecycle(kind,id){ await _recycleBatch('purge',[{kind,id}],'彻底删除该条目及对应文件？此操作不可恢复！'); }
async function batchRestoreRecycle(){
  const items=_recyclePickedItems();
  if(!items.length){ toast('请先勾选要恢复的条目','info'); return; }
  await _recycleBatch('restore',items,'批量恢复选中的 '+items.length+' 项？');
}
async function batchPurgeRecycle(){
  const items=_recyclePickedItems();
  if(!items.length){ toast('请先勾选要彻底删除的条目','info'); return; }
  await _recycleBatch('purge',items,'⚠️ 彻底删除选中的 '+items.length+' 项？\n\n此操作不可恢复！');
}
async function cleanupRecycle(){
  const days=parseInt(document.getElementById('recycleDays')?.value||'30',10);
  const label=days<=0?'全部':('超过 '+days+' 天');
  if(!confirm('清理回收站中'+label+'的条目及文件？此操作不可恢复！')) return;
  try{
    const j=await (await fetch('/api/recycle/cleanup',{method:'POST',
      headers:{'Content-Type':'application/json'},body:JSON.stringify({days})})).json();
    toast('已清理 '+j.removed+' 个任务、'+(j.backup_removed||0)+' 个备份文件、'+j.files+' 个文件','ok');
    await loadRecycleList(); await pollTasks();
    if(typeof isAdmin==='function'&&isAdmin()&&typeof loadBackupFiles==='function') loadBackupFiles();
  }catch(e){ toast('清理失败：'+e,'error'); }
}

// 批量清除：仅清除选中的任务记录，产物文件保留在磁盘
async function batchClear(){
  dropSelectedUploads();
  const ids=[...selectedIds];
  if(!ids.length){ toast('请先勾选要清除的任务','info'); return; }
  if(!confirm('仅清除选中的 '+ids.length+' 个任务记录？\n\n（对应文件将保留在磁盘，不会被删除）')) return;
  try{
    const r=await fetch('/api/tasks/clear',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(ids)});
    const j=await r.json();
    toast('已清除 '+j.removed+' 个任务（文件已保留）','ok');
    await pollTasks();
  }catch(e){ alert('批量清除失败：'+e); }
}

// 批量删除：删除选中的任务及其产物文件（单张或多张，需确认）
async function batchDelete(){
  dropSelectedUploads();
  const ids=[...selectedIds];
  if(!ids.length){ toast('请先勾选要删除的任务（可单张或多张）','info'); return; }
  if(!confirm('将选中的 '+ids.length+' 个任务移入回收站？\n\n产物会先移到回收站，可恢复；确认无误后可在回收站彻底删除。')) return;
  try{
    const r=await fetch('/api/tasks/delete',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(ids)});
    const j=await r.json();
    toast('已将 '+j.trashed+' 个任务移入回收站（可恢复）','ok');
    await pollTasks();
  }catch(e){ alert('移入回收站失败：'+e); }
}

/* 批量星标：必须确认服务端真实状态后才更新本地卡片，避免「假成功」 */
async function batchStar(value){
  const ids=[...selectedIds];
  if(!ids.length){ toast('请先勾选要操作的任务','info'); return; }
  try{
    const r=await fetch('/api/tasks/star-batch',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({ids,starred:!!value})});
    const j=await r.json().catch(()=>({}));
    if(!r.ok||!j.ok) throw new Error(j.error||('HTTP '+r.status));
    const done=new Set(j.updated||[]);
    done.forEach(tid=>{ const t=allTasks.find(x=>x.id===tid); if(t){ t.starred=!!value; updateCard(t); } });
    const bad=(j.skipped||[]).length+(j.failed||[]).length;
    toast('已'+(value?'加星标':'取消星标')+' '+done.size+' 个'+(bad?'，'+bad+' 个跳过/失败':'')+'，已同步刷新',bad?'warning':'ok');
    await pollTasks();
  }catch(e){ toast('批量星标失败：'+e,'error'); }
}
/* 批量工程包：外层 zip 内每个任务一个独立工程包 */
async function batchExportProject(){
  const ids=[...selectedIds];
  if(!ids.length){ toast('请先勾选要导出的任务','info'); return; }
  try{
    toast('正在打包 '+ids.length+' 个工程包…','info');
    const r=await fetch('/api/project/export-batch',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({ids})});
    const ct=r.headers.get('content-type')||'';
    if(!r.ok||ct.includes('application/json')){
      const j=await r.json().catch(()=>({})); throw new Error(j.error||j.detail||('HTTP '+r.status));
    }
    const blob=await r.blob();
    const fname=zpFileName(r,'LightFrame_Projects.zip');
    _downloadBlob(blob,fname);
    toast('已开始下载：'+fname+'（'+((Number(r.headers.get('X-Project-Count'))||0))+' 个工程包）','ok');
  }catch(e){ toast('批量导出工程包失败：'+e,'error'); }
}

/* 打包下载：勾选了按勾选打包，未勾选则确认后打包全部 */
async function downloadZip(){
  if(zpBusy){ toast('已有打包任务在进行中，请稍候','info'); return; }
  const ids=[...selectedIds];
  let body;
  if(ids.length){ body=JSON.stringify(ids); }
  else {
    if(!confirm('未勾选任务，是否打包全部任务的产物？')) return;
    body='null';
  }
  if(!zpOpen('正在打包下载', zpSummarize(ids))) return;
  try{
    zpStageTimer=setTimeout(()=>{ if(zpBusy && zpCurStage<3) zpStage(2); },1400);
    const r=await fetch('/api/tasks/zip',{method:'POST',headers:{'Content-Type':'application/json'},body});
    clearTimeout(zpStageTimer);
    const ct=r.headers.get('content-type')||'';
    if(!r.ok || ct.includes('application/json')){
      const j=await r.json().catch(()=>({}));
      zpFail(j.error||j.detail||('服务返回 HTTP '+r.status)); return;
    }
    zpStage(3); zpPct=null;
    const blob=await zpReadBlob(r);
    const fname=zpFileName(r,'outputs.zip');
    zpSaveBlob(blob,fname);
    zpFinish(fname,zpHuman(blob.size));
    toast('已开始下载：'+fname,'ok');
  }catch(e){ zpFail('打包失败：'+(e.message||e)); }
}

/* ---------- 选择逻辑 ---------- */
function onSelChange(tid, checked){ if(checked) selectedIds.add(tid); else selectedIds.delete(tid); syncSelAll(); }
function toggleSelAll(checked){ visibleTasks().forEach(t=>{ if(checked) selectedIds.add(t.id); else selectedIds.delete(t.id); }); renderTasks(); }
/* 反选：当前可见任务逐个翻转勾选 */
function toggleSelInvert(){
  const list = visibleTasks();
  if(!list.length){ toast('当前没有可反选的任务','warning'); return; }
  list.forEach(t=>{ selectedIds.has(t.id) ? selectedIds.delete(t.id) : selectedIds.add(t.id); });
  renderTasks();
}
function syncSelAll(){
  const all=document.getElementById('selAll'); if(!all) return;
  const list=visibleTasks();
  if(!list.length){ all.checked=false; return; }
  all.checked = list.every(t=>selectedIds.has(t.id));
}
function onPageSize(){ pageSize=parseInt(document.getElementById('pageSize').value)||20; currentPage=1; renderTasks(); }
function gotoPage(d){ currentPage=Math.max(1,currentPage+d); renderTasks(); }

async function restoreTasks(){
  if(!isGuest()){
    try{
      const r=await fetch('/api/tasks'); const list=await r.json();
      for(const t of list){
        if(t.status==='done' || t.status==='cancelled'){ historicalIds.add(t.id); handledDone.add(t.id); }
        if(t.status==='failed'){ historicalIds.add(t.id); handledFailed.add(t.id); }
      }
      allTasks = list.slice().reverse();
    }catch(e){}
  }
  if(!window.__pollTimer) window.__pollTimer=setInterval(pollTasks,700);
  renderTasks();
}

async function saveToLocalDir(name, handle, tid){
  if(!handle) return;
  // 带 tid 精确定位：多个视频任务成品名可能相近，按名字搜会串文件
  const url = '/api/output/'+encodeURIComponent(name) + (tid ? '?tid='+encodeURIComponent(tid) : '');
  const r = await fetch(url);
  const blob = await r.blob();
  if(!r.ok || (blob.type||'').includes('json')) throw new Error('产物文件不存在');
  const fileHandle = await handle.getFileHandle(name,{create:true});
  const w = await fileHandle.createWritable();
  await w.write(blob); await w.close();
}

// 暂停 / 继续 切换：进行中→暂停（保留文件与进度）；已暂停→继续（从断点恢复至完成）
async function togglePause(tid){
  const t = allTasks.find(x=>x.id===tid);
  const st = t ? t.status : '';
  if(t && t.kind==='video'){ toast('视频合成为原子操作，不支持暂停/继续','info'); return; }
  try{
    if(st === 'running'){
      await fetch('/api/tasks/'+tid+'/pause',{method:'POST'});
      toast('任务已暂停，可随时继续','info');
    } else if(st === 'paused'){
      const r = await fetch('/api/tasks/'+tid+'/resume',{method:'POST'});
      if(!r.ok){ toast('继续失败：任务上下文已丢失','error'); }
      else toast('任务已继续处理','ok');
    }
    await pollTasks();
  }catch(e){ alert('操作失败：'+e); }
}

/* ---------- Toast ---------- */
function toast(title, type='info'){
  const box = document.getElementById('toasts');
  const el = document.createElement('div');
  el.className = 'toast '+type;
  el.innerHTML = `<div class="t-title">${title}</div>`;
  box.appendChild(el);
  setTimeout(()=>{ el.style.opacity='0'; el.style.transition='opacity .3s'; setTimeout(()=>el.remove(),300); }, 4200);
}
if('Notification' in window && Notification.permission==='default'){
  Notification.requestPermission().catch(()=>{});
}

['conv_enabled','crop_enabled','wm_enabled','rz_enabled','tx_enabled'].forEach(id=>{
  document.getElementById(id).addEventListener('change', updateEnabledSummary);
});

/* ---------- 图片加文字：字体 / 模板 / 预览 ---------- */
let FONTS = [];
let editingTplId = null;
// 当前默认字体名：优先取后端标记的 is_default 项，否则取第一项（不再硬编码「思源黑体」）
function defaultFontName(){
  const def=(FONTS||[]).find(f=>f.is_default);
  return (def&&def.name) || ((FONTS&&FONTS[0])&&FONTS[0].name) || '';
}

/* ---- 字体样式 B/I/U 切换按钮（图片模板 + 视频模板共用，Word 式开关） ---- */
// 生成三个按钮的 HTML（prefix 为 id 前缀，如 'tpl' 或 'vt_sub'）
function fsButtons(prefix){
  return '<div class="fs-btn-row">'
    +'<button type="button" class="fs-btn fs-b" id="'+prefix+'_bold" title="加粗" onclick="toggleFsBtn(\''+prefix+'_bold\')">B</button>'
    +'<button type="button" class="fs-btn fs-i" id="'+prefix+'_italic" title="倾斜" onclick="toggleFsBtn(\''+prefix+'_italic\')">I</button>'
    +'<button type="button" class="fs-btn fs-u" id="'+prefix+'_underline" title="下划线" onclick="toggleFsBtn(\''+prefix+'_underline\')">U</button>'
    +'</div>';
}
function toggleFsBtn(id){ const el=document.getElementById(id); if(el) el.classList.toggle('on'); }
function setFsBtns(prefix, bold, italic, underline){
  const set=(k,on)=>{ const el=document.getElementById(prefix+'_'+k); if(el) el.classList.toggle('on', !!on); };
  set('bold',bold); set('italic',italic); set('underline',underline);
}
function fsOn(prefix,k){ const el=document.getElementById(prefix+'_'+k); return !!(el&&el.classList.contains('on')); }
// 由样式对象推导 B/I/U：新字段优先；兼容旧模板 weight>=700 → bold
function fsFromStyle(s){
  s=s||{};
  const legacyBold = (s.bold===undefined && s.italic===undefined && s.underline===undefined)
    ? (parseInt(s.weight,10)>=700) : false;
  return {
    bold: s.bold!==undefined ? !!s.bold : legacyBold,
    italic: !!s.italic,
    underline: !!s.underline,
  };
}

async function loadFonts(force){
  try{
    const url = '/api/fonts' + (force ? '?refresh=1&_='+Date.now() : '');
    const r = await fetch(url); FONTS = await r.json();
  }catch(e){ FONTS = []; }
}
async function refreshFonts(){
  await loadFonts(true);
  fillFontOptions(); fillVtFonts();
  const n = FONTS.filter(f=>f.source!=='system').length;
  toast(n ? `字体已刷新：共 ${FONTS.length} 项（应用自带字体）`
          : `应用字体目录为空，已加载 ${FONTS.length} 个系统字体兜底`, n?'info':'warning');
}
function tplRegionTag(t){
  const rs=(t&&t.style||{}).regions;
  return (Array.isArray(rs)&&rs.length) ? ' · '+rs.length+'处布局' : '';
}
async function loadTemplates(){
  try{
    const list = await (await fetch('/api/text-templates')).json();
    window.__textTplList = list;   // 文案生产「④封面制作」与 AI 生图「④文字布局」共用此列表
    const sel = document.getElementById('tx_template');
    const cur = sel.value;
    sel.innerHTML = '<option value="">— 请先创建/选择模板 —</option>' +
      list.map(t=>`<option value="${tplAttr(t.id)}">${tplOptionLabel(t,`（${escapeHtml((t.style||{}).spec||'')}${tplRegionTag(t)}）`)}</option>`).join('');
    if(cur) sel.value = cur;
    fillMatCoverTpl();
    if(typeof fillAgLayoutSelect==='function') fillAgLayoutSelect();
  }catch(e){}
}
function normHex(h){ h=(h||'#000000').trim(); if(h[0]!=='#') h='#'+h; if(h.length===4) h='#'+h[1]+h[1]+h[2]+h[2]+h[3]+h[3]; return h.slice(0,7); }
function fillFontOptions(){
  const sel=document.getElementById('tpl_font');
  if(!sel) return;
  const cur=sel.value;
  const opts=FONTS.length?FONTS:[{name:defaultFontName()||'系统默认',label:(defaultFontName()||'系统默认')+'（默认字体）',is_default:true}];
  sel.innerHTML = opts.map(f=>`<option value="${escapeHtml(f.name)}" ${f.is_default?'selected':''}>${escapeHtml(f.label||f.name)}</option>`).join('');
  if(cur && opts.some(f=>f.name===cur)) sel.value=cur;
}
async function openCreator(tpl){
  await loadFonts(true);   // 每次打开都重新拉取，新放进 backend/fonts/ 的字体立即可见
  editingTplId = tpl ? tpl.id : null;
  document.getElementById('tx_creatorTitle').textContent = tpl ? '编辑文字模板' : '新建文字模板';
  document.getElementById('tx_creator').style.display='block';
  document.getElementById('tx_creator').scrollIntoView({behavior:'smooth', block:'nearest'});
  fillFontOptions();
  const s = tpl ? (tpl.style||{}) : {};
  document.getElementById('tpl_name').value = tpl ? (tpl.name||'') : '';
  document.getElementById('tpl_spec').value = s.spec||'9:16';
  document.getElementById('tpl_font').value = s.font||defaultFontName();
  document.getElementById('tpl_color').value = normHex(s.color||'#FFFFFF');
  const _fs=fsFromStyle(s); setFsBtns('tpl', _fs.bold, _fs.italic, _fs.underline);
  document.getElementById('tpl_stroke').value = (s.stroke&&s.stroke.width)||0;
  document.getElementById('tpl_stroke_color').value = normHex(s.stroke&&s.stroke.color||'#000000');
  document.getElementById('tpl_shadow').value = (s.shadow&&s.shadow.width)||0;
  document.getElementById('tpl_shadow_color').value = normHex(s.shadow&&s.shadow.color||'#000000');
  document.getElementById('tpl_opacity').value = Math.round((s.opacity||1)*100);
  document.getElementById('tpl_size').value = Math.round((s.size_ratio||0.06)*100);
  document.getElementById('tpl_x').value = Math.round(((s.pos&&s.pos.x!=null)?s.pos.x:0.5)*100);
  document.getElementById('tpl_y').value = Math.round(((s.pos&&s.pos.y!=null)?s.pos.y:0.5)*100);
  document.getElementById('tpl_anchor').value = s.anchor||'center';
  const sh=document.getElementById('tpl_shared'); if(sh) sh.checked = tpl ? !!tpl.shared : false;
  // 多区域模板：恢复区域并切到 multi 模式
  lgRegions=(s.regions||[]).map(r=>Object.assign({},r));
  lgActive=lgRegions.length?0:-1;
  lgFormReady=false;   // 表单此刻仍是顶层 style 值，未与区域同步，禁止 lgSaveActive 回写污染区域 1
  setLgMode(lgRegions.length?'multi':'single', true);
  lgEnsureBound();
  if(lgRegions.length) lgLoadActive();
  syncCreatorLabels();
  updatePvSpec('tpl');
  updatePreview();
}
async function editTemplate(id){
  try{
    const r = await fetch('/api/text-templates/'+encodeURIComponent(id));
    const t = await r.json();
    if(!r.ok || t.error){ tcRestoreEditors(); toast((t.error&&t.error.message)||'无法编辑该模板','error'); return; }
    openCreator(t);
  }catch(e){ toast('读取模板失败：'+e.message,'error'); }
}
async function delTemplate(id){
  if(!confirm('确定删除该文字模板？此操作不可恢复。')) return;
  const r = await fetch('/api/text-templates/'+encodeURIComponent(id),{method:'DELETE'});
  const j = await r.json().catch(()=>({}));
  if(!r.ok || j.ok===false){ toast((j.error&&j.error.message)||'无权删除该模板','error'); return; }
  await refreshAllTemplateViews();
  toast('模板已删除','ok');
}

// ============================ 模板中心 ============================
let tcTab = 'image';
function openTemplateCenter(type, skipPersist){
  if(isGuest()){ toast('请先登录','warning'); return; }
  document.querySelectorAll('.panel').forEach(p=>p.classList.remove('active'));
  const panel=document.getElementById('panel-template-center');
  if(panel) panel.classList.add('active');
  document.querySelectorAll('#menu button').forEach(x=>x.classList.remove('active'));
  const btn=document.querySelector('#menu button[data-tctab="'+type+'"]');
  if(btn) btn.classList.add('active');
  // 模板中心不是图片工具：必须同步隐藏「共用执行区」（从文件添加 / 开始图片批处理），
  // 否则从图片工具切过来时这块与模板无关的内容会残留在页面下方。
  applyToolVisibility('tplcenter');
  setTcTab(type, skipPersist);
  if(typeof MOBILE_LAYOUT==='function' && MOBILE_LAYOUT()) focusWorkspace('panel');
}
function setTcTab(type, skipPersist){
  // 切换到别的 tab 视为离开当前编辑，编辑器归还工作区；点同一个 tab 则保持编辑态
  const _m=window.__tcEditor;
  if(_m && _m.tab!==type) tcRestoreEditors();
  tcTab=type;
  document.querySelectorAll('.tc-tab').forEach(b=>b.classList.toggle('on', b.dataset.tc===type));
  const ids=['image','video','ai'];
  ids.forEach(k=>{ const p=document.getElementById('tc-pane-'+k); if(p) p.style.display = (k===type)?'block':'none'; });
  loadTcData(type);
  if(!skipPersist) saveLastView({kind:'tpl', tab:type});
}
async function loadTcData(type){
  try{
    if(type==='image') await renderTcImageList();
    else if(type==='video') await renderTcVideoList();
    else if(type==='ai') await renderTcAiList();
  }catch(e){}
}
async function renderTcImageList(){
  const box=document.getElementById('tc_imgList'); if(!box) return;
  try{
    const list=await (await fetch('/api/text-templates')).json();
    if(!list.length){ box.innerHTML='<div class="tc-empty">还没有图片模板，点击上方「＋ 新建图片模板」创建。</div>'; return; }
    box.innerHTML=list.map(t=>{
      const s=t.style||{};
      const hit="tcPreview('image','"+t.id+"')";
      const acts = t.can_edit
        ? '<span class="lnk" onclick="tcEditImage(\''+t.id+'\')">编辑</span>'
          +'<span class="lnk" onclick="tcToggleShare(\'image\',\''+t.id+'\','+(t.shared?1:0)+')">'+(t.shared?'取消共享':'共享')+'</span>'
          +'<span class="lnk danger" onclick="tcDelImage(\''+t.id+'\')">删除</span>'
        : '<span class="tag warn" title="他人共享的模板，只读">🔒 只读</span>';
      return '<div class="tc-card"><span class="tc-thumb txt tpv-hit" title="点击预览效果" onclick="'+hit+'">'+escapeHtml((s.spec||'9:16'))+'</span>'
        +'<div class="tc-main"><div class="tc-name"><span class="tpv-hit" title="点击预览效果" onclick="'+hit+'">'+escapeHtml(t.name)+'</span>'+tplShareBadge(t)+'</div>'
        +'<div class="tc-meta">'+escapeHtml((s.spec||'')+' · 创建者 '+(t.owner_name||'—'))+'</div></div>'
        +'<div class="tc-acts"><span class="lnk" onclick="'+hit+'">👁 预览</span>'+acts+'</div></div>';
    }).join('');
  }catch(e){ box.innerHTML='<div class="tc-empty">加载失败</div>'; }
}
async function renderTcVideoList(){
  const box=document.getElementById('tc_vidList'); if(!box) return;
  try{
    const list=await (await fetch('/api/video-templates')).json();
    if(!list.length){ box.innerHTML='<div class="tc-empty">还没有视频模板，点击上方「＋ 新建视频模板」创建。</div>'; return; }
    box.innerHTML=list.map(t=>{
      const hit="tcPreview('video','"+t.id+"')";
      const acts = t.can_edit
        ? '<span class="lnk" onclick="tcEditVideo(\''+t.id+'\')">编辑</span>'
          +'<span class="lnk" onclick="tcToggleShare(\'video\',\''+t.id+'\','+(t.shared?1:0)+')">'+(t.shared?'取消共享':'共享')+'</span>'
          +'<span class="lnk danger" onclick="tcDelVideo(\''+t.id+'\')">删除</span>'
        : '<span class="tag warn" title="他人共享的模板，只读">🔒 只读</span>';
      return '<div class="tc-card"><span class="tc-thumb txt tpv-hit" title="点击预览效果" onclick="'+hit+'">'+escapeHtml(t.spec||'9:16')+'</span>'
        +'<div class="tc-main"><div class="tc-name"><span class="tpv-hit" title="点击预览效果" onclick="'+hit+'">'+escapeHtml(t.name)+'</span>'+tplShareBadge(t)+'</div>'
        +'<div class="tc-meta">'+escapeHtml((t.spec||'')+' · 创建者 '+(t.owner_name||'—'))+'</div></div>'
        +'<div class="tc-acts"><span class="lnk" onclick="'+hit+'">👁 预览</span>'+acts+'</div></div>';
    }).join('');
  }catch(e){ box.innerHTML='<div class="tc-empty">加载失败</div>'; }
}
/* ============ 模板中心「原地编辑」 ============
   用户在哪进入编辑就在哪操作：不切换菜单/面板。把工作区那套编辑器 DOM 节点
   临时挂到模板中心对应 pane（字段、右侧实时预览、保存接口全部复用同一套 DOM），
   保存 / 取消 / 离开时再搬回工作区原位置。工作区自身的编辑行为完全不变。 */
window.__tcEditor = null;
function tcMountEditor(nodeId, hostId, tab){
  tcRestoreEditors();                       // 先撤销上一次未完成的挂载
  const node=document.getElementById(nodeId), host=document.getElementById(hostId);
  if(!node || !host){ toast('编辑区加载失败，请刷新页面','error'); return false; }
  window.__tcEditor={ node:node, parent:node.parentNode, next:node.nextSibling, host:host, tab:tab };
  host.appendChild(node);
  node.style.display='block';
  if(node.scrollIntoView) node.scrollIntoView({behavior:'smooth',block:'nearest'});
  return true;
}
function tcRestoreEditors(){
  const m=window.__tcEditor;
  if(!m) return;
  window.__tcEditor=null;
  m.node.style.display='none';
  if(m.next && m.next.parentNode===m.parent) m.parent.insertBefore(m.node,m.next);
  else if(m.parent) m.parent.appendChild(m.node);
}
/* 关闭编辑器：既隐藏又归还节点（工作区场景下无挂载，等价于原来的隐藏） */
function tcCloseEditor(nodeId){
  tcRestoreEditors();
  const c=document.getElementById(nodeId); if(c) c.style.display='none';
}
function tcNewImage(){ if(tcMountEditor('tx_creator','tc_imageEditorHost','image')) openCreator(null); }
function tcNewVideo(){ if(tcMountEditor('v_creator','tc_videoEditorHost','video')) openVtCreator(null); }
function tcEditImage(id){ if(tcMountEditor('tx_creator','tc_imageEditorHost','image')) editTemplate(id); }
function tcEditVideo(id){ if(tcMountEditor('v_creator','tc_videoEditorHost','video')) editVideoTemplate(id); }
async function tcDelImage(id){ await delTemplate(id); }   // delTemplate 内已统一刷新所有视图
async function tcDelVideo(id){ await delVideoTemplate(id); }
async function tcToggleShare(type, id, cur){
  const api = type==='image' ? '/api/text-templates' : type==='video' ? '/api/video-templates' : '/api/prompt-templates';
  try{
    const t=await (await fetch(api+'/'+encodeURIComponent(id))).json();
    if(!t || t.error){ toast('无权操作该模板','error'); return; }
    const payload=Object.assign({}, t, {shared: !cur});
    ['can_edit','readonly','is_mine','owner_name'].forEach(k=>delete payload[k]);
    const r=await fetch(api,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
    const j=await r.json();
    if(!r.ok || j.ok===false){ toast((j.error&&j.error.message)||'操作失败','error'); return; }
    await refreshAllTemplateViews();
    toast(cur?'已取消共享':'已共享','ok');
  }catch(e){ toast('操作失败：'+e.message,'error'); }
}

// ---------- AI 提示词模板 ----------
let ptplBlocks = [];
let ptplEditingId = null;
let ptplCurBlock = null;
async function renderTcAiList(){
  const box=document.getElementById('tc_aiList'); if(!box) return;
  try{
    const list=await (await fetch('/api/prompt-templates')).json();
    if(!list.length){ box.innerHTML='<div class="tc-empty">还没有 AI 提示词模板，点击上方「＋ 新建 AI 提示词模板」创建；也可在各工作场景点「＋ 存为模板」直接创建。</div>'; return; }
    const labelOf=k=>((window.__tplCenter.scopes||[]).find(s=>s.key===k)||{}).label||k;
    box.innerHTML=list.map(t=>{
      const hit="tcPreview('prompt','"+t.id+"')";
      const acts = t.can_edit
        ? '<span class="lnk" onclick="openPtplEditor(\''+t.id+'\')">编辑</span>'
          +'<span class="lnk" onclick="tcToggleShare(\'ai\',\''+t.id+'\','+(t.shared?1:0)+')">'+(t.shared?'取消共享':'共享')+'</span>'
          +'<span class="lnk danger" onclick="delPtpl(\''+t.id+'\')">删除</span>'
        : '<span class="tag warn" title="他人共享的模板，只读">🔒 只读</span>';
      const nblk=(t.blocks||[]).length;
      const tags=(t.scopes||[]);
      const scopeTxt=tags.length?tags.map(labelOf).join(' / '):'通用（所有场景）';
      return '<div class="tc-card"><span class="tc-thumb txt tpv-hit" title="点击预览效果" onclick="'+hit+'">AI</span>'
        +'<div class="tc-main"><div class="tc-name"><span class="tpv-hit" title="点击预览效果" onclick="'+hit+'">'+escapeHtml(t.name)+'</span>'+tplShareBadge(t)+'</div>'
        +'<div class="tc-meta">'+escapeHtml((t.scene||'')+(t.scene?' · ':''))+nblk+' 个可替换块 · 适用：'+escapeHtml(scopeTxt)+' · 创建者 '+escapeHtml(t.owner_name||'—')+'</div></div>'
        +'<div class="tc-acts"><span class="lnk" onclick="'+hit+'">👁 预览</span>'+acts+'</div></div>';
    }).join('');
  }catch(e){ box.innerHTML='<div class="tc-empty">加载失败</div>'; }
}

/* ============ 模板中心：点击模板预览实际效果（图片 / 视频 / AI 提示词） ============
   图片 / 视频调用与工作区编辑器相同的真实渲染接口，生成示例效果图；
   AI 提示词展示正文、可试填 {} 块，并实时给出「最终给 AI 的提示词」。
   预览全程只读：示例文字 / 底图 / 试填值都不会写回模板，共享只读模板同样可预览。 */
let tpvCtx=null, tpvTimer=null, tpvUrl=null, tpvSeq=0;
const TPV_API={image:'/api/text-templates',video:'/api/video-templates',prompt:'/api/prompt-templates'};
const TPV_ICON={image:'🖼️',video:'🎞️',prompt:'🤖'};
async function tcPreview(type, id){
  try{
    const r=await fetch(TPV_API[type]+'/'+encodeURIComponent(id));
    const t=await r.json();
    if(!r.ok || !t || t.error || !t.id){ toast((t&&t.error&&t.error.message)||'无法预览该模板','error'); return; }
    clearTimeout(tpvTimer); tpvSeq++;
    if(tpvUrl){ URL.revokeObjectURL(tpvUrl); tpvUrl=null; }
    tpvCtx={type:type, tpl:t, values:{}};
    (t.blocks||[]).forEach(b=>{ tpvCtx.values[b.key]=b.value||b.default||''; });
    document.getElementById('tpv_title').innerHTML=
      TPV_ICON[type]+' '+escapeHtml(t.name||'未命名模板')+' '+tplShareBadge(t);
    const bits=[];
    if(type==='image') bits.push('图片加文字 / 封面文字样式 · 规格 '+escapeHtml((t.style||{}).spec||'9:16'));
    if(type==='video') bits.push('视频字幕 + 顶部标题样式 · 规格 '+escapeHtml(t.spec||'9:16'));
    if(type==='prompt') bits.push('场景 '+escapeHtml(t.scene||'通用')+' · 角色 '+escapeHtml(t.role||'未设置')+' · '+(t.blocks||[]).length+' 个可替换块');
    bits.push('创建者 '+escapeHtml(t.owner_name||'—'));
    if(t.can_edit===false) bits.push('他人共享模板 · 只读');
    document.getElementById('tpv_meta').innerHTML=bits.join(' · ');
    const isPrompt=(type==='prompt');
    document.getElementById('tpv_media').style.display=isPrompt?'none':'grid';
    document.getElementById('tpv_prompt').style.display=isPrompt?'grid':'none';
    document.getElementById('tpv_imgFields').style.display=type==='image'?'block':'none';
    document.getElementById('tpv_vidFields').style.display=type==='video'?'block':'none';
    document.getElementById('tpv_copy').style.display=isPrompt?'':'none';
    document.getElementById('tpv_edit').style.display=(t.can_edit===false)?'none':'';
    const img=document.getElementById('tpv_img');
    img.style.display='none'; img.removeAttribute('src');
    const ph=document.getElementById('tpv_placeholder');
    ph.style.display=''; ph.textContent='正在生成预览…';
    document.getElementById('tpv_status').textContent='正在生成预览…';
    document.getElementById('tplPreviewPop').style.display='flex';
    if(isPrompt) renderTpvPrompt(); else renderTpvImage();
  }catch(e){ toast('预览失败：'+e.message,'error'); }
}
function closeTplPreview(){
  document.getElementById('tplPreviewPop').style.display='none';
  clearTimeout(tpvTimer); tpvSeq++;
  if(tpvUrl){ URL.revokeObjectURL(tpvUrl); tpvUrl=null; }
  tpvCtx=null;
}
function scheduleTpv(){ clearTimeout(tpvTimer); tpvTimer=setTimeout(renderTpvImage,260); }
async function renderTpvImage(){
  const c=tpvCtx; if(!c || c.type==='prompt') return;
  const seq=++tpvSeq, st=document.getElementById('tpv_status');
  const fd=new FormData();
  if(c.type==='image'){
    const style=Object.assign({}, c.tpl.style||{});
    style.spec=style.spec||'9:16';
    fd.append('style',JSON.stringify(style));
    fd.append('spec',style.spec);
    fd.append('text',(document.getElementById('tpv_text').value||'').split('\n')[0]||'光影工坊');
  }else{
    const t=c.tpl;
    fd.append('style',JSON.stringify({spec:t.spec||'9:16',
      subtitle_enabled:t.subtitle_enabled!==false, title_enabled:t.title_enabled!==false,
      subtitle:t.subtitle||{}, title:t.title||{}}));
    fd.append('spec',t.spec||'9:16');
    fd.append('title_text',document.getElementById('tpv_title_text').value||'视频顶部标题');
    fd.append('subtitle_text',document.getElementById('tpv_sub_text').value||'这里显示字幕内容');
  }
  const bg=document.getElementById('tpv_bg');
  if(bg && bg.files && bg.files[0]) fd.append('bg',bg.files[0]);
  st.textContent='正在生成预览…';
  try{
    const url=c.type==='image'?'/api/text-templates/preview':'/api/video-templates/preview';
    const r=await fetch(url,{method:'POST',body:fd});
    if(!r.ok) throw new Error('HTTP '+r.status);
    const blob=await r.blob();
    if(seq!==tpvSeq) return;                 // 丢弃过期请求，避免文案快输时回跳
    if(tpvUrl) URL.revokeObjectURL(tpvUrl);
    tpvUrl=URL.createObjectURL(blob);
    const img=document.getElementById('tpv_img');
    img.src=tpvUrl; img.style.display='block';
    document.getElementById('tpv_placeholder').style.display='none';
    st.textContent='预览已生成 · 修改文案或底图会自动刷新';
  }catch(e){ if(seq===tpvSeq) st.textContent='预览生成失败：'+e.message; }
}
function renderTpvPrompt(){
  const c=tpvCtx; if(!c || c.type!=='prompt') return;
  const t=c.tpl, body=t.body||'', blocks=t.blocks||[];
  const re=/\{\s*([A-Za-z0-9_\u4e00-\u9fa5]+)\s*\}/g;
  let html='',last=0,m;
  while((m=re.exec(body))){
    html+=escapeHtml(body.slice(last,m.index));
    const b=blocks.find(x=>x.key===m[1]);
    html+='<span class="tpv-block">{'+escapeHtml(b?(b.label||b.key):m[1])+'}</span>';
    last=m.index+m[0].length;
  }
  html+=escapeHtml(body.slice(last));
  document.getElementById('tpv_body').innerHTML=html||'<span class="hint">（模板正文为空）</span>';
  document.getElementById('tpv_blocks').innerHTML=blocks.length
    ? blocks.map(b=>'<div class="tpv-block-row"><span>'+escapeHtml(b.label||b.key)+'</span>'
        +'<input type="text" data-key="'+tplAttr(b.key)+'" value="'+tplAttr(c.values[b.key]||'')+'"'
        +' placeholder="留空则用默认值" oninput="onTpvBlockInput(this)"></div>').join('')
    : '<div class="hint">该模板没有 {} 可替换块，正文即为最终提示词。</div>';
  renderTpvFinal();
}
function onTpvBlockInput(el){
  if(!tpvCtx) return;
  tpvCtx.values[el.getAttribute('data-key')]=el.value;
  renderTpvFinal();
}
/* 与后端 build_prompt(drop_unfilled=True) 完全一致：本次值优先、缺省用 default，
   未填且无默认值的块剔除，{} 标记绝不出现在最终提示词里。 */
function tpvFinalText(){
  const c=tpvCtx; if(!c || c.type!=='prompt') return '';
  const t=c.tpl, blocks=t.blocks||[];
  const re=/\{\s*([A-Za-z0-9_\u4e00-\u9fa5]+)\s*\}/g;
  return (t.body||'').replace(re,(m,k)=>{
    const b=blocks.find(x=>x.key===k);
    if(!b) return '';
    const raw=(c.values[k]!=null?c.values[k]:'')||b.default||'';
    return String(raw).trim();
  });
}
function renderTpvFinal(){
  const el=document.getElementById('tpv_final');
  if(el) el.textContent=tpvFinalText()||'（暂无内容）';
}
async function tpvCopyFinal(){
  const txt=tpvFinalText();
  if(!txt){ toast('当前没有可复制的提示词','warning'); return; }
  try{ await navigator.clipboard.writeText(txt); toast('最终提示词已复制','ok'); return; }
  catch(e){
    const ta=document.createElement('textarea');
    ta.value=txt; ta.style.position='fixed'; ta.style.opacity='0';
    document.body.appendChild(ta); ta.select();
    try{ document.execCommand('copy'); toast('最终提示词已复制','ok'); }
    catch(_){ toast('复制失败，请手动选中右侧文本','warning'); }
    document.body.removeChild(ta);
  }
}
function tpvEditCurrent(){
  const c=tpvCtx; if(!c) return;
  const id=c.tpl.id, type=c.type;
  closeTplPreview();
  if(type==='image') tcEditImage(id);
  else if(type==='video') tcEditVideo(id);
  else openPtplEditor(id);
}

async function openPtplEditor(id, preset){
  ptplEditingId = id||null;
  preset = preset || {};
  // 场景标签来自模板中心聚合接口；极端情况下未加载时先补一次，避免复选框为空
  if(!(window.__tplCenter.scopes||[]).length) await loadTemplateCenter();
  document.getElementById('ptpl_title').textContent = id?'编辑 AI 提示词模板':'保存为 AI 提示词模板';
  let t={};
  if(id){ try{ const r=await fetch('/api/prompt-templates/'+encodeURIComponent(id)); t=await r.json(); }catch(e){} }
  document.getElementById('ptpl_name').value = t.name||preset.name||'';
  document.getElementById('ptpl_scene').value = t.scene||preset.scene||'';
  document.getElementById('ptpl_role').value = t.role||'';
  document.getElementById('ptpl_body').value = t.body||preset.body||'';
  ptplBlocks = (t.blocks||[]).map(b=>({key:b.key,label:b.label,default:b.default,value:b.value}));
  document.getElementById('ptpl_shared').checked = !!t.shared;
  // 场景标签：已存模板用自身 scopes；新建时预填当前工作场景（用户可改）
  fillPtplScopes();
  const chosen = id ? (t.scopes||[]) : (preset.scopes||[]);
  document.querySelectorAll('#ptpl_scopes input[type=checkbox]').forEach(cb=>{
    cb.checked = chosen.indexOf(cb.value)>=0;
  });
  // 预填正文时重新解析 {} 块（保留已有块的显示名/默认值）
  if(preset.body && !id) onPtplBodyInput();
  document.getElementById('ptplEditor').style.display='flex';
  renderPtplHighlight();
  renderPtplFinal();
}
function closePtplEditor(){ document.getElementById('ptplEditor').style.display='none'; }
function onPtplBodyInput(){
  const body=document.getElementById('ptpl_body').value;
  const re=/\{\s*([A-Za-z0-9_\u4e00-\u9fa5]+)\s*\}/g; let m;
  const keys=[]; const seen=new Set();
  while((m=re.exec(body))){ if(!seen.has(m[1])){ seen.add(m[1]); keys.push(m[1]); } }
  const old={}; ptplBlocks.forEach(b=>old[b.key]=b);
  ptplBlocks = keys.map(k=>({ key:k, label:(old[k]&&old[k].label)||k, default:(old[k]&&old[k].default)||'', value:(old[k]&&old[k].value)||'' }));
  renderPtplHighlight();
  renderPtplFinal();
}
function renderPtplHighlight(){
  const body=document.getElementById('ptpl_body').value;
  document.getElementById('ptpl_blockcount').textContent=ptplBlocks.length;
  if(!ptplBlocks.length){ document.getElementById('ptpl_highlight').innerHTML='<span class="hint">（暂无 {} 块，在正文用 {块名} 包裹即可生成可替换块）</span>'; return; }
  const re=/\{\s*([A-Za-z0-9_\u4e00-\u9fa5]+)\s*\}/g;
  let html=''; let last=0; let m;
  while((m=re.exec(body))){
    html+=escapeHtml(body.slice(last,m.index));
    const key=m[1];
    const b=ptplBlocks.find(x=>x.key===key)||{key,label:key};
    const filled=(b.value||b.default||'')?true:false;
    html+='<span class="ptpl-block" title="点击修改「'+escapeHtml(b.label||key)+'」" onclick="openPtplBlockPop(\''+encodeURIComponent(key)+'\')">{'+escapeHtml(b.label||key)+'}'+(filled?'✓':'')+'</span>';
    last=m.index+m[0].length;
  }
  html+=escapeHtml(body.slice(last));
  document.getElementById('ptpl_highlight').innerHTML=html;
}
function openPtplBlockPop(key){
  key=decodeURIComponent(key);
  ptplCurBlock=key;
  const b=ptplBlocks.find(x=>x.key===key)||{key,label:key,default:'',value:''};
  document.getElementById('ptpl_block_key').textContent=key;
  document.getElementById('ptpl_block_label').value=b.label||key;
  document.getElementById('ptpl_block_default').value=b.default||'';
  document.getElementById('ptpl_block_value').value=b.value||'';
  document.getElementById('ptplBlockPop').style.display='flex';
}
function closePtplBlockPop(){ document.getElementById('ptplBlockPop').style.display='none'; }
function applyPtplBlock(){
  const key=ptplCurBlock; if(!key) return;
  let b=ptplBlocks.find(x=>x.key===key);
  if(!b){ b={key,label:key,default:'',value:''}; ptplBlocks.push(b); }
  b.label=document.getElementById('ptpl_block_label').value.trim()||key;
  b.default=document.getElementById('ptpl_block_default').value;
  b.value=document.getElementById('ptpl_block_value').value;
  closePtplBlockPop();
  renderPtplHighlight();
  renderPtplFinal();
}
function renderPtplFinal(){
  const body=document.getElementById('ptpl_body').value;
  const re=/\{\s*([A-Za-z0-9_\u4e00-\u9fa5]+)\s*\}/g;
  const out=body.replace(re,(m,k)=>{
    const b=ptplBlocks.find(x=>x.key===k);
    if(!b) return m;
    const v=(b.value||b.default||'').trim();
    return v||m;
  });
  document.getElementById('ptpl_final').textContent=out;
}
async function savePtpl(){
  const body=document.getElementById('ptpl_body').value;
  const scopes=[...document.querySelectorAll('#ptpl_scopes input[type=checkbox]:checked')].map(cb=>cb.value);
  const payload={
    name:(document.getElementById('ptpl_name').value||'').trim()||'未命名提示词模板',
    scene:document.getElementById('ptpl_scene').value.trim(),
    role:document.getElementById('ptpl_role').value.trim(),
    body:body, blocks:ptplBlocks, scopes:scopes,
    shared:document.getElementById('ptpl_shared').checked
  };
  if(ptplEditingId) payload.id=ptplEditingId;
  try{
    const r=await fetch('/api/prompt-templates',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
    const j=await r.json();
    if(!r.ok || j.ok===false){ toast((j.error&&j.error.message)||'保存失败','error'); return; }
    closePtplEditor();
    // 统一刷新：模板中心 + 所有工作场景选择器同步出现这份新模板
    await refreshAllTemplateViews();
    const bar=window.__ptplAfterSaveBar;
    if(bar && j.template && j.template.id){
      const sel=bar.querySelector('.ptpl-sel');
      if(sel) sel.value=j.template.id;
      window.__ptplAfterSaveBar=null;
    }
    toast('已保存到模板中心，所有场景已自动加载','ok');
  }catch(e){ toast('保存失败：'+e.message,'error'); }
}
async function delPtpl(id){
  if(!confirm('确定删除该 AI 提示词模板？此操作不可恢复。')) return;
  const r=await fetch('/api/prompt-templates/'+encodeURIComponent(id),{method:'DELETE'});
  const j=await r.json().catch(()=>({}));
  if(!r.ok || j.ok===false){ toast((j.error&&j.error.message)||'无权删除','error'); return; }
  await refreshAllTemplateViews();
  toast('已删除','ok');
}

// ============ 模板中心 = 全应用唯一数据源 ============
// 一次拉取三类模板，分发到所有工作场景的选择器；任何地方新建/修改/删除后都调用
// refreshAllTemplateViews()，保证「模板中心控制所有场景」且各处自动加载最新模板。
window.__tplCenter = {image:[], video:[], prompt:[], scopes:[]};

async function loadTemplateCenter(){
  try{
    const j=await (await fetch('/api/template-center/all')).json();
    if(j && j.ok){
      window.__tplCenter = {
        image: Array.isArray(j.image)?j.image:[],
        video: Array.isArray(j.video)?j.video:[],
        prompt: Array.isArray(j.prompt)?j.prompt:[],
        scopes: Array.isArray(j.scopes)?j.scopes:[]
      };
    }
  }catch(e){}
  fillPtplBars();
  fillPtplScopes();
}

async function refreshAllTemplateViews(){
  await Promise.all([
    loadTemplates().catch(()=>{}),
    loadVideoTemplates().catch(()=>{}),
    loadTemplateCenter()
  ]);
  const panel=document.getElementById('panel-template-center');
  if(panel && panel.classList.contains('active')) await loadTcData(tcTab);
}

/* 所有工作场景的「提示词模板」下拉：按场景标签过滤，未打标签的通用模板处处可见 */
function ptplBarScopes(bar){
  return (bar.getAttribute('data-ptpl-scopes')||'').split(',').map(s=>s.trim()).filter(Boolean);
}
function ptplBarApplicable(t, scopes){
  const tags = Array.isArray(t.scopes) ? t.scopes : [];
  if(!tags.length) return true;                       // 通用模板
  return tags.some(x=>scopes.indexOf(x)>=0);
}
function fillPtplBars(){
  const all=window.__tplCenter.prompt||[];
  document.querySelectorAll('.ptpl-bar').forEach(bar=>{
    const sel=bar.querySelector('.ptpl-sel'); if(!sel) return;
    const scopes=ptplBarScopes(bar);
    const usable=all.filter(t=>ptplBarApplicable(t,scopes));
    const cur=sel.value;
    sel.innerHTML='<option value="">— 从模板中心选择（'+usable.length+'）—</option>'+
      usable.map(t=>'<option value="'+tplAttr(t.id||'')+'">'
        +tplOptionLabel(t, t.scene?' · '+escapeHtml(String(t.scene)):'')+'</option>').join('');
    if(cur && usable.some(t=>t.id===cur)) sel.value=cur;
  });
}
function fillPtplScopes(){
  const box=document.getElementById('ptpl_scopes'); if(!box) return;
  const list=window.__tplCenter.scopes||[];
  if(!list.length){ box.innerHTML='<span class="hint">（场景列表加载中…）</span>'; return; }
  box.innerHTML=list.map(s=>'<label><input type="checkbox" value="'+escapeHtml(s.key)+'"> '
    +escapeHtml(s.label)+'</label>').join('');
}

/* 工作场景点选条：导入 / 修改 / 存为模板 —— 三条路都落到模板中心同一份文件 */
async function ptplBarAct(btn, act){
  if(isGuest()){ toast('请先登录','warning'); return; }
  const bar=btn.closest('.ptpl-bar'); if(!bar) return;
  // 每次操作都从模板中心重新拉取，保证用到的一定是最新统一数据源
  await loadTemplateCenter();
  const target=bar.getAttribute('data-ptpl-target');
  const scopes=ptplBarScopes(bar);
  const sel=bar.querySelector('.ptpl-sel');
  const input=document.getElementById(target);
  if(act==='save'){
    // 临时创建：把当前输入框内容预填成模板正文，保存后统一进模板中心
    window.__ptplAfterSaveBar=bar;
    openPtplEditor(null, {
      body: input ? (input.value||'') : '',
      scopes: scopes,
      scene: (window.__tplCenter.scopes.find(s=>scopes.indexOf(s.key)>=0)||{}).label || ''
    });
    return;
  }
  const id=sel?sel.value:'';
  if(!id){ toast('请先从下拉选择一个提示词模板','warning'); return; }
  const tpl=(window.__tplCenter.prompt||[]).find(t=>t.id===id);
  if(!tpl){ toast('模板已失效，请刷新页面','error'); return; }
  if(act==='edit'){
    if(tpl.can_edit===false){ toast('只读模板：仅创建者或管理员可修改','warning'); return; }
    openPtplEditor(id); return;
  }
  openPtplUse(tpl, target);
}

// ---------- 工作场景：套用模板（{} 块填写 + 最终给 AI 的提示词） ----------
let ptplUseCtx=null, ptplUseBlockKey=null;
function openPtplUse(tpl, target){
  ptplUseCtx={
    id:tpl.id, name:tpl.name||'未命名模板', target:target,
    body:tpl.body||'',
    blocks:(tpl.blocks||[]).map(b=>({key:b.key,label:b.label||b.key,
      default:b.default||'', value:b.value||''}))
  };
  document.getElementById('ptplUse_name').textContent=ptplUseCtx.name;
  document.getElementById('ptplUsePop').style.display='flex';
  renderPtplUseHighlight(); renderPtplUseFinal();
}
function closePtplUsePop(){ document.getElementById('ptplUsePop').style.display='none'; }
function renderPtplUseHighlight(){
  const c=ptplUseCtx; if(!c) return;
  const re=/\{\s*([A-Za-z0-9_\u4e00-\u9fa5]+)\s*\}/g;
  let html='',last=0,m,n=0;
  while((m=re.exec(c.body))){
    html+=escapeHtml(c.body.slice(last,m.index));
    const b=c.blocks.find(x=>x.key===m[1]);
    const filled=b && ((b.value||b.default||'').trim());
    n++;
    html+='<span class="ptpl-block'+(filled?'':' miss')+'" title="点击填写「'+escapeHtml(b?(b.label||b.key):m[1])+'」" '
      +'onclick="openPtplUseBlockPop(\''+encodeURIComponent(m[1])+'\')">{'
      +escapeHtml(b?(b.label||b.key):m[1])+'}'+(filled?'✓':'?')+'</span>';
    last=m.index+m[0].length;
  }
  html+=escapeHtml(c.body.slice(last));
  document.getElementById('ptplUse_highlight').innerHTML=html||
    '<span class="hint">（该模板没有 {} 块，可直接应用）</span>';
  document.getElementById('ptplUse_blockcount').textContent=n;
}
function ptplUseFinalText(){
  const c=ptplUseCtx; if(!c) return '';
  const re=/\{\s*([A-Za-z0-9_\u4e00-\u9fa5]+)\s*\}/g;
  return c.body.replace(re,(m,k)=>{
    const b=c.blocks.find(x=>x.key===k);
    if(!b) return '';                       // 未知块直接剔除，绝不把 {} 发给 AI
    return (b.value||b.default||'').trim(); // 未填且无默认 → 剔除
  });
}
function renderPtplUseFinal(){
  document.getElementById('ptplUse_final').textContent=ptplUseFinalText();
}
function openPtplUseBlockPop(key){
  key=decodeURIComponent(key);
  ptplUseBlockKey=key;
  const c=ptplUseCtx;
  const b=(c.blocks||[]).find(x=>x.key===key)||{key,label:key,default:'',value:''};
  document.getElementById('ptplUse_block_key').textContent=key;
  document.getElementById('ptplUse_block_label').value=b.label||key;
  document.getElementById('ptplUse_block_default').value=b.default||'';
  document.getElementById('ptplUse_block_value').value=b.value||'';
  document.getElementById('ptplUseBlockPop').style.display='flex';
}
function closePtplUseBlockPop(){ document.getElementById('ptplUseBlockPop').style.display='none'; }
function applyPtplUseBlock(){
  const c=ptplUseCtx; if(!c||!ptplUseBlockKey) return;
  const b=c.blocks.find(x=>x.key===ptplUseBlockKey);
  if(b) b.value=document.getElementById('ptplUse_block_value').value;
  closePtplUseBlockPop();
  renderPtplUseHighlight(); renderPtplUseFinal();
}
async function applyPtplUse(mode){
  const c=ptplUseCtx; if(!c) return;
  const input=document.getElementById(c.target);
  if(!input){ toast('目标输入框不存在','error'); return; }
  let final=ptplUseFinalText();
  // 由后端按同一规则复核渲染，确保 {} 标记绝不进入 AI 请求
  // values 传全部块（含留空），后端 value 优先、缺省 default，与前端预览完全一致
  try{
    const values={}; (c.blocks||[]).forEach(b=>{ values[b.key]=b.value||''; });
    const r=await fetch('/api/prompt-templates/render',{method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({id:c.id, values:values, drop_unfilled:true})});
    const j=await r.json().catch(()=>({}));
    if(r.ok && j.ok && typeof j.prompt==='string') final=j.prompt;
  }catch(e){ /* 网络异常时用本地一致规则兜底 */ }
  const cur=(input.value||'').trim();
  if(mode==='append' && cur) input.value=cur+'\n'+final;
  else input.value=final;
  input.dispatchEvent(new Event('input',{bubbles:true}));
  closePtplUsePop();
  toast('已'+(mode==='append'?'追加':'导入')+'模板提示词（{} 块未发给 AI）','ok');
}
function ptplUseEditTemplate(){
  const c=ptplUseCtx; if(!c) return;
  const id=c.id;
  closePtplUsePop();
  openPtplEditor(id);   // 修改后统一存回模板中心
}
/* ============ 多区域文字布局编辑器（模板中心 · 图片模板） ============ */
let lgMode='single';        // single（原单区域）/ multi（多区域布局）
let lgRegions=[];           // [{id,text,enabled,...style}]
let lgActive=-1;           // 当前选中的区域下标
let lgDraft=null;          // 预览图拖拽草稿 {x,y,w,h}
let lgStart=null;
let lgBound=false;
let lgFormReady=false;     // 表单是否已与 lgRegions[lgActive] 同步（未同步前禁止回写，防止污染区域数据）

function setLgMode(mode, skipForm){
  lgMode=mode;
  const multi=mode==='multi';
  const b1=document.getElementById('lgModeSingle'), b2=document.getElementById('lgModeMulti');
  if(b1) b1.classList.toggle('on',!multi);
  if(b2) b2.classList.toggle('on',multi);
  const box=document.getElementById('lgRegionBox'); if(box) box.style.display=multi?'':'none';
  const wrap=document.getElementById('lgPvWrap'), pv=document.getElementById('tpl_preview');
  if(wrap) wrap.style.display=multi?'':'none';
  if(pv) pv.style.display=multi?'none':'';
  if(multi){
    if(!lgRegions.length) lgRegions=[newLgRegion()];
    lgActive=0;
    renderLgRegions();
    if(!skipForm){
      lgLoadActive();
      updatePreview();   // skipForm（打开既有模板）时由 openCreator 在 lgLoadActive 之后统一刷新
    }
  }else{
    if(!skipForm && lgRegions.length && typeof toast==='function')
      toast('已切回单区域：保存时不会保留 '+lgRegions.length+' 处布局，切回多区域可恢复','warning');
    updatePreview();
  }
}
function newLgRegion(){
  const s=collectStyle();
  return Object.assign({}, s, {
    id:'r'+Math.random().toString(36).slice(2,8),
    text:'', enabled:true,
    pos:{x:0.5,y:0.5}, size_ratio:0.07
  });
}
function renderLgRegions(){
  const el=document.getElementById('lgRegionList'); if(!el) return;
  const cnt=document.getElementById('lgRegionCount'); if(cnt) cnt.textContent=lgRegions.length;
  el.innerHTML=lgRegions.map((r,i)=>`<div class="lg-reg-item ${i===lgActive?'on':''}" onclick="lgSelect(${i})">
    <input type="checkbox" ${r.enabled!==false?'checked':''} onclick="event.stopPropagation();lgToggle(${i},this.checked)" title="启用/停用该区域">
    <span class="lg-no">${i+1}</span>
    <input type="text" class="lg-inline-text" value="${escapeHtml(r.text||'')}" placeholder="该处预设文案（可留空）" onclick="event.stopPropagation()" oninput="lgSetText(${i},this.value)">
    <span class="lg-pos">${Math.round((r.pos?.x||0)*100)},${Math.round((r.pos?.y||0)*100)}%</span>
    <button type="button" class="lg-del" onclick="event.stopPropagation();lgDelete(${i})" title="删除该区域">×</button>
  </div>`).join('');
  lgDrawBoxes();
}
function lgSetText(i,v){
  if(!lgRegions[i]) return;
  lgRegions[i].text=v;
  if(i===lgActive){ const t=document.getElementById('lgCurText'); if(t && t.value!==v) t.value=v; }
  if(typeof schedulePreview==='function') schedulePreview();
}
function lgSyncListText(){
  const items=document.querySelectorAll('#lgRegionList .lg-inline-text');
  if(items[lgActive] && lgRegions[lgActive]) items[lgActive].value=lgRegions[lgActive].text||'';
}
function lgSaveExtra(){
  if(lgMode!=='multi'||lgActive<0||!lgRegions[lgActive]||!lgFormReady) return;
  const mw=parseFloat((document.getElementById('lgMaxW')||{}).value||86)/100;
  const ls=parseFloat((document.getElementById('lgLineSpacing')||{}).value||1.2);
  lgRegions[lgActive].max_width_ratio=Math.max(0.15,Math.min(0.95,mw));
  lgRegions[lgActive].line_spacing=Math.max(0.8,Math.min(2.5,ls));
  lgDrawBoxes();
  if(typeof schedulePreview==='function') schedulePreview();
}
function lgSelect(i){
  lgSaveActive();       // 先把当前表单写回旧区域
  lgActive=i; lgLoadActive(); renderLgRegions();
}
function lgToggle(i,on){ lgRegions[i].enabled=on; renderLgRegions(); updatePreview(); }
function lgDelete(i){
  if(lgRegions.length<=1){ toast('至少保留一个区域','warning'); return; }
  lgRegions.splice(i,1);
  lgActive=Math.min(lgActive,lgRegions.length-1);
  lgLoadActive(); renderLgRegions(); updatePreview();
}
function addLgRegion(){
  lgSaveActive();
  const r=newLgRegion();
  const base=lgRegions[lgActive]||lgRegions[0]||{};
  Object.assign(r,{spec:base.spec,font:base.font,color:base.color,
    stroke:base.stroke,shadow:base.shadow,opacity:base.opacity,size_ratio:base.size_ratio});
  lgRegions.push(r); lgActive=lgRegions.length-1;
  lgLoadActive(); renderLgRegions(); updatePreview();
  toast('已添加区域，请在预览图上拖拽定位','ok');
}
function lgSaveActive(){
  if(lgMode!=='multi'||lgActive<0||!lgRegions[lgActive]||!lgFormReady) return;
  const s=collectStyle();
  // 最大宽度 / 行距不在单区域表单里，多区域模式下单独收集
  const mw=document.getElementById('lgMaxW'), ls=document.getElementById('lgLineSpacing');
  if(mw) s.max_width_ratio=Math.max(0.15,Math.min(0.95,(parseFloat(mw.value)||86)/100));
  if(ls) s.line_spacing=Math.max(0.8,Math.min(2.5,parseFloat(ls.value)||1.2));
  lgRegions[lgActive]=Object.assign({},lgRegions[lgActive],s,{
    id:lgRegions[lgActive].id,
    text:(document.getElementById('lgCurText')||{}).value||'',
    enabled:lgRegions[lgActive].enabled!==false
  });
}
function lgLoadActive(){
  const r=lgRegions[lgActive]; if(!r) return;
  lgFormReady=false;   // 同步开始前先关闸，期间任何 updatePreview/collectFullStyle 都不得回写
  const set=(id,v)=>{ const el=document.getElementById(id); if(el) el.value=v; };
  set('tpl_spec',r.spec||'9:16');
  set('tpl_font',r.font||'');
  set('tpl_color',normHex(r.color||'#FFFFFF'));
  const _fs=fsFromStyle(r); setFsBtns('tpl',_fs.bold,_fs.italic,_fs.underline);
  set('tpl_stroke',(r.stroke&&r.stroke.width)||0);
  set('tpl_stroke_color',normHex(r.stroke&&r.stroke.color||'#000000'));
  set('tpl_shadow',(r.shadow&&r.shadow.width)||0);
  set('tpl_shadow_color',normHex(r.shadow&&r.shadow.color||'#000000'));
  set('tpl_opacity',Math.round((r.opacity||1)*100));
  set('tpl_size',Math.round((r.size_ratio||0.06)*100));
  set('tpl_x',Math.round(((r.pos&&r.pos.x!=null)?r.pos.x:0.5)*100));
  set('tpl_y',Math.round(((r.pos&&r.pos.y!=null)?r.pos.y:0.5)*100));
  set('tpl_anchor',r.anchor||'center');
  set('lgMaxW',Math.round((r.max_width_ratio||0.86)*100));
  set('lgLineSpacing',r.line_spacing||1.2);
  let t=document.getElementById('lgCurText');
  if(t) t.value=r.text||'';
  lgFormReady=true;    // 表单已与当前区域对齐，此后才允许回写
  syncCreatorLabels(); updatePvSpec('tpl');
}
function lgDrawBoxes(){
  const wrap=document.getElementById('lgPvWrap'); if(!wrap) return;
  wrap.querySelectorAll('.lg-pv-box').forEach(n=>n.remove());
  lgRegions.forEach((r,i)=>{
    if(!r.pos) return;
    const d=document.createElement('div');
    d.className='lg-pv-box'+(i===lgActive?' on':'');
    d.style.left=(r.pos.x*100)+'%'; d.style.top=(r.pos.y*100)+'%';
    d.style.width=Math.round((r.max_width_ratio||0.86)*100)+'%';
    d.style.height='8%';
    d.style.transform='translate(-50%,-50%)';
    wrap.appendChild(d);
    const num=document.createElement('div'); num.className='lg-pv-num';
    num.style.left=(r.pos.x*100)+'%'; num.style.top=(r.pos.y*100)+'%';
    num.textContent=String(i+1);
    wrap.appendChild(num);
  });
}
function lgEnsureBound(){
  if(lgBound) return;
  const wrap=document.getElementById('lgPvWrap'); const img=document.getElementById('lgPvImg');
  if(!wrap||!img) return;
  lgBound=true;
  const pos=e=>{
    const rect=img.getBoundingClientRect();
    if(!rect.width||!rect.height) return null;
    return {x:Math.min(Math.max((e.clientX-rect.left)/rect.width,0),1),
            y:Math.min(Math.max((e.clientY-rect.top)/rect.height,0),1)};
  };
  wrap.addEventListener('pointerdown',e=>{
    if(lgMode!=='multi'||e.button!==0) return;
    if(e.target.closest('.lg-pv-box')) return;
    lgStart=pos(e); if(lgStart) e.preventDefault();
  });
  window.addEventListener('pointermove',e=>{
    if(!lgStart) return;
    const p=pos(e); if(!p) return;
    lgDraft={x:Math.min(lgStart.x,p.x),y:Math.min(lgStart.y,p.y),
             w:Math.abs(p.x-lgStart.x),h:Math.abs(p.y-lgStart.y)};
    const box=document.getElementById('lgPvDraft');
    if(box){ box.style.display='block'; box.style.left=(lgDraft.x*100)+'%';
      box.style.top=(lgDraft.y*100)+'%'; box.style.width=(lgDraft.w*100)+'%';
      box.style.height=(lgDraft.h*100)+'%'; }
  });
  window.addEventListener('pointerup',()=>{
    if(!lgStart) return;
    lgStart=null;
    const d=document.getElementById('lgPvDraft'); if(d) d.style.display='none';
    if(!lgDraft||lgDraft.w<0.02||lgDraft.h<0.01){ lgDraft=null; return; }
    lgSaveActive();
    const r=newLgRegion();
    r.pos={x:lgDraft.x+lgDraft.w/2,y:lgDraft.y+lgDraft.h/2};
    r.max_width_ratio=Math.max(0.15,Math.min(0.95,lgDraft.w));
    const base=lgRegions[lgActive]||lgRegions[0]||{};
    Object.assign(r,{spec:base.spec,font:base.font,color:base.color,stroke:base.stroke,
      shadow:base.shadow,opacity:base.opacity,size_ratio:base.size_ratio});
    lgRegions.push(r); lgActive=lgRegions.length-1;
    lgDraft=null; lgLoadActive(); renderLgRegions(); updatePreview();
    toast('已新增区域，请在左侧填写该处文案','ok');
  });
}

function collectStyle(){
  const g=id=>document.getElementById(id);
  const bold=fsOn('tpl','bold'), italic=fsOn('tpl','italic'), underline=fsOn('tpl','underline');
  return {
    spec:g('tpl_spec').value,
    font:g('tpl_font').value,
    color:g('tpl_color').value,
    bold:bold, italic:italic, underline:underline,
    weight:bold?700:400,
    stroke:(()=>{const w=parseInt(g('tpl_stroke').value)||0; return w<=0?{width:0}:{width:w,color:g('tpl_stroke_color').value};})(),
    shadow:(()=>{const w=parseInt(g('tpl_shadow').value)||0; return w<=0?{width:0}:{width:w,color:g('tpl_shadow_color').value,blur:Math.max(1,Math.round(w*1.5))};})(),
    opacity:(parseInt(g('tpl_opacity').value)||100)/100,
    pos:{x:(parseInt(g('tpl_x').value)||50)/100, y:(parseInt(g('tpl_y').value)||50)/100},
    anchor:g('tpl_anchor').value,
    size_ratio:(parseInt(g('tpl_size').value)||6)/100,
  };
}
/* 收集完整样式（含多区域）：新增统一入口，老 collectStyle 保持单区域语义供各处复用 */
function collectFullStyle(){
  const base=collectStyle();
  if(lgMode==='multi'){
    lgSaveActive();
    base.regions=lgRegions.map(r=>Object.assign({},r));
  }else{
    base.regions=[];
  }
  return base;
}
function syncCreatorLabels(){
  document.getElementById('tpl_op_val').textContent = (document.getElementById('tpl_opacity').value||100)+'%';
  document.getElementById('tpl_size_val').textContent = (document.getElementById('tpl_size').value||6)+'%';
  document.getElementById('tpl_x_val').textContent = (document.getElementById('tpl_x').value||50)+'%';
  document.getElementById('tpl_y_val').textContent = (document.getElementById('tpl_y').value||50)+'%';
}
let previewTimer=null;
/* 预览列共用：底纹切换 + 规格提示 */
function setPreviewBg(kind, mode, btn){
  const stage=document.getElementById(kind+'_pv_stage');
  if(!stage) return;
  stage.classList.remove('bg-dark','bg-grid');
  if(mode==='dark') stage.classList.add('bg-dark');
  if(mode==='grid') stage.classList.add('bg-grid');
  if(btn && btn.parentNode) btn.parentNode.querySelectorAll('.pv-b').forEach(b=>b.classList.toggle('on', b===btn));
}
function updatePvSpec(kind){
  const out=document.getElementById(kind+'_pv_spec');
  if(!out) return;
  const sel=document.getElementById(kind==='tpl'?'tpl_spec':'vtpl_spec');
  const v=(sel&&sel.value)||'9:16';
  const dims={'9:16':'1080×1920','16:9':'1920×1080','1:1':'1280×1280',
    '3:4':'1200×1600','4:3':'1600×1200','2:3':'1200×1800','3:2':'1800×1200','21:9':'2520×1080'};
  out.textContent=v+' · '+(dims[v]||'1080×1920');
}
function schedulePreview(){ clearTimeout(previewTimer); previewTimer=setTimeout(updatePreview, 250); }
/* 模板编辑快捷键：Ctrl/⌘+S 保存，Esc 取消 */
document.addEventListener('keydown', e=>{
  // 打包进度：完成/失败后按 Esc 可关闭；执行中不响应，避免误以为任务被取消
  const zp=document.getElementById('zipProgress');
  if(e.key==='Escape' && zp && zp.style.display==='flex' && !zpBusy){ zpClose(); return; }
  const tx=document.getElementById('tx_creator'), v=document.getElementById('v_creator');
  const txOpen = tx && tx.style.display!=='none';
  const vOpen = v && v.style.display!=='none';
  if(!txOpen && !vOpen) return;
  if((e.ctrlKey||e.metaKey) && (e.key==='s'||e.key==='S')){
    e.preventDefault();
    if(txOpen) saveTextTemplate(); else saveVideoTemplate();
  }else if(e.key==='Escape'){
    const ov=document.getElementById('authOverlay');
    if(ov && ov.style.display==='flex') return;
    if(txOpen){ tcCloseEditor('tx_creator'); toast('已取消编辑','info'); }
    else if(vOpen){ tcCloseEditor('v_creator'); toast('已取消编辑','info'); }
  }
});
async function updatePreview(){
  const fd=new FormData();
  fd.append('style', JSON.stringify(collectFullStyle()));
  const _pvLines = (document.getElementById('tx_content').value||'').split('\n').map(s=>s.trim()).filter(Boolean);
  fd.append('text', _pvLines[0] || '光影工坊 · 图片加文字');
  const bg=document.getElementById('tpl_bg').files[0];
  if(bg) fd.append('bg', bg);
  try{
    const r=await fetch('/api/text-templates/preview',{method:'POST',body:fd});
    if(r.ok){
      const b=await r.blob(); const u=URL.createObjectURL(b);
      const img=document.getElementById(lgMode==='multi'?'lgPvImg':'tpl_preview');
      if(img){ if(img.src) URL.revokeObjectURL(img.src); img.src=u; }
      const other=document.getElementById(lgMode==='multi'?'tpl_preview':'lgPvImg');
      if(other && other.src) other.src=u;
      const eh=document.getElementById('tpl_pv_empty'); if(eh) eh.style.display='none';
      if(lgMode==='multi') lgDrawBoxes();
    }
  }catch(e){}
}
async function saveTextTemplate(){
  const style=collectFullStyle();
  const name=(document.getElementById('tpl_name').value||'').trim() || '未命名模板';
  const sh=document.getElementById('tpl_shared');
  const payload={ name, style, shared:!!(sh&&sh.checked) };
  if(editingTplId) payload.id=editingTplId;
  try{
    const r=await fetch('/api/text-templates',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
    const j=await r.json();
    if(!r.ok || j.ok===false){ toast((j.error&&j.error.message)||'无权保存该模板','error'); return; }
    document.getElementById('tx_creator').style.display='none';
    await refreshAllTemplateViews();
    if(j.template) document.getElementById('tx_template').value=j.template.id;
    tcRestoreEditors();
    toast('模板已保存：'+name,'ok');
  }catch(e){ toast('保存失败：'+e.message,'error'); }
}
function initTextPanel(){
  // 工作区只「编辑 / 新建」，删除统一收归模板中心（与 AI 提示词模板一致）
  document.getElementById('tx_editBtn').addEventListener('click',()=>{
    const sel=document.getElementById('tx_template');
    if(!sel.value){ toast('请先选择一个文字模板再点「编辑」','warning'); return; }
    const t=(window.__textTplList||[]).find(x=>x.id===sel.value);
    if(t && t.can_edit===false){ toast('该模板由他人共享，只读；如需修改请到「模板中心」','warning'); return; }
    editTemplate(sel.value);
  });
  document.getElementById('tx_newBtn').addEventListener('click',()=>{
    if(document.getElementById('tx_creator').style.display==='block' && !editingTplId){ tcCloseEditor('tx_creator'); return; }
    openCreator(null);
  });
  document.getElementById('tpl_cancel').addEventListener('click',()=>{ tcCloseEditor('tx_creator'); });
  document.getElementById('tpl_save').addEventListener('click', saveTextTemplate);
  ['tpl_spec','tpl_font','tpl_color','tpl_stroke','tpl_stroke_color','tpl_shadow','tpl_shadow_color','tpl_opacity','tpl_size','tpl_x','tpl_y','tpl_anchor','tpl_bg'].forEach(id=>{
    const el=document.getElementById(id); if(!el) return;
    el.addEventListener('input',()=>{ syncCreatorLabels(); schedulePreview(); });
    el.addEventListener('change',()=>{ syncCreatorLabels(); schedulePreview(); });
  });
  // 字体样式 B/I/U 按钮：切换后刷新预览
  ['tpl_bold','tpl_italic','tpl_underline'].forEach(id=>{
    const el=document.getElementById(id); if(!el) return;
    el.addEventListener('click',()=>{ schedulePreview(); });
  });
  document.getElementById('tx_template').addEventListener('change', updateEnabledSummary);
  // 文案：输入即存本地，刷新不丢
  const txContent = document.getElementById('tx_content');
  txContent.addEventListener('input', ()=>{ localStorage.setItem('gy_tx_content', txContent.value); });
  document.getElementById('tx_clearBtn').addEventListener('click', clearTxContent);
}
function clearTxContent(){
  const txContent = document.getElementById('tx_content');
  txContent.value = '';
  localStorage.removeItem('gy_tx_content');
  toast('文案已清空','ok');
}

/* ================= 账户 / 登录 / 权限 UI ================= */
function authEsc(s){ return String(s||'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
function setAuthMsg(id,msg){ const el=document.getElementById(id); if(el) el.textContent=msg||''; }
async function apiJSON(url,payload){
  const r=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload||{})});
  const j=await r.json().catch(()=>({}));
  return {ok:r.ok && j.ok!==false, status:r.status, data:j};
}

/* ---------- 登录保护：4 位数字验证码 / 失败次数 / 3 分钟锁定倒计时 ----------
   阈值与状态一律以服务端 /api/auth/login-state 与登录响应为准，前端只负责展示。 */
let loginCaptchaId='', loginGuardShown=false;
let loginLockTimer=null, loginNameTimer=null;
let loginGuardState={failed:0,require_captcha:false,locked:false,retry_after:0,lock_at:3,captcha_at:2};
function fmtLock(sec){
  sec=Math.max(0,Math.round(Number(sec)||0));
  return String(Math.floor(sec/60)).padStart(2,'0')+':'+String(sec%60).padStart(2,'0');
}
async function refreshCaptcha(){
  try{
    const j=await fetch('/api/auth/captcha').then(r=>r.json());
    loginCaptchaId=j.captcha_id||'';
    const img=document.getElementById('loginCaptchaImg');
    if(img && j.svg) img.src='data:image/svg+xml;charset=utf-8,'+encodeURIComponent(j.svg);
  }catch(e){ loginCaptchaId=''; }
}
function stopLockTimer(){ if(loginLockTimer){ clearInterval(loginLockTimer); loginLockTimer=null; } }
function startLockTimer(){
  stopLockTimer();
  if(!loginGuardState.locked) return;
  let left=Math.max(0,Number(loginGuardState.retry_after)||0);
  const paint=()=>{
    const tip=document.getElementById('loginGuardTip'), btn=document.getElementById('loginSubmitBtn');
    if(tip){
      tip.className='login-guard locked'; tip.style.display='';
      tip.textContent='🔒 尝试次数有点多，账号已临时锁定，请在 '+fmtLock(left)+' 后再试';
    }
    if(btn) btn.disabled=left>0;
    if(left<=0){ stopLockTimer(); syncLoginGuard(); }
  };
  paint();
  loginLockTimer=setInterval(()=>{ left=Math.max(0,left-1); paint(); },1000);
}
function applyLoginGuard(st){
  if(!st) return;
  loginGuardState={
    failed:Number(st.failed)||0, require_captcha:!!st.require_captcha,
    locked:!!st.locked, retry_after:Number(st.retry_after)||0,
    lock_at:Number(st.lock_at)||3, captcha_at:Number(st.captcha_at)||2
  };
  const row=document.getElementById('loginCaptchaRow'),
        tip=document.getElementById('loginGuardTip'),
        btn=document.getElementById('loginSubmitBtn');
  const need=loginGuardState.require_captcha;
  // 锁定期内一律拒绝登录，验证码输入框此时没有意义，先收起来只留倒计时提示
  if(row) row.style.display=(need && !loginGuardState.locked)?'':'none';
  if(need && !loginGuardState.locked && (!loginCaptchaId || !loginGuardShown)) refreshCaptcha();
  loginGuardShown=need;
  if(btn) btn.disabled=loginGuardState.locked;
  if(tip){
    if(loginGuardState.locked){ tip.className='login-guard locked'; tip.style.display=''; }
    else if(need){
      tip.className='login-guard'; tip.style.display='';
      tip.textContent='🔢 本次登录需要验证码，请看右侧图片填写 4 位数字';
    }else{ tip.style.display='none'; tip.textContent=''; }
  }
  startLockTimer();
}
async function syncLoginGuard(){
  const name=((document.getElementById('login_name')||{}).value||'').trim();
  try{
    const j=await fetch('/api/auth/login-state?username='+encodeURIComponent(name)).then(r=>r.json());
    applyLoginGuard(j);
  }catch(e){}
}
function onLoginNameInput(){
  if(loginNameTimer) clearTimeout(loginNameTimer);
  loginNameTimer=setTimeout(()=>{ syncLoginGuard(); },350);
}
function hasGuardState(d){ return !!(d && ('require_captcha' in d || 'locked' in d || 'failed' in d)); }
function resetLoginGuard(){
  stopLockTimer(); loginCaptchaId=''; loginGuardShown=false;
  loginGuardState={failed:0,require_captcha:false,locked:false,retry_after:0,lock_at:3,captcha_at:2};
  const row=document.getElementById('loginCaptchaRow'),
        tip=document.getElementById('loginGuardTip'),
        btn=document.getElementById('loginSubmitBtn'),
        cap=document.getElementById('login_captcha');
  if(row) row.style.display='none';
  if(tip){ tip.style.display='none'; tip.textContent=''; }
  if(btn) btn.disabled=false;
  if(cap) cap.value='';
}
// 「系统设置 → 用户管理」面板：账户信息 + 管理员用户列表（列表 DOM 已迁到本面板）
function openUsersPanel(){
  const who=document.getElementById('usersWho');
  if(who) who.textContent='当前账户：'+currentUser.username+' · '+(isAdmin()?'管理员':'普通用户')+'（ID '+currentUser.id+'）';
  const ub=document.getElementById('adminUsersBlock');
  if(ub) ub.style.display=isAdmin()?'':'none';
  const un=document.getElementById('usersNonAdmin');
  if(un) un.style.display=(!isGuest() && !isAdmin())?'':'none';
  if(isAdmin()) loadAdminUsers();
}
function openAuth(pane){
  pane=(pane||'').toLowerCase();
  const canon={login:'Login', init:'Init', account:'Account'}[pane]||'Login';
  const ov=document.getElementById('authOverlay');
  ov.style.display='flex';
  ['Login','Init','Account'].forEach(p=>{
    document.getElementById('authPane'+p).style.display=(p===canon)?'':'none';
  });
  setAuthMsg('authMsg',''); setAuthMsg('initMsg',''); setAuthMsg('acctMsg','');
  document.getElementById('authCloseBtn').style.display=(canon==='Init')?'none':'';
  if(canon==='Login') syncLoginGuard();   // 刷新后也能恢复「需验证码 / 锁定倒计时」
  if(canon==='Account'){
    document.getElementById('acctWho').textContent='当前：'+currentUser.username+' · '+(isAdmin()?'管理员':'普通用户')+'（ID '+currentUser.id+'）';
    document.getElementById('acct_name').value=currentUser.username;
    document.getElementById('adminUsersBlock').style.display=isAdmin()?'':'none';
    if(isAdmin()) loadAdminUsers();
    loadAiStatus();   // 同步个人密钥状态到账户页
  }
}
function closeAuth(){
  // 用户暂时不想登录时可随时关闭，以游客身份继续浏览；刷新页面会重新出现首次运行引导
  stopLockTimer();
  document.getElementById('authOverlay').style.display='none';
  if(!systemInitialized) toast('已收起首次运行设置，刷新页面可继续创建管理员','info');
}
async function afterLogin(j){
  currentUser=Object.assign({id:'',username:'',role:'user',must_change_password:false},j.user||{});
  systemInitialized=true;
  resetLoginGuard();                 // 登录成功：本地验证码与锁定状态一并复位
  document.getElementById('authOverlay').style.display='none';
  applyAuthUI();
  await loadConfig();
  await restoreTasks();
  if(isAdmin()) resumeBackupJob();
  await refreshAllTemplateViews();
  openTasksPanel('', false);    // 退出账户后重新登录，统一从「任务管理」开始
  toast('欢迎回来，'+currentUser.username,'ok');
}
async function doInit(){
  const pw=document.getElementById('init_pw').value;
  const pw2=document.getElementById('init_pw2').value;
  if(pw.length<8){ setAuthMsg('initMsg','密码至少 8 位'); return; }
  if(pw!==pw2){ setAuthMsg('initMsg','两次输入的密码不一致'); return; }
  const r=await apiJSON('/api/auth/init',{
    username:document.getElementById('init_name').value.trim()||'admin',
    password:pw,password2:pw2});
  if(!r.ok){ setAuthMsg('initMsg',(r.data.error&&r.data.error.message)||'初始化失败'); return; }
  await afterLogin(r.data);
}
async function doLogin(){
  const btn=document.getElementById('loginSubmitBtn');
  if(btn && btn.disabled) return;                 // 锁定期内不发起请求
  const body={
    username:document.getElementById('login_name').value.trim(),
    password:document.getElementById('login_pw').value
  };
  if(loginGuardState.require_captcha){
    body.captcha_id=loginCaptchaId;
    body.captcha_code=((document.getElementById('login_captcha')||{}).value||'').trim();
  }
  const r=await apiJSON('/api/auth/login',body);
  if(!r.ok){
    const d=r.data||{}, err=d.error||{};
    if(hasGuardState(d)) applyLoginGuard(d);      // 失败次数 / 验证码 / 锁定倒计时
    // 锁定时倒计时只由状态条动态显示，错误条用静态短句避免两个时间不同步
    setAuthMsg('authMsg', d.locked ? '账号已临时锁定，请稍后再试' : (err.message||'登录失败'));
    if(d.require_captcha && !d.locked){         // 验证码一次性，失败后必须换新图（锁定时不需要）
      refreshCaptcha();
      const cap=document.getElementById('login_captcha'); if(cap) cap.value='';
    }
    return;
  }
  await afterLogin(r.data);
}
async function doLogout(){
  await apiJSON('/api/auth/logout',{});
  currentUser={id:'',username:'',role:'guest',must_change_password:false};
  allTasks=[]; selectedIds.clear(); handledDone.clear(); handledFailed.clear(); historicalIds.clear();
  _bkpRunToken++; _bkpPolling=false; _bkpJob=null; _bkpPersist();
  document.getElementById('authOverlay').style.display='none';
  applyAuthUI(); await loadConfig(); renderTasks();
  clearLastView();              // 退出登录清除位置记忆；重登录后由 afterLogin 定位任务管理
  toast('已退出登录','ok');
}
async function doChangeUsername(fromModal){
  const el=fromModal?document.getElementById('acct_name'):document.getElementById('user_name');
  const name=((el&&el.value)||'').trim();
  if(!name){ toast('账户名不能为空','warning'); return; }
  const r=await apiJSON('/api/auth/username',{username:name});
  if(!r.ok){
    const m=(r.data.error&&r.data.error.message)||'修改失败';
    if(fromModal) setAuthMsg('acctMsg',m);
    toast(m,'error'); return;
  }
  currentUser.username=r.data.user.username;
  const un=document.getElementById('user_name'); if(un) un.value=currentUser.username;
  applyAuthUI();
  toast('账户名已修改（账户 ID 与历史产物归属不变）','ok');
}
async function doChangePassword(){
  const r=await apiJSON('/api/auth/password',{
    old_password:document.getElementById('acct_oldpw').value,
    new_password:document.getElementById('acct_newpw').value});
  if(!r.ok){ setAuthMsg('acctMsg',(r.data.error&&r.data.error.message)||'修改失败'); return; }
  document.getElementById('acct_oldpw').value='';
  document.getElementById('acct_newpw').value='';
  setAuthMsg('acctMsg','密码已修改'); toast('密码已修改','ok');
}
async function loadAdminUsers(){
  try{
    const [uj, qj] = await Promise.all([
      fetch('/api/admin/users').then(r=>r.json()),
      fetch('/api/admin/space/quotas').then(r=>r.json()).catch(()=>({rows:[]}))
    ]);
    const users=uj.users||[];
    const qmap={}; (qj.rows||[]).forEach(r=>{ qmap[r.id]={quota_bytes:r.quota_bytes, used_bytes:r.used_bytes, usage_ratio:r.usage_ratio}; });
    const box=document.getElementById('adminUserList');
    box.innerHTML=(users).map(u=>{
      const q=qmap[u.id]||{};
      const gb=Math.max(1, Math.round((q.quota_bytes||0)/(1024*1024*1024)));
      const used=bytesText(q.used_bytes||0);
      const ratio=q.usage_ratio?Math.round((q.usage_ratio||0)*100):0;
      const ratioCls = ratio>=100?' danger':(ratio>=90?' warn':'');
      return `<div class="user-row">
        <span class="nm">${authEsc(u.username)}</span>
        <span class="role-pill">${u.role==='admin'?'管理员':'普通用户'}</span>
        <span class="rl">${u.status==='active'?'正常':'已停用'}</span>
        <label class="quota-lbl">空间配额(G)：<input type="number" id="quota_${u.id}" value="${gb}" min="1" max="4096" step="1"></label>
        <span class="quota-usage${ratioCls}">已用 ${used}（${ratio}%）</span>
        <button class="btn-ghost btn-sm" onclick="setUserQuota('${u.id}')">保存配额</button>
        <button class="btn-ghost btn-sm" onclick="toggleUserStatus('${u.id}','${u.status}')">${u.status==='active'?'停用':'启用'}</button>
        <button class="btn-ghost btn-sm" style="color:#c0392b" onclick="deleteUser('${u.id}')">删除</button>
      </div>`;
    }).join('')||'<div class="hint">暂无其他用户</div>';
  }catch(e){}
}
async function setUserQuota(uid){
  const el=document.getElementById('quota_'+uid); if(!el) return;
  const gb=parseInt(el.value,10);
  if(!gb||gb<1){ toast('请输入有效的空间大小（≥1G）','warning'); return; }
  try{
    const r=await fetch('/api/admin/users/'+uid+'/quota',{
      method:'PUT', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({quota_gb:gb})
    });
    const j=await r.json().catch(()=>({}));
    if(!j.ok){ toast((j.error&&j.error.message)||'保存失败','error'); return; }
    toast('已保存空间配额：'+gb+'G','ok');
    loadAdminUsers();
  }catch(e){ toast('保存失败：'+e.message,'error'); }
}
async function doCreateUser(){
  const r=await apiJSON('/api/admin/users',{
    username:document.getElementById('new_user_name').value.trim(),
    password:document.getElementById('new_user_pw').value,
    role:document.getElementById('new_user_role').value});
  if(!r.ok){ toast((r.data.error&&r.data.error.message)||'创建失败','error'); return; }
  document.getElementById('new_user_name').value='';
  document.getElementById('new_user_pw').value='';
  toast('用户已创建','ok'); loadAdminUsers();
}
async function toggleUserStatus(uid,status){
  await apiJSON('/api/admin/users/'+uid,{status:status==='active'?'inactive':'active'});
  loadAdminUsers();
}
async function deleteUser(uid){
  if(!confirm('确认删除该用户？其历史任务与产物保留为未归属数据（仅管理员可见）。')) return;
  const r=await fetch('/api/admin/users/'+uid,{method:'DELETE'});
  const j=await r.json().catch(()=>({}));
  if(!j.ok) toast((j.error&&j.error.message)||'删除失败','error');
  loadAdminUsers();
}
function applyAuthUI(){
  const guest=isGuest(), admin=isAdmin();
  const bar=document.getElementById('authBar');
  bar.innerHTML=guest
    ? '<span class="who">游客</span><button onclick="openAuth(\'login\')">登录</button>'
    : '<span class="who">'+authEsc(currentUser.username)+(admin?' · 管理员':'')+'</span>'
      + '<span class="sp-usage" id="spUsage" title="点击打开我的空间" onclick="openSpace(\'\')">空间加载中…</span>'
      + '<button onclick="openSpace(\'\')">我的空间</button>'
      + '<button onclick="openAuth(\'account\')">账户</button><button onclick="doLogout()">退出</button>';
  document.getElementById('guestBanner').style.display=guest?'flex':'none';
  if(!guest) loadSpaceInfo();   // 顶栏 + 面板空间用量
  const genBtn=document.querySelector('#menu button[data-tool="general"]');
  if(genBtn) genBtn.style.display=guest?'none':'';
  document.querySelectorAll('.need-login').forEach(el=>{ el.style.display=guest?'none':''; });
  document.getElementById('guestTaskHint').style.display=guest?'':'none';
  const gb=document.getElementById('globalOnlyBlock');
  if(gb) gb.style.display=admin?'':'none';
  const ub=document.getElementById('adminUsersBlock');
  if(ub) ub.style.display=admin?'':'none';
  const un=document.getElementById('usersNonAdmin');
  if(un) un.style.display=(!guest && !admin)?'':'none';
  if(guest){
    const act=document.querySelector('#menu button.active');
    const t=act ? act.dataset.tool : '';
    if(!act || ['general','ai','users','recycle','backup'].includes(t) || act.dataset.taskfilter || !document.getElementById('panel-'+t)){
      activateTool('convert', false, true);   // 游客兜底切换不写入位置记录
    }
  }else if(!admin){
    const act=document.querySelector('#menu button.active');
    if(act && act.dataset.tool==='backup') activateTool('users', false, true);
  }
  // 动态渲染的创建器也按角色隐藏（CSS 规则对后续渲染同样生效）
  let st=document.getElementById('authStyle');
  if(!st){ st=document.createElement('style'); st.id='authStyle'; document.head.appendChild(st); }
  // 模板编辑/删除按钮由列表数据 can_edit 决定（后端强校验）；这里只做游客/管理员整体控制
  st.textContent=guest
    ? '.need-login,.creator,.admin-only{display:none!important}'
    : (admin ? '' : '.admin-only{display:none!important}');
}
async function bootstrap(){
  try{
    const r=await fetch('/api/auth/me'); const j=await r.json();
    currentUser=Object.assign({id:'',username:'',role:'guest',must_change_password:false},j.user||{});
    systemInitialized=!!j.initialized;
  }catch(e){ currentUser={id:'',username:'',role:'guest',must_change_password:false}; }
  localStorage.removeItem('gy_uid');   // 清除旧版可伪造的前端身份
  applyAuthUI();
  updateNotifyBadge();
  await loadConfig();
  await restoreTasks();
  // 开机即统一加载模板中心数据：图片/视频模板下拉、封面模板下拉、素材包下拉、
  // 各 AI 入口提示词选择器全部自动填充，刷新后回到上次位置时数据也是最新的。
  await refreshAllTemplateViews();
  loadVideoPresets();           // 合成预设：登录后按当前用户加载（游客自动跳过）
  restoreLastView();            // 刷新后回到上次操作的位置（不再固定跳「格式转换」）
  if(isAdmin()) resumeBackupJob(); // 刷新后重新连接仍在后台执行的备份任务
  if(!menuStateLoaded) applyMenuGroups(null);  // 首次使用：视图恢复后只展开「当前所在分组」
  loadDevContact();            // 开发者微信联系方式（公开只读，游客也能看）
  loadUpdateStatus(false);     // 按检查周期自动核对版本（异步、不阻塞首屏；有新版本时点亮菜单红点）
  if(!systemInitialized) openAuth('Init');  // 首次运行强制引导设置管理员
}

/* ===================== Phase 0 · 引导式说明（静态注释收进 ? 图标） =====================
   只处理五个应用面板内「无 id、非 lan-only-hint、非 tc-help-body 内」的静态说明：
   这些是固定文案，移进浮层后不影响任何 JS 写入；带 id 的节点一律保留（动态反馈零风险）。
   原 hint 节点整体移入浮层（不重建），innerHTML 与可选中性保留，文案可复制。
   幂等：处理过的节点打 data-guide-done 标记；面板切换后再调用不会重复包装。 */
const GUIDE_SCOPES = [
  'panel-convert','panel-crop','panel-watermark','panel-resize','panel-text','panel-live','panel-aigen',
  'panel-material','panel-video','panel-template-center','panel-general'
];
/* 动态状态禁区：这些容器/文本里的 .hint 是运行时数据（数量、webhook 结果、进度、错误），
   绝不能收进浮层。启动时它们多数还没渲染，但保留名单做双保险。 */
const GUIDE_SKIP_CONTAINERS = '.nc-list,.nc-row,#ncList,#npList,.mlib-list,.mlib-row,.m-script-list,.ms-row,.mvrow,#backupFileList,#storageHealthBox,#recycleList,.recycle-row,.notify-page,#tpv_body,#ptpl_highlight,#ptplUse_highlight';
// 注意：只匹配动态状态的确切开头，不能写成泛化的 webhook/浏览器通知——
// 全局设置里有一条静态说明正是以「浏览器通知：在本机弹出…」开头，会被误伤。
const GUIDE_DYNAMIC_RE = /^(已选|共\s*\d|剩余|加载中|加载失败|暂无|完成|失败|webhook HTTP|webhook 失败|浏览器通知\s*·|扫描中|发现\s*\d|✓|✗|—\s*未)/;
/* 浮层定位：按「下→上→右→左」选空间最充裕且能容纳浮层的方向；都不够则选空间最大者并夹紧到视口内。 */
function guidePlace(wrap, pop){
  const anchor = wrap.querySelector('.guide-icon') || wrap;
  const r = anchor.getBoundingClientRect();
  if(!r.width && !r.height) return;
  pop.style.visibility = 'hidden';
  pop.classList.add('show');
  const pw = pop.offsetWidth, ph = pop.offsetHeight;
  const vw = window.innerWidth, vh = window.innerHeight, gap = 9, pad = 10;
  const room = {
    down:  vh - r.bottom - gap - pad,
    up:    r.top - gap - pad,
    right: vw - r.right - gap - pad,
    left:  r.left - gap - pad
  };
  const order = ['down','up','right','left'];
  let dir = order.find(d => (d==='down'||d==='up') ? room[d] >= ph : room[d] >= pw);
  if(!dir) dir = order.reduce((a,b)=> room[b] > room[a] ? b : a);
  let left, top;
  if(dir==='down' || dir==='up'){
    left = Math.min(Math.max(pad, r.left), Math.max(pad, vw - pw - pad));
    top  = dir==='down' ? Math.min(r.bottom + gap, Math.max(pad, vh - ph - pad))
                        : Math.max(pad, r.top - ph - gap);
    // 上下都放不下时（浮层比视口还高），强行贴视口顶部保证可见
    if(top < pad) top = pad;
  }else{
    left = dir==='right' ? Math.min(r.right + gap, Math.max(pad, vw - pw - pad))
                         : Math.max(pad, r.left - pw - gap);
    top  = Math.min(Math.max(pad, r.top - 8), Math.max(pad, vh - ph - pad));
  }
  pop.style.left = Math.round(left) + 'px';
  pop.style.top  = Math.round(top) + 'px';
  pop.dataset.dir = dir;
  pop.style.visibility = '';
  pop._open = true;
}
function guideHide(pop){ pop.classList.remove('show'); pop._open = false; }
function guideMake(el){
  if(el.dataset.guideDone === '1') return;
  if(el.id) return;                                     // 动态/状态节点：保留原样
  if(el.classList.contains('lan-only-hint')) return;    // 在线模式条件提示：保留原样
  if(el.closest('.tc-help-body')) return;               // 模板中心已折叠说明区：保留原样
  if(el.closest(GUIDE_SKIP_CONTAINERS)) return;         // 动态列表容器：保留原样
  const txt = (el.textContent||'').replace(/\s+/g,' ').trim();
  if(!txt || txt.length < 4) return;
  if(GUIDE_DYNAMIC_RE.test(txt)) return;                // 数量/状态类文本：保留原样
  // 只包装「纯说明」：内部若含交互控件则跳过，避免把按钮搬进浮层
  if(el.querySelector('button, input, select, textarea, a, label')) return;
  const long = txt.length >= 40;
  const wrap = document.createElement('span');
  wrap.className = 'guide' + (long ? ' guide-long' : '') + (el.tagName === 'DIV' ? ' guide-block' : '');
  const icon = document.createElement('span');
  icon.className = 'guide-icon';
  icon.tabIndex = 0;
  icon.setAttribute('role','button');
  icon.setAttribute('aria-label', long ? '查看使用说明' : '查看提示');
  icon.innerHTML = '<span class="guide-q">?</span>' + (long ? '<span>说明</span>' : '');
  const pop = document.createElement('span');
  pop.className = 'guide-pop';
  if(long){
    const h = document.createElement('span');
    h.className = 'guide-h';
    h.textContent = '使用说明';
    pop.appendChild(h);
  }
  // 原节点整体搬入浮层：先在原位置插入 wrap，再把原节点移进浮层。
  // 注意顺序：必须先用原 parent 插入 wrap，否则 el.parentNode 会被改写。
  const parent = el.parentNode;
  parent.insertBefore(wrap, el);
  wrap.appendChild(icon);
  el.classList.add('guide-body');
  pop.appendChild(el);          // 原节点整体搬入浮层，innerHTML 与可选中性保留
  // 浮层挂到 body：绕开面板 overflow 裁剪与层叠上下文，fixed 定位不会被盖住
  document.body.appendChild(pop);
  el.dataset.guideDone = '1';
  wrap._guidePop = pop;
  pop._guideWrap = wrap;
  let hideTimer = null;
  const show = ()=>{ clearTimeout(hideTimer); guidePlace(wrap, pop); wrap.classList.add('active'); };
  const hide = (delay)=>{
    clearTimeout(hideTimer);
    hideTimer = setTimeout(()=>{ guideHide(pop); wrap.classList.remove('active'); }, delay||0);
  };
  wrap.addEventListener('mouseenter', show);
  wrap.addEventListener('mouseleave', ()=>hide(120));   // 留 120ms 让鼠标移进浮层
  pop.addEventListener('mouseenter', ()=>clearTimeout(hideTimer));
  pop.addEventListener('mouseleave', ()=>hide(120));
  icon.addEventListener('focus', show);
  icon.addEventListener('blur', ()=>hide(120));
  icon.addEventListener('click', e=>{
    e.stopPropagation();
    if(pop._open && wrap.classList.contains('active')){ guideHide(pop); wrap.classList.remove('active'); }
    else show();
  });
  icon.addEventListener('keydown', e=>{
    if(e.key==='Enter' || e.key===' '){ e.preventDefault(); show(); }
    else if(e.key==='Escape'){ guideHide(pop); wrap.classList.remove('active'); icon.blur(); }
  });
}
function initGuideHints(){
  GUIDE_SCOPES.forEach(sid=>{
    const root = document.getElementById(sid);
    if(!root) return;
    root.querySelectorAll('.hint').forEach(el=>guideMake(el));
  });
}
// 鼠标移到空白区 / 点到引导之外 / Esc：收起所有浮层
document.addEventListener('click', e=>{
  if(!e.target.closest('.guide') && !e.target.closest('.guide-pop')) guideHideAll();
});
document.addEventListener('keydown', e=>{ if(e.key==='Escape') guideHideAll(); });
// 滚动或缩放时位置会失效：直接收起，下次指向重新计算
window.addEventListener('scroll', guideHideAll, true);
window.addEventListener('resize', guideHideAll);
function guideHideAll(){
  document.querySelectorAll('.guide-pop.show').forEach(p=>guideHide(p));
  document.querySelectorAll('.guide.active').forEach(g=>g.classList.remove('active'));
}

initTextPanel();
clampConcurrency();
restoreMenuState();             // 同步恢复菜单折叠状态，避免加载瞬间全部展开造成闪烁
initGuideHints();               // Phase 0：静态说明收进 ? 图标（幂等，面板切换后会再补一次）
bootstrap();

/* ===================== 阶段 3：AI 大模型接入 ===================== */

// 统一把后端 AIError 翻译成用户可读提示
function aiErrHint(err){
  const code = (err && err.code) || '';
  const msg = (err && err.message) || '请求失败';
  if(code === 'NO_CREDENTIAL') return '无可用模型：请在「AI 大模型」添加模型并填写密钥（使用点只加载已配密钥的模型），或让管理员开启共享';
  if(code === 'FORBIDDEN') return '无权限（游客请先登录）';
  if(code === 'NOT_IMPLEMENTED') return '该 AI 通道尚未配置（MCP 模式需填写 endpoint）';
  if(code === 'BAD_REQUEST') return msg;
  return msg;
}

// 拉取密钥状态并回填 AI 面板 + 账户页（密钥绝不回显明文，仅显示掩码）
const CAP_LABEL = {text:'文本', image:'图片', tts:'配音'};
function esc(s){ return String(s==null?'':s).replace(/[&<>"']/g, c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }

// 使用点下拉框：按能力拉取可用模型并回填已保存选择
async function populateAiModelSelectors(){
  if(isGuest()) return;
  try{
    const [t, ts, ig] = await Promise.all([
      fetch('/api/ai/models?capability=text').then(r=>r.json()),
      fetch('/api/ai/models?capability=tts').then(r=>r.json()),
      fetch('/api/ai/models?capability=image').then(r=>r.json()),
    ]);
    fillSelect('tx_model', (t.data&&t.data.models)||[], null);
    // AI 生图：图片能力模型下拉
    fillSelect('ag_model', (ig.data&&ig.data.models)||[], null);
    if(document.getElementById('ag_model')) onAgModelChange();
    // 文案生产：选题 / 脚本用文本模型，配音用 TTS 模型
    fillSelect('mat_topic_model', (t.data&&t.data.models)||[], null);
    fillSelect('mat_script_model', (t.data&&t.data.models)||[], null);
    const ttsModels=(ts.data&&ts.data.models)||[];
    fillSelect('mat_tts_model', ttsModels, null);
    // 体验优化 2026-11-17：系统默认配音模型（★默认）在页面加载时就要加载它的角色列表。
    // 根因：过去下拉 value 停在空 placeholder，而角色接口 /api/ai/models/{id}/voices
    // 不接受空 id（只有生成接口 /api/ai/tts 会 fallback 默认），导致角色下拉永远只有
    // 「— 模型默认 —」，必须手动重选一次才有角色。这里把默认模型的真实 id 设为选中值，
    // 并主动加载它的角色列表（显示文案仍是「— 默认：xxx —」，不影响用户认知）。
    const matTtsSel=document.getElementById('mat_tts_model');
    if(matTtsSel && !matTtsSel.value){
      const defM=ttsModels.find(m=>m.is_default) || (ttsModels.length===1?ttsModels[0]:null);
      if(defM){ matTtsSel.value=defM.id; onMatTtsChange(); }
    }
  }catch(e){ /* 静默 */ }
}
async function fillSelect(selId, models, savedVal){
  const sel = document.getElementById(selId);
  if(!sel) return;
  const cur = (savedVal!==undefined && savedVal!==null && savedVal!=='') ? savedVal : sel.value;
  const defM = (models||[]).find(m=>m.is_default);
  const ph = defM ? ('— 默认：'+esc(defM.name)+' —') : '— 首个可用 —';
  sel.innerHTML = `<option value="">${ph}</option>` +
    (models||[]).map(m=>`<option value="${m.id}">${esc(m.name)}（${esc(m.provider_label)}）${m.is_default?' ★默认':''}</option>`).join('');
  if(cur && (models||[]).some(m=>m.id===cur)) sel.value = cur;
}

/* ============ AI 生图（图片处理 · Live 图提取之后） ============ */
let agCaps = null;                          // 当前模型能力矩阵
let agRefs = [];                            // 参考图：本地文件 File 对象；空间图由 spaceSel.aigen 承载
const AG_RES_RANK = {'1K':1,'2K':2,'4K':3,'8K':4};

function agEl(id){ return document.getElementById(id); }

function updateAgStat(){
  const el = agEl('agStat'); if(!el) return;
  const n = agRefs.length + (spaceSel.aigen||[]).length;
  const parts = [];
  if(n) parts.push(`参考图 <b>${n}</b> 张`);
  const res = (agEl('ag_res')||{}).value||'1K';
  const cnt = parseInt((agEl('ag_count')||{}).value||'1',10);
  parts.push(`${res} · ${cnt} 张`);
  el.innerHTML = parts.join(' · ');
}

function renderAgResults(tid, outputs){
  const grid = agEl('agResultGrid'); if(!grid) return;
  if(!(outputs||[]).length){ grid.innerHTML=''; return; }
  grid.innerHTML = outputs.map(name=>{
    const url='/api/output/'+encodeURIComponent(name)+'?tid='+encodeURIComponent(tid);
    return `<div class="tpl-card"><a href="${url}" target="_blank" title="${esc(name)} · 点击新窗口查看大图">`
      + `<img src="${url}" style="width:100%;height:140px;object-fit:cover;border-radius:6px" loading="lazy"></a>`
      + `<span class="hint" style="display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(name)}</span>`
      + `<a class="lnk" href="${url}" download="${esc(name)}">下载</a></div>`;
  }).join('');
}

function renderAgRefGrid(){
  const grid = agEl('agRefGrid'); if(!grid) return;
  let html = '';
  agRefs.forEach((f,i)=>{
    const url = URL.createObjectURL(f);
    // 角标编号 = 后端 refs 顺序（本地图在前），对应提示词里的 @图N
    html += `<div class="tpl-card" style="position:relative"><img src="${url}" style="width:100%;height:90px;object-fit:cover;border-radius:6px">`
         +  `<span style="position:absolute;top:4px;left:4px;background:#c0392b;color:#fff;font-size:11px;line-height:1;padding:3px 6px;border-radius:4px;font-weight:700;z-index:1" title="提示词里用 @图${i+1} 引用这张">图${i+1}</span>`
         +  `<span class="hint" style="display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(f.name)}">${esc(f.name)}</span>`
         +  `<button class="btn-ghost btn-sm" style="position:absolute;top:2px;right:2px" onclick="removeAgRef(${i})">✕</button></div>`;
  });
  if(!html) html = '<div class="empty" style="grid-column:1/-1">未添加参考图（纯提示词生图）</div>';
  grid.innerHTML = html;
}

function addAgRefs(files){
  for(const f of (files||[])){
    if(!/^image\//i.test(f.type)){ toast('参考图仅支持图片文件','warn'); continue; }
    agRefs.push(f);
  }
  agEl('agFileInput').value='';
  renderAgRefGrid(); renderSpaceSel('aigen'); updateAgStat();
}

function removeAgRef(i){ agRefs.splice(i,1); renderAgRefGrid(); renderSpaceSel('aigen'); updateAgStat(); }
function clearAgRefs(){
  agRefs=[]; spaceSel.aigen=[];
  renderAgRefGrid(); renderSpaceSel('aigen'); updateAgStat();
}

// 选中模型 → 查询能力 → 灰掉不支持项
async function onAgModelChange(){
  const modelId = (agEl('ag_model')||{}).value||'';
  const hint = agEl('agCapHint'); const capBox = agEl('agModelCap');
  agCaps = null;
  if(!modelId){
    if(hint) hint.textContent='请先在「AI 大模型」添加并配置一个具「图片」能力的模型，再选择模型开始生图。';
    if(capBox) capBox.textContent='选择模型后会显示该模型支持的能力，不支持的选项会自动灰掉并说明原因。';
    return;
  }
  try{
    const j = await fetch('/api/ai-gen/caps?model_id='+encodeURIComponent(modelId)).then(r=>r.json());
    if(!j.ok){ if(hint){ hint.textContent=j.error||'能力查询失败'; hint.style.color='#c0392b'; } return; }
    agCaps = j.cap;
    if(hint){ hint.textContent=''; }
    const c = agCaps;
    if(capBox) capBox.innerHTML = `当前模型：<b>${esc(c.label||'')}</b> · 最高 ${esc(c.max_resolution)} · `
      + `最多 ${c.max_count} 张 · ${c.transparent?'支持':'不支持'}透明背景 · ${c.multi_ref?'支持':'不支持'}多参考图`
      + (c.async?' · 异步生成（约 1-2 分钟）':'');
    // 分辨率：禁用超出最大能力
    document.querySelectorAll('#ag_res option').forEach(o=>{
      o.disabled = AG_RES_RANK[o.value] > AG_RES_RANK[c.max_resolution];
      o.title = o.disabled ? ('当前模型最高支持 '+c.max_resolution) : '';
    });
    const rSel=agEl('ag_res');
    if(rSel && AG_RES_RANK[rSel.value] > AG_RES_RANK[c.max_resolution]) rSel.value='1K';
    // 比例
    document.querySelectorAll('#ag_aspect option').forEach(o=>{
      o.disabled = (c.aspects||[]).length>0 && !c.aspects.includes(o.value);
      o.title = o.disabled ? '当前模型不支持该比例' : '';
    });
    const aSel=agEl('ag_aspect');
    if(aSel && aSel.disabled) aSel.value='auto';
    // 背景
    const bgOpt=document.querySelector('#ag_bg option[value="transparent"]');
    if(bgOpt){ bgOpt.disabled=!c.transparent; bgOpt.title=c.transparent?'':'当前模型不支持透明背景'; }
    const bgSel=agEl('ag_bg');
    if(bgSel && bgSel.value==='transparent' && !c.transparent) bgSel.value='auto';
    // 数量上限
    const cnt=agEl('ag_count');
    if(cnt){ cnt.max=c.max_count; if(parseInt(cnt.value,10)>c.max_count) cnt.value=c.max_count; }
    // 原创度 / 参考图提示
    const oHint=agEl('agOrigHint');
    if(oHint) oHint.textContent = c.originality
      ? '原创度越低越贴近参考图，越高越自由创作。'
      : '当前模型不支持原创度调节，该设置将被忽略；参考图建议用 1 张。';
    const rHint=agEl('agRefHint');
    if(rHint) rHint.textContent = c.multi_ref
      ? '可添加多张参考图；部分模型有张数上限，超出会取前几张。'
      : '当前模型仅支持单张参考图，多张时只取第一张。';
    // 字体库下拉（首次）
    fillAgFonts();
    updateAgStat();
  }catch(e){ if(hint){ hint.textContent='能力查询失败：'+(e.message||e); hint.style.color='#c0392b'; } }
}

function fillAgFonts(){
  const sel=agEl('ag_font');
  // 不能因为字体已填充就直接 return：布局模板下拉是另一个控件，必须每次都联动刷新
  if(sel && !(sel.options&&sel.options.length>1)){
    const fonts = (typeof FONTS!=='undefined' && FONTS) ? FONTS : [];
    // 第一项固定「不指定」：后端收到空值自动用应用默认字体，只有主动选了才用指定字体
    sel.innerHTML = '<option value="">不指定（系统默认字体）</option>' + fonts.map(f=>{
      const v=(f&&f.name)||f;
      return `<option value="${esc(String(v))}">${esc(String(v))}</option>`;
    }).join('');
  }
  fillAgLayoutSelect();
}
function fillAgLayoutSelect(){
  const sel=agEl('ag_layout_id'); if(!sel) return;
  const cur=sel.value;
  const src=(typeof window.__textTplList==='object'&&window.__textTplList)?window.__textTplList:[];
  const layouts=src.filter(t=>t.style&&Array.isArray(t.style.regions)&&t.style.regions.length);
  sel.innerHTML='<option value="">不使用（文案叠在默认位置）</option>'
    + layouts.map(t=>`<option value="${t.id}">${esc(t.name||'未命名布局')}（${t.style.regions.length} 处）</option>`).join('');
  if(cur&&layouts.some(t=>t.id===cur)) sel.value=cur;
}
function clearAgLayout(){
  agLpApplied=null; agLpRegions=[]; agLpActive=-1; agLpTargetLabel='';
  const sel=agEl('ag_layout_id'); if(sel) sel.value='';
  const st=document.getElementById('agLayoutState'); if(st) st.innerHTML='';
  toast('已清除文字布局；若「添加文案」文本框有内容，将叠在默认位置','ok');
}

/* ============ AI 生图：参考图文字布局框选 ============ */
let agLpRegions=[];        // [{id,text,pos,max_width_ratio,size_ratio,color,anchor,font}]
let agLpActive=-1;
let agLpApplied=null;      // 已确认使用的布局 {name,regions,spec}
let agLpDraft=null, agLpStart=null, agLpBound=false;
let agLpSources=[];        // 弹窗打开时的参考图源（顺序与 refs / @图N 一致）
let agLpTargetIdx=-1;       // 当前作为框选画布的参考图下标
let agLpTargetLabel='';     // 上次应用的基准图标签，重新打开时按标签恢复

/* 统一参考图源：本地图在前、空间图在后，编号与提交给后端的 refs、提示词 @图N 完全一致 */
function agRefSources(){
  const out=[];
  const locals=(typeof agRefs!=='undefined'&&agRefs)?agRefs:[];
  locals.forEach((f,i)=>out.push({idx:i,label:'图'+(i+1),name:f.name||('本地图片'+(i+1)),
    url:URL.createObjectURL(f),blob:true,selectable:true}));
  const off=locals.length;
  const spaces=(typeof spaceSel!=='undefined'&&spaceSel.aigen)?spaceSel.aigen:[];
  spaces.forEach((x,i)=>{
    const isMat=String(x.rel||'').startsWith('mat:');
    out.push({idx:off+i,label:'图'+(off+i+1),name:x.name||('空间图片'+(i+1)),
      url:isMat?('/api/material/asset/'+encodeURIComponent(String(x.rel).slice(4)))
               :('/api/space/file?path='+encodeURIComponent(x.rel)+'&inline=1'),
      blob:false,selectable:!x.dir});
  });
  return out;
}
function agLpReleaseSources(){
  (agLpSources||[]).forEach(s=>{ if(s.blob&&s.url&&s.url.indexOf('blob:')===0) URL.revokeObjectURL(s.url); });
  agLpSources=[];
}
function agLpRenderTargetBar(){
  const bar=document.getElementById('agLpTargetBar'); if(!bar) return;
  const list=agLpSources||[];
  if(list.length<=1){ bar.style.display='none'; bar.innerHTML=''; return; }
  bar.style.display='';
  bar.innerHTML='<div class="ag-tgt-bar"><span class="lb">版式基准图（选一张作为框选画布）：</span><div class="ag-tgt-list">'
    + list.map((s,i)=>`<div class="ag-tgt-item ${i===agLpTargetIdx?'on':''} ${s.selectable?'':'dis'}" `
      + `title="${esc(s.label)} · ${esc(s.name)}${s.selectable?'':'（目录不能作为基准）'}" `
      + (s.selectable?`onclick="agLpSetTarget(${i})"`:'')
      + `><img src="${esc(s.url)}" alt="">${esc(s.label)}</div>`).join('')
    + '</div></div>';
}
function agLpSetTarget(i){
  const s=(agLpSources||[])[i]; if(!s||!s.selectable) return;
  agLpTargetIdx=i;
  const img=document.getElementById('agLpImg');
  img.onload=()=>{ agLpDraw(); };
  img.src=s.url;   // 框是相对比例，切换基准图后位置保持不变，正是 1:1 复刻语义
  agLpRenderTargetBar();
  agLpDraw();
}
function openAgLayoutPicker(){
  agLpReleaseSources();
  agLpSources=agRefSources();
  if(!agLpSources.length){ toast('请先添加一张参考图，再框选布局','warning'); return; }
  let idx=agLpSources.findIndex(s=>s.selectable);
  if(idx<0){ toast('已添加的参考图都是目录，请改为添加具体图片文件','warning'); return; }
  // 重新打开时优先恢复上次应用的基准图（按标签匹配，增删图导致序号变化也不会错位）
  if(agLpTargetLabel){
    const k=agLpSources.findIndex(s=>s.selectable&&s.label===agLpTargetLabel);
    if(k>=0) idx=k;
  }
  agLpTargetIdx=idx;
  const img=document.getElementById('agLpImg');
  img.onload=()=>{ agLpDraw(); };
  img.src=agLpSources[idx].url;
  // 重新打开时恢复上次已应用的区域，方便继续微调而不是从零重框
  if(!agLpRegions.length && agLpApplied && Array.isArray(agLpApplied.regions))
    agLpRegions=agLpApplied.regions.map(r=>Object.assign({},r));
  agLpActive=agLpRegions.length?0:-1;
  agLpEnsureBound();
  agLpRenderTargetBar(); agLpRenderList(); agLpDraw(); agLpLoadActive();
  document.getElementById('agLayoutMask').style.display='flex';
}
function closeAgLayoutPicker(){
  agLpReleaseSources();
  document.getElementById('agLayoutMask').style.display='none';
}
function agLpEnsureBound(){
  if(agLpBound) return;
  const wrap=document.getElementById('agLpWrap'), img=document.getElementById('agLpImg');
  if(!wrap||!img) return;
  agLpBound=true;
  const pos=e=>{
    const rect=img.getBoundingClientRect();
    if(!rect.width||!rect.height) return null;
    return {x:Math.min(Math.max((e.clientX-rect.left)/rect.width,0),1),
            y:Math.min(Math.max((e.clientY-rect.top)/rect.height,0),1)};
  };
  wrap.addEventListener('pointerdown',e=>{
    if(e.button!==0||e.target.closest('.lg-pv-box')) return;
    agLpStart=pos(e); if(agLpStart) e.preventDefault();
  });
  window.addEventListener('pointermove',e=>{
    if(!agLpStart) return;
    const p=pos(e); if(!p) return;
    agLpDraft={x:Math.min(agLpStart.x,p.x),y:Math.min(agLpStart.y,p.y),
      w:Math.abs(p.x-agLpStart.x),h:Math.abs(p.y-agLpStart.y)};
    const box=document.getElementById('agLpDraft');
    if(box){ box.style.display='block'; box.style.left=(agLpDraft.x*100)+'%';
      box.style.top=(agLpDraft.y*100)+'%'; box.style.width=(agLpDraft.w*100)+'%';
      box.style.height=(agLpDraft.h*100)+'%'; }
  });
  window.addEventListener('pointerup',()=>{
    if(!agLpStart) return;
    agLpStart=null;
    const box=document.getElementById('agLpDraft'); if(box) box.style.display='none';
    if(!agLpDraft||agLpDraft.w<0.02||agLpDraft.h<0.01){ agLpDraft=null; return; }
    agLpRegions.push({id:'a'+Math.random().toString(36).slice(2,8),text:'',
      pos:{x:agLpDraft.x+agLpDraft.w/2,y:agLpDraft.y+agLpDraft.h/2},
      max_width_ratio:Math.max(0.15,Math.min(0.95,agLpDraft.w)),
      size_ratio:0.07,color:'#FFFFFF',anchor:'center',font:'',enabled:true,
      stroke:{width:2,color:'#000000'},shadow:{width:0,color:'#000000'},
      opacity:1,bold:false,weight:400,line_spacing:1.2});
    agLpActive=agLpRegions.length-1;
    agLpDraft=null; agLpRenderList(); agLpDraw(); agLpLoadActive();
  });
}
function agLpDraw(){
  const wrap=document.getElementById('agLpWrap'); if(!wrap) return;
  wrap.querySelectorAll('.lg-pv-box,.lg-pv-num').forEach(n=>n.remove());
  agLpRegions.forEach((r,i)=>{
    const d=document.createElement('div');
    d.className='lg-pv-box'+(i===agLpActive?' on':'');
    d.style.left=(r.pos.x*100)+'%'; d.style.top=(r.pos.y*100)+'%';
    d.style.width=Math.round((r.max_width_ratio||0.86)*100)+'%'; d.style.height='8%';
    d.style.transform='translate(-50%,-50%)';
    wrap.appendChild(d);
    const n=document.createElement('div'); n.className='lg-pv-num';
    n.style.left=(r.pos.x*100)+'%'; n.style.top=(r.pos.y*100)+'%'; n.textContent=String(i+1);
    wrap.appendChild(n);
  });
  const h=document.getElementById('agLpHint');
  const cur=(agLpSources||[])[agLpTargetIdx];
  const base=cur?(' · 基准 '+cur.label):'';
  if(h) h.textContent=agLpRegions.length
    ? ('已框选 '+agLpRegions.length+' 处区域'+base+' · 点击列表项可编辑文案')
    : ('尚未框选区域'+base+' · 在图上拖拽画框');
}
function agLpRenderList(){
  const el=document.getElementById('agLpRegionList'); if(!el) return;
  el.innerHTML=agLpRegions.map((r,i)=>`<div class="lg-reg-item ${i===agLpActive?'on':''}" onclick="agLpSelect(${i})">
    <input type="checkbox" ${r.enabled!==false?'checked':''} onclick="event.stopPropagation();agLpToggle(${i},this.checked)" title="启用/停用该区域">
    <span class="lg-no">${i+1}</span>
    <input type="text" class="lg-inline-text" value="${escapeHtml(r.text||'')}" placeholder="该处文案" onclick="event.stopPropagation()" oninput="agLpSetText(${i},this.value)">
    <span class="lg-pos">${Math.round((r.pos?.x||0)*100)},${Math.round((r.pos?.y||0)*100)}%</span>
    <button type="button" class="lg-del" onclick="event.stopPropagation();agLpDelete(${i})" title="删除该区域">×</button>
  </div>`).join('');
}
function agLpToggle(i,on){ if(agLpRegions[i]) agLpRegions[i].enabled=on; agLpRenderList(); agLpDraw(); }
function agLpSetText(i,v){
  if(!agLpRegions[i]) return;
  agLpRegions[i].text=v;
  if(i===agLpActive){ const t=document.getElementById('agLpText'); if(t && t.value!==v) t.value=v; }
}
function agLpSelect(i){
  agLpSaveText(); agLpSaveStyle();
  agLpActive=i; agLpLoadActive(); agLpRenderList(); agLpDraw();
}
function agLpLoadActive(){
  const r=agLpRegions[agLpActive];
  const set=(id,v)=>{const e=document.getElementById(id); if(e) e.value=v;};
  set('agLpText',r?(r.text||''):'');
  set('agLpSize',r?Math.round((r.size_ratio||0.07)*100):7);
  set('agLpColor',r?(r.color||'#FFFFFF'):'#FFFFFF');
  set('agLpAnchor',r?(r.anchor||'center'):'center');
  set('agLpOpacity',r?Math.round((r.opacity||1)*100):100);
  set('agLpStroke',r?((r.stroke&&r.stroke.width)||0):2);
  set('agLpStrokeColor',r?((r.stroke&&r.stroke.color)||'#000000'):'#000000');
  set('agLpShadow',r?((r.shadow&&r.shadow.width)||0):0);
  set('agLpShadowColor',r?((r.shadow&&r.shadow.color)||'#000000'):'#000000');
  set('agLpPosX',r?Math.round(((r.pos&&r.pos.x!=null)?r.pos.x:0.5)*100):50);
  set('agLpPosY',r?Math.round(((r.pos&&r.pos.y!=null)?r.pos.y:0.5)*100):50);
  set('agLpMaxW',r?Math.round((r.max_width_ratio||0.86)*100):86);
  set('agLpLineSpacing',r?(r.line_spacing||1.2):1.2);
  const bold=document.getElementById('agLpBold'); if(bold) bold.checked=!!(r&&r.bold);
  // 字体下拉：用已有 FONTS
  const fs=document.getElementById('agLpFont');
  if(fs){
    const fonts=(typeof FONTS!=='undefined'&&FONTS)?FONTS:[];
    const cur=r?(r.font||''):'';
    fs.innerHTML='<option value="">默认字体</option>'+fonts.map(f=>
      `<option value="${escapeHtml(f.name)}">${escapeHtml(f.label||f.name)}</option>`).join('');
    fs.value=cur;
  }
}
function agLpSaveText(){
  const r=agLpRegions[agLpActive]; if(!r) return;
  r.text=(document.getElementById('agLpText')||{}).value||'';
  // 同步列表内联输入框，但不重绘列表（避免输入时丢焦点）
  const items=document.querySelectorAll('#agLpRegionList .lg-inline-text');
  if(items[agLpActive] && items[agLpActive].value!==r.text) items[agLpActive].value=r.text;
}
function agLpSaveStyle(){
  const r=agLpRegions[agLpActive]; if(!r) return;
  const num=(id,d)=>parseFloat((document.getElementById(id)||{}).value||d);
  r.size_ratio=Math.max(0.02,Math.min(0.2,num('agLpSize',7)/100));
  r.color=(document.getElementById('agLpColor')||{}).value||'#FFFFFF';
  r.anchor=(document.getElementById('agLpAnchor')||{}).value||'center';
  r.font=(document.getElementById('agLpFont')||{}).value||'';
  r.opacity=Math.max(0.1,Math.min(1,num('agLpOpacity',100)/100));
  const sw=parseInt(num('agLpStroke',2),10)||0;
  r.stroke=sw<=0?{width:0}:{width:sw,color:(document.getElementById('agLpStrokeColor')||{}).value||'#000000'};
  const shw=parseInt(num('agLpShadow',0),10)||0;
  r.shadow=shw<=0?{width:0}:{width:shw,color:(document.getElementById('agLpShadowColor')||{}).value||'#000000',blur:Math.max(1,Math.round(shw*1.5))};
  r.bold=!!((document.getElementById('agLpBold')||{}).checked);
  r.weight=r.bold?700:400;
  r.pos={x:Math.max(0,Math.min(1,num('agLpPosX',50)/100)),y:Math.max(0,Math.min(1,num('agLpPosY',50)/100))};
  r.max_width_ratio=Math.max(0.15,Math.min(0.95,num('agLpMaxW',86)/100));
  r.line_spacing=Math.max(0.8,Math.min(2.5,num('agLpLineSpacing',1.2)));
  agLpDraw();
}
function agLpUndo(){ agLpRegions.pop(); agLpActive=Math.min(agLpActive,agLpRegions.length-1); agLpRenderList(); agLpDraw(); agLpLoadActive(); }
function agLpDelete(){
  if(agLpActive<0){ toast('请先选中区域','warning'); return; }
  agLpRegions.splice(agLpActive,1); agLpActive=Math.min(agLpActive,agLpRegions.length-1);
  agLpRenderList(); agLpDraw(); agLpLoadActive();
}
function agLpClear(){ agLpRegions=[]; agLpActive=-1; agLpRenderList(); agLpDraw(); agLpLoadActive(); }
function agLpApply(){
  if(!agLpRegions.length){ toast('请先在参考图上框选至少一处文字区域','warning'); return; }
  agLpSaveText(); agLpSaveStyle();
  const aspect=(agEl('ag_aspect')||{}).value||'auto';
  agLpApplied={name:'参考图布局',spec:(aspect!=='auto'?aspect:'1:1'),
    regions:agLpRegions.map(r=>Object.assign({},r))};
  const cur=(agLpSources||[])[agLpTargetIdx];
  agLpTargetLabel=cur?cur.label:'';   // 仅前端本地记录，不进提交数据，后端零改动
  closeAgLayoutPicker();
  const sel=agEl('ag_layout_id'); if(sel) sel.value='';   // 临时布局优先，清掉模板选择避免歧义
  const hint=document.getElementById('agLayoutState');
  if(hint) hint.innerHTML='<b style="color:#c47f00">已设置参考图布局（'+agLpRegions.length+' 处）</b>'
    +(cur?(' · 基准 '+esc(cur.label)):'')+'，出图后按框选位置精准叠字。';
  toast('布局已应用','ok');
}
function onAgLayoutChange(){
  const v=(agEl('ag_layout_id')||{}).value||'';
  const hint=document.getElementById('agLayoutState');
  if(v){
    agLpApplied=null; agLpRegions=[];
    if(hint) hint.innerHTML='<b style="color:#c47f00">已选择布局模板</b>，出图后按模板各区域位置叠字。';
  }else if(hint){ hint.innerHTML=''; }
}

async function startAiImageTask(){
  if(isGuest()){ toast('请先登录','warning'); return; }
  if(typeof needAiFeature==='function' && !needAiFeature('image_gen','AI 生图')) return;
  const modelId=(agEl('ag_model')||{}).value||'';
  if(!modelId){ toast('请先选择生图模型','warning'); return; }
  const prompt=(agEl('ag_prompt')||{}).value.trim()||'';
  if(!prompt){ toast('请填写画面描述（提示词）','warning'); return; }
  // @图N 引用校验：编号超出已添加张数时提醒（不阻断，模型仍会按描述尽力理解）
  const refTotal = agRefs.length + ((spaceSel.aigen||[]).length);
  const mentionRe = /[@＠]\s*(?:第\s*)?(?:图片|图|image|img|ref)?\s*[_\-]?\s*(\d{1,2})(?!\d)/gi;
  const overRefs=[]; let mm;
  while((mm = mentionRe.exec(prompt)) !== null){
    const n=parseInt(mm[1],10);
    if(n>refTotal && overRefs.indexOf(n)<0) overRefs.push(n);
  }
  if(overRefs.length){
    toast(refTotal===0
      ? '提示词引用了 @图'+overRefs.join('、@图')+'，但还没有添加参考图，引用不会生效'
      : '提示词引用了 @图'+overRefs.join('、@图')+'，但当前只有 '+refTotal+' 张参考图，超出部分不会生效','warning');
  }
  const config={
    prompt, model_id:modelId,
    caption:(agEl('ag_caption')||{}).value.trim()||'',   // v6.5：文案只取自第④步独立文本框，不再从提示词识别
    resolution:(agEl('ag_res')||{}).value||'1K',
    aspect:(agEl('ag_aspect')||{}).value||'auto',
    bg:(agEl('ag_bg')||{}).value||'auto',
    style:(agEl('ag_style')||{}).value||'auto',
    count:parseInt((agEl('ag_count')||{}).value||'1',10),
    originality:parseInt((agEl('ag_originality')||{}).value||'70',10),
    font: {font:(agEl('ag_font')||{}).value||''},
    layout_id:(agEl('ag_layout_id')||{}).value||'',
    layout_ref:agLpApplied||null
  };
  const btn=agEl('agSubmitBtn'); const old=btn?btn.textContent:'';
  if(btn){ btn.disabled=true; btn.textContent='提交中…'; }
  try{
    const fd=new FormData();
    agRefs.forEach(f=>fd.append('files',f,f.name));
    if((spaceSel.aigen||[]).length) fd.append('server_paths',JSON.stringify(spaceSel.aigen.map(x=>x.rel)));
    fd.append('config',JSON.stringify(config));
    const r=await fetch('/api/tasks/ai-image',{method:'POST',body:fd});
    const j=await r.json().catch(()=>({}));
    if(!r.ok || j.ok===false){ toast('生图提交失败：'+((j.error)||'未知'),'error'); return; }
    aigenWatch.add(j.task_id);
    handledDone.add(j.task_id);   // 避免 onTaskDone 再弹一次普通「任务完成」提示
    toast('生图任务已提交，请在任务卡片查看进度','ok');
    await pollTasks();
  }catch(e){ toast('生图提交失败：'+(e.message||e),'error'); }
  finally{ if(btn){ btn.disabled=false; btn.textContent=old; } }
}

// TTSMaker 角色：中文优先分组（官方共 530 个，中文 71 个）
function voiceOptions(vs, placeholder){
  const isZh = v => String(v.language||'').toLowerCase().startsWith('zh');
  const LANG = {zh:'中文', en:'英文'};
  const lang = v => { const l=String(v.language||''); return LANG[l.toLowerCase()] || l; };
  const opt = v => `<option value="${esc(v.id)}">${esc(String(v.name))}${v.language?' ['+esc(lang(v))+']':''}</option>`;
  const zh = vs.filter(isZh), ot = vs.filter(v=>!isZh(v));
  let h = `<option value="">${placeholder||'— 选择角色 —'}</option>`;
  if(zh.length) h += `<optgroup label="中文 / 方言（${zh.length}）">`+zh.map(opt).join('')+'</optgroup>';
  if(ot.length) h += `<optgroup label="其他语言（前 150 / 共 ${ot.length}）">`+ot.slice(0,150).map(opt).join('')+'</optgroup>';
  return h;
}

// 模型管理面板
async function loadAiStatus(){
  if(isGuest()) return;
  try{
    const r = await fetch('/api/ai/manage');
    const j = await r.json();
    if(!j || !j.ok) return;
    const mv = j.data;
    window.__aiFeatures = mv.features || {};                 // 功能开关：对所有人生效（非管理员只读）
    window.__aiProviders = mv.providers || {};               // 后端单一数据源：预设地址 / 能力 / 提示
    // 三个分区按归属互斥，仍按 id 去重，避免同一模型在合并缓存里重复出现
    const _all=[...(mv.personal||[]), ...(mv.admin_all||[]), ...(mv.shared_available||[])];
    window.__aiModels = _all.filter((m,i,a)=>a.findIndex(x=>x.id===m.id)===i);
    syncProviderHints();
    renderModelList('myModelsList', mv.personal||[], false);
    if(mv.is_admin){
      renderModelList('adminModelsList', mv.admin_all||[], true);
      renderFeatures(mv.features||{}, mv.timeout);
    }
    const sh = mv.shared_available||[];
    const shCard = document.getElementById('sharedModelsCard');
    if(shCard) shCard.style.display = sh.length ? '' : 'none';
    if(sh.length) renderModelList('sharedModelsList', sh, false, true);
    applyAiFeatureGate();
    populateAiModelSelectors();
  }catch(e){ /* 静默 */ }
}
function renderModelList(cid, list, isAdmin, readOnly){
  const box = document.getElementById(cid);
  if(!box) return;
  if(!list || !list.length){ box.innerHTML = '<div class="hint" style="margin:0">'+(readOnly?'暂无共享模型':'暂无模型，点下方「＋ 添加模型」添加。')+'</div>'; return; }
  box.innerHTML = list.map(m=>{
    const caps = (m.kind||[]).map(c=>CAP_LABEL[c]||c).join(' / ');
    const keyTag = m.has_key ? '<span class="tag ok">可用</span>' : '<span class="tag warn">未配密钥</span>';
    const def = m.is_default ? '<span class="tag">默认</span>' : '';
    const shared = m.shared ? '<span class="tag ok">已共享</span>' : '';
    let actions = '';
    if(!readOnly){
      actions = `<div class="model-actions">`
        + `<button class="btn-ghost btn-xs" onclick="editModel('${m.id}', ${isAdmin})">编辑</button>`
        + `<button class="btn-ghost btn-xs" onclick="toggleShared('${m.id}', ${m.shared?'false':'true'})">${m.shared?'取消共享':'开启共享'}</button>`
        + `<button class="btn-ghost btn-xs" onclick="selfcheckModel('${m.id}',this)">测试连接</button>`
        + `<button class="btn-ghost btn-xs" onclick="setDefaultModel('${m.id}')">默认</button>`
        + `<button class="btn-ghost btn-xs" onclick="deleteModel('${m.id}', ${isAdmin})">删除</button>`
        + `</div>`;
    }
    return `<div class="model-row"><div class="model-info"><b>${esc(m.name)}</b> <span class="muted">${esc(m.provider_label)}</span>`
      + `<span class="tag">${caps}</span>${keyTag}${def}${shared}</div>${actions}</div>`;
  }).join('');
}
function renderFeatures(f, timeout){
  [['image_text','ai_f_img'],['video_script','ai_f_script'],['video_tts','ai_f_tts'],
   ['image_gen','ai_f_aigen']].forEach(([k,id])=>{
    const el = document.getElementById(id); if(el) el.checked = f[k] !== false;
  });
  const to = document.getElementById('ai_timeout');
  if(to && timeout) to.value = timeout;
}
function _selfcheckText(j){
  if(!_validSelfcheck(j)) return {cls:'err',text:'测试失败：'+String((j&&j.error&&j.error.message)||'响应格式无效')};
  const d=j.data||{}, status=d.status;
  if(status==='unverified') return {cls:'warn',text:'配置与协议识别通过，未发起计费请求'
    +(d.latency_ms!=null?('（'+d.latency_ms+'ms）'):'')};
  if(status==='connected') return {cls:'ok',text:'连接成功'+(d.billable?'（可能产生少量费用）':'')+(d.latency_ms!=null?('（'+d.latency_ms+'ms）'):'')};
  return {cls:'err',text:'测试失败：'+String(d.message||((j.error||{}).message)||'未知状态')};
}
function _validSelfcheck(j){ return !!j && j.ok===true && j.data && ['connected','unverified'].includes(j.data.status); }
async function _postSelfcheck(url,body,btn,statusEl){
  if(!btn || btn.disabled) return null;
  const old=btn.textContent; btn.disabled=true; btn.textContent='测试中…';
  if(statusEl){ statusEl.className='hint model-test-status'; statusEl.textContent='正在测试连接…'; }
  const controller=new AbortController(), timer=setTimeout(()=>controller.abort(),20000);
  try{
    const r=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify(body),signal:controller.signal});
    const j=await r.json().catch(()=>({}));
    const shown=r.ok?j:{ok:false,error:(j&&j.error)||{message:'HTTP '+r.status}};
    const view=_selfcheckText(shown);
    if(statusEl){ statusEl.className='hint model-test-status '+view.cls; statusEl.textContent=view.text; }
    toast(view.text,view.cls==='err'?'error':'info'); return j;
  }catch(e){
    const msg=e.name==='AbortError'?'测试超时，请检查网络或服务地址':'测试失败：网络请求未完成';
    if(statusEl){ statusEl.className='hint model-test-status err'; statusEl.textContent=msg; }
    toast(msg,'error'); return null;
  }finally{ clearTimeout(timer); btn.disabled=false; btn.textContent=old; }
}
async function selfcheckModel(id,btn){
  await _postSelfcheck('/api/ai/selfcheck',{model_id:id},btn||null,null);
}
function testDraftConnection(prefix){
  if(isGuest()) return;
  const val=id=>String((document.getElementById(prefix+id)||{}).value||'').trim();
  const kind=['text','image','tts'].filter(k=>document.getElementById(prefix+'cap_'+k)?.checked);
  const capability=kind.length===1?kind[0]:'text';
  const body={provider:val('provider'),base_url:val('base_url'),model:val('model'),kind,
    api_key:val('key'),capability};
  return _postSelfcheck('/api/ai/selfcheck-draft',body,
    document.getElementById(prefix+'test_connection'),document.getElementById(prefix+'selfcheck_status'));
}
async function setDefaultModel(id){
  try{
    const r = await fetch('/api/ai/models/'+encodeURIComponent(id)+'/default',{method:'POST'});
    const j = await r.json();
    if(j.ok){ toast('已设为默认','ok'); loadAiStatus(); }
    else toast(aiErrHint(j.error||{}),'error');
  }catch(e){ toast('操作失败：'+e.message,'error'); }
}
// 创建者（管理员 / 普通用户通用）：对已有模型随时开启 / 取消共享
async function toggleShared(id, shared){
  if(isGuest()){ toast('请先登录','warning'); return; }
  try{
    const r = await fetch('/api/ai/models/'+encodeURIComponent(id)+'/shared',{
      method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({shared:!!shared})});
    const j = await r.json();
    if(j.ok){ toast(shared?'已开启共享':'已取消共享','ok'); loadAiStatus(); populateAiModelSelectors(); }
    else toast(aiErrHint(j.error||{}),'error');
  }catch(e){ toast('操作失败：'+e.message,'error'); }
}
async function deleteModel(id, isAdmin){
  if(!confirm('确定删除该模型？')) return;
  const url = isAdmin ? ('/api/admin/models/'+encodeURIComponent(id)) : ('/api/ai/models/'+encodeURIComponent(id));
  try{
    const r = await fetch(url,{method:'DELETE'});
    const j = await r.json();
    if(j.ok){ toast('已删除','ok'); loadAiStatus(); populateAiModelSelectors(); }
    else toast(aiErrHint(j.error||{}),'error');
  }catch(e){ toast('删除失败：'+e.message,'error'); }
}

// 添加 / 编辑模型表单（预设以 /api/ai/manage 下发的 providers 为准，此处为首屏兜底）
const PROVIDER_PRESETS = {
  openai:'https://api.openai.com/v1', deepseek:'https://api.deepseek.com/v1',
  hunyuan:'https://api.hunyuan.cloud.tencent.com/v1', zhipu:'https://open.bigmodel.cn/api/paas/v4',
  dashscope:'', kimi:'https://api.moonshot.cn/v1',
  minimax:'https://api.minimax.chat/v1', doubao:'https://ark.cn-beijing.volces.com/api/v3',
  ttsmaker:'https://api.ttsmaker.cn/v1', custom:''
};
const PROVIDER_CAPS = {
  openai:['text','image','tts'], deepseek:['text'], hunyuan:['text','image'], zhipu:['text','image'],
  dashscope:['text','image','tts'], kimi:['text'], minimax:['text'], doubao:['text'],
  ttsmaker:['tts'], custom:['text','image','tts']
};
const PROVIDER_HINTS = {
  dashscope:'百炼已迁移至业务空间专属域名 https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/compatible-mode/v1，请到控制台复制 API Host 粘贴到上方；旧域名 dashscope.aliyuncs.com 自 2026-09-30 起不再支持新特性。做配音时 model 填 qwen-audio-3.1-tts-plus / qwen-audio-3.1-tts-flash，地址填同一个 API Host，后端会自动切到 /api/v1/services/audio/tts/SpeechSynthesizer。',
  doubao:'豆包走火山方舟 OpenAI 兼容协议；model 填方舟模型 ID 或推理接入点 ID。',
  custom:'自定义 / 本地模型：填写任意 OpenAI 兼容服务的完整 base_url（如 http://127.0.0.1:8000/v1）。'
};
function providerMeta(p){ return (window.__aiProviders||{})[p] || {}; }
function applyProviderHint(prefix, p){
  const meta = providerMeta(p);
  const el = document.getElementById(prefix+'provider_hint');
  const hint = meta.hint || PROVIDER_HINTS[p] || '';
  if(el){ el.textContent = hint; el.style.display = hint ? '' : 'none'; }
  const base = document.getElementById(prefix+'base_url');
  if(base) base.placeholder = (meta.require_base_url || p==='dashscope')
    ? 'https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
    : 'https://api.openai.com/v1';
}
function syncProviderHints(){
  ['m_','a_'].forEach(prefix=>{
    const sel = document.getElementById(prefix+'provider');
    if(sel) applyProviderHint(prefix, sel.value);
  });
}
function ttsCapsOn(prefix){
  const el = document.getElementById(prefix+'cap_tts');
  return !!(el && el.checked);
}
function syncTtsBox(prefix){
  const box = document.getElementById(prefix+'tts_box');
  if(box) box.style.display = ttsCapsOn(prefix) ? 'block' : 'none';
}
function onProviderChange(prefix, keepValues){
  const p = document.getElementById(prefix+'provider').value;
  const meta = providerMeta(p);
  if(!keepValues){
    const base = document.getElementById(prefix+'base_url');
    if(base) base.value = (meta.base_url!==undefined ? meta.base_url : PROVIDER_PRESETS[p]) || '';
    const caps = meta.caps || PROVIDER_CAPS[p] || ['text'];
    ['text','image','tts'].forEach(c=>{ const el = document.getElementById(prefix+'cap_'+c); if(el) el.checked = caps.includes(c); });
  }
  syncTtsBox(prefix);                       // 配音盒跟随「配音」能力，而不是只看服务商
  applyProviderHint(prefix, p);
}
function syncCaps(prefix){
  const any = ['text','image','tts'].some(c=>document.getElementById(prefix+'cap_'+c).checked);
  if(!any){ document.getElementById(prefix+'cap_text').checked = true; toast('至少选择一种能力','warning'); }
  syncTtsBox(prefix);
}
// 百炼配音预设：填 model + 只勾「配音」+ 展开音色区，省去手打
function fillTtsPreset(prefix, model){
  const m = document.getElementById(prefix+'model'); if(m) m.value = model;
  const p = document.getElementById(prefix+'provider');
  if(p && p.value !== 'dashscope'){
    p.value = 'dashscope';
    const base = document.getElementById(prefix+'base_url');
    if(base && !base.value.trim()) base.value = '';
    applyProviderHint(prefix, 'dashscope');
  }
  ['text','image'].forEach(c=>{ const el=document.getElementById(prefix+'cap_'+c); if(el) el.checked=false; });
  const t = document.getElementById(prefix+'cap_tts'); if(t) t.checked = true;
  syncTtsBox(prefix);
  toast('已填入 '+model+'（只勾选配音），点「加载音色」选角色','ok');
}
async function fetchVoices(prefix){
  const provider = document.getElementById(prefix+'provider').value;
  const key = (document.getElementById(prefix+'key').value||'').trim();
  const base = (document.getElementById(prefix+'base_url').value||'').trim();
  const model = (document.getElementById(prefix+'model').value||'').trim();
  const sel = document.getElementById(prefix+'voice');
  if(!sel) return;
  window.__voicesCache = window.__voicesCache||{};
  // 1) 阿里百炼 Qwen-Audio-TTS：系统音色是官方固定清单，按 model 直接取，不需要密钥
  if(provider==='dashscope'){
    if(!model){ toast('请先填写 model（如 qwen-audio-3.1-tts-plus）','warning'); return; }
    try{
      const r = await fetch('/api/ai/tts/voices-preview',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({provider:'dashscope', model, base_url:base})});
      const j = await r.json();
      if(!j.ok){ toast('加载失败：'+aiErrHint(j.error||{}),'error'); return; }
      const vs = (j.data&&j.data.voices)||[];
      window.__voicesCache[prefix] = vs;
      sel.innerHTML = voiceOptions(vs, '— 选择音色 —');
      toast(vs.length ? ('已加载 '+vs.length+' 个系统音色（'+model+'）')
                      : '该模型未内置音色清单，请在音色里填写官方 voice 参数','ok');
    }catch(e){ toast('加载失败：'+e.message,'error'); }
    return;
  }
  // 2) TTSMaker：真实拉取 530+ 角色
  if(provider==='ttsmaker'){
    if(!key){ toast('请先填写 TTSMaker token','warning'); return; }
    try{
      const r = await fetch('/api/ai/tts/voices-preview',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({provider:'ttsmaker', api_key:key, base_url:base})});
      const j = await r.json();
      if(!j.ok){ toast('获取失败：'+aiErrHint(j.error||{}),'error'); return; }
      const vs = (j.data&&j.data.voices)||[];
      window.__voicesCache[prefix] = vs;
      sel.innerHTML = voiceOptions(vs, '— 选择角色 —');
      toast('已获取 '+vs.length+' 个角色（中文优先）','ok');
    }catch(e){ toast('获取失败：'+e.message,'error'); }
    return;
  }
  // 3) OpenAI 兼容 / 自定义：音色名由服务商定义，给出常用项亦可手填
  const common = ['alloy','echo','fable','onyx','nova','shimmer','coral','sage','verse','ballad'];
  const vs = common.map(x=>({id:x,name:x,language:''}));
  window.__voicesCache[prefix] = vs;
  sel.innerHTML = voiceOptions(vs, '— 服务商默认 —');
  toast('已列出 OpenAI 常用音色；其他服务商可按其文档在音色里选择','info');
}
async function previewVoice(prefix){
  const sel = document.getElementById(prefix+'voice');
  const vid = sel && sel.value;
  if(!vid){ toast('请先选择角色','warning'); return; }
  const vs = (window.__voicesCache&&window.__voicesCache[prefix])||[];
  const v = vs.find(x=>String(x.id)===String(vid));
  const au = document.getElementById(prefix+'audio');
  if(v && v.sample_url && au){ au.src = v.sample_url; au.style.display='block'; au.play().catch(()=>{}); return; }
  // 百炼系统音色没有公开试听地址 → 用当前表单参数即时合成一句（不落库）
  if((document.getElementById(prefix+'provider').value||'')!=='dashscope'){
    toast('该角色无在线样例，保存后可生成试听','info'); return;
  }
  const key = (document.getElementById(prefix+'key').value||'').trim();
  if(!key){ toast('试听需要调用一次合成，请先填写 API Key','warning'); return; }
  const model = (document.getElementById(prefix+'model').value||'').trim();
  const base = (document.getElementById(prefix+'base_url').value||'').trim();
  toast('正在合成试听…','info');
  try{
    const r = await fetch('/api/ai/tts/voice-audio',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({provider:'dashscope', base_url:base, model, api_key:key, voice:vid,
        text:'别急，你看——雨停了，风里有青草香，我们出发吧！'})});
    const ct = r.headers.get('content-type')||'';
    if(!r.ok || ct.includes('application/json')){
      const j = await r.json().catch(()=> ({}));
      toast('试听失败：'+(j.error&&j.error.message ? j.error.message : '上游返回异常'),'error'); return;
    }
    const b = await r.blob();
    if(au){ au.src = URL.createObjectURL(b); au.style.display='block'; au.play().catch(()=>{}); }
  }catch(e){ toast('试听失败：'+e.message,'error'); }
}
function readModelForm(prefix){
  const name = document.getElementById(prefix+'name').value.trim();
  const provider = document.getElementById(prefix+'provider').value;
  const base = document.getElementById(prefix+'base_url').value.trim();
  const model = document.getElementById(prefix+'model').value.trim();
  const key = document.getElementById(prefix+'key').value.trim();
  if(!name){ toast('请填写模型名称','warning'); return null; }
  const editing = !!(window.__editingModel && (window.__editingModel.isAdmin?'a_':'m_')===prefix);
  if(!key && !editing){ toast('新建模型请填写 API Key / Token（编辑时留空表示不修改密钥）','warning'); return null; }
  const kind = ['text','image','tts'].filter(c=>document.getElementById(prefix+'cap_'+c).checked);
  if(!kind.length){ toast('至少选择一种能力','warning'); return null; }
  const p = {name, provider, base_url:base, model, api_key:key, kind};
  if(editing) p.id = window.__editingModel.id;       // 带 id = 更新既有模型（后端保留原密钥）
  const defEl = document.getElementById(prefix+'is_default');
  p.is_default = !!(defEl && defEl.checked);
  const vsel = document.getElementById(prefix+'voice');
  if(kind.includes('tts') && vsel && vsel.value){
    // TTSMaker 的 voice_id 是数字，百炼/OpenAI 是字符串音色名
    p.default_voice_id = provider==='ttsmaker' ? parseInt(vsel.value,10) : vsel.value;
    p.extra = {voice: vsel.value};
  }
  return p;
}
function resetModelForm(prefix){
  ['name','base_url','model','key','voice'].forEach(id=>{ const e=document.getElementById(prefix+id); if(e) e.value=''; });
  const def=document.getElementById(prefix+'is_default'); if(def) def.checked=false;
  const sh=document.getElementById(prefix+'shared'); if(sh) sh.checked=false;   // 新建默认不共享
  const au=document.getElementById(prefix+'audio'); if(au){ au.src=''; au.style.display='none'; }
  const msg=document.getElementById(prefix+'add_msg'); if(msg){ msg.textContent=''; msg.className='hint'; }
  const det=document.getElementById(prefix==='m_'?'mAddDetails':'aAddDetails');
  if(det) det.open=false;                       // 保存 / 取消后收起，避免长表单一直摊开
  if(window.__editingModel && (window.__editingModel.isAdmin?'a_':'m_')===prefix){
    window.__editingModel = null;
    const sum=document.getElementById(prefix+'add_summary');
    if(sum) sum.textContent = prefix==='m_' ? '＋ 添加模型' : '＋ 添加共享模型';
    const btn=document.getElementById(prefix+'cancel_edit'); if(btn) btn.style.display='none';
  }
}
// 新增 / 修改后的「软刷新」：收起全部表单、重载模型清单、把视图带回 AI 面板顶部。
// 相比整页 reload：不会跳回「格式转换」，也不会丢掉其它面板里尚未保存的输入。
function refreshAiPanel(prefix){
  ['mAddDetails','aAddDetails'].forEach(id=>{ const d=document.getElementById(id); if(d) d.open=false; });
  if(prefix && (!window.__editingModel || (window.__editingModel.isAdmin?'a_':'m_')===prefix)){
    window.__editingModel = null;
    const sum=document.getElementById(prefix+'add_summary');
    if(sum) sum.textContent = prefix==='m_' ? '＋ 添加模型' : '＋ 添加共享模型';
    const btn=document.getElementById(prefix+'cancel_edit'); if(btn) btn.style.display='none';
    const msg=document.getElementById(prefix+'add_msg'); if(msg){ msg.textContent=''; msg.className='hint'; }
  }
  loadAiStatus();
  populateAiModelSelectors();
  const panel=document.getElementById('panel-ai');
  if(panel && panel.scrollIntoView) panel.scrollIntoView({behavior:'smooth',block:'start'});
}
// 编辑：从 manage 缓存回填表单（密钥永不回显，留空即保持原密钥）
function editModel(id, isAdmin){
  const m = (window.__aiModels||[]).find(x=>x.id===id);
  if(!m){ toast('模型数据未就绪，请刷新 AI 面板','error'); return; }
  const prefix = isAdmin ? 'a_' : 'm_';
  const det = document.getElementById(prefix==='m_'?'mAddDetails':'aAddDetails');
  if(det) det.open = true;
  const set=(s,v)=>{ const e=document.getElementById(prefix+s); if(e) e.value=(v==null?'':v); };
  set('name',m.name); set('provider',m.provider); set('base_url',m.base_url);
  set('model',m.model); set('key','');
  ['text','image','tts'].forEach(c=>{ const e=document.getElementById(prefix+'cap_'+c); if(e) e.checked=(m.kind||[]).includes(c); });
  const def=document.getElementById(prefix+'is_default'); if(def) def.checked=!!m.is_default;
  const sh=document.getElementById(prefix+'shared'); if(sh) sh.checked=!!m.shared;
  onProviderChange(prefix, true);   // 只更新提示与配音盒，不覆盖回填值
  if(m.default_voice_id){
    const v=document.getElementById(prefix+'voice');
    if(v){
      let opt=[...v.options].find(o=>o.value===String(m.default_voice_id));
      if(!opt){ opt=document.createElement('option'); opt.value=String(m.default_voice_id); opt.textContent='当前角色：'+m.default_voice_id; v.appendChild(opt); }
      v.value=String(m.default_voice_id);
    }
  }
  window.__editingModel = {id, isAdmin:!!isAdmin};
  const sum=document.getElementById(prefix+'add_summary'); if(sum) sum.textContent='✎ 编辑模型：'+m.name;
  const btn=document.getElementById(prefix+'cancel_edit'); if(btn) btn.style.display='';
  const msg=document.getElementById(prefix+'add_msg');
  if(msg){ msg.textContent='编辑中：密钥留空表示不修改'; msg.className='auth-msg'; }
  if(det && det.scrollIntoView) det.scrollIntoView({behavior:'smooth',block:'nearest'});
  toast('已载入「'+m.name+'」，修改后点保存','info');
}
function cancelModelEdit(prefix){
  resetModelForm(prefix);
  onProviderChange(prefix);
  toast('已取消编辑','info');
}
async function saveMyModel(){
  if(isGuest()){ toast('请先登录','warning'); return; }
  const payload = readModelForm('m_'); if(!payload) return;
  const shEl = document.getElementById('m_shared');
  payload.shared = !!(shEl && shEl.checked);
  const msg = document.getElementById('m_add_msg');
  try{
    const r = await fetch('/api/ai/models',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
    const j = await r.json();
    if(!j.ok){ const t=aiErrHint(j.error||{}); toast(t,'error'); if(msg){msg.textContent=t;msg.className='auth-msg err';} return; }
    toast(j.edited?'模型已更新（密钥保持不变）':'模型已添加','ok');
    resetModelForm('m_'); refreshAiPanel('m_');
  }catch(e){ toast('保存失败：'+e.message,'error'); }
}
async function saveAdminModel(){
  if(!isAdmin()){ toast('仅管理员可添加共享模型','warning'); return; }
  const payload = readModelForm('a_'); if(!payload) return;
  payload.shared = document.getElementById('a_shared').checked;
  const msg = document.getElementById('a_add_msg');
  try{
    const r = await fetch('/api/admin/models',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
    const j = await r.json();
    if(!j.ok){ const t=aiErrHint(j.error||{}); toast(t,'error'); if(msg){msg.textContent=t;msg.className='auth-msg err';} return; }
    toast(j.edited?'共享模型已更新（密钥保持不变）':'共享模型已添加','ok');
    resetModelForm('a_'); refreshAiPanel('a_');
  }catch(e){ toast('保存失败：'+e.message,'error'); }
}
async function saveFeatures(){
  if(!isAdmin()){ toast('仅管理员','warning'); return; }
  const features = {
    image_text:document.getElementById('ai_f_img').checked,
    video_script:document.getElementById('ai_f_script').checked,
    video_tts:document.getElementById('ai_f_tts').checked,
    image_gen:(document.getElementById('ai_f_aigen')||{checked:true}).checked };
  const toEl=document.getElementById('ai_timeout');
  const timeout = toEl ? Math.max(15, Math.min(600, parseInt(toEl.value,10)||120)) : null;
  try{
    const r = await fetch('/api/admin/ai',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({features, timeout})});
    const j = await r.json();
    if(j.ok){
      if(toEl && (j.data||{}).timeout) toEl.value = j.data.timeout;
      window.__aiFeatures = features; applyAiFeatureGate();
      toast('功能开关与超时已保存','ok');
    } else toast(aiErrHint(j.error||{}),'error');
  }catch(e){ toast('保存失败：'+e.message,'error'); }
}

// AI 功能开关：关闭后对应入口置灰并提示（各入口内部也会再校验一次）
function aiFeatOn(k){
  const f = window.__aiFeatures;
  return !f || f[k] !== false;
}
function applyAiFeatureGate(){
  [['tx_aiBtn','image_text'],['mat_topic_btn','video_script'],['mat_script_btn','video_script'],
   ['mat_voice_btn','video_tts'],['agSubmitBtn','image_gen']].forEach(([id,k])=>{
    const el = document.getElementById(id);
    if(!el) return;
    el.disabled = !aiFeatOn(k);
    el.title = aiFeatOn(k) ? '' : '管理员已关闭该 AI 功能';
  });
}
function needAiFeature(k, label){
  if(aiFeatOn(k)) return true;
  toast('管理员已关闭「'+(label||k)+'」AI 功能', 'warning');
  return false;
}

// 图片加文字：AI 生成文案并填入文案框（保留已有内容，可继续编辑）
async function aiGenerateText(){
  if(isGuest()){ toast('请先登录','warning'); return; }
  if(!needAiFeature('image_text','AI 图片文案')) return;
  const prompt = (document.getElementById('tx_ai_prompt').value||'').trim();
  if(!prompt){ toast('请先描述想生成的文案主题','warning'); return; }
  const modelId = (document.getElementById('tx_model').value||'').trim();
  const msg = document.getElementById('tx_ai_msg');
  if(msg){ msg.textContent='AI 生成中…'; msg.className='auth-msg'; }
  try{
    const r = await fetch('/api/ai/text',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({prompt, model_id:modelId, feature:'image_text',
        system:'你是家居/瓷砖/装修领域的新媒体文案专家，擅长小红书风格种草文案，语言自然、无 AI 味。'})});
    const j = await r.json();
    if(!r.ok || !j.ok){ const t = aiErrHint(j.error||{}); if(msg){ msg.textContent=t; msg.className='auth-msg err'; } toast(t,'error'); return; }
    const text = (j.data && j.data.text) || '';
    if(!text){ if(msg){ msg.textContent='AI 未返回文案'; msg.className='auth-msg err'; } return; }
    const ta = document.getElementById('tx_content');
    ta.value = (ta.value ? ta.value + '\n\n' : '') + text;
    if(msg){ msg.textContent='已生成并填入文案框（可继续编辑）'; msg.className='auth-msg ok'; }
    localStorage.setItem('gy_tx_content', ta.value);
    toast('AI 文案已生成','ok');
  }catch(e){ if(msg){ msg.textContent='生成失败：'+e.message; msg.className='auth-msg err'; } toast('生成失败：'+e.message,'error'); }
}

