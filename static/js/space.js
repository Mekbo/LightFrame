
/* ===================== 我的空间 ===================== */
const spaceState = {path:'', page:1, per_page:10, entries:[], selected:new Set(),
                    total:0, pages:1, lan:false, info:null};
function bytesText(n){
  n = n||0;
  if(n >= 1024*1024*1024) return (n/1024/1024/1024).toFixed(2)+' GB';
  if(n >= 1024*1024) return (n/1024/1024).toFixed(1)+' MB';
  return Math.max(1, Math.round(n/1024))+' KB';
}
function spEsc(s){ return String(s==null?'':s).replace(/[&<>"]/g, c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])); }
const IMG_EXT_RE = /\.(png|jpe?g|bmp|livp|heic)$/i;
const VID_EXT_RE = /\.(mp4|mov|mkv|avi|wmv|flv)$/i;
const AUDIO_EXT_RE = /\.(mp3|wav|ogg|flac|aac)$/i;
const TXT_EXT_RE = /\.(txt|srt|md|ssr|ass|webvtt|vtt|doc|docx)$/i;
function openSpace(path, fromMenu){
  activateTool('space', fromMenu);
  spaceState.path = (path || '');   // 直接进入空间根目录（作品目录在其中作为系统目录展示）
  loadSpaceInfo();
  loadSpaceList(true);
}
async function loadSpaceInfo(){
  try{
    const r = await fetch('/api/space/info'); const j = await r.json();
    if(!j.ok) return;
    spaceState.info = j; spaceState.lan = !!j.lan_mode;
    spaceState.local = (j.local_client !== false);   // 服务器本机访问=直接本地导入，在线用户=从空间取材
    applySpaceModeUI();
    const ratio = j.usage_ratio||0;
    const pct = Math.min(100, Math.round(ratio*100));
    const fill = document.getElementById('spBarFill');
    fill.style.width = pct+'%';
    fill.className = 'sp-bar-fill' + (j.warn ? (ratio>=1?' danger':' warn') : '');
    document.getElementById('spQuotaText').textContent =
      '已用 '+bytesText(j.used_bytes)+' / 配额 '+bytesText(j.quota_bytes)+'（'+pct+'%）';
    document.getElementById('spQuotaWarn').style.display = j.warn ? '' : 'none';
    // 顶栏用量
    const u = document.getElementById('spUsage');
    if(u){
      u.textContent = '📦 '+bytesText(j.used_bytes)+' / '+bytesText(j.quota_bytes);
      u.className = 'sp-usage' + (j.warn ? ' warn' : '');
    }
    // 全局设置的分页条数生效（首次加载时同步）
    const ps = parseInt(j.page_size,10);
    if([10,20,50].includes(ps) && spaceState.per_page!==ps && !spaceState._perPageTouched){
      spaceState.per_page = ps;
      const sel = document.getElementById('spPerPage');
      if(sel) sel.value = String(ps);
    }
  }catch(e){}
}
function spaceChangePerPage(){ spaceState._perPageTouched = true; spaceState.per_page = parseInt(document.getElementById('spPerPage').value,10)||10; loadSpaceList(true); }
function spCrumb(path){
  const parts = (path||'').split('/').filter(Boolean);
  let h = '<span class="c" onclick="spaceNavigate(\'\')">我的空间</span>';
  let acc = '';
  parts.forEach(p=>{
    acc = (acc?acc+'/':'')+p;
    h += ' / <span class="c'+(p===parts[parts.length-1]?' cur':'')+'" onclick="spaceNavigate(\''+spEsc(acc)+'\')">'+spEsc(p)+'</span>';
  });
  return h;
}
async function loadSpaceList(resetPage){
  if(resetPage) spaceState.page = 1;
  const p = spaceState;
  try{
    const r = await fetch('/api/space/list?path='+encodeURIComponent(p.path)
      +'&page='+p.page+'&per_page='+p.per_page);
    const j = await r.json();
    if(!j.ok) return;
    p.entries = j.entries||[]; p.total=j.total; p.pages=j.pages; p.page=j.page;
    p.canCreate = !!j.can_create_subdir;
    // 空间根目录不允许直接上传；作品目录为产物专用同样禁止 → 上传按钮按位置禁用
    const upBtn = document.getElementById('spUploadBtn');
    if(upBtn){
      const can = !!j.can_upload;
      upBtn.disabled = !can; upBtn.style.opacity = can?'':'.45';
      upBtn.title = can ? '' : (p.path ? '作品目录为产物专用，请上传到自建素材目录'
                                         : '空间根目录不允许直接上传文件，请先进入或新建子目录');
    }
    document.getElementById('spCrumb').innerHTML = spCrumb(p.path);
    if(document.getElementById('spPickCrumb')) document.getElementById('spPickCrumb').innerHTML = spPickCrumb(p.path);
    renderSpaceGrid();
    document.getElementById('spPageText').textContent = '第 '+p.page+' / '+p.pages+' 页';
    document.getElementById('spPrev').disabled = p.page<=1;
    document.getElementById('spNext').disabled = p.page>=p.pages;
    document.getElementById('spEmpty').style.display = p.entries.length?'none':'';
    document.getElementById('spGrid').style.display = p.entries.length?'':'none';
  }catch(e){}
}
function renderSpaceGrid(targetGridId){
  const grid = document.getElementById(targetGridId||'spGrid');
  if(!grid) return;
  const p = spaceState;
  // 选择器模式下已选项保持
  grid.innerHTML = p.entries.map(e=>{
    const isImg = e.kind==='image' || (e.kind==='file' && IMG_EXT_RE.test(e.name));
    const isVid = e.kind==='video' || (e.kind==='file' && VID_EXT_RE.test(e.name));
    const thumbRaw = e.kind==='dir' ? '📁'
      : isImg ? '<img src="/api/space/file?path='+encodeURIComponent(e.rel)+'&inline=1" loading="lazy">' 
      : isVid ? '🎬' : '📄';
    const sel = p.selected.has(e.rel);
    const click = e.kind==='dir' ? ('spaceNavigate(\''+spEsc(e.rel)+'\')')
      : (isImg||isVid) ? ('openSpacePreview(\''+spEsc(e.rel)+'\',\''+(isVid?'video':'image')+'\')') : '';
    // 目录操作：作品根（系统保留）只读；输出子目录（系统）可改名（自动同步配置）不可删除
    const ops = e.kind==='dir'
      ? (e.protected
          ? '<span class="sp-meta" style="flex:1;text-align:center">🔒 系统保留</span>'
          : '<button class="btn-ghost btn-sm" onclick="event.stopPropagation();spaceRename(\''+spEsc(e.rel)+'\')">改名</button>'
            + (e.sysdir?'':'<button class="btn-ghost btn-sm" style="color:#c0392b" onclick="event.stopPropagation();spaceDelete(\''+spEsc(e.rel)+'\')">删除</button>'))
      : '<button class="btn-ghost btn-sm" onclick="event.stopPropagation();spaceRename(\''+spEsc(e.rel)+'\')">改名</button>'
        + '<button class="btn-ghost btn-sm" style="color:#c0392b" onclick="event.stopPropagation();spaceDelete(\''+spEsc(e.rel)+'\')">删除</button>';
    const badge = e.protected ? ' <span style="color:#c47f00;font-size:calc(9px * var(--fs))">🔒作品根</span>'
      : e.sysdir ? ' <span style="color:#c47f00;font-size:calc(9px * var(--fs))">🏷️系统</span>' : '';
    const thumb = e.kind==='dir' ? (e.protected?'🔒':'📁') : thumbRaw;
    return '<div class="sp-card'+(sel?' sel':'')+'" onclick="'+click+'">'
      + (e.kind!=='dir'?'<input type="checkbox" class="sp-ck" '+(sel?'checked':'')+' onclick="event.stopPropagation();spaceToggleSelect(\''+spEsc(e.rel)+'\',this)">':'')
      + '<div class="sp-thumb">'+thumb+'</div>'
      + '<div class="sp-name" title="'+spEsc(e.name)+'">'+spEsc(e.name)+badge+'</div>'
      + '<div class="sp-meta">'+(e.kind==='dir'?'文件夹':bytesText(e.size))+'</div>'
      + '<div class="sp-ops">'+ops+'</div></div>';
  }).join('');
}
function spaceNavigate(path){ spaceState.path = path; spaceState.selected.clear(); spaceUpdateBatch(); loadSpaceList(true); }
function spaceGoUp(){
  const p = spaceState.path; if(!p) return;
  const i = p.lastIndexOf('/');
  spaceState.path = i<0 ? '' : p.slice(0,i);
  spaceState.selected.clear(); spaceUpdateBatch(); loadSpaceList(true);
}
function spacePage(d){ const p=spaceState; p.page=Math.max(1,Math.min(p.pages,p.page+d)); loadSpaceList(false); }
function spaceNewFolder(){
  const name = prompt('新建文件夹名称（最多两层）'); if(!name) return;
  fetch('/api/space/mkdir',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({path:spaceState.path, name:name.trim()})})
    .then(r=>r.json()).then(j=>{ if(!j.ok){ toast(j.error||'创建失败','error'); return; }
      toast('已创建','ok'); loadSpaceList(false); });
}
let _spUploadXhr=null;
function spaceUpload(fileList){
  const all = Array.from(fileList||[]);
  if(!all.length) return;
  if(!spaceState.path){ toast('空间根目录不允许直接上传文件，请先进入或新建子目录','warning'); return; }
  const maxFiles = (spaceState.info&&spaceState.info.max_files)||10;
  const maxMb = (spaceState.info&&spaceState.info.max_total_mb)||200;
  if(all.length > maxFiles){ toast('一次最多上传 '+maxFiles+' 个文件','warning'); return; }
  let total = 0; for(const f of all) total += f.size;
  if(total > maxMb*1024*1024){ toast('单次上传总大小不可超过 '+maxMb+' MB','warning'); return; }
  const fd = new FormData(); fd.append('path', spaceState.path);
  for(const f of all) fd.append('files', f, f.name);
  const tip = document.getElementById('spUploadTip'); tip.textContent = '上传中… 0%';
  const xhr = new XMLHttpRequest();
  _spUploadXhr = xhr;
  xhr.open('POST','/api/space/upload');
  if(xhr.upload) xhr.upload.onprogress = e=>{ if(e.lengthComputable) tip.textContent='上传中… '+Math.min(99,Math.round(e.loaded/e.total*100))+'%'; };
  xhr.onload = ()=>{ let j={}; try{j=JSON.parse(xhr.responseText||'{}');}catch(_){}
    tip.textContent=''; document.getElementById('spFileInput').value='';
    if(j.ok){ const okN=(j.results||[]).filter(r=>r.ok).length; toast('上传完成：'+okN+' 个文件','ok');
      loadSpaceInfo(); loadSpaceList(false); }
    else toast(j.error||'上传失败','error');
  };
  xhr.onerror = ()=>{ tip.textContent=''; toast('上传失败，请重试','error'); };
  xhr.send(fd);
}
function spaceToggleSelect(rel, el){ if(el.checked) spaceState.selected.add(rel); else spaceState.selected.delete(rel); spaceUpdateBatch(); }
function spaceClearSel(){ spaceState.selected.clear(); spaceUpdateBatch(); renderSpaceGrid(); }
/* 全选当前页的全部文件（不含目录）；已全选时再点为取消全选 */
function spaceSelectAll(){
  const files = spaceState.entries.filter(e=>e.kind!=='dir');
  if(!files.length){ toast('当前目录没有可选文件','warning'); return; }
  const allSel = files.every(e=>spaceState.selected.has(e.rel));
  files.forEach(e=>{ allSel ? spaceState.selected.delete(e.rel) : spaceState.selected.add(e.rel); });
  spaceUpdateBatch(); renderSpaceGrid();
}
/* 反选：当前页文件逐个翻转勾选状态 */
function spaceInvertSel(){
  const files = spaceState.entries.filter(e=>e.kind!=='dir');
  if(!files.length){ toast('当前目录没有可选文件','warning'); return; }
  files.forEach(e=>{ spaceState.selected.has(e.rel) ? spaceState.selected.delete(e.rel) : spaceState.selected.add(e.rel); });
  spaceUpdateBatch(); renderSpaceGrid();
}
function spaceUpdateBatch(){
  const n = spaceState.selected.size;
  const bar = document.getElementById('spBatch');
  if(bar) bar.style.display = n? '' : 'none';
  const c = document.getElementById('spSelCount'); if(c) c.textContent = '已选 '+n;
}
function spaceRename(rel){
  const cur = rel.split('/').pop();
  const name = prompt('重命名为', cur); if(!name) return;
  fetch('/api/space/rename',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({path:rel, name:name.trim()})})
    .then(r=>r.json()).then(j=>{ if(!j.ok){ toast(j.error||'重命名失败','error'); return; }
      toast('已重命名','ok'); loadSpaceList(false); });
}
function spaceDelete(rel){
  if(!confirm('确认删除「'+rel.split('/').pop()+'」？此操作不可恢复。')) return;
  fetch('/api/space/delete',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({paths:[rel]})})
    .then(r=>r.json()).then(j=>{ if(!j.ok){ toast(j.error||'删除失败','error'); return; }
      spaceState.selected.delete(rel); spaceUpdateBatch(); toast('已删除','ok'); loadSpaceInfo(); loadSpaceList(false); });
}
function spaceBatchDelete(){
  const arr = Array.from(spaceState.selected); if(!arr.length) return;
  if(!confirm('确认删除选中的 '+arr.length+' 项？此操作不可恢复。')) return;
  fetch('/api/space/delete',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({paths:arr})})
    .then(r=>r.json()).then(j=>{ if(!j.ok){ toast(j.error||'删除失败','error'); return; }
      spaceState.selected.clear(); spaceUpdateBatch(); toast('已删除 '+arr.length+' 项','ok'); loadSpaceInfo(); loadSpaceList(false); });
}
function spaceBatchMove(){
  const arr = Array.from(spaceState.selected); if(!arr.length){ toast('请先勾选文件','warning'); return; }
  openSpaceMove(arr);
}
/* 移动到 */
let _movePaths = [];
function openSpaceMove(paths){
  _movePaths = paths||Array.from(spaceState.selected);
  document.getElementById('spMoveMask').style.display='flex';
  loadSpaceMoveList('');
}
async function loadSpaceMoveList(path){
  const r = await fetch('/api/space/list?path='+encodeURIComponent(path)+'&per_page=50');
  const j = await r.json(); if(!j.ok) return;
  const list = document.getElementById('spMoveList');
  let html = '<div class="mi'+(path===''?' sel':'')+'" data-rel="" onclick="spPickMoveDest(\'\')">📁 我的空间（根）</div>';
  (j.entries||[]).forEach(e=>{ if(e.kind==='dir' && !e.protected && !e.sysdir)
    html += '<div class="mi" data-rel="'+spEsc(e.rel)+'" onclick="spPickMoveDest(\''+spEsc(e.rel)+'\')">📁 '+spEsc(e.name)+'</div>'; });
  if(path) html += '<div class="mi" data-rel="up" onclick="spPickMoveDest(\'up\')">⬆ 上级目录</div>';
  list.innerHTML = html;
  list._path = path;
}
function spPickMoveDest(rel){
  if(rel==='up'){ const p=document.getElementById('spMoveList')._path||''; const i=p.lastIndexOf('/'); loadSpaceMoveList(i<0?'':p.slice(0,i)); return; }
  document.querySelectorAll('#spMoveList .mi').forEach(x=>x.classList.remove('sel'));
  const el = document.querySelector('#spMoveList .mi[data-rel="'+CSS.escape(rel)+'"]');
  if(el) el.classList.add('sel');
  window._moveDst = rel;
}
function spaceDoMove(){
  const dst = window._moveDst||'';
  fetch('/api/space/move',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({paths:_movePaths, dst:dst})})
    .then(r=>r.json()).then(j=>{ if(!j.ok){ toast(j.error||'移动失败','error'); return; }
      closeSpaceMove(); spaceState.selected.clear(); spaceUpdateBatch(); toast('已移动 '+((j.moved)||0)+' 项','ok'); loadSpaceList(false); });
}
function closeSpaceMove(){ document.getElementById('spMoveMask').style.display='none'; }
/* 预览 */
function openSpacePreview(rel, kind){
  const body = document.getElementById('spPrevBody');
  const name = rel.split('/').pop();
  document.getElementById('spPrevName').textContent = name;
  if(kind==='video'){
    body.innerHTML = '<video src="/api/space/file?path='+encodeURIComponent(rel)+'&inline=1" controls autoplay></video>';
    document.getElementById('spPrevHint').textContent='';
  }else{
    body.innerHTML = '<img id="spPrevImg" src="/api/space/file?path='+encodeURIComponent(rel)+'&inline=1">';
    document.getElementById('spPrevHint').textContent='滚轮缩放，点击复位';
    const img = document.getElementById('spPrevImg'); let scale=1;
    body.onwheel = e=>{ e.preventDefault(); scale = Math.max(0.2, Math.min(6, scale + (e.deltaY<0?0.15:-0.15))); img.style.transform='scale('+scale+')'; };
    body.onclick = e=>{ if(e.target===img){ scale=1; img.style.transform='scale(1)'; } };
  }
  document.getElementById('spPrevMask').style.display='flex';
}
function closeSpacePreview(){ document.getElementById('spPrevMask').style.display='none'; document.getElementById('spPrevBody').onwheel=null; }
/* 空间选择器（工作区「从空间添加」复用） */
let _spPickCb=null, _spPickKinds=null, _spPickSel=new Set(), _spPickPath='', _spPickPageRels=[], _spPickMode='both', _spPickKind={};
/* 选择器内上传 / 建目录的状态（后端按「空间根目录不可直传、作品目录产物专用」限制，按钮据此禁用） */
let _spPickCanUpload=false, _spPickCanMkdir=true, _spPickMaxFiles=10, _spPickMaxMb=200, _spPickUploadXhr=null;
/* 根目录点上传时暂存待建的素材文件夹名（选完文件后再建目录+上传） */
let _spPickPendingDir='';
/* mode: 'file'=仅勾选文件（目录只能点击进入）；'dir'=仅勾选目录（确认后整目录展开）；
   'both'=文件与目录都可勾选 */
