'use strict';
const $=id=>document.getElementById(id), C=window.CodingCore;
const builtin=C.TAXONOMY.flatMap(g=>g.codes.map(c=>({...c,group:g.group})));
let files=[], selected={}, project=null, index=0, waiting='', timer, busy=false, valid=true, excel=true, dirty=false;
function notice(msg){$('message').textContent=msg;$('message').hidden=false;clearTimeout(timer);timer=setTimeout(()=>$('message').hidden=true,6500)}
function el(tag,txt,cls=''){let n=document.createElement(tag);n.textContent=txt;n.className=cls;return n}
function act(id,fn){$(id).onclick=async()=>{try{await fn()}catch(e){notice(e.message)}}}
function choose(node,values){node.replaceChildren(...values.map(v=>new Option(v||'请选择',v)))}
async function api(path,body,headers={}){
 const r=await fetch('/'+path,body===undefined?{}:{method:'POST',headers:{'X-Lab':'1',...headers},body:body instanceof Blob?body:JSON.stringify(body)});
 const data=await r.json();if(!r.ok)throw Error(data.error||'操作失败');return data
}
function preview(rules){
 $('rules').replaceChildren(...rules.map(r=>el('div',r.group+' / '+r.code+'　'+(r.definition||'')+(r.keywords?'　'+(r.keywords.length?r.mode+' · '+r.keywords.join('、'):'仅人工判断')+(r.exclude.length?'　排除 '+r.exclude.join('、'):'')+'　优先级 '+r.priority:''))));
}
function reset(){valid=true;selected={};$('book').value='';$('bookName').textContent='内置四维十一项';preview(builtin)}
$('book').onchange=async e=>{
 const f=e.target.files[0];if(!f)return;valid=false;selected={};$('bookName').textContent='正在校验…';$('rules').replaceChildren();
 try{
 if(f.size>3145728)throw Error('编码表最大 3 MB');
 const b64=await new Promise((ok,no)=>{const r=new FileReader();r.onload=()=>ok(r.result.split(',')[1]);r.onerror=no;r.readAsDataURL(f)});
 const info={filename:f.name,b64},obj=await api('book',info);
 if($('book').files[0]!==f)return;
 selected=info;valid=true;preview(obj.rules);$('preview').open=true;
 $('bookName').textContent=f.name+' · '+obj.rules.length+' 项，其中 '+obj.rules.filter(r=>r.keywords.length).length+' 项可自动初标'
 }catch(err){$('bookName').textContent='导入失败，请重新选择或恢复内置';notice(err.message)}
};
act('reset',reset);
function pick(fs){files=Array.from(fs);$('filename').textContent=files.length?files.map(f=>f.name).join('、'):'点击选择或拖入 MP4 录屏与 SRT 字幕'}
$('files').onchange=e=>pick(e.target.files);
$('zone').ondragover=e=>e.preventDefault();$('zone').ondrop=e=>{e.preventDefault();pick(e.dataTransfer.files)};
function canLeave(){return !dirty||confirm('当前修改尚未保存，放弃并切换吗？')}
act('create',()=>{if(!canLeave())return;dirty=false;waiting='';project=null;$('video').pause();$('start').hidden=false;$('project').hidden=true});
async function submit(demo){
 if(busy)return;if(!valid)throw Error('请选择有效编码表，或恢复内置');
 busy=true;const book=selected;
 try{
 if(demo){waiting=(await api('demo',book)).key}
 else{
 const base=f=>f.name.replace(/\.[^.]+$/,'').normalize('NFC'), vids=files.filter(f=>/\.mp4$/i.test(f.name)),subs=files.filter(f=>/\.srt$/i.test(f.name));
 if(!vids.length)throw Error('请先选择 MP4 视频');
 if(subs.some(s=>!vids.some(v=>base(v)===base(s))))throw Error('请检查字幕与视频名称是否一致');
 if(new Set(subs.map(base)).size!==subs.length||new Set(vids.map(base)).size!==vids.length)throw Error('同名文件重复，请分开导入');
 for(const f of vids){
 $('startBtn').textContent='导入中…';const sub=subs.find(s=>base(s)===base(f));
 const text=sub?await sub.text():'';
 if(sub&&(!text.trim()||text.includes('\uFFFD')))throw Error('请使用非空 UTF-8 字幕');
 const meta=new Blob([JSON.stringify({...book,title:base(f),student:vids.length>1?base(f):$('student').value.trim()||base(f),group:$('group').value,scan:$('scan').checked,srt:text})]);
 const obj=await api('upload',new Blob([meta,f]),{'X-Meta':String(meta.size)});if(!waiting)waiting=obj.key;
 }
 }
 notice('已加入本机处理队列');await refresh()
 }finally{busy=false;$('startBtn').textContent='开始分析　→'}
}
act('demo',()=>submit(true));act('startBtn',()=>submit(false));
async function refresh(){
 const obj=await api('jobs');excel=obj.excel;
 $('env').textContent='仅本机 · '+(obj.asr?'语音模型就绪':'未找到语音模型，请配 SRT');
 const nodes=obj.items.map(j=>{
 const b=el('button',j.title,'job'+(project?.key===j.key?' active':''));
 b.append(el('small',j.state==='ready'?'可复核':j.state==='error'?'处理失败 · 查看原因':j.msg));b.onclick=()=>{if(j.state==='ready'){if(canLeave()){waiting='';openJob(j.key).catch(e=>notice(e.message))}}else notice(j.msg)};return b});
 $('jobs').replaceChildren(...(nodes.length?nodes:[el('small','导入后，录屏会显示在这里。')]));
 const current=obj.items.find(j=>j.key===waiting);
 if(current&&current.state!=='running'){waiting='';if(current.state==='ready')await openJob(current.key);else notice(current.msg)}
}
function codes(){return project.rules?.length?project.rules:builtin}
function seek(ms){$('video').currentTime=ms/1000}
async function openJob(key){
 project=await api('data/'+key);index=0;dirty=false;$('project').hidden=false;$('start').hidden=true;
 $('projectMeta').textContent=[project.student,project.group,project.book].filter(Boolean).join('　 /　');
 $('title').textContent=project.title;$('video').src='/video/'+key;
 $('spec').textContent=[C.formatTime(project.duration*1000),project.width+' × '+project.height,project.has_audio?'有音轨':'无音轨',project.segments.length+' 个片段'].join('　');
 $('warning').textContent=project.warnings.join('\n')||'未发现黑屏、静音或低分辨率警告';
 const marks=$('marks');marks.replaceChildren();
 for(const [label,arr] of [['黑屏',project.blackouts],['静音',project.silences],['画面',project.changes.map(start=>({start}))]]){
 for(const a of arr){let b=el('button',label+' '+C.formatTime(a.start*1000)+(a.end?' – '+C.formatTime(a.end*1000):''));b.onclick=()=>seek(a.start*1000);marks.append(b)}}
 $('exports').replaceChildren(...(excel?['xlsx','csv','json']:['csv','json']).map(ext=>{const link=el('a',ext==='xlsx'?'导出 Excel':ext.toUpperCase());link.href='/'+ext+'/'+key;link.download=project.title+'.'+ext;return link}));
 choose($('role'),C.ROLES);choose($('code'),['',...codes().map(c=>c.code),'无法判断','无关']);$('pending').checked=false;
 $('video').onloadedmetadata=()=>seek(project.segments[index].start);render(false)
}
function form(){
 $('code').disabled=$('role').value!=='学生';let item=codes().find(c=>c.code===$('code').value);
 $('def').textContent=item&&!$('code').disabled?[item.group,item.definition,item.positive&&'正例　'+item.positive,item.negative&&'反例　'+item.negative].filter(Boolean).join('\n'):'';
}
function list(){
 const rows=project.segments,counts=new Map();
 $('list').replaceChildren();
 rows.forEach((r,i)=>{
 if(r.role==='学生'&&r.status==='reviewed'&&r.humanCode)counts.set(r.humanCode,(counts.get(r.humanCode)||0)+1);
 if($('pending').checked&&r.status==='reviewed')return;
 const b=el('button',r.text.slice(0,70)||'回看画面并补录证据','row'+(index===i?' on':''));
 b.prepend(el('small',C.formatTime(r.start)+'　'+r.role+'　'+(r.status==='reviewed'?r.humanCode||'已复核':'待核')));b.onclick=()=>go(i);$('list').append(b)
 });
 $('bars').replaceChildren();let total=0;
 for(const c of codes()){const n=counts.get(c.code)||0;total+=n;if(n){let bar=el('div','','meter');bar.style.width=100*n/rows.length+'%';$('bars').append(el('div',c.group+' · '+c.code+'　'+n+' 次'),bar)}}
 $('total').textContent=total+' 次';if(!total)$('bars').append(el('small','复核后在这里显示频次。自动建议不计入统计。'));
}
function render(jump=true){
 dirty=false;const r=project.segments[index];$('counter').textContent=(index+1)+' / '+project.segments.length;$('source').textContent=r.source;
 $('jump').textContent='▶ '+C.formatTime(r.start)+' – '+C.formatTime(r.end);$('quote').value=r.text;$('note').value=r.note;
 $('suggest').textContent=(r.code?'规则建议 · '+r.code+'　':'')+r.reason+((r.original!==r.text)?'　原始证据　'+r.original:'');$('suggest').hidden=$('blind').checked;
 $('role').value=r.role;$('code').value=r.humanCode||'';$('prev').disabled=index===0;$('next').disabled=index===project.segments.length-1;
 form();list();if(jump)seek(r.start);
}
function go(i){if(i>=0&&i<project.segments.length&&canLeave()){index=i;render()}}
act('prev',()=>go(index-1));act('next',()=>go(index+1));act('jump',()=>{seek(project.segments[index].start);$('video').play().catch(e=>notice(e.message))});
for(const k of ['quote','note','role','code'])$(k).oninput=()=>{dirty=true;form()};
$('blind').onchange=()=>$('suggest').hidden=$('blind').checked;$('pending').onchange=list;
act('save',async()=>{
 const r=project.segments[index],role=$('role').value;
 if(role==='未知')throw Error('请先确认角色，无法确定可点下一条暂时跳过');
 const key=project.key;$('save').disabled=true;
 try{const result=await api('review/'+key,{id:r.id,role,text:$('quote').value,note:$('note').value,humanCode:$('code').value,rev:project.rev});
 if(project?.key!==key)return;project=result;dirty=false;const next=project.segments.findIndex((q,i)=>i>index&&q.status==='pending');
 if(next>=0)index=next;else{const remaining=project.segments.findIndex(q=>q.status==='pending');if(remaining>=0)index=remaining;else notice('该项目已全部复核')};render()
 }finally{$('save').disabled=false}
});
window.onbeforeunload=e=>{if(dirty){e.preventDefault();e.returnValue=''}};
reset();
async function poll(){try{await refresh()}catch(e){$('env').textContent='请在 PyCharm 中运行 main.py，使用自动打开的页面'}finally{setTimeout(poll,2500)}}
poll();