function openSpacePicker(kinds, cb, mode){
  _spPickKinds = kinds||['image','video','file']; _spPickCb=cb; _spPickSel.clear(); _spPickKind={}; _spPickPath=''; _spPickPageRels=[];
  _spPickMode = (mode==='file'||mode==='dir') ? mode : 'both';
  const t = document.getElementById('spPickTitle');
  if(t) t.textContent = _spPickMode==='dir' ? '从我的空间选择目录'
    : _spPickMode==='file' ? '从我的空间选择文件' : '从我的空间选择';
  const tip = document.getElementById('spPickUploadTip'); if(tip) tip.textContent='';
  const inp = document.getElementById('spPickFileInput');
  if(inp){ inp.value=''; inp.accept = spPickAccept(_spPickKinds); }
  // 上传限额与服务端一致（空间页用的是同一组字段），失败则沿用默认值
  fetch('/api/space/info').then(r=>r.json()).then(j=>{
    if(j && j.ok){ _spPickMaxFiles = j.max_files||10; _spPickMaxMb = j.max_total_mb||200; }
  }).catch(()=>{});
  document.getElementById('spPickMask').style.display='flex';
  loadSpacePickList();
}
/* 按当前工作区需要的素材类型收窄系统文件选择框（避免选到注定被拒的文件） */
function spPickAccept(kinds){
  const m = [];
  if(kinds.includes('image')) m.push('image/*');
  if(kinds.includes('video')) m.push('video/*');
  if(kinds.includes('audio')) m.push('audio/*');
  if(kinds.includes('text')) m.push('.txt','.srt','.md','.csv','.json');
  if(kinds.includes('file')) m.push('.pdf','.doc','.docx','.xls','.xlsx','.ppt','.pptx','.zip',
                                   '.txt','.md','.csv','.srt','.json');
  return m.join(',');
}
/* 选择器内面包屑：点击应该切选择器自己的路径，不能复用空间页的 spaceNavigate */
function spPickCrumb(path){
  const parts = (path||'').split('/').filter(Boolean);
  let h = '<span class="c" onclick="spPickNav(\'\')">我的空间</span>';
  let acc = '';
  parts.forEach(p=>{
    acc = (acc?acc+'/':'')+p;
    h += ' / <span class="c'+(p===parts[parts.length-1]?' cur':'')+'" onclick="spPickNav(\''+spEsc(acc)+'\')">'+spEsc(p)+'</span>';
  });
  return h;
}
/* 文件类别（按扩展名推断）：后端只按图片/视频/其它粗分，这里细化到音频与文本，
   让「图片工作区不会勾到 txt」「配音工作区不会勾到 pdf」 */
function _spPickGuessKind(name){
  if(IMG_EXT_RE.test(name)) return 'image';
  if(VID_EXT_RE.test(name)) return 'video';
  if(AUDIO_EXT_RE.test(name)) return 'audio';
  if(TXT_EXT_RE.test(name)) return 'text';
  return 'file';
}
/* 文件是否可被当前工作区勾选（渲染与「上传后自动勾选」共用同一判定）：
   类别命中 kinds 即可；kinds 含 'file' 表示不限类型 */
function _spPickFileAllowed(name){
  if(_spPickMode === 'dir') return false;
  const k = _spPickGuessKind(name);
  return _spPickKinds.includes(k) || _spPickKinds.includes('file');
}
async function loadSpacePickList(){
  const r = await fetch('/api/space/list?path='+encodeURIComponent(_spPickPath)+'&per_page=50');
  const j = await r.json(); if(!j.ok) return;
  document.getElementById('spPickCrumb').innerHTML = spPickCrumb(_spPickPath);
  // 根目录不可直传、作品目录禁建 → 按钮置灰并说明原因，避免点了才报错
  _spPickCanUpload = !!j.can_upload;
  _spPickCanMkdir = j.can_create_subdir !== false;
  const atRoot = !_spPickPath;
  const upBtn = document.getElementById('spPickUploadBtn');
  if(upBtn){
    // 根目录允许点击：会先引导建一个素材文件夹再上传，省掉「先去别处建目录」
    upBtn.disabled = !_spPickCanUpload && !atRoot;
    upBtn.style.opacity = upBtn.disabled ? '.45' : '';
    upBtn.title = _spPickCanUpload ? '上传文件到当前目录'
      : atRoot ? '空间根目录不能直接放文件：点击会先新建素材文件夹，再选文件上传'
               : '作品目录为产物专用，请上传到自建素材目录';
  }
  const mkBtn = document.getElementById('spPickMkdirBtn');
  if(mkBtn){
    mkBtn.disabled = !_spPickCanMkdir; mkBtn.style.opacity = _spPickCanMkdir?'':'.45';
    mkBtn.title = _spPickCanMkdir ? '在当前目录新建文件夹' : '素材目录层数已达上限，请进入上层目录新建';
  }
  const grid = document.getElementById('spPickGrid');
  _spPickPageRels = [];   // 当前页所有可勾选条目（目录 + 类型匹配的文件）
  let html = '';
  if(_spPickPath) html += '<div class="sp-card" onclick="spPickNav(\'\')"><div class="sp-thumb">⬆</div><div class="sp-name">返回根目录</div></div>';
  (j.entries||[]).forEach(e=>{
    if(e.sysdir && e.kind!=='dir') return;   // 任务产物文件不出现在选择器中
    if(e.kind==='dir'){
      const checked = _spPickSel.has(e.rel);
      const canCk = _spPickMode !== 'file' && !e.protected && !e.sysdir;  // 系统目录不可选
      _spPickKind[e.rel]='dir';
      /* 目录操作与「我的空间」管理页对齐：作品根不可动、输出目录只能改名、普通目录改名+删除 */
      const enterBtn = '<button class="btn-ghost btn-sm" onclick="event.stopPropagation();spPickNav(\''+spEsc(e.rel)+'\')">进入</button>';
      const renameBtn = e.protected ? ''
        : '<button class="btn-ghost btn-sm" onclick="event.stopPropagation();spPickRename(\''+spEsc(e.rel)+'\')">改名</button>';
      const delBtn = (e.protected || e.sysdir) ? ''
        : '<button class="btn-ghost btn-sm" style="color:#c0392b;border-color:#f3c0c2" onclick="event.stopPropagation();spPickDelete(\''+spEsc(e.rel)+'\')">删除</button>';
      const ops = canCk ? '<div class="sp-ops">'+enterBtn+renameBtn+delBtn+'</div>'
        : (e.protected ? '' : '<div class="sp-ops">'+renameBtn+'</div>');
      if(canCk){
        _spPickPageRels.push(e.rel);
        html += '<div class="sp-card'+(checked?' sel':'')+'" onclick="spCardToggle(\''+spEsc(e.rel)+'\')">'
          + '<input type="checkbox" class="sp-ck" '+(checked?'checked':'')+' onclick="event.stopPropagation();spPickToggle(\''+spEsc(e.rel)+'\',this)">'
          + '<div class="sp-thumb">📁</div>'
          + '<div class="sp-name" title="'+spEsc(e.name)+'">'+spEsc(e.name)+'</div>'
          + '<div class="sp-meta">点击选择目录</div>'
          + ops + '</div>';
      }else{
        html += '<div class="sp-card sysdir" onclick="spPickNav(\''+spEsc(e.rel)+'\')">'
          + '<div class="sp-thumb">📁</div>'
          + '<div class="sp-name" title="'+spEsc(e.name)+'">'+spEsc(e.name)+'</div>'
          + '<div class="sp-meta">'+(e.protected?'作品根（系统）':'系统产物目录')+' · 不可选</div>'
          + ops + '</div>';
      }
    }else{
      const isImg = IMG_EXT_RE.test(e.name), isVid = VID_EXT_RE.test(e.name);
      const isAud = AUDIO_EXT_RE.test(e.name), isTxt = TXT_EXT_RE.test(e.name);
      const allowed = _spPickFileAllowed(e.name);
      const checked = _spPickSel.has(e.rel);
      const thumb = isImg ? '<img src="/api/space/file?path='+encodeURIComponent(e.rel)+'&inline=1" loading="lazy">'
        : isVid ? '🎬' : (isAud ? '🎵' : (isTxt ? '📝' : '📄'));
      _spPickKind[e.rel]='file';
      if(allowed) _spPickPageRels.push(e.rel);
      html += '<div class="sp-card'+(checked?' sel':'')+'" onclick="spCardToggle(\''+spEsc(e.rel)+'\')">'
        + (allowed?'<input type="checkbox" class="sp-ck" '+(checked?'checked':'')+' onclick="event.stopPropagation();spPickToggle(\''+spEsc(e.rel)+'\',this)">':'')
        + '<div class="sp-thumb">'+thumb+'</div>'
        + '<div class="sp-name" title="'+spEsc(e.name)+'">'+spEsc(e.name)+'</div>'
        + '<div class="sp-meta">'+bytesText(e.size)+'</div></div>';
    }
  });
  grid.innerHTML = html || '<div class="empty">该目录为空</div>';
  spPickSelCount();
}
/* 选择器内新建文件夹：建完直接进入该目录，方便紧接着上传 */
function spPickNewFolder(){
  if(!_spPickCanMkdir){ toast('当前目录不能新建文件夹','warning'); return; }
  const name = prompt('新建文件夹名称（最多两层）'); if(!name || !name.trim()) return;
  fetch('/api/space/mkdir',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({path:_spPickPath, name:name.trim()})})
    .then(r=>r.json()).then(j=>{
      if(!j.ok){ toast(j.error||'创建失败','error'); return; }
      _spPickPath = j.rel || ((_spPickPath?_spPickPath+'/':'')+j.name);
      toast('已新建文件夹「'+j.name+'」，可直接上传素材','ok');
      loadSpacePickList();
    }).catch(()=>toast('创建失败，请重试','error'));
}
/* 路径 rel 是否等于 dir 或位于 dir 之内（用于改名/删除后同步选中态与当前路径） */
function spPickPathUnder(rel, dir){
  return rel === dir || rel.indexOf(dir + '/') === 0;
}
/* 选择器内重命名文件夹：与管理页同一接口，且同步选中集合与当前目录路径 */
function spPickRename(rel){
  const cur = rel.split('/').pop();
  const name = prompt('重命名为', cur); if(!name || !name.trim()) return;
  fetch('/api/space/rename',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({path:rel, name:name.trim()})})
    .then(r=>r.json()).then(j=>{
      if(!j.ok){ toast(j.error||'重命名失败','error'); return; }
      const nw = j.rel;
      // 选中的目录本身、或其子路径（目录模式下可能勾到子项）都要跟着改名
      Array.from(_spPickSel).forEach(r=>{
        if(spPickPathUnder(r, rel)){
          const nr = nw + r.slice(rel.length);
          _spPickSel.delete(r); _spPickSel.add(nr);
          const k = _spPickKind[r];
          if(k !== undefined){ _spPickKind[nr] = k; delete _spPickKind[r]; }
        }
      });
      if(spPickPathUnder(_spPickPath, rel)) _spPickPath = nw + _spPickPath.slice(rel.length);
      toast(j.synced_config ? '已重命名并同步产物目录配置' : '已重命名','ok');
      loadSpacePickList();
    }).catch(()=>toast('重命名失败，请重试','error'));
}
/* 选择器内删除文件夹：目录递归删除，同步清掉选中态；若正处在被删目录内则退回上级 */
function spPickDelete(rel){
  const label = rel.split('/').pop();
  if(!confirm('确认删除文件夹「'+label+'」？其中的文件也会被删除，此操作不可恢复。')) return;
  fetch('/api/space/delete',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({paths:[rel]})})
    .then(r=>r.json()).then(j=>{
      if(!j.ok){ toast(j.error||'删除失败','error'); return; }
      Array.from(_spPickSel).forEach(r=>{
        if(spPickPathUnder(r, rel)){ _spPickSel.delete(r); delete _spPickKind[r]; }
      });
      if(spPickPathUnder(_spPickPath, rel)){
        const i = rel.lastIndexOf('/');
        _spPickPath = i < 0 ? '' : rel.slice(0, i);
      }
      toast('已删除','ok'); loadSpaceInfo(); loadSpacePickList();
    }).catch(()=>toast('删除失败，请重试','error'));
}
/* 点「上传」：当前目录可直接选文件；在空间根目录时先问一个素材文件夹名，
   选完文件后自动建目录并上传——一次交互搞定，不用退出工作区 */
function spPickPickFiles(){
  const inp = document.getElementById('spPickFileInput'); if(!inp) return;
  if(_spPickPath){ _spPickPendingDir=''; inp.click(); return; }
  if(!_spPickCanMkdir){ toast('当前目录不能新建文件夹，请进入子目录后再上传','warning'); return; }
  const name = prompt('空间根目录不能直接放文件，先新建一个素材文件夹（可改名）', '素材');
  if(name === null) return;
  const nm = (name||'').trim();
  if(!nm){ toast('文件夹名称不能为空','warning'); return; }
  _spPickPendingDir = nm;
  inp.click();   // 文件选择框必须在用户手势内打开，故先选文件，选完再建目录+上传
}
/* 选择器内上传：根目录先补建素材文件夹；成功后按类型自动勾选，省掉二次查找 */
function spPickUpload(fileList){
  const all = Array.from(fileList||[]);
  if(!all.length){ _spPickPendingDir=''; return; }
  if(_spPickPath){ spPickDoUpload(all); return; }
  const nm = _spPickPendingDir; _spPickPendingDir='';
  const inp = document.getElementById('spPickFileInput');
  if(!nm){
    if(inp) inp.value='';
    toast('空间根目录不能直接放文件，请点「＋ 新建文件夹」或进入子目录后上传','warning');
    return;
  }
  const tip = document.getElementById('spPickUploadTip');
  if(tip) tip.textContent = '正在新建素材文件夹…';
  fetch('/api/space/mkdir',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({path:'', name:nm})})
    .then(r=>r.json()).then(j=>{
      if(tip) tip.textContent='';
      if(!j.ok){ if(inp) inp.value=''; toast(j.error||'创建文件夹失败','error'); return; }
      _spPickPath = j.rel || nm;
      toast('已新建素材文件夹「'+j.name+'」，正在上传…','ok');
      loadSpacePickList();
      spPickDoUpload(all);
    }).catch(()=>{
      if(tip) tip.textContent=''; if(inp) inp.value='';
      toast('创建文件夹失败，请重试','error');
    });
}
function spPickDoUpload(all){
  const inp = document.getElementById('spPickFileInput');
  const tip = document.getElementById('spPickUploadTip');
  if(all.length > _spPickMaxFiles){
    if(inp) inp.value=''; toast('一次最多上传 '+_spPickMaxFiles+' 个文件','warning'); return;
  }
  let total = 0; for(const f of all) total += f.size;
  if(total > _spPickMaxMb*1024*1024){
    if(inp) inp.value=''; toast('单次上传总大小不可超过 '+_spPickMaxMb+' MB','warning'); return;
  }
  const fd = new FormData(); fd.append('path', _spPickPath);
  for(const f of all) fd.append('files', f, f.name);
  if(tip) tip.textContent = '上传中… 0%';
  const xhr = new XMLHttpRequest(); _spPickUploadXhr = xhr;
  xhr.open('POST','/api/space/upload');
  if(xhr.upload) xhr.upload.onprogress = e=>{
    if(e.lengthComputable && tip) tip.textContent = '上传中… '+Math.min(99, Math.round(e.loaded/e.total*100))+'%';
  };
  xhr.onload = ()=>{
    let j = {}; try{ j = JSON.parse(xhr.responseText||'{}'); }catch(_){}
    if(tip) tip.textContent=''; if(inp) inp.value='';
    if(!j.ok){ toast(j.error||'上传失败','error'); return; }
    const rows = j.results||[];
    const okRows = rows.filter(r=>r.ok), badRows = rows.filter(r=>!r.ok);
    // 新文件 rel = 当前目录 + 后端最终文件名（重名时后端会加 (n)，必须用返回值）
    let picked = 0;
    okRows.forEach(r=>{
      const rel = (_spPickPath?_spPickPath+'/':'')+r.name;
      if(_spPickFileAllowed(r.name)){
        _spPickSel.add(rel); _spPickKind[rel]='file'; picked++;
      }
    });
    loadSpacePickList();
    loadSpaceInfo();   // 刷新配额用量（空间页顶栏）
    let msg = '已上传 '+okRows.length+' 个文件';
    if(picked) msg += '，已自动勾选 '+picked+' 个';
    if(badRows.length) msg += '；'+badRows.length+' 个失败（'+(badRows[0].error||'未知原因')+'）';
    toast(msg, badRows.length?'warning':'ok');
  };
  xhr.onerror = ()=>{ if(tip) tip.textContent=''; if(inp) inp.value=''; toast('上传失败，请重试','error'); };
  xhr.send(fd);
}
function spPickNav(path){ _spPickPath=path; loadSpacePickList(); }
function spCardToggle(rel){
  if(_spPickSel.has(rel)) _spPickSel.delete(rel); else _spPickSel.add(rel);
  loadSpacePickList();
}
function spPickToggle(rel, el){ if(el.checked) _spPickSel.add(rel); else _spPickSel.delete(rel);
  el.closest('.sp-card').classList.toggle('sel', el.checked); spPickSelCount(); }
/* 全选当前页可勾选条目（已全选时再点为取消全选） */
function spPickSelectAll(){
  if(!_spPickPageRels.length){ toast('当前目录没有可选项','warning'); return; }
  const allSel = _spPickPageRels.every(r=>_spPickSel.has(r));
  _spPickPageRels.forEach(r=>{ allSel ? _spPickSel.delete(r) : _spPickSel.add(r); });
  loadSpacePickList();
}
/* 反选当前页可勾选条目 */
function spPickInvertSel(){
  if(!_spPickPageRels.length){ toast('当前目录没有可选项','warning'); return; }
  _spPickPageRels.forEach(r=>{ _spPickSel.has(r) ? _spPickSel.delete(r) : _spPickSel.add(r); });
  loadSpacePickList();
}
function spPickSelCount(){
  const c = document.getElementById('spPickSelCount');
  if(c) c.textContent = '已选 '+_spPickSel.size+' 项';
}
async function spPickConfirm(){
  const rels = Array.from(_spPickSel);
  if(!rels.length){ toast('请先选择文件或目录','warning'); return; }
  const cb=_spPickCb; closeSpacePicker();
  if(cb) cb(rels);
}
function spacePickerConfirm(){ spPickConfirm(); }
function closeSpacePicker(){ document.getElementById('spPickMask').style.display='none'; }
