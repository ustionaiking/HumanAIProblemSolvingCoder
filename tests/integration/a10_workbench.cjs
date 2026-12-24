// A10 isolated React rendering checks. No API, browser, credentials or research data.
const path=require('path'), fs=require('fs'), assert=require('assert/strict')
const req=require('module').createRequire(path.resolve(__dirname,"../../frontend/package.json"))
const ts=req('typescript'), React=req('react'), render=req('react-dom/server').renderToStaticMarkup
const view=(cmp,props)=>render(React.createElement(cmp,props))
const mockPath=req.resolve('./src/store.tsx')
let ctx,mode
require.cache[mockPath]={exports:{useApp:()=>ctx},loaded:true}
for(const ext of ['.tsx','.ts'])require.extensions[ext]=(m,file)=>{
 const js=ts.transpileModule(fs.readFileSync(file,'utf8'),{fileName:file,compilerOptions:{jsx:ts.JsxEmit.ReactJSX,module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText
 m._compile(js,file)
}
global.localStorage={getItem:k=>k.endsWith(':view')?mode:null,setItem(){}}
global.window={localStorage,location:{hash:''}}
const {ReviewPage,ReviewStats,reviewTotals,VideoDivider}=req('./src/pages/Review'),{RunsPage}=req('./src/pages/Runs')
const {SourcesPage}=req('./src/pages/Sources'),{ClipsPage}=req('./src/pages/Clips')
const {normalizeState}=req('./src/types')
const base={id:'B',duration:60,start:0,end:30,media:'v',files:[{kind:'video',state:'ready'}],active_book:'b',book:[{id:'X',label:'观察项'}],evidence:[{id:'r1',kind:'screen',actor:'unknown',text:'原始材料',t:1000,dur:2000}]}
const suggestion={id:'A',ordinal:0,actor:'researcher',origin:'auto',method:'model',refs:['r1'],start:1000,end:3000,codes:['X'],reason:'AI理由测试',description:'AI描述测试',status:'pending'}
ctx={state:normalizeState({...base,events:[suggestion]}),route:{path:'runs',params:new URLSearchParams()},studentLabel:'S01'}
for(const label of ['AI 辅助编码','人工主导编码','完全人工编码'])assert(view(RunsPage).includes(label))
const materials=view(SourcesPage)
assert.match(materials,/查看学生分析/)
assert.match(materials,/选择分析片段/)
{
 const original=ctx.state
 const files=[
   {name:"演示.mp4",kind:"video",state:"ready",media_id:"v",duration_ms:60000,external:true},
   {name:"录音.wav",kind:"audio",state:"ready",media_id:"a",aligned:true,offset_ms:-1230},
   {name:"操作.csv",kind:"text",media_id:"log"},
   {name:"字幕.srt",kind:"subtitle",media_id:"sub"},
   {name:"聊天.txt",kind:"text",media_id:"chat",size:42000},
   {name:"手工补录",kind:"manual",media_id:"internal-abcdef",manual_start_ms:0},
   {name:"手工补录",kind:"manual",media_id:"internal-cdefgh"}
 ]
 const evidence=["log","sub","chat"].map((media_id,i)=>({media_id,id:"r"+i,kind:"chat",actor:i===2?"student":"unknown",t:null,untimed:true}))
 const screen=()=>{ ctx.state=normalizeState({...base,files,evidence});return view(SourcesPage) }
 const html=screen()
 assert.match(html,/材料名称.*类型.*时长 \/ 条数.*使用状态.*操作/)
 assert.doesNotMatch(html,/对齐方式|检验|引用|KB|原片基准|内部编号|internal-abcdef|请确认发言人/)
 assert.match(html,/录音.wav.*?—.*?比录屏早开始 1.23 秒/)
 assert.match(html,/操作.csv.*?操作记录.*?1 条.*?已导入/)
 assert.match(html,/字幕.srt.*?1 条.*?已导入/)
 assert.match(html,/聊天.txt.*?未标注时间/)
 assert.match(html,/手动记录 1.*手动记录 2/)
 assert.equal((html.match(/01:00/g)||[]).length,1)
 evidence.push({...evidence[2],id:"later"})
 assert.match(screen(),/聊天.txt.*?未标注时间/)
 evidence[2].t=500
 assert.match(screen(),/聊天.txt.*?部分未标注时间/)
 evidence[3].t=900
 assert.match(screen(),/聊天.txt.*?已记录发送时间/)
 files[1].offset_ms=3000
 assert.match(screen(),/比录屏晚开始 3 秒/)
 files[1].offset_ms=0
 assert.match(screen(),/与录屏同时开始/)
 files[1].aligned=false
 evidence[2].actor="unknown"
 assert.match(screen(),/请确认录音时间.*请确认发言人/)
 files[1].external=true
 files[1].state="missing"
 assert.match(screen(),/找不到原文件/)
 files[1].state="ready"
 files.shift()
 assert.match(screen(),/可试听/)
 ctx.state=original
 console.log("PASS W64 material table, file states, chat roles and recording time")
}
ctx.route.params=new URLSearchParams('analysis=1')
for(const end of [154,445]){
 ctx.state=normalizeState({...base,duration:720,end})
 const custom=view(ClipsPage)
 assert.match(custom,/从起点取时长/)
 assert.match(custom,end===154?/00:02:34/:/00:07:25/)
}
ctx.state=normalizeState({...base,events:[suggestion]})
ctx.route.params=new URLSearchParams()
const clip=view(RunsPage)
assert.match(clip,/连接千问视频模型/)
assert.match(clip,/<details class="analysis-tools">/)
assert.equal(clip.split('class="run-choice-row"').length,2)
ctx.route.params=new URLSearchParams('full=B')
const full=view(RunsPage)
assert.match(full,/class="full-analysis video-studio"/)
assert.equal((full.match(/<video\b/g)||[]).length,1)
assert.match(full,/<button[^>]*class="btn analysis-book"[^>]*>.*编码体系.*项指标/s)
assert(full.indexOf('card video-range') < full.indexOf('class="mode-cards"'))
assert.doesNotMatch(full,/你来|你负责/)
assert.match(full,/识别行为并推荐编码/)
for(const mode of ['','&manual=1','&independent=1']){
 const initial=ctx
 ctx={...initial,state:{...initial.state,policy:{name:'单人模板'}},route:{path:'runs',params:new URLSearchParams('full='+initial.state.id+mode)}}
 const page=view(RunsPage)
 assert.equal((page.match(/class="btn analysis-book"/g)||[]).length,1)
 assert.match(page,/单人模板/)
 ctx.state={...ctx.state,active_book:''}
 assert.equal((view(RunsPage).match(/选择编码表/g)||[]).length,1)
 ctx=initial
}
assert.match(full,/完整视频/)
assert.match(full,/连接千问视频模型/)
assert.doesNotMatch(full,/本机处理工具/)
ctx.route.params=new URLSearchParams()
ctx.state=normalizeState({...base,active_book:'',events:[suggestion]})
assert.match(view(RunsPage),/选择编码表/)
ctx.state=normalizeState({...base,events:[suggestion]})
ctx.route.path='review'
const review=view(ReviewPage)
assert.doesNotMatch(review,/video-studio|analysis-book/)
assert.match(review,/回放本条/)
assert.match(review,/00:01–00:03/)
assert.match(review,/S01/)
assert.match(review,/不纳入/)
assert.doesNotMatch(review,/采纳并确认/)
ctx.state=normalizeState({...base,events:[{...suggestion,actor:'student'}]})
assert.match(view(ReviewPage),/通过复核/)
ctx.state=normalizeState({...base,events:[{...suggestion,actor:'student',revision:0,draft:{base_revision:0,form:{actor:'student',codes:['X'],description:'人工改写'}}}]})
assert.match(view(ReviewPage),/草稿 · 已保存/)
ctx.state=normalizeState({...base,events:[suggestion]})
const {ExportPage}=req('./src/pages/Export')
ctx.state=normalizeState({...base,events:[{...suggestion,status:'confirmed',final_actor:'student',final_codes:['X'],evidence_conflict:true}]})
assert.match(view(ReviewPage),/全部有效支持证据已标为无关/)
assert.equal(req('./src/utils').confirmedStudentEvents(ctx.state).length,0)
assert.match(view(ExportPage),/证据待核对/)
ctx.route.params=new URLSearchParams('tab=transcript')
function choicesIn(node){
 const module=req('./src/components/Choice'), original=module.Choice, choices=[]
 module.Choice=props=>{
   const menu=original(props)
   choices.push(...menu.props.items)
   return menu
 }
 try{view(node); return choices}finally{module.Choice=original}
}
assert(choicesIn(ExportPage).some(item=>item.value==='json' && item.label==='JSON .json'))
assert.match(view(ExportPage),/role="combobox"/)
assert.match(view(ExportPage),/当前选段 00:00.000–00:30.000/)
ctx.state=normalizeState({...base,media:false,files:[],duration:0,end:0})
const textExport=view(ExportPage)
assert.match(textExport,/当前会话全部已整理记录（纯文字）/)
assert(!choicesIn(ExportPage).some(item=>item.value==='selection'))
assert.match(textExport,/附表导出未标注时间的消息/)
ctx.route.params=new URLSearchParams()
ctx.state=normalizeState({...base,events:[suggestion]})
console.log('PASS W14 A2/A4: conflict labels, count exclusion and transcript JSON')
assert.match(review,/<details class="bench-options"><summary>编码检查工具/)
assert.match(review,/<details class="edit-fold">/)
assert.match(review,/<details class="bench-errors">/)
assert.equal(ctx.state.events[0].actor,'researcher')
assert.match(view(ReviewPage),/AI描述测试/)
for(mode of ['single','table']){
 ctx.state=normalizeState({...base,duration:1200,end:600,events:[{...suggestion,start:75000,end:476000,codes:[]}]})
 ctx.route.params=new URLSearchParams()
 const list=view(ReviewPage).split('class="card behavior-list film-records"')[1].split('</section>')[0]
 assert.match(list,/01:15–07:56/)
 assert.match(list,/未推荐编码/)
 ctx.route.params=new URLSearchParams('independent=1')
 assert.doesNotMatch(view(ReviewPage),/未推荐编码/)
}
console.log('PASS W23 full time span, missing suggestion and independent coding')
ctx.state=normalizeState({...base,events:[suggestion]})
for(mode of ['timeline','table','single']){
 ctx.route.params=new URLSearchParams('independent=1')
 const masked=view(ReviewPage)
 assert.doesNotMatch(masked,/AI理由测试|AI描述测试|采纳并确认|AI 建议 · 只读/)
 assert.match(masked,/行为时间轴/)
 assert.match(masked,/class="film-media"/)
 assert.match(masked,/实验录屏/)
 assert.match(masked,/aria-orientation="vertical"[^>]+调整录屏宽度/)
 assert.match(masked,/data-tone="0"/)
 assert.match(masked,/00:01.000 · 原始材料/)
 assert.match(masked,/调整本条时间/)
 assert.match(masked,/保存时间/)
 assert.match(masked,/原始材料/)
 assert.doesNotMatch(masked,/显示空轨|x-video|展开时间轴|证据时间轴|>时间轴<\/button>/)
 assert.match(masked,/展开证据轨/)
 assert.equal((masked.match(/<video\b/g)||[]).length,1)
 const order=['player-card-video','timeline-card','video-divider','film-records','aria-label="人工定稿面板"','film-evidence'].map(key=>masked.indexOf(key))
 assert(order.every((pos,i)=>pos!==-1&&(!i||pos>order[i-1])))
 if(mode==='table'){
   assert.match(masked,/<div class="table-wrap x-scroll">/)
   assert.doesNotMatch(masked,/class="behavior-scroll"/)
 }else assert.match(masked,/class="behavior-scroll"/)
}
ctx.route.params=new URLSearchParams('manual=1')
const manual=view(ReviewPage)
assert.match(manual,/新增行为/)
assert.doesNotMatch(manual,/AI描述测试/)
ctx.state=normalizeState({...base,events:[]})
assert.match(view(ReviewPage), /新增行为/)
const events=['accepted','modified','excluded','deferred','independent','manual'].map((decision,i)=>({...suggestion,id:String(i),decision,generation:1,status:i===2?'excluded':i===3?'deferred':'confirmed',method:i===4?'extract':i===5?'':'model',origin:i===5?'manual':'auto',final_codes:['X','Y'],error_type:i===1?'行为描述':'其他'}))
const stats=view(ReviewStats,{events:[...events,events[0]]})
assert.match(stats,/3 条已判定/)
assert.equal(stats.split('33.3%').length,4)
assert.match(stats,/人工补录通过复核 1 条/)
assert.match(stats,/行为描述 1 条/)
assert.match(view(ReviewStats,{events:[]}),/暂无数据/)
const paired={...events[4],method:'model',final_actor:'student',codes:['Y','X','X']}
const pairedEvents=[paired,paired,{...paired,id:'other',codes:['X']},
  ...[{phase_conflict:true},{evidence_conflict:true},{origin:'manual'},{method:'rule'},
      {method:'extract'},{status:'deferred'},{final_actor:'ai'},{codes:[]}].map((fields,i)=>({...paired,id:'omit'+i,...fields}))]
assert.match(view(ReviewStats,{events:pairedEvents}),/1 \/ 2 条（50.0%）/)
assert.doesNotMatch(view(ReviewStats,{events:pairedEvents,demo:true}),/1 \/ 2 条/)
assert.match(view(ReviewStats,{events:[events[4]]}),/暂无可比记录/)
const {HomePage}=req('./src/pages/Home')
const {videoRanges,analysisReturn,analysisPath,rememberAnalysis}=req('./src/utils')
ctx.route={path:'home',params:new URLSearchParams()}
ctx.state=normalizeState({files:[]})
assert.match(view(HomePage),/新建项目/)
assert.doesNotMatch(view(HomePage),/建项目 →|试用示例数据/)
function checkProjectTables(){
 const prev=ctx,original=React.useState
 const sample={student_id:'u1',alias:'S001',included:true,confirmed:2,pending:1,total:3,metrics:[],
   sessions:[1,2].map(n=>({session_id:'r'+n,task:'主体任务',take_no:n,materials:2,version_no:1,pending:1}))}
 const report={project_id:'p',name:'模拟项目',summary:{students:2,sessions:2,confirmed:2,pending:1,included:1,mean:2},
   groups:[],metrics:[],students:[sample,{...sample,student_id:'u2',alias:'S002',sessions:[],total:0}]}
 const identities=new Map([['u1',{name:'模拟甲',number:'TEST1001',major:'模拟专业',batch:'模拟批次'}]])
 function renderHome(params,values,hidden=false){
   ctx={...prev,hidden,route:{path:'home',params:new URLSearchParams(params)}}
   let i=0
   React.useState=initial=>{const n=i++;return original(n in values?values[n]:initial)}
   return view(HomePage)
 }
 try{
   const list={items:[{project_id:'p',name:'模拟项目',student_count:2,session_count:2}]}
   const normal=renderHome('',{1:list})
   assert.match(normal,/aria-label="研究项目"/);assert.match(normal,/模拟项目/)
   assert.doesNotMatch(normal,/批量删除项目|删除项目「|project-resume|上次打开/)
   const managed=renderHome('',{1:list,7:true})
   assert.match(managed,/批量删除项目/);assert.match(managed,/删除项目「模拟项目」/)
   assert.match(renderHome('',{1:{items:[]}}),/查看示例/)
   const detail={0:report,4:'u1',8:identities}
   const roster=renderHome('project=p',detail)
   assert.match(roster,/模拟甲/);assert.match(roster,/TEST1001/);assert.match(roster,/S001 录制明细/)
   assert.equal((roster.match(/查看材料/g)||[]).length,2)
   assert.doesNotMatch(roster,/批量删除学生|删除学生「|粘贴编号|点击编号查看|吃啊吃啊|喝茶啊/)
   assert.match(renderHome('project=p',{...detail,4:'u2',7:true}),/删除学生「S002」/)
   for(const html of [renderHome('project=p',detail,true),renderHome('project=p&tab=analysis',detail)]){
     assert.doesNotMatch(html,/模拟甲|TEST1001|模拟专业|模拟批次/)
   }
   console.log('PASS W63 project tools, roster details, recording table and identity isolation')
 }finally{React.useState=original;ctx=prev}
}
checkProjectTables()
assert.match(view(SourcesPage),/添加研究材料/)
assert.doesNotMatch(view(SourcesPage),/视频分析/)
const long=normalizeState({...base,duration:8770.989,events:[suggestion,{...suggestion,id:'B2',start:1800000,end:1805000,description:'范围外'}]})
ctx.state=long
assert.equal(videoRanges(long).length,15)
const {rangeAt,ClipRange}=req('./src/components/Timeline')
const drag=(part,at)=>rangeAt({part,start:1200000,end:1800000,anchor:1300000},at,8770000)
assert.deepEqual(drag('start',1320591),[1220591,1800000])
assert.deepEqual(drag('end',2345000),[1200000,2845000])
assert.deepEqual(drag('draw',788021),[788021,1300000])
assert.deepEqual(drag('move',8770000),[8170000,8770000])
assert.deepEqual(drag('move',0),[0,600000])
assert.deepEqual(drag('start',8770000),[1799000,1800000])
assert.deepEqual(rangeAt({part:'end',start:0,end:450,anchor:450},100,450),[0,450])
const trim=view(ClipRange,{start:0,end:600000,total:8770000,cursor:0})
for(const label of ['调整起点','平移选区','调整终点'])assert(trim.includes('aria-label="'+label+'"'))
console.log('PASS W19 free selection, reverse draw, track limits and short clips')
assert.equal(videoRanges(long).at(-1).end,8770989)
long.workspace.filters.segments=[[1710000,1950000,'exclude']]
assert(videoRanges(long).every(x=>x.end<=1710000||x.start>=1950000))
long.workspace.filters.segments=[]
ctx.route={path:'runs',params:new URLSearchParams('full=B')}
assert.match(view(RunsPage),/本地预览 · 第 1 批/)
for(const markup of [clip,full,view(RunsPage)]){
 assert.match(markup,/完整视频/)
 assert.match(markup,/自定义时间段/)
 assert.doesNotMatch(markup,/前 ?30|前半小时/)
}
const from=new URLSearchParams('fromAnalysis=B&full=B&extract=1&audio=1')
assert.equal(analysisReturn('B',from),'runs?full=B&extract=1')
assert.equal(analysisReturn('C',from),'')
ctx.route.params=new URLSearchParams('analysis=1&extract=1')
assert.match(view(RunsPage),/视频分析 · 自定义时间段/)
assert.doesNotMatch(view(RunsPage),/快捷选取/)
ctx.route.params=new URLSearchParams('full=B&manual=1')
const direct=view(RunsPage)
assert.match(direct,/进入编码工作台/)
assert.doesNotMatch(direct,/连接千问|确认发送|本机处理工具/)
const memory=new Map()
global.sessionStorage={setItem:(k,v)=>memory.set(k,v),getItem:k=>memory.get(k)}
rememberAnalysis('B',false,'extract')
assert.equal(analysisPath(long,'review'),'review?all=0&independent=1')
assert.equal(analysisPath(long,'export'),'export?clip=B')
assert.equal(analysisPath(long,'runs'),'runs?extract=1')
assert.equal(analysisPath({...long,id:'C'},'review'),'review?all=1')
rememberAnalysis('B',true,'manual')
assert.equal(analysisPath(long,'review'),'review?all=1&manual=1')
assert.equal(analysisPath(long,'runs'),'runs?full=B&manual=1')
const {AnalysisSummary}=req('./src/pages/Runs')
const sum=view(AnalysisSummary,{state:long,whole:false})
assert.match(sum,/行为记录 <b>1/)
assert.match(sum,/有编码建议 <b>1/)
assert.match(view(AnalysisSummary,{state:long,whole:true}),/草稿 <b>2/)
ctx.route={path:'review',params:new URLSearchParams('all=0')}
const bench=view(ReviewPage)
for(const part of ['行为记录','人工复核','草稿 1','通过复核 0','不纳入 0'])assert(bench.includes(part),part)
assert.doesNotMatch(bench,/范围外|前 ?30/)
assert.doesNotMatch(view(ExportPage),/前 ?30|前半小时/)
ctx.route.params=new URLSearchParams('all=1')
assert.match(view(ReviewPage),/草稿 2/)
assert.match(view(ExportPage),/整次录制 · 编码结果仅含通过复核的学生行为/)
console.log('PASS W3/W4/W6/W7/W8/W9 SSR: modes, hidden suggestions, actor, manual entry, statistics')

ctx.route={path:"runs",params:new URLSearchParams()}
ctx.state=normalizeState({...base,duration:8770.989,start:0,end:900})
assert.match(view(ClipsPage),/分 2 批/)
assert.doesNotMatch(view(ClipsPage),/单次选段不能超过/)
assert.match(view(RunsPage),/15:00 · 2 批/)
assert.match(view(RunsPage),/连接千问视频模型/)
assert.match(view(RunsPage),/aria-label="编码方式"/)
const selected=normalizeState({...base,duration:8770.989,start:125,end:1925})
const selectedRanges=()=>videoRanges(selected,true).map(x=>[x.start,x.end])
assert.deepEqual(selectedRanges(),[[125000,725000],[725000,1325000],[1325000,1925000]])
selected.workspace.filters.segments=[[300000,450000,"exclude"],[900000,1050000,"interview"]]
assert.deepEqual(selectedRanges(),[[125000,300000],[450000,900000],[900000,1050000],[1050000,1650000],[1650000,1925000]])
ctx.route={path:"export",params:new URLSearchParams("clip=B")}
const exp=view(ExportPage)
for(const t of ["当前选段","导出编码结果","导出草稿清单","导出完整研究数据","高级设置","选择需要的表格","选择导出的列","00:00 – 15:00"])assert(exp.includes(t))
const fieldNames=['研究项目','学生编号','实验任务','研究阶段','记录编号','开始时间(ms)','结束时间(ms)','持续时间(秒)','行为主体','信息来源','原始内容','行为描述','一级指标','二级指标','编码代号','AI 判断依据','AI 推荐编码','人工最终编码','复核状态','编码者','备注']
assert.deepEqual(Array.from(exp.matchAll(/<input type="checkbox" checked=""\/>([^<]+)<\/label>/g),m=>m[1]), fieldNames)
assert.equal((exp.match(/aria-label="整组选择/g)||[]).length,5)
assert.equal((exp.match(/aria-label="0[1-5] /g)||[]).length,5)
assert.match(exp,/全选列/)
assert.match(exp,/清空列/)
assert.match(exp,/<details class="export-options"><summary>/)
assert.match(exp,/<details class="export-columns"><summary>/)
assert.match(exp,/仅影响「编码结果」 · 已选 21 \/ 21 列/)
assert.match(exp,/当前选段没有可导出的通过复核的学生行为/)
assert.match(exp,/切换到草稿清单/)
assert.doesNotMatch(exp,/字段|已计入 0 条|badge-green/)
assert.equal((exp.match(/<small>[^<]+<\/small><\/span><\/label>/g)||[]).length,5)
ctx.route.params=new URLSearchParams()
assert.match(view(ExportPage),/整次录制没有可导出的通过复核的学生行为/)
ctx.route.params=new URLSearchParams('clip=B')
const savedForExport=ctx.state
ctx.state=normalizeState({...base,events:[{...suggestion,status:"confirmed",final_actor:"student",final_codes:["X"]}]})
assert.match(view(ExportPage),/通过复核 1 条学生行为/)
assert.doesNotMatch(view(ExportPage),/切换到草稿清单/)
ctx.state=normalizeState({...base,start:1.1,end:1.9})
assert.equal(view(ExportPage).split("00:01.100 – 00:01.900").length-1,2)
ctx.state=savedForExport
console.log("PASS W15: five sheets, grouped 21 fields in schema order and precise selection")
// Mount the divider against a measured grid. Its aria value must match the visible width.
function checkFilmWidth(){
 const hooks={useLayoutEffect:React.useLayoutEffect,useRef:React.useRef,useState:React.useState}
 const storage=global.localStorage,observer=global.ResizeObserver
 const slots=[],prefs=new Map([['xingji:review-video-width','54.2']])
 const css=new Map(),grid={clientWidth:1200,style:{setProperty:(k,v)=>css.set(k,v),removeProperty:k=>css.delete(k)}}
 const target={parentElement:grid,setPointerCapture(){}}
 let index,effects
 function renderDivider(){
   index=0;effects=[]
   const props=VideoDivider().props
   props.ref.current=target
   effects.forEach(effect=>effect())
   assert.equal(css.get('--film-width'),props['aria-valuenow']+'%')
   return props
 }
 try{
   global.localStorage={getItem:k=>prefs.get(k),setItem:(k,v)=>prefs.set(k,v),removeItem:k=>prefs.delete(k)}
   global.ResizeObserver=class {observe(){} disconnect(){}}
   React.useLayoutEffect=effect=>effects.push(effect)
   React.useState=initial=>{
     const i=index++
     if(!(i in slots))slots[i]=typeof initial==='function'?initial():initial
     return [slots[i],v=>slots[i]=v]
   }
   React.useRef=current=>slots[index++]??={current}
   const input={pointerId:1,clientX:100,isPrimary:true,button:0,currentTarget:target}
   renderDivider().onPointerDown(input)
   renderDivider().onPointerMove({...input,clientX:160})
   assert.equal(renderDivider()['aria-valuenow'],59.2)
   renderDivider().onPointerCancel(input)
   assert.equal(renderDivider()['aria-valuenow'],54.2)
   const press=key=>renderDivider().onKeyDown({key,preventDefault(){},stopPropagation(){}})
   press('ArrowLeft')
   assert.equal(renderDivider()['aria-valuenow'],53.2)
   press('Enter')
   assert.equal(renderDivider()['aria-valuenow'],59)
   assert.equal(prefs.size,0)
   grid.clientWidth=800;renderDivider()
   assert.equal(renderDivider()['aria-valuenow'],53.3)
   console.log('PASS W32 divider grid binding, saved width, cancel, arrows, reset and responsive limit')
 }finally{Object.assign(React,hooks);global.localStorage=storage;global.ResizeObserver=observer}
}
checkFilmWidth()
const {Timeline}=req('./src/components/Timeline')
function checkTimelineRows(){
 const previous=ctx
 try{
   const renderRows=(events,params='all=0')=>{
     ctx={...previous,route:{path:'review',params:new URLSearchParams(params)},state:normalizeState({...base,events})}
     return view(ReviewPage)
   }
   const events=Array.from({length:100},(_,i)=>({...suggestion,id:'X'+i,ordinal:i,start:i*300,end:i*300+300,codes:[]}))
   const tones=html=>new Map([...html.matchAll(/data-tone="(\d+)" data-behavior="(X\d+)"/g)].map(m=>[m[2],m[1]]))
   const before=tones(renderRows(events)),after=tones(renderRows(events.slice(1)))
   assert.equal(before.size,100);assert.equal(after.size,99)
   for(const [id,tone] of after)assert.equal(before.get(id),tone)
   const article={...events[0],origin:'manual',method:'',description:'初始描述',revision:1,
      draft:{draft_version:1,base_revision:1,form:{description:'修订后的文字',codes:[],actor:'student'}}}
   const saved=renderRows([article])
   assert.match(saved,/tl-description[^]*?已存草稿[^]*?<p[^>]*>修订后的文字<\/p>/)
   assert.match(saved,/<textarea[^>]*>修订后的文字<\/textarea>/)
   const expired=renderRows([{...article,revision:2}])
   assert.doesNotMatch(expired,/修订后的文字|已存草稿/)
   const assisted={...article,origin:'auto',method:'model'}
   const masked=renderRows([assisted],'all=0&independent=1')
   assert.doesNotMatch(masked.match(/class="tl-description"[^]*?<\/p>/)?.[0]??assert.fail('missing caption'),/修订后的文字|初始描述|已存草稿/)
   const independent={...assisted,draft:{...article.draft,form:{...article.draft.form,independent:true}}}
   assert.match(renderRows([independent],'all=0&independent=1'),/tl-description[^]*?已存草稿[^]*?<p[^>]*>修订后的文字<\/p>/)
   console.log('PASS W34 ordinal color stability through deletion and current vs stale draft descriptions')
 }finally{ctx=previous}
}
checkTimelineRows()
function checkTimelineBrowsing(){
 const hooks={useState:React.useState,useRef:React.useRef}
 const state=[],seeks=[],picked=[]
 const text="阅读任务说明，核对材料中的操作步骤，返回文档补充实验记录。".repeat(8)
 const events=Array.from({length:100},(_,i)=>({...suggestion,id:String(i),ordinal:i,start:i*6000,end:(i+1)*6000,codes:[],description:i===31?text:"记录 "+i}))
 const props={events,book:[],clipStartMs:0,clipEndMs:600000,evidence:[],selectedEventId:"31",cursorMs:186000,spanSec:36,
   fallbackLabel:e=>e.description,
   onSeek:ms=>seeks.push(ms),onSelectEvent:id=>picked.push(id),onSpanChange:n=>props.spanSec=n}
 let index
 const scan=n=>Array.isArray(n)?n.flatMap(scan):n?.props?[n,...scan(n.props.children)]:[]
 const tree=()=>{index=0;return scan(Timeline(props))}
 const get=cls=>tree().find(n=>n.props.className===cls).props
 const tick=()=>get('tl-tick').children
 const button=title=>tree().find(n=>n.type==='button' && (n.props.children===title||n.props['aria-label']===title)).props
 const blocks=()=>tree().filter(n=>n.props['data-behavior']!==undefined)
 const event=(x,type='pointermove',behavior='31')=>({pointerId:1,button:0,isPrimary:true,type,clientX:x,preventDefault(){},
   target:{closest:s=>s==='[data-behavior]'?{dataset:{behavior}}:{}},
   currentTarget:{setPointerCapture(){},getBoundingClientRect:()=>({left:0,width:600})}})
 const drag=(from,to,abort=false,behavior='31')=>{
   get('tl-lanes').onPointerDown(event(from,'pointerdown',behavior))
   get('tl-lanes').onPointerMove(event(to))
   const lane=get('tl-lanes')
   if(abort)lane.onPointerCancel(event(to,'pointercancel'))
   else lane.onPointerUp(event(to,'pointerup'))
 }
 try{
   React.useState=v=>{const i=index++;if(!(i in state))state[i]=v;return [state[i],next=>state[i]=typeof next==='function'?next(state[i]):next]}
   React.useRef=current=>state[index++]??={current}
   assert.equal(tick(),'02:48')
   assert.equal(tree().find(n=>n.type?.name==='BehaviorCaption').props.text,text)
   drag(450,150)
   assert.equal(tick(),'03:06')
   drag(290,30,true)
   assert.equal(tick(),'03:06')
   assert.deepEqual([seeks,picked],[[],[]])
   button('放大时间轴').onClick()
   assert.equal(props.spanSec,24);assert.equal(tick(),'03:12')
   button('缩小时间轴').onClick()
   assert.equal(tick(),'03:06')
   button('全段').onClick()
   assert.equal(blocks().length,100)
   for(const key of ['--behavior-light','--behavior-dark']){
     const colors=blocks().map(n=>n.props.style[key])
     assert(colors.every(Boolean));assert.equal(new Set(colors).size,100)
     props.events=[events[31]]
     assert.equal(blocks()[0].props.style[key],colors[31]);props.events=events
   }
   button('恢复局部').onClick()
   assert.equal(tick(),'03:06')
   drag(100,10000);assert.equal(tick(),'00:00')
   drag(100,-10000);assert.equal(tick(),'09:24')
   button('回到播放处').onClick()
   assert.equal(tick(),'02:48')
   const key=key=>get('tl-lane tl-lane-event').onKeyDown({key,preventDefault(){},stopPropagation(){}})
   key('ArrowRight');assert.equal(tick(),'03:00');key('Enter')
   assert.equal(tick(),'02:48')
   drag(316,318)
   assert.deepEqual(picked,['31']);assert.deepEqual(seeks,[])
   for(let i=0;i<3;i++)button('放大时间轴').onClick()
   assert.equal(props.spanSec,6);assert(button('放大时间轴').disabled)
   console.log('PASS W33 100 distinct colors per theme, filtering, long caption, pan, cancellation, bounds, keyboard, click, zoom and overview')
   function reset(extra={}){
     state.length=0
     Object.assign(props,{events,cursorMs:186000,spanSec:36,selectedEventId:'31',clipEndMs:600000},extra)
   }
   const caption=()=>tree().find(n=>n.type?.name==='BehaviorCaption')?.props
   reset()
   blocks().find(n=>n.props['data-behavior']==='32').props.onPointerEnter({pointerType:'mouse'})
   assert.equal(caption().event.id,'32');assert.equal(caption().preview,true)
   props.selectedEventId='33';props.cursorMs=198000
   assert.equal(caption().event.id,'33');assert.equal(caption().preview,false)
   let rejected
   reset({onSelectEvent:id=>{rejected=id;return false}})
   drag(490,100)
   const detached=tick()
   assert.notEqual(detached,'02:48')
   drag(230,231,false,'34');assert.equal(rejected,'34');assert.equal(tick(),detached)
   assert(button('回到播放处'))
   props.selectedEventId='34';props.cursorMs=204000
   assert.equal(tick(),'03:06');assert(!tree().some(n=>n.props.children==='回到播放处'))
   const nested=[{...events[0],start:2000,end:5000},{...events[1],start:2500,end:4000}]
   reset({cursorMs:2000,selectedEventId:'0',events:nested})
   assert.deepEqual(blocks().map(b=>b.props['data-lane']),[0,1])
   reset({cursorMs:2000,selectedEventId:'5',events:events.slice(0,6).map(e=>({...e,start:1000,end:5000}))})
   assert.equal(blocks().length,3);assert(blocks().some(b=>b.props['data-behavior']==='5'))
   const picker=tree().find(n=>n.type?.name==='ChoiceMenu').props
   assert.equal(picker.items.length,6)
   picker.onPick('4');assert.equal(rejected,'4')
   reset({cursorMs:0,clipEndMs:3000})
   const labels=tree().filter(n=>n.props.className==='tl-tick').map(n=>n.props.children)
   assert.deepEqual(labels,['00:00','00:01.500','00:03'])
   reset({cursorMs:0,clipEndMs:150012,spanSec:300})
   assert.equal(get('tl-zoom-label').children,'150.012 秒')
   assert.equal(tree().filter(n=>n.props.className==='tl-tick').at(-1).props.children,'02:30.012')
   reset({clipStartMs:3599000,cursorMs:3599000,clipEndMs:3602000})
   assert.deepEqual(tree().filter(n=>n.props.className==='tl-tick').map(n=>n.props.children),['59:59','01:00:00.500','01:00:02'])
   props.clipStartMs=0
   reset({cursorMs:186149,onChooseRange:()=>assert.fail('implicit submit')})
   const range=()=>{const {start,end}=tree().find(n=>n.type?.name==='ClipRange').props;return [start,end]}
   button('调整分析范围').onClick();assert.deepEqual(range(),[168149,204149])
   button('取消选段').onClick();button('全段').onClick()
   button('调整分析范围').onClick();assert.deepEqual(range(),[168149,204149])
   button('使用可见时段').onClick();assert.deepEqual(range(),[0,600000])
   button('恢复局部').onClick();assert.deepEqual(range(),[0,600000])
   for(const spanSec of [6,600])for(const duration of [0,1000]){
     const one={...events[0],start:1000,end:1000+duration,point:!duration}
     const selected=[]
     reset({cursorMs:0,spanSec,events:[one],selectedEventId:null,onSelectEvent:id=>selected.push(id)})
     const block=blocks()[0].props
     const pick=tree().find(n=>n.type?.name==='ChoiceMenu').props
     assert.equal(pick.items.length,1)
     if(duration===0||spanSec===600)assert.equal(block['data-single'],true)
     drag(100,100,false,one.id)
     block.onClick({detail:0})
     pick.onPick(one.id)
     assert.deepEqual(selected,[one.id,one.id,one.id])
     assert.deepEqual([one.start,one.end],[1000,1000+duration])
   }
   reset({cursorMs:0,spanSec:600,events:events.slice(0,2)})
   assert(blocks().every(n=>!n.props['data-single']))
   console.log('PASS W36 solitary point and short behavior, pointer, keyboard and picker')
   for(const total of [1,2,3,300,1000,2000,3000,4000,5000,6000]){
     for (const offset of [0,3599999]){
       const labels=scan(ClipRange({start:0,end:total,total,offset,cursor:0})).filter(n=>n.type==='span'&&!n.props.className).map(n=>n.props.children)
       assert.equal(labels.length,total<2?2:total<4?3:5)
       assert.equal(new Set(labels).size,labels.length)
       if(total===3000 && !offset)assert.deepEqual(labels,['00:00','00:00.750','00:01.500','00:02.250','00:03'])
     }
   }
   console.log('PASS W36 unique trim ticks for subsecond, 1-6s and hour crossing')
   console.log('PASS W34 overlapping lanes, extra records, hover change, rejected pan, precise ticks and independent analysis bounds')

 }finally{Object.assign(React,hooks)}
}
checkTimelineBrowsing()
const realState=React.useState,realRef=React.useRef
try{
 React.useState=v=>[v,()=>{}]
 React.useRef=current=>({current})
 const seeks=[]
 const tree=Timeline({events:[],evidence:[],book:[],clipStartMs:120000,clipEndMs:1920000,cursorMs:120000,spanSec:36,onSeek:ms=>seeks.push(ms)})
 const body=tree.props.children.find(c=>c?.props?.className==='tl-body')
 const lanes=body.props.children[1].props
 const e={pointerId:4,button:0,isPrimary:true,clientX:20,preventDefault(){},currentTarget:{setPointerCapture(){},getBoundingClientRect(){return {left:20,width:400}}}}
 lanes.onPointerDown(e)
 lanes.onPointerMove({...e,clientX:220})
 lanes.onPointerUp({...e,clientX:490,type:'pointerup'})
 lanes.onPointerMove(e)
 assert.deepEqual(seeks,[120000,138000,156000])
 const scan=n=>Array.isArray(n)?n.flatMap(scan):n?.props?[n,...scan(n.props.children)]:[]
 const slider=scan(tree).find(c=>c.props.className==='xj-scrub').props.children[1]
 slider.props.onChange({currentTarget:{value:'1350000'}})
 assert.equal(seeks.at(-1),1350000)
 let picked,zoom
 const props={events:[{...suggestion,id:'left',start:105000,end:120000},{...suggestion,id:'point',start:120000,end:120000,point:true},
   {...suggestion,id:'right',start:156000,end:170000}],evidence:[],book:[],clipStartMs:120000,clipEndMs:1920000,
   cursorMs:120000,spanSec:36,onSelectEvent:id=>picked=id,onSpanChange:sec=>zoom=sec}
 const blocks=scan(Timeline(props)).filter(n=>n.props.className?.includes('tl-block-event'))
 assert.equal(blocks.length,1)
 blocks[0].props.onClick()
 assert.equal(picked,'point')
 const gap=scan(Timeline({...props,cursorMs:240000}))
 assert(gap.some(n=>n.props.className==='tl-empty'))
 gap.find(n=>n.type==='button'&&n.props.children?.[0]==='跳到 ').props.onClick()
 assert.equal(picked,'right')
 const short=scan(Timeline({...props,clipEndMs:150000,spanSec:90}))
 short.find(n=>n.props['aria-label']==='放大时间轴').props.onClick()
 assert.equal(zoom,24)
 assert(short.find(n=>n.props['aria-label']==='缩小时间轴').props.disabled)
 console.log('PASS W30 gap navigation, half-open bounds, instant records and short zoom')

}finally{React.useState=realState;React.useRef=realRef}
console.log('PASS W10 selected batches, exclusion, drag, seek and exports')

console.log('PASS W11: full/custom, manual direct, overview, per-session links and review queue')

// Invoke the queue buttons with a fake media clock and an in-memory review response.
async function checkReviewRange(){
 const previous={ctx,mode,storage:global.localStorage.getItem}
 const playback=req('./src/hooks/useClipPlayback'), api=req('./src/api/client')
 const original={clock:playback.useClipPlayback,post:api.postJson}
 const hooks=Object.fromEntries(['useState','useEffect','useLayoutEffect','useMemo','useRef'].map(k=>[k,React[k]]))
 const record={...suggestion,actor:'student'}
 const outside={...record,id:'later',start:718000,end:723000,origin:'manual',method:'',description:'段外手工观察'}
 const input={...base,id:'W20',duration:1200,end:600,workspace:{filters:{start_ms:0,end_ms:600000}}}
 const mixed=normalizeState({...input,events:[record,{...record,id:'cross',start:598000,end:603000},
   {...record,id:'end',start:595000,end:600000},{...record,id:'untimed',start:0,end:0},outside]})
 try {
   mode=undefined
   ctx={state:mixed,route:{path:'review',params:new URLSearchParams()},studentLabel:'S01'}
   assert.equal(analysisPath(mixed,'review'),'review?all=0')
   assert.equal(analysisPath(mixed,'export'),'export?clip=W20')
   const first=view(ReviewPage)
   for(const part of ['当前选段 00:00–10:00','草稿 2','1 条跨界','1 条未标注时间','通过复核','aria-pressed="true">逐条'])assert(first.includes(part),part)
   assert.doesNotMatch(first,/段外手工观察|11:58/)
   ctx.route.params=new URLSearchParams('all=1&event=later')
   const all=view(ReviewPage)
   for(const part of ['草稿 5','手工补录','段外手工观察','此条不在已选的 00:00–10:00 内'])assert(all.includes(part),part)
   rememberAnalysis(mixed.id,true,'assist')
   assert.equal(analysisPath(mixed,'review'),'review?all=1')
   assert.equal(analysisPath({...mixed,id:'other'},'review'),'review?all=0')
   ctx.route.params=new URLSearchParams('all=0')
   ctx.state=normalizeState({...input,end:0})
   assert.match(view(ReviewPage),/原选段已失效/)
   ctx.state=normalizeState({...input,events:[{...record,status:'confirmed'}]})
   const summary=view(ReviewPage)
   assert.match(summary,/继续下一段 · 10:00 起/)
   assert.match(summary,/class="segment-summary"/)
   assert.doesNotMatch(summary,/rv-confirm|class="range-desk"/)
   const accepted={...record,status:'confirmed',decision:'accepted',final_codes:['X']}
   const draft={...accepted,draft:{actor:'student',codes:['X'],description:'尚未提交',note:''}}
   const conflict={...accepted,id:'F',phase_conflict:true}
   assert.deepEqual(reviewTotals([accepted,accepted,{...accepted,id:'M',decision:'modified'},
     {...accepted,id:'N',origin:'manual'},{...record,id:'D',status:'deferred'},
     {...record,id:'X',status:'excluded'},conflict]),
     {pending:2,confirmed:3,excluded:1,accepted:1,modified:1,manual:1,other:0,drafts:0})
   for(const events of [[],[conflict],[draft]]){
     ctx.state=normalizeState({...input,events})
     assert.doesNotMatch(view(ReviewPage),/segment-summary|继续下一段/)
   }
   assert.match(view(ReviewPage),/查看草稿/)
   ctx.state=normalizeState({...input,duration:600,events:[accepted]})
   assert.doesNotMatch(view(ReviewPage),/继续下一段/)
   assert.match(view(ReviewPage),/采纳 AI 建议/)
   ctx.route.params=new URLSearchParams('all=0&independent=1')
   assert.doesNotMatch(view(ReviewPage),/采纳 AI 建议/)
   ctx.route.params=new URLSearchParams('all=0')
   ctx.state=normalizeState({...input,events:[{...record,status:'deferred'}]})
   assert.match(view(ReviewPage),/草稿 · 稍后再看/)
   assert.doesNotMatch(view(ReviewPage),/暂缓|更多操作/)
   const ten=Array.from({length:10},(_,i)=>({...record,id:"E"+i,status:i<5?"confirmed":i===5?"excluded":i===9?"deferred":"pending",
     draft:i===8?{base_revision:0,form:{draft_reason:"证据不足"}}:undefined,revision:i<6||i===9?1:0}))
   const counts=reviewTotals(ten)
   assert.deepEqual([counts.confirmed,counts.excluded,counts.pending],[5,1,4])
   ctx.state=normalizeState({...input,events:ten})
   const rows=view(ReviewPage)
   for(const label of ["6 / 10 条已定稿","通过复核 5","草稿 4","不纳入 1","草稿 · 未编辑","草稿 · 已保存","证据不足","草稿 · 稍后再看"])assert(rows.includes(label),label)
   console.log("PASS W26 three review states, legacy reasons and non-overlapping counts")
   console.log('PASS W25 decision totals, draft, conflict, independent mode and end of video')
   ctx.state=mixed
   global.localStorage.getItem=k=>k==='review-scope:W20'?'custom':k.endsWith(':filter')?'confirmed':null
   const filtered=view(ReviewPage)
   for(const label of ['清除筛选','0 / 2 条已定稿','导出选段结果','导出不受当前列表限制'])assert(filtered.includes(label),label)
   global.localStorage.getItem=k=>k==='review-scope:W20'?'sample':k.endsWith(':sample')?'1':null
   const sampleFirst=req('./src/utils').reviewRecords(mixed,false)
   for(const finished of sampleFirst){
     ctx.state={...mixed,events:sampleFirst.map(e=>e===finished?{...e,status:'confirmed'}:e)}
     if(view(ReviewPage).includes('查看剩余草稿'))break
   }
   assert.match(view(ReviewPage),/时段内还有 1 条草稿/)
   assert.doesNotMatch(view(ReviewPage),/segment-summary|继续下一段/)
   global.localStorage.getItem=previous.storage
   ctx.route.params=new URLSearchParams('all=1&manual=1')
   ctx.state=normalizeState({...input,events:[record,{...outside,status:'confirmed'}]})
   assert.match(view(ReviewPage),/仍需处理 0 条/)
   ctx.route.params=new URLSearchParams('all=0')
   for(const actor of ['ai','researcher','student']){
     ctx.state=normalizeState({...input,events:[{...record,refs:['r1','r2']}],
       evidence:[...base.evidence,{...base.evidence[0],id:'r2',actor}]})
     assert.equal(view(ReviewPage).includes('确认时必填'),actor!=='student')
   }
   console.log('PASS W20 saved clip, scope counts, source, default view, sample, filter, deferred and completion')

   const walk=n=>Array.isArray(n)?n.flatMap(walk):n?.props?[n,...walk(n.props.children)]:[]
   const calls=[],routes=[]
   let values=[],i=0
   React.useEffect=React.useLayoutEffect=()=>{}
   React.useMemo=f=>f()
   React.useRef=current=>({current})
   React.useState=init=>{
     const key=i++
     if(!(key in values))values[key]=typeof init==='function'?init():init
     return [values[key],v=>{values[key]=typeof v==='function'?v(values[key]):v}]
   }
   playback.useClipPlayback=()=>({seek(){},pause(){},cursorMs:595000})
   ctx.navigate=target=>routes.push(target)
   ctx.applyState=()=>{}
   ctx.toast=()=>{}
   api.postJson=async(path,body)=>{
     calls.push({path,body})
     return normalizeState({...input,created_event_id:'later',events:[outside,{...outside,id:'simultaneous'}]})
   }
   function modal(state,query){
     values=[]
     ctx.state=state
     ctx.route.params=new URLSearchParams(query)
     const panel=()=>{i=0;const inner=ReviewPage();return walk(inner.type(inner.props))}
     panel().find(n=>n.type==='button' && ['新增行为','手工补录'].includes(n.props.children)).props.onClick()
     const component=panel().find(n=>n.props.onCreated)
     const start=i
     return ()=>{
       i=start
       const props=component.type(component.props).props
       const fields=walk(props.children)
       let cancelled=false
       const footer=walk(props.footer(()=>{cancelled=true}))
       return {props,fields,inputs:fields.filter(n=>n.type==='input'),
         change:(kind,value)=>kind==='select'
           ? fields.find(n=>n.type.name==='Choice').props.onChange(value)
           : fields.find(n=>n.type===kind).props.onChange({target:{value}}),
         cancel:()=>{footer.find(n=>n.props.children==='取消').props.onClick();return cancelled},
         save:async()=>{footer.find(n=>n.props.children==='保存补录').props.onClick();await new Promise(resolve=>setImmediate(resolve))}
       }
     }
   }
   const form=modal(normalizeState(input),'all=0')
   assert.deepEqual(form().inputs.map(x=>x.props.value),['09:55','10:00'])
   form().change('textarea','保留输入')
   form().change('select','researcher')
   for(const [a,b] of [['09:58','10:03'],['10:00','10:05'],['11:18','11:23'],['11:58','12:03']]){
     form().inputs.forEach((n,index)=>n.props.onChange({target:{value:index?b:a}}))
     await form().save()
     assert.equal(calls.length,0)
   }
   assert(form().props.dirty && form().cancel())
   form().fields.find(n=>n.props.children==='切换到整次录制').props.onClick()
   assert.equal(calls.length+routes.length,0)
   assert.match(form().props.subtitle,/整次录制/)
   assert.deepEqual(form().inputs.map(x=>x.props.value),['11:58','12:03'])
   await form().save()
   assert.deepEqual(calls[0],{path:'/api/add?session=W20',body:{review_scope:{kind:'full'},actor:'researcher',text:'保留输入',start:718,end:723}})
   assert.deepEqual(routes,['review?all=1&event=later'])
   const edge=modal(normalizeState(input),'all=0')
   edge().change('textarea','边界')
   await edge().save()
   assert.deepEqual(calls[1].body.review_scope,{kind:'clip',start_ms:0,end_ms:600000})
   assert.equal(calls[1].body.end,600)
   const plain=modal(normalizeState({...base,duration:0,end:0,files:[],media:false,evidence:[{id:'a',t:0,dur:0},{id:'b',t:0,dur:0}]}),'all=1')
   assert.equal(plain().inputs.length,0)
   plain().change('textarea','纯文字')
   await plain().save()
   assert.equal(calls[2].body.start,null)
   assert.equal(calls[2].body.end,null)
   console.log('PASS W20 modal retention, explicit save, concurrent selection, exact boundary, untimed text')
 } finally {
   ctx=previous.ctx; mode=previous.mode; global.localStorage.getItem=previous.storage
   Object.assign(React,hooks)
   playback.useClipPlayback=original.clock
   api.postJson=original.post
 }
}

async function checkQueue() {
 const playback=req('./src/hooks/useClipPlayback'), api=req('./src/api/client')
 const original={clock:playback.useClipPlayback,post:api.postJson}
 const hooks=Object.fromEntries(['useState','useEffect','useLayoutEffect','useMemo','useRef'].map(k=>[k,React[k]]))
 const positions=[], updates=[], calls=[]
 const event1={...suggestion,actor:'student'}, event2={...event1,id:'C',start:6000,end:8000}
 const state=normalizeState({...base,evidence:[{...base.evidence[0],actor:'student'}],events:[event2,event1]})
 const children=n=>Array.isArray(n)?n.flatMap(children):n?.props?[n,...children(n.props.children)]:[]
 ctx={state,route:{path:'review',params:new URLSearchParams('all=1')},studentLabel:'S01',applyState(){},toast(){}}
 try {
   React.useEffect=React.useLayoutEffect=()=>{}
   React.useMemo=f=>f()
   React.useRef=current=>({current})
   let editing=false
   React.useState=init=>{
     const value=typeof init==='function'?init():init
     return [editing && value===event1.description?'人工修改':value,next=>updates.push(next)]
   }
   playback.useClipPlayback=()=>({seek:pos=>positions.push(pos),pause(){},cursorMs:1000})
   api.postJson=async(path,body)=>{
     calls.push(body)
     return {...state,events:[{...event1,status:body.status},event2]}
   }
   function panel(){
     const inner=ReviewPage()
     return children(inner.type(inner.props))
   }
   const previousMode=mode
   mode='timeline'
   let destination
   ctx.navigate=path=>{destination=path}
   panel().find(n=>n.type===Timeline).props.onChooseRange(1250,50250)
   assert.equal(destination,undefined)
   assert.deepEqual(updates.at(-1),[1250,50250])
   assert.equal(calls.length,0)
   mode=previousMode
   const queue=nodes=>nodes.filter(n=>n.type==='button' && Object.hasOwn(n.props,'aria-current'))
   const savedClock=playback.useClipPlayback,savedState=React.useState,savedParams=ctx.route.params
   const savedRef=React.useRef,savedEffect=React.useEffect,previousWindow=global.window,previousDoc=global.document
   try {
     const values=[],refs=[],seeks=[]
     let index=0,ref=0,clock=564000,onKey
     global.document={querySelector:()=>null}
     global.window={...previousWindow,addEventListener:(name,fn)=>{if(name==='keydown')onKey=fn}}
     React.useEffect=effect=>{if(effect.name==='reviewShortcuts')effect()}
     React.useRef=current=>refs[ref++]??={current}
     React.useState=init=>{
       const key=index++
       if(!(key in values))values[key]=typeof init==='function'?init():init
       return [values[key],v=>{values[key]=typeof v==='function'?v(values[key]):v}]
     }
     ctx.state={...state,start:60,end:578,duration:1200,events:[
       {...event1,start:75000,end:76000,status:'confirmed',decision:'accepted',final_codes:['X'],revision:1}]}
     ctx.route.params=new URLSearchParams('all=0')
     playback.useClipPlayback=()=>({seek:x=>seeks.push(x),pause(){},cursorMs:clock})
     const screen=()=>{index=ref=0;return panel()}
     const click=label=>screen().find(n=>n.type==='button'&&[n.props.children].flat().join('').includes(label)).props.onClick()
     const desk=()=>screen().find(n=>n.type.name==='RangeDesk')
     click('继续下一段')
     assert.deepEqual(desk().props.selection,[578000,1178000])
     desk().props.onClose()
     assert.equal(desk(),undefined)
     click('从播放位置选段')
     const preview=desk()
     assert.deepEqual(preview.props.selection,[564000,1164000])
     const fields=children(preview.type(preview.props))
     fields.find(n=>n.type.name==='TimeInput'&&n.props.label==='结束').props.change(900000)
     clock=573000
     assert.deepEqual(desk().props.selection,[564000,900000])
     onKey({key:'j',preventDefault:()=>assert.fail('range changed by J')})
     desk().props.onClose()
     assert.equal(seeks.at(-1),564000)
     clock=564000
     assert(screen().some(n=>n.props.className==='segment-summary'))
     queue(screen())[0].props.onClick()
     assert(screen().some(n=>n.props.className==='btn btn-primary rv-confirm'))
     assert.equal(screen().find(n=>n.props.children==='下一条 ›').props.className,'btn btn-sm')
     values.length=refs.length=0
     ctx.route.params=new URLSearchParams('all=0&manual=1')
     const mark=key=>screen().find(n=>n.props.className==='review-left').props.onKeyDown({key,target:{closest:()=>false}})
     mark('i')
     clock=570000
     mark('o')
     const manualDesk=desk()
     assert.deepEqual(manualDesk.props.selection,[564000,570000])
     assert(!children(manualDesk.type(manualDesk.props)).some(n=>n.type.name==='FullVideo'))
     assert.equal(calls.length,0)
     assert.equal(destination,undefined)
     console.log('PASS W25 09:38–19:38, 09:24–15:00, cancel and revisit without saving')
     values.length=refs.length=0
     ctx.state=state
     ctx.route.params=savedParams
     const prevPut=api.putJsonRaw,layout=React.useLayoutEffect
     let timer,release,priorKey
     const writes=[]
     try {
       global.window.setTimeout=(fn,ms)=>{assert.equal(ms,1000);timer=fn}
       React.useEffect=fn=>{if(['reviewShortcuts','scheduleReviewDraft'].includes(fn.name))fn()}
       React.useLayoutEffect=(fn,deps)=>{
         if(fn.name==='loadReviewForm'&&deps[0]!==priorKey){priorKey=deps[0];fn()}
       }
       ctx.acceptDraft=(sid,rid,id,draft)=>{
         assert.equal(sid,state.id)
         ctx.state={...ctx.state,events:ctx.state.events.map(row=>row.id===id?{...row,draft}:row)}
       }
       api.putJsonRaw=async(path,body)=>{
         writes.push(body)
         if(writes.length===1)await new Promise(resolve=>{release=resolve})
         return {base_revision:body.base_revision,draft_version:body.expected_draft_version+1}
       }
       const desc=()=>screen().find(n=>n.props.placeholder==='记录观察到的操作或对话')
       const timelineProps=()=>screen().find(n=>n.type===Timeline).props
       const verifyText=(text,source)=>{
         const tl=timelineProps(),record=tl.events.find(e=>e.id===tl.selectedEventId)
         assert.equal(tl.fallbackLabel(record),text)
         assert.equal(tl.captionSource(record),source)
       }
       const switchAction=label=>{
         assert.equal(timelineProps().onSelectEvent(event2.id),false)
         const modal=screen().find(n=>n.props.title==='切换事件？')
         children(modal.props.footer).find(n=>n.props.children===label).props.onClick()
       }
       desc().props.onChange({target:{value:'初稿'}})
       verifyText('初稿','编辑中')
       switchAction('留在当前事件')
       assert.equal(timelineProps().selectedEventId,event1.id)
       verifyText('初稿','编辑中')
       const location=seeks.length
       for (const label of ['表格','逐条']) {
         screen().find(n=>n.type==='button'&&n.props.children===label).props.onClick()
         assert.equal(desc().props.value,'初稿')
         assert.equal(screen().filter(n=>n.type===Timeline).length,1)
       }
       assert.equal(seeks.length,location)
       assert.equal(writes.length,0)
       console.log('PASS W30 view switch retains draft and playback without submitting')
       screen();timer()
       assert.equal(desc().props.disabled,false)
       desc().props.onChange({target:{value:'后续修改'}})
       release();await new Promise(resolve=>setImmediate(resolve))
       screen();assert.equal(desc().props.value,'后续修改')
       verifyText('后续修改','编辑中')
       onKey({key:'s',metaKey:true,preventDefault(){},target:{tagName:'TEXTAREA'}})
       await new Promise(resolve=>setImmediate(resolve))
       assert.deepEqual(writes.map(b=>[b.expected_draft_version,b.form.description]),[[0,'初稿'],[1,'后续修改']])
       screen()
       assert(screen().some(n=>n.props.children==='草稿已保存'))
       verifyText('后续修改','已存草稿')
       assert.equal(calls.length,0)
       assert(screen().some(n=>n.type.name==='VideoDivider'))
       const selectedOnTimeline=()=>screen().find(n=>n.type===Timeline).props.selectedEventId
       assert.equal(selectedOnTimeline(),event1.id)
       onKey({key:'j',target:{tagName:'TEXTAREA'},preventDefault:()=>assert.fail('intercepted typing')})
       assert.equal(selectedOnTimeline(),event1.id)
       onKey({key:'j',preventDefault(){}})
       assert.equal(selectedOnTimeline(),event2.id)
       screen() // React re-renders after loadReviewForm updates the fields in the layout effect.
       onKey({key:'k',preventDefault(){}})
       assert.equal(selectedOnTimeline(),event1.id)
       assert.deepEqual(seeks.slice(-2),[event2.start,event1.start])
       assert.equal(calls.length,0)
       screen()
       desc().props.onChange({target:{value:'切换前的内容'}})
       const success=api.putJsonRaw
       api.putJsonRaw=async()=>{throw Error('模拟保存失败')}
       switchAction('存草稿并切换')
       await new Promise(resolve=>setImmediate(resolve))
       assert.equal(timelineProps().selectedEventId,event1.id)
       verifyText('切换前的内容','编辑中')
       api.putJsonRaw=success
       switchAction('存草稿并切换')
       await new Promise(resolve=>setImmediate(resolve))
       assert.equal(timelineProps().selectedEventId,event2.id)
       assert.equal(writes.at(-1).form.description,'切换前的内容')
       assert.equal(calls.length,0)
       console.log('PASS W34 timeline editing and saved labels, cancel, failed save and retry before switching')
       console.log('PASS W30 J/K updates selection and playhead without intercepting typing')
       const prevEdit=api.postJsonRaw
       let guard,unload
       ctx.setGuard=g=>guard=g
       global.window.addEventListener=(name,fn)=>{if(name==='keydown')onKey=fn;if(name==='beforeunload')unload=fn}
       React.useEffect=fn=>{if(['guardReview','reviewShortcuts','scheduleReviewDraft'].includes(fn.name))fn()}
       global.document.getElementById=()=>null
       const resetReview=(draft=undefined)=>{
         values.length=refs.length=0;priorKey=timer=unload=undefined
         ctx.state={...state,events:state.events.map(e=>e.id===event1.id?{...e,draft}:e)}
         ctx.route.params=new URLSearchParams('all=1&event='+event1.id)
         screen();screen()
       }
       const field=id=>screen().find(n=>n.props.id===id).props
       const hide=checked=>{
         const label=screen().find(n=>n.type==='label'&&[n.props.children].flat().includes('隐藏 AI 建议'))
         children(label).find(n=>n.type==='input').props.onChange({target:{checked}})
         screen();screen()
       }
       const confirm=()=>screen().find(n=>n.props.className==='btn btn-primary rv-confirm').props
       const flush=()=>new Promise(resolve=>setImmediate(resolve))
       const draft={draft_version:3,base_revision:0,form:{description:event1.description,note:'辅助备注',actor:'student',codes:['X'],independent:false}}
       resetReview(draft)
       assert.equal(desc().props.value,event1.description)
       hide(true)
       assert.equal(desc().props.value,'')
       assert.equal(field('review-actor').value,'unknown')
       assert.deepEqual(field('review-code').value,[])
       assert.equal(screen().find(n=>n.props['aria-label']==='复核备注').props.value,'')
       verifyText('原始材料','')
       confirm().onClick();await flush();assert.equal(calls.length,0)
       hide(false)
       assert.equal(desc().props.value,event1.description)
       hide(true)
       timer=undefined
       field('review-actor').onChange('student')
       field('review-code').onChange(['X'])
       desc().props.onChange({target:{value:'重新观察'}})
       screen();assert.equal(timer,undefined)
       global.window.confirm=()=>false
       const before=writes.length
       click('保存草稿');confirm().onClick();await flush()
       assert.equal(writes.length,before);assert.equal(calls.length,0)
       global.window.confirm=()=>true
       click('保存草稿');await flush();screen()
       assert.equal(writes.at(-1).expected_draft_version,3)
       assert.equal(writes.at(-1).form.independent,true)
       assert.equal(writes.at(-1).form.description,'重新观察')
       confirm().onClick();await flush()
       assert.equal(calls.at(-1).independent,true)
       resetReview({...draft,form:{...draft.form,description:'独立填写',independent:true}})
       hide(true);assert.equal(desc().props.value,'独立填写')
       hide(false);assert.equal(desc().props.value,'独立填写')
       confirm().onClick();await flush()
       assert.equal(calls.at(-1).independent,false)
       assert.equal(calls.at(-1).description,'独立填写')
       console.log('PASS W36 switching review modes, draft isolation, replacement consent and decision flags')
       calls.length=0
       resetReview()
       const settle=()=>children(timelineProps().timeTools)
       const slider=()=>settle().find(n=>n.props['aria-label']==='拖动开始').props
       const adjust=()=>slider().onChange({target:{value:1700}})
       const modalAction=label=>{
         const modal=screen().find(n=>n.props.title==='切换事件？')
         children(modal.props.footer).find(n=>n.props.children===label).props.onClick()
       }
       adjust();screen()
       assert.equal(guard.saveLabel,'保存时间并离开')
       let blocked=false
       unload({preventDefault:()=>blocked=true});assert(blocked)
       assert.equal(desc().props.disabled,true)
       assert.equal(confirm().disabled,true);confirm().onClick()
       assert.equal(timer,undefined);assert.equal(calls.length,0)
       switchAction('留在当前事件');assert.equal(slider().value,1700)
       onKey({key:'j',preventDefault(){}});modalAction('放弃并切换')
       assert.equal(selectedOnTimeline(),event2.id)
       screen();onKey({key:'k',preventDefault(){}});screen()
       assert.equal(slider().value,1000)
       adjust()
       global.window.prompt=()=>null
       switchAction('保存时间并切换');await flush()
       assert.equal(slider().value,1700)
       global.window.prompt=()=>'校正起点'
       try{
         api.postJsonRaw=async()=>{throw Error('写入失败')}
         switchAction('保存时间并切换');await flush()
         assert.equal(slider().value,1700);assert.equal(selectedOnTimeline(),event1.id)
         let edit
         api.postJsonRaw=async(path,body)=>{edit=body;return {created:['new']}}
         ctx.refresh=async()=>{}
         switchAction('保存时间并切换');await flush()
         assert.equal(edit.op,'resize');assert.equal(edit.children[0].start_ms,1700)
         assert.equal(selectedOnTimeline(),event2.id)
         assert.equal(calls.length,0)
       }finally{api.postJsonRaw=prevEdit}
       console.log('PASS W36 unsaved time, leave, switches, J/K, submit lock, cancel, failure and resize')
       resetReview()
       api.putJsonRaw=async()=>{throw Error('网络中断')}
       desc().props.onChange({target:{value:'待保存'}});screen();timer();await flush()
       timer=undefined
       desc().props.onChange({target:{value:'最新输入'}})
       const failure=()=>screen().some(n=>n.props.role==='alert'&&[n.props.children].flat().join('').includes('自动保存已暂停'))
       assert(failure());assert.equal(timer,undefined);assert(slider().disabled)
       api.putJsonRaw=async()=>{throw new api.ApiError('版本冲突',409)}
       click('保存草稿');await flush()
       assert(screen().some(n=>n.props.role==='alert'&&[n.props.children].flat().join('').includes('核对新版')))
       api.putJsonRaw=success
       click('保存草稿');await flush();screen()
       assert.equal(writes.at(-1).form.description,'最新输入')
       assert(!failure());assert.equal(calls.length,0)
       assert(slider().disabled)
       console.log('PASS W36 draft pause, conflict guidance, manual retry and time lock')
       console.log('PASS W29 timed draft, typing during delayed acknowledgement, Cmd+S and no submission')
     }finally{
       api.putJsonRaw=prevPut;React.useLayoutEffect=layout;delete ctx.acceptDraft
     }
   } finally {
     React.useState=savedState
     React.useRef=savedRef
     React.useEffect=savedEffect
     global.window=previousWindow
     global.document=previousDoc
     playback.useClipPlayback=savedClock
     ctx.state=state
     ctx.route.params=savedParams
   }
   const nodes=panel()
   assert.deepEqual(queue(nodes).map(n=>n.key),['A','C'])
   assert(!nodes.some(n=>n.props.className==='more-wrap'))
   for(const text of ['保存草稿','不纳入','通过复核','复核历史','标记跨段待续'])assert(nodes.some(n=>n.props.children===text),text)
   queue(nodes)[1].props.onClick()
   assert.deepEqual(positions,[6000])
   editing=true
   updates.length=0
   queue(panel())[1].props.onClick()
   assert.deepEqual(updates.slice(-1),['C'])
   assert.deepEqual(positions,[6000])
   editing=false
   nodes.find(n=>n.props.className==='btn btn-primary rv-confirm').props.onClick()
   await new Promise(resolve=>setImmediate(resolve))
   assert.equal(calls[0].status,'confirmed')
   assert.deepEqual(positions,[6000,6000])
   const originalGet=api.getJson
   try {
     api.getJson=async()=>({event:event1})
     for(const status of [422,409]){
       api.postJson=async()=>{throw new api.ApiError('保存被拒',status)}
       updates.length=0
       nodes.find(n=>n.props.className==='btn btn-primary rv-confirm').props.onClick()
       await new Promise(resolve=>setImmediate(resolve))
       assert(updates.some(v=>!v?.field && v?.message?.includes(status===409?'当前填写已保留':'保存被拒')))
       assert(!updates.includes('C'))
       assert.deepEqual(positions,[6000,6000])
     }
   }finally{api.getJson=originalGet}
   const savedDocument=global.document, savedWindow=global.window
   try {
     let focused,keydown
     global.document={querySelector:()=>null,getElementById:id=>({focus(){focused=id}})}
     global.window={...savedWindow,addEventListener:(name,fn)=>{if(name==='keydown')keydown=fn}}
     React.useEffect=effect=>{if(effect.name==='reviewShortcuts')effect()}
     ctx.state={...state,events:[{...event1,phase_conflict:true},event2]}
     assert.equal(panel().find(n=>n.props.className==='btn btn-primary rv-confirm').props.disabled,true)
     ctx.state={...state,events:[{...event1,overlaps:['C']},event2]}
     const overlapPanel=panel()
     keydown({key:' ',target:{tagName:'SUMMARY',getAttribute:()=>null},preventDefault:()=>assert.fail('summary space intercepted')})
     overlapPanel.find(n=>n.props.className==='btn btn-primary rv-confirm').props.onClick()
     assert.equal(focused,'review-distinct')
     assert(overlapPanel.some(n=>n.props.id===focused))
   }finally{global.document=savedDocument;global.window=savedWindow;ctx.state=state}
   console.log('PASS W20 disclosure keyboard and overlap focus')
   console.log('PASS W20 rejected save and version conflict keep position')
   console.log('PASS W11 row order, seek, unsaved edit guard and advance after confirmation')
 }finally{
   Object.assign(React,hooks)
   playback.useClipPlayback=original.clock
   api.postJson=original.post
 }
}
async function checkBatch() {
 const {BatchAction}=req('./src/components/Modal')
 const values=[],calls=[],refs=[]
 let cursor,ref,refreshed=0
 const originalDocument=global.document
 const list=Array.from({length:12},(_,i)=>({id:String(i),label:'学生'+String(i).padStart(2,'0'),detail:i===3?'第三组':''}))
 const params={title:'批量删除材料',items:list,hint:'仅本次录制',run:async item=>{
   calls.push(item.id)
   if(item.id==='10')throw new Error('已用于行为编码')
 },refresh(){refreshed++}}
 const walk=n=>Array.isArray(n)?n.flatMap(walk):n?.props?[n,...walk(n.props.children),...walk(n.props.footer)]:n?.children?walk(n.children):[]
 const draw=()=>{cursor=ref=0;return walk(BatchAction(params))}
 const button=label=>draw().find(n=>n.type==='button'&&[n.props.children].flat().filter(x=>typeof x!=='object').join('')===label)
 const click=label=>{const b=button(label);assert(b,label);assert(!b.props.disabled,label);return b.props.onClick()}
 const search=value=>draw().find(n=>n.props.type==='search').props.onChange({target:{value}})
 try {
   ctx={state:normalizeState({...base,files:[{name:'t.txt',kind:'text',media_id:'m1'}],
     deleted_files:[{name:'r.txt',kind:'chat',media_id:'m2',archive_revision:1}]}),
     route:{path:'sources',params:new URLSearchParams()},studentLabel:'S01'}
   const page=view(SourcesPage)
   for(const x of ['批量删除材料','删除材料「t.txt」','回收站','批量恢复材料','r.txt'])assert(page.includes(x),x)
   ctx.state=normalizeState({...base,files:[{name:'linked.txt',kind:'text',media_id:'m3',linked_to_event:true}]})
   const protectedPage=view(SourcesPage)
   assert.match(protectedPage,/已用于行为编码/)
   assert.doesNotMatch(protectedPage,/批量删除材料/)
   assert.match(protectedPage,/disabled="" aria-label="删除材料「linked.txt」"/)
   ctx.state=normalizeState({...base,files:[{name:'手工补录',kind:'manual',media_id:'m4',linked_to_event:true,manual_start_ms:1230}]})
   const manual=view(SourcesPage)
   assert.match(manual,/class="btn btn-sm btn-remove" aria-label="删除材料「手动记录 1」" aria-haspopup="dialog"><svg[^>]+>.*?<\/svg>删除<\/button>/)
   assert.match(manual,/class="btn btn-sm">查看/)
   assert.match(manual,/class="btn btn-sm"><svg[^>]+>.*?<\/svg>批量删除材料/)
   ctx.state.files[0].delete_reason='已有复核记录'
   const locked=view(SourcesPage)
   assert.match(locked,/已有复核记录，无法删除/)
   assert.doesNotMatch(locked,/批量删除材料/)
   console.log('PASS W16-09 manual record delete, button styles and review lock')
   ctx.state=normalizeState({...base,events:[suggestion,{...suggestion,id:'B',draft:{draft_version:1,base_revision:0,form:{}}}]})
   ctx.route={path:'review',params:new URLSearchParams('all=1')}
   const bench=view(ReviewPage)
   assert(bench.includes('删除复核草稿')&&bench.includes('批量标记草稿原因'))
   global.document={body:{nodeType:1}}
   React.useState=initial=>{
     const i=cursor++
     if(!(i in values))values[i]=initial
     return [values[i],value=>{values[i]=value}]
   }
   React.useRef=initial=>refs[ref++]??={current:initial}
   click(params.title)
   params.items=[...list,{id:'12',label:'学生12'}]
   search('学生1')
   click('全选搜索结果')
   search('第三组')
   click('全选搜索结果')
   click('取消选中搜索结果')
   assert(button('核对所选项（2）'))
   click('清空全部选择')
   assert(button('核对所选项（0）').props.disabled)
   click('全选搜索结果')
   search('学生1')
   click('全选搜索结果')
   click('核对所选项（3）')
   assert.equal(draw().filter(n=>n.type==='label').length,3)
   assert.deepEqual(calls,[])
   await click('确认批量删除材料（3）')
   assert.deepEqual(calls,['3','10','11'])
   assert(draw().some(n=>n.props.className==='inline-error'&&n.props.children.includes('已用于行为编码')))
   click('完成')
   assert.equal(refreshed,1)
   const shell=fs.readFileSync(req.resolve('./src/components/AppShell'),'utf8')
   const css=fs.readFileSync(path.resolve(__dirname,'../../frontend/src/style.css'),'utf8')
   assert.deepEqual([...shell.matchAll(/title: "(研究管理|研究分析|研究设置)"/g)].map(m=>m[1]),['研究管理','研究分析','研究设置'])
   assert.match(css,/\.rail-nav\s*\{[^}]*gap:[^}]*overflow-y: auto/)
   assert.doesNotMatch(css,/\.nav-group:last-child\s*\{[^}]*margin-top:\s*auto/)
   console.log('PASS W16 materials, review, search, frozen selection, confirmation, partial failure, refresh and navigation')
 } finally {
   React.useState=realState
   React.useRef=realRef
   global.document=originalDocument
 }
}
async function checkManualPreview(){
 const hooks=Object.fromEntries(['useState','useEffect','useMemo','useRef'].map(k=>[k,React[k]]))
 const api=req('./src/api/client'),post=api.postJsonRaw
 const values=[],calls=[]
 const walk=n=>Array.isArray(n)?n.flatMap(walk):n?.props?[n,...walk(n.props.children),...walk(n.props.footer)]:[]
 let index=0
 const files=[{name:'手工补录',kind:'manual',media_id:'M17',linked_to_event:true,manual_start_ms:3100,archive_revision:2}]
 ctx={state:normalizeState({...base,files}),route:{path:'sources',params:new URLSearchParams()},
   studentLabel:'S01',toast(){},refresh(){calls.push('refresh')}}
 try{
   React.useEffect=()=>{}
   React.useMemo=fn=>fn()
   React.useRef=current=>({current})
   React.useState=initial=>{
     const i=index++
     if(!(i in values))values[i]=initial
     return [values[i],next=>{values[i]=typeof next==='function'?next(values[i]):next}]
   }
   api.postJsonRaw=async (path,body)=>calls.push([path,body])
   function draw(){
     index=0
     const inner=SourcesPage()
     return walk(inner.type(inner.props))
   }
   const viewButton=draw().find(n=>n.type==='button'&&n.props.children?.[0]==='查看')
   viewButton.props.onClick()
   const modal=draw().find(n=>n.type.name==='FilePreviewModal')
   const trigger=walk(modal.type(modal.props)).find(n=>n.type.name==='RemoveTrigger')
   const remove=trigger.type(trigger.props)
   assert.equal(remove.props.className,'btn btn-sm btn-remove')
   assert.match(remove.props['aria-label'],/^删除材料/)
   remove.props.onClick()
   assert.equal(calls.length,0)
   draw().find(n=>n.type==='button'&&n.props.children==='确认删除').props.onClick()
   await new Promise(r=>setImmediate(r))
   assert.deepEqual(calls,[['/api/v1/sessions/B/media/M17/delete',{archive_revision:2}],'refresh'])
   console.log('PASS W16-09 preview, delete confirmation, selected version and list refresh')
 }finally{Object.assign(React,hooks);api.postJsonRaw=post}
}
async function checkUnsavedForms(){
 const {ModelsPage}=req('./src/pages/Models'),{CodebookPage}=req('./src/pages/Codebook')
 const api=req('./src/api/client'),get=api.getJson,old=ctx
 const hooks=Object.fromEntries(['useState','useEffect','useMemo','useRef','useCallback'].map(k=>[k,React[k]]))
 const walk=n=>Array.isArray(n)?n.flatMap(walk):n?.props?[n,...walk(n.props.children)]:[]
 const find=(root,name)=>walk(root).find(n=>n.type.name===name||n.type===name)
 const press=(root,label)=>walk(root).find(n=>n.type==='button'&&[n.props.children].flat().includes(label)).props.onClick()
 let guard,idx,values=[],effects=[]
 const draw=(component,props)=>{idx=0;effects=[];return component(props)}
 const inner=page=>{const el=page();return draw(el.type,el.props)}
 const tick=()=>new Promise(r=>setImmediate(r))
 const dirtyDialog=el=>{
   values=[]
   const before=draw(el.type,el.props)
   assert.equal(before.props.dirty,false)
   find(before,'input').props.onChange({target:{value:'test'}})
   const after=draw(el.type,el.props)
   assert.equal(after.props.dirty,true)
   let requested=false
   press(after.props.footer(()=>requested=true),'取消')
   assert(requested)
 }
 try{
   ctx={...old,state:normalizeState({...base,project_id:'P',files:[{name:'sample.mp4',kind:'video',external:true,media_id:'F'}]}),
     setGuard:g=>guard=g,toast(){}}
   React.useState=init=>{
     const k=idx++
     if(!(k in values))values[k]=typeof init==='function'?init():init
     return [values[k],n=>values[k]=typeof n==='function'?n(values[k]):n]
   }
   React.useEffect=fn=>effects.push(fn)
   React.useRef=current=>({current})
   React.useMemo=fn=>fn()
   React.useCallback=fn=>fn
   api.getJson=async path=>path.endsWith('/catalog')?{books:[],deleted_books:[],sessions:[]}:{models:[],prompts:[]}
   press(inner(SourcesPage),'重新选择原文件')
   dirtyDialog(find(inner(SourcesPage),'PathModal'))
   values=[]
   inner(CodebookPage)
   effects.forEach(fn=>fn())
   await tick()
   press(inner(CodebookPage),'新建模板')
   const create=find(inner(CodebookPage),'IndicatorEditor')
   dirtyDialog(create)
   const book=[{id:'A'},{id:'B',parent_id:'A'},{id:'C'}].map(row=>({...row,label:row.id,definition:'说明'}))
   const changes=[]
   const editor=(kind,item)=>{
     values=[]
     return ()=>draw(create.type,{...create.props,state:{...ctx.state,book},editor:{kind,item},save:async rows=>changes.push(rows.map(r=>r.id))})
   }
   const submit=modal=>walk(modal.props.footer(()=>{})).filter(n=>n.type==='button').at(-1).props
   let panel=editor('remove')
   const pick=i=>walk(panel()).filter(n=>n.type==='input')[i].props.onChange({target:{checked:true}})
   assert.equal(submit(panel()).disabled,true)
   pick(0)
   assert.match(find(panel(),'p').props.children.join(''),/删除后保留/)
   assert.equal(submit(panel()).disabled,true)
   pick(1)
   assert.equal(submit(panel()).disabled,false)
   await submit(panel()).onClick()
   assert.equal(changes.length,0)
   await submit(panel()).onClick()
   assert.deepEqual(changes,[['C']])
   panel=editor('remove')
   pick(0);pick(1);pick(2)
   assert.equal(submit(panel()).disabled,true)
   panel=editor('remove',book[2])
   await submit(panel()).onClick()
   assert.deepEqual(changes.at(-1),['A','B'])
   panel=editor('add')
   press(panel(),'再加一项')
   const field=(row,idx,value)=>walk(walk(panel()).filter(n=>n.type==='fieldset')[row])
     .filter(n=>['input','textarea'].includes(n.type))[idx].props.onChange({target:{value}})
   for(const i of [0,1]){
     field(i,0,'D');field(i,1,'项目'+i);field(i,2,'说明')
   }
   assert.equal(submit(panel()).disabled,true)
   field(1,0,'E')
   await submit(panel()).onClick()
   assert.deepEqual(changes.at(-1),['A','B','C','D','E'])
   console.log('PASS W28 add multiple indicators, duplicates, single and batch removal, confirmation, parent and last item')
   values=[]
   draw(ModelsPage)
   effects.forEach(fn=>fn())
   await tick()
   press(draw(ModelsPage),'添加模型')
   const model=find(draw(ModelsPage),'Modal')
   assert.equal(model.props.dirty,false)
   find(model,'form').props.onChange()
   assert.equal(find(draw(ModelsPage),'Modal').props.dirty,true)
   effects.forEach(fn=>fn())
   assert.match(guard.message,/模型配置尚未保存/)
   await tick()
   console.log('PASS W29 material path, template and model unsaved input guards')
 }finally{Object.assign(React,hooks);api.getJson=get;ctx=old}
}
function checkChoices(){
 const {Choice,nextItem}=req('./src/components/Choice')
 const {CodeSelect}=req('./src/components/CodeSelect')
 const options=[React.createElement('option',{key:'a',disabled:true,value:''},'请选择'),
   React.createElement('option',{key:'b',value:0},'第 ',1,' 段'),
   React.createElement('option',{key:'c'},'其他')]
 const single=Choice({value:0,children:options,onChange(){}})
 assert.deepEqual(single.props.items.map(o=>o.value),['','0','其他'])
 assert.equal(nextItem(single.props.items,1,-1),2)
 assert.equal(nextItem(single.props.items,2,1),1)
 assert.equal(nextItem([single.props.items[0]],0,1),-1)
 const html=render(single)
 assert.match(html,/第 1 段/)
 assert.match(html,/role="combobox" aria-expanded="false"/)
 assert.doesNotMatch(html,/<select|<option/)
 assert.match(view(Choice,{value:'',children:options,disabled:true}),/disabled=""/)
 const picked=[]
 const props={options:[{id:'A',label:'甲'},{id:'B',label:'乙'}],value:['B'],onChange:v=>picked.push(v)}
 CodeSelect(props).props.onPick('A')
 CodeSelect(props).props.onPick('B')
 CodeSelect({...props,multiple:false}).props.onPick('A')
 assert.deepEqual(picked,[['A','B'],[],['A']])
 const hooks=Object.fromEntries(['useState','useLayoutEffect','useRef','useId'].map(k=>[k,React[k]]))
 const doc=global.document, keys=[]
 try{
   global.document={body:{nodeType:1}}
   let cursor=-1
   React.useLayoutEffect=()=>{}
   React.useId=()=>'menu'
   React.useState=()=>[cursor,v=>{cursor=v}]
   React.useRef=current=>({current})
   function press(key){
     const tree=single.type({...single.props,onPick:value=>keys.push(value)})
     tree.props.children[0].props.onKeyDown({key,nativeEvent:{},preventDefault(){},stopPropagation(){}})
   }
   press('ArrowDown'); assert.equal(cursor,1)
   press('End'); assert.equal(cursor,2)
   press('Escape'); assert.equal(cursor,-1); assert.deepEqual(keys,[])
   press('其'); press('Enter'); assert.deepEqual(keys,['其他']); assert.equal(cursor,-1)
   press(' '); press('ArrowUp'); assert.equal(cursor,2)
   press('Home'); assert.equal(cursor,1); press('Tab'); assert.equal(cursor,-1)
 }finally{Object.assign(React,hooks);global.document=doc}
 const {CodebookPage}=req('./src/pages/Codebook')
 assert.match(view(CodebookPage),/试用模拟编码表/)
 console.log('PASS W24 custom menus, disabled options, wrap, code order, single and multiple, trial entry')
}
checkChoices()
function checkInlineActions(){
 for(const dir of ['pages','components'].map(d=>path.resolve(__dirname,'../../frontend/src',d)))
 for(const file of fs.readdirSync(dir).filter(f=>f.endsWith('.tsx'))){
   const source=ts.createSourceFile(file,fs.readFileSync(path.join(dir,file),'utf8'),ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX)
   function visit(node,inCell=false){
     if(ts.isJsxElement(node)){
       const tag=node.openingElement.tagName.getText(source)
       const cls=node.openingElement.attributes.properties.find(p=>p.name?.text==='className')?.initializer?.getText(source)||''
       assert.notEqual(tag,'select',file+' must use the shared picker')
       if(tag==='td'||/\b(row-actions|phase-entry|material-trash-row|prompt-version-row)\b/.test(cls))inCell=true
       if(tag==='button'&&inCell){
         const text=node.getText(source)
         const namedEntry=(file==='Units.tsx'&&text.includes('aria-label={"回看单元 "+x.id}')&&text.includes('onClick={()=>review(x.id)}'))||/projectLink\(p\.project_id\)|aria-expanded=\{shown\}|eventTime\(e\)|setDraftRange\(a,b\)/.test(text)
         assert.match(cls,namedEntry?/\blink-btn\b/:/\bbtn btn-sm\b/,file+' '+text.slice(0,100))
         assert.doesNotMatch(text,/>删除<\/button>/)
       }
     }
     ts.forEachChild(node,n=>visit(n,inCell))
   }
   visit(source)
 }
 const home=fs.readFileSync(req.resolve('./src/pages/Home'),'utf8')
 assert.doesNotMatch(home,/进入项目/)
 assert.match(home,/navigate\(projectLink\(p.project_id\)\)\}><IconFolder/)
 console.log('PASS W23 named links and compact inline controls')
}
async function checkErrors(){
 const original=global.fetch
 let tries=0
 try{
   const {postJsonRaw}=req('./src/api/client')
   for(const [status,message,expected] of [[405,'Method Not Allowed',/删除未执行.*重新启动/],[409,'已被复核',/^已被复核$/]]){
     global.fetch=async()=>{tries++;return new Response(JSON.stringify({detail:message}),{status})}
     await assert.rejects(postJsonRaw('/mock/delete',{}),e=>e.status===status&&expected.test(e.message))
   }
   assert.equal(tries,2)
   console.log('PASS W18 localized 405, original conflict and no automatic retry')
   const {putJsonRaw}=req('./src/api/client')
   const draftPath='/api/v1/sessions/S/evidence/E/draft'
   const requests=[]
   global.fetch=async(_,init)=>{
     requests.push(init)
     if(requests.length===1)throw new Error('connection lost')
     return new Response(JSON.stringify({draft_version:2}))
   }
   assert.equal((await putJsonRaw(draftPath,{note:'test'})).draft_version,2)
   assert.equal(requests.length,2)
   assert.equal(requests[0].headers['X-Request-Id'],requests[1].headers['X-Request-Id'])
   assert.equal(requests[0].body,requests[1].body)
   let attempted=0
   global.fetch=async()=>{attempted++;return new Response('{}',{status:409})}
   await assert.rejects(putJsonRaw(draftPath,{}),e=>e.status===409)
   assert.equal(attempted,1)
   const realTimeout=global.setTimeout
   try {
     global.setTimeout=(fn,ms)=>{assert.equal(ms,12000);return realTimeout(fn,1)}
     global.fetch=async(_,init)=>new Promise((resolve,reject)=>{
       attempted++;init.signal.addEventListener('abort',()=>reject(Error('timeout')))
     })
     await assert.rejects(putJsonRaw('/api/v1/sessions/S/events/E/draft',{}),/尚未收到草稿保存确认/)
     assert.equal(attempted,3)
   }finally{global.setTimeout=realTimeout}
   console.log('PASS W29 bounded timeout, idempotent draft retry and conflict protection')
 }finally{global.fetch=original}
}
function checkContinuity(){
 const {coverageParts,savePoint,reviewPoint,resumePath}=req('./src/utils')
 const state=normalizeState({...base,id:"AB",reviewer_id:"R",duration:14400,start:60,end:578})
 assert.equal(videoRanges(state).length,24)
 const parts=videoRanges({...state,start:564,end:900},true)
 const split=coverageParts(parts,[[560000,575000,"task"],[574000,578000,"task"],[500000,900000,"interview"]])
 assert.equal(split.used,14000)
 assert.equal(split.remaining,322000)
 assert.deepEqual(split.missing,[{start:578000,end:900000,phase:'task'}])
 const continued=coverageParts(videoRanges({...state,duration:1800}),[[0,578000,"task"]])
 assert.deepEqual(continued.missing.map(p=>[p.start,p.end]),[[578000,1178000],[1178000,1778000],[1778000,1800000]])
 const previous=global.localStorage, store=new Map()
 try{
   global.localStorage={setItem:(k,v)=>store.set(k,v),getItem:k=>store.get(k)}
   const point={start:60000,end:578000,whole:false,cursor:545024,method:"extract",event:null}
   savePoint(state,point)
   assert.equal(reviewPoint(state).cursor,545024)
   assert.equal(resumePath(state),"review?all=0&independent=1")
   for(const changed of [{id:"CD"},{reviewer_id:"R2"},{duration:9000},{files:[{kind:"video",state:"ready",sha256:"changed"}]}]){
     assert.equal(reviewPoint({...state,...changed}),null)
   }
   savePoint(state,point,true)
   assert.equal(reviewPoint({...state,start:564,end:900},true).cursor,545024)
 }finally{global.localStorage=previous}
 console.log("PASS W22 coverage union, exact gaps, session and source isolation, return point")
}
checkContinuity()
async function checkVideoBatches(){
 const hooks=Object.fromEntries(['useState','useEffect','useMemo','useRef'].map(k=>[k,React[k]]))
 const api=req('./src/api/client'),post=api.postJsonRaw,get=api.getJson
 const walk=n=>Array.isArray(n)?n.flatMap(walk):n?.props?[n,...walk(n.props.children)]:[]
 const state=normalizeState({...base,duration:8770})
 const {durationEnd}=req('./src/components/Timeline')
 assert.equal(durationEnd(578000,1200000,9000000),1778000)
 assert.equal(durationEnd(578000,900000,9000000),1478000)
 assert.equal(durationEnd(3599321,600000,3600123),3600123)
 assert.deepEqual(videoRanges({...state,start:901.619,end:1549.497},true).map(s=>s.end-s.start),[600000,47878])
 const segments=videoRanges(state).map(({start,end,phase},i)=>({start_ms:start,end_ms:end,phase,done:i===0,segment_key:String(i+1)}))
 assert.equal(segments.length,15)
 assert.deepEqual(videoRanges({...state,duration:9000}).map(p=>p.end-p.start),Array(15).fill(600000))
 for(const [session,to,valid] of [['B',372345,true],['A',372345,false],['B',0,false],['B',9000000,false]]){
   ctx={state,route:{path:'runs',params:new URLSearchParams({analysis:'1',rangeSession:session,fromMs:'120001',toMs:String(to)})}}
   const html=view(ClipsPage)
   assert.equal(html.includes('00:02:00.001'),valid)
   assert.equal(html.includes('00:06:12.345'),valid)
 }
 assert.deepEqual(segments.map(s=>s.end_ms-s.start_ms),[...Array(14).fill(600000),370000])
 ctx={state,route:{path:'runs',params:new URLSearchParams('full=B')},refresh:async()=>{},setGuard(){}}
 const values=[],refs=[],calls=[]
 let cursor=0,ref=0,init=false
 const tick=()=>new Promise(resolve=>setImmediate(resolve))
 try{
   React.useState=initial=>{
     const i=cursor++
     if(!(i in values))values[i]=initial
     return [values[i],update=>{values[i]=typeof update==='function'?update(values[i]):update}]
   }
   React.useEffect=fn=>{if(init)fn()}
   React.useMemo=fn=>fn()
   React.useRef=current=>refs[ref++]??={current}
   let change
   const keys=walk(ClipRange({start:3000,end:15000,total:30000,cursor:3000,onChange:(...a)=>change=a})).filter(n=>n.props.role==='slider')
   keys[1].props.onKeyDown({key:'ArrowRight',shiftKey:true,preventDefault(){},stopPropagation(){}})
   assert.deepEqual(change,[13000,25000,'move'])
   const editor=walk(ClipRange({start:3000,end:15000,total:30000,cursor:3000,offset:120000,onChange:(...a)=>change=a}))
   assert.equal(editor.find(n=>n.props.role==='slider').props['aria-valuenow'],123000)
   const track=editor.find(n=>n.props.className==='trim-track').props
   const ev={button:0,isPrimary:true,pointerId:1,clientX:30,target:{closest:()=>({dataset:{part:'start'}})},
     currentTarget:{setPointerCapture(){},getBoundingClientRect:()=>({left:0,width:300})}}
   track.onPointerDown(ev)
   track.onPointerMove({...ev,clientX:60,type:'pointermove'})
   assert.deepEqual(change,[6000,15000,'start'])
   track.onPointerCancel(ev)
   assert.deepEqual(change,[3000,15000,'start'])
   const zoomTrack=walk(ClipRange({start:3000,end:15000,total:30000,cursor:3000,offset:120000,
     recordingEnd:900000,onChange:(x,y)=>change=[x+120000,y+120000]})).find(n=>n.props.className==='trim-track').props
   zoomTrack.onPointerDown({...ev,target:{closest:()=>({dataset:{part:'move'}})}})
   zoomTrack.onPointerMove({...ev,clientX:340,type:'pointermove'})
   assert.deepEqual(change,[154000,166000])
   zoomTrack.onPointerCancel(ev)
   assert.deepEqual(change,[123000,135000])
   console.log('PASS W22 zoom edge drag and cancellation')
   let selected
   let selectedEvidence
   const localEvidence=[{id:'L',t:120500,dur:1500,kind:'chat',actor:'student',text:'练习'},
     {id:'R',t:200000,dur:2000,kind:'audio',text:'窗口外'}]
   function timeline(){
     ref=cursor=0
     return walk(Timeline({events:[],evidence:localEvidence,onSelectEvidence:id=>selectedEvidence=id,book:[],clipStartMs:120000,clipEndMs:1920000,
       cursorMs:120000,spanSec:36,onSeek(){},onChooseRange:(a,b)=>selected=[a,b]}))
   }
   const studentTrack=()=>timeline().find(n=>n.props.className==='tl-lane tl-lane-student')
   assert(!studentTrack())
   timeline().find(n=>n.props.children==='展开证据轨').props.onClick()
   assert(studentTrack())
   assert(!timeline().some(n=>n.props.className==='tl-lane tl-lane-audio'))
   walk(studentTrack()).find(n=>n.type==='button').props.onClick()
   assert.equal(selectedEvidence,'L')
   timeline().find(n=>n.props.children==='收起证据轨').props.onClick()
   assert(!studentTrack())
   assert(!timeline().some(n=>n.props.className==='xj-scrub'))
   timeline().find(n=>n.props.children==='调整分析范围').props.onClick()
   assert(timeline().some(n=>n.props.className==='xj-scrub'))
   console.log('PASS W30 on-demand in-window evidence and whole-range seek')
   timeline().find(n=>n.type===ClipRange).props.onChange(1,252345,'end')
   timeline().find(n=>n.props.children==='核对选段').props.onClick()
   assert.deepEqual(selected,[120001,372345])
   timeline().find(n=>n.props.children==='取消选段').props.onClick()
   assert(!timeline().some(n=>n.type===ClipRange))
   values.length=refs.length=cursor=ref=0
   const original=ctx,originalWindow=global.window,originalState=React.useState
   const playback=req('./src/hooks/useClipPlayback'), useClock=playback.useClipPlayback
   let preview,cleaned
   try{
     global.window={...originalWindow,addEventListener(){},removeEventListener(){}}
     ctx={...ctx,route:{path:'runs',params:new URLSearchParams('analysis=1&manual=1&rangeSession=B&fromMs=120001&toMs=372345')},
       navigate:(to,opts)=>{if(opts.replace)cleaned=to}}
     playback.useClipPlayback=opts=>{preview=opts;return {cursorMs:opts.initialCursorMs}}
     React.useState=initial=>{
       const i=cursor++
       if(!(i in values))values[i]=typeof initial==='function'?initial():initial
       return [values[i],v=>{values[i]=v}]
     }
     function selectionPage(){
       cursor=ref=0
       const page=ClipsPage()
       return walk(page.type(page.props))
     }
     const fields=()=>selectionPage().filter(n=>n.type==='input'&&n.props.inputMode==='text')
     const scale=()=>selectionPage().find(n=>n.type===ClipRange).props
     const toggleScale=label=>selectionPage().find(n=>n.type==='button'&&n.props.children===label).props.onClick()
     init=true;fields();init=false
     assert.equal(cleaned,'runs?analysis=1&manual=1')
     ctx.route.params=new URLSearchParams(cleaned.split('?')[1])
     assert(scale().total<8770000)
     toggleScale('显示全片')
     assert.equal(scale().total,8770000)
     const times=fields().map(n=>n.props.value)
     toggleScale('放大选区')
     assert.deepEqual(fields().map(n=>n.props.value),times)
     assert(scale().total<8770000)
     console.log('PASS W27 video layout, single preview, codebook button and zoom without changing times')
     const inputs=fields()
     assert.deepEqual(inputs.map(n=>n.props.value),['00:02:00.001','00:06:12.345'])
     inputs[1].props.onChange({target:{value:'01:12:15.789'}})
     fields()
     assert.deepEqual([preview.clipStartMs,preview.clipEndMs,preview.initialCursorMs],[120001,4335789,4335788])
     console.log('PASS W19 review handoff, consume once, exact input and playback bounds')
   }finally{ctx=original;playback.useClipPlayback=useClock;global.window=originalWindow;React.useState=originalState}
   values.length=refs.length=cursor=ref=0
   const inner=RunsPage()
   const panel=walk(inner.type(inner.props)).find(n=>n.type.name==='FullVideo')
   values.length=refs.length=0
   function draw(){cursor=ref=0;return walk(panel.type({...panel.props,onBusy(){}}))}
   const action=text=>draw().find(n=>n.type==='button'&&n.props.children===text).props.onClick()
   const list=()=>draw().find(n=>n.type.name==='BatchList').props
   api.getJson=async()=>({models:[{provider:'qwen',model_id:'qwen3.8-omni-flash',config_id:'fake',multimodal:true,last_test_ok:true}]})
   let failBatch=""
   api.postJsonRaw=async(path,body)=>{
     const op=path.split('/').pop()
     calls.push([op,body.segment_key||body.token])
     if(op==='schedule')return {segments:segments.filter(s=>body.ranges.some(([a])=>a===s.start_ms))}
     if(op==='confirm'&&body.token==="1"&&failBatch==="pause")action("暂停后续处理")
     if(op==='confirm'&&body.token===failBatch)throw Error('simulated failure')
     if(op==='preview')return {...segments[Number(body.segment_key)-1],targets:['mock'],token:body.segment_key,clip:'mock',include_audio:false}
     return {preserved:0}
   }
   init=true;draw();init=false;await tick()
   await action('检查发送内容')
   assert.equal(draw().filter(n=>n.type==='video').length,1)
   assert(!draw().some(n=>n.props.className==='mode-cards'))
   assert.equal(list().parts.length,15)
   assert.equal(list().parts[0].done,true)
   assert.equal(list().chosen.length,0)
   assert(draw().find(n=>n.props.children==="确认发送 0 批").props.disabled)
   list().choose(14);await tick()
   assert.equal(list().active,14)
   assert.deepEqual(calls,[['schedule',undefined],['preview','2'],['preview','15']])
   action('取消发送')
   assert.deepEqual(calls.at(-1),['cancel','15'])
   segments[0].start_ms++
   await action('检查发送内容')
   assert.equal(calls.at(-1)[0],'schedule')
   assert(!calls.some(([op])=>op==='confirm'))
   segments[0].start_ms--
   await action('检查发送内容')
   list().change(segments.map(s=>s.segment_key))
   await action('确认发送 14 批')
   assert.deepEqual(calls.filter(([op])=>op==='confirm').map(([,id])=>id),segments.slice(1).map(s=>s.segment_key))
   segments[0].done=false
   state.duration=9000
   segments[14].end_ms=9000000
   for(const fail of ["","3","pause"]){
     values.length=refs.length=calls.length=0
     failBatch=fail
     init=true;draw();init=false;await tick()
     await action('检查发送内容')
     list().change(["5","1","3"])
     list().choose(1);await tick()
     assert.equal(list().active,1)
     assert.deepEqual(list().chosen,["5","1","3"])
     assert(!calls.some(([op])=>op==='confirm'))
     const submit=draw().find(n=>n.props.children==="确认发送 3 批").props.onClick
     await Promise.all([submit(),submit()])
     if(!fail)assert(draw().some(n=>n.props.children==="已完成所选 3 批，还有 12 批待处理"))
     if(fail){
       failBatch=""
       await action("检查发送内容")
       assert.deepEqual(list().chosen,["3","5"])
       assert.deepEqual(list().parts.map(p=>p.index),[3,5])
       await action("确认发送 2 批")
     }
     assert.deepEqual(calls.filter(([op])=>op==='confirm').map(([,id])=>id),fail==="3"?["1","3","3","5"]:["1","3","5"])
   }
   values.length=refs.length=calls.length=0
   state.duration=600
   init=true;draw();init=false;await tick()
   await action('检查发送内容')
   assert.deepEqual(list().chosen,["1"])
   await action("确认发送 1 批")
   assert.deepEqual(calls.filter(([op])=>op==='confirm'),[["confirm","1"]])
   console.log("PASS W26 non-contiguous selection, preview independence, pause, duplicate click, failed batch retry and single batch")
   console.log('PASS W19 keyboard, 15 batches, preview switching, cancel, resume in order')
 }finally{Object.assign(React,hooks);api.postJsonRaw=post;api.getJson=get}
}
checkInlineActions()
checkQueue().then(checkReviewRange).then(checkBatch).then(checkManualPreview).then(checkUnsavedForms).then(checkErrors).then(checkVideoBatches).then(checkTrialActions).catch(e=>{console.error(e);process.exitCode=1})

// W37–41. Supply the read-only workspace normally loaded by the page effect.
function checkUnitPages(){
 const previous=ctx, original=React.useState
 const {UnitsPage,unitCsv,agreementCsv,compareBatches,trialTime,matchRate,sampleIssue,availableRanges,billAmount,expenseSummary,reviewQueue,nextUncoded,taskStage}=req('./src/pages/Units')
 const units=[1,2].map(id=>({id:String(id),start:1000*id,end:1000*(id+1),records:[
   {id:'o'+id,t:1000*id,actor:'student',kind:'audio',text:'口述样例',source:'test'}]}))
 const batch={id:'r',model:'=fixture',purpose:'校准',sample:['1','2'],answers:{'1':[]},reviews:{},
   at:'2026-12-23T00:00:00Z',stats:{total:2,paired:1,overall:.5,agreement:1,exact:1,metrics:[],
   detail:[{id:'1',match:true,missing:false,lost:[],extra:[]},{id:'2',match:false,missing:true,lost:[],extra:[]}]}}
 const data={set_id:'set',units,auto:[1000,2000],cuts:[1000,2000],book:base.book,policy:{},runs:[],human:{},locked:false}
 const workspace={data,models:[],versions:[{set_id:'set',created_at:batch.at}]}
 function page(mode,preview){
   let first=true,afterCuts=false
   React.useState=initial=>{
     if(first){first=false;return original(workspace)}
     if(afterCuts){afterCuts=false;assert.equal(initial,undefined);return original({preview})}
     if(preview&&initial===preview.cuts.map(t=>req('./src/components/Timeline').rangeClock(t)).join(', '))afterCuts=true
     return original(initial)
   }
   return view(UnitsPage,{mode})
 }
 try{
   ctx={...previous,state:normalizeState({...base,files:[],media:false}),route:{path:'units',params:new URLSearchParams()}}
   workspace.data=null
   for(const current of [null,data]){
     workspace.data=current
     const start=page('units')
     assert.match(start,/上传研究资料/);assert.match(start,/选择交互单元/)
     assert.doesNotMatch(start,/试编流程|锁定人工编码|生成交互资料/)
   }
   ctx.route.params=new URLSearchParams("source=upload")
   assert.match(page('units'),/当前服务版本不支持/);assert.doesNotMatch(page('units'),/type="file"/)
   workspace.uploads=[]
   ctx.state.demo=true
   assert.match(page('units'),/虚构示例不接收/)
   ctx.state.demo=false
   const enabledBook=ctx.state.book
   ctx.state.book=[]
   assert.match(page('units'),/前往编码体系/)
   ctx.state.book=enabledBook
   assert.match(page('units'),/选择文件/);assert.match(page('units'),/人工编码/)
   ctx.route.params=new URLSearchParams("set=trial")
   workspace.data={...data,self_supplied:true,auto:[],units:[{id:"1",records:[{id:"entry",text:"测试正文"}]}]}
   const textTrial=page("units")
   assert.match(textTrial,/自备资料 · 单元 1/);assert.match(textTrial,/测试正文/)
   assert.doesNotMatch(textTrial,/原片|录屏|NaN|undefined|待核消息/)
   assert.match(unitCsv(workspace.data),/"1","","","未提交"/)
   workspace.data=null
   ctx.route.params=new URLSearchParams("source=existing")
   console.log("PASS W62 source choice, upload, untimed trial and CSV")
   const empty=page('units')
   assert.match(empty,/前往交互单元划分/)
   assert.doesNotMatch(empty,/选择对话|生成交互资料|试编流程/)
   const prep=page('prepare')
   assert.match(prep,/交互单元划分/)
   assert.doesNotMatch(prep,/试编流程|人工编码|试编码|辅助编码|编码方式/)
   workspace.data={...data,segmentation_only:true,book:[],start:0,end:3000}
   const saved=page('prepare')
   assert.match(saved,/已划分 2 个交互单元/)
   assert.match(saved,/调整划分/)
   workspace.versions.unshift({set_id:'new',created_at:batch.at})
   assert.match(page('prepare'),/正在查看历史划分/)
   assert.doesNotMatch(page('prepare'),/查看学生分析/)
   workspace.versions.shift()
   assert.doesNotMatch(saved,/试编流程|选择对话|已提交|未提交|保存划分|开始试编码/)
   const begin=page('units')
   assert.match(begin,/开始试编码/)
   assert.match(begin,/参考线 89%，目标 90%/)
   assert.doesNotMatch(begin,/调整划分|准备材料|选择对话|辅助编码/)
   assert.match(page('agreement'),/开始辅助编码/)
   workspace.data=null
   console.log("PASS W61 separate preparation, saved timeline, trial and assistance entry")
   assert(prep.indexOf('选择对话')<prep.indexOf('任务时段'))
   assert.match(prep,/<details class="iu-tools"><summary>补录、校对与格式说明/)
   assert.match(prep,/任务时段/);assert.doesNotMatch(prep,/role="slider"/)
   ctx.state=normalizeState({...base,demo:true,duration:1800})
   const timed=page('prepare')
   assert.match(timed,/<details class="iu-wide iu-range"><summary>在时间轴上选段/)
   assert.match(timed,/调整起点/);assert.match(timed,/调整终点/);assert.match(timed,/00:30:00/)
   assert.match(timed,/从起点取时长/);assert.doesNotMatch(timed,/<select/)
   ctx.state=normalizeState({...base,files:[],media:false})
   assert.equal(trialTime('01:23:45.123'),5025123)
   assert.equal(trialTime('-0.125',true),-125)
   assert.equal(trialTime('90'),90000)
   for(const v of ['','1:61','00:60:00','-1','5.1:12','00:00:01.0009'])assert(Number.isNaN(trialTime(v)))
   assert.equal(matchRate(1999/2499),'79.992%')
   assert.equal(matchRate(.8),'80.0%')
   assert(sampleIssue(data,'校准',2,1));assert(!sampleIssue(data,'校准',1,2))
   for(const label of ['录音转文字','识别屏幕操作','生成交互资料','直接粘贴对话','将对话文件拖到这里','补录操作和口述','WorkBuddy']) assert(prep.includes(label))
   const excerpt={...data,start:3000,end:9000,offset:1000,cuts:[4000],auto:[4000],anchor:'10:00:00',
     sync:{first:1000,last:5000,last_clock:'10:00:04',reversed:0,uncertain:1},video:{media_id:'v'},
     inputs:[{clock:'10:00:03',role:'student',content:'问题',start_ms:3000,order:2}],
     units:[{id:'1',start:4000,end:9000,records:[{id:'input-3',clock:'10:00:04',t:5000,actor:'ai',
       kind:'chat',text:'回复',source:'WorkBuddy',order:3,uncertain:true}]}]}
   workspace.data=excerpt
   ctx.route.params=new URLSearchParams('set=set&edit=1')
   const reseg=page('prepare',excerpt)
   assert.match(reseg,/<details class="iu-wide"><summary>查看或编辑已载入的对话<\/summary>[^]*?10:00:03/)
   assert.match(reseg,/学生第一次发送消息的时间（录屏）/)
   assert.match(reseg,/回复归属待核对 1 条/)
   assert.doesNotMatch(reseg,/逆序的消息 0 条|无时标记录 0 条/)
   assert.match(reseg,/在这里切开/)
   assert.match(reseg,/disabled="">合并下一段/)
   const textOnly={...excerpt,video:undefined,sync:{...excerpt.sync,uncertain:0}}
   workspace.data=textOnly
   const noRecording=page('prepare',textOnly)
   assert.match(noRecording,/首次发送的相对时间/)
   assert.doesNotMatch(noRecording,/本次导入涉及逆序/)
   workspace.data=excerpt
   assert.match(reseg,/<details class="iu-inputs"><summary>修改时段与材料/)
   assert.match(prep,/<details class="iu-inputs" open=""/)
   assert.match(reseg,/原会话首次发送 10:00:00 → 00:00:01/)
   assert.match(reseg,/首次发送早于本段起点/)
   assert.match(reseg,/原序 3 · 10:00:04 · 回复归属待核对/)
   assert.match(reseg,/待核消息 1 条/)
   assert.match(reseg,/disabled="">保存划分/)
   assert.match(reseg,/已核对同一学生、同一任务及首末时间/)
   workspace.data=data
   ctx.route.params=new URLSearchParams("source=existing")
   console.log("PASS W46 excerpt clock, original order, pending reply and alignment guard")
   const unit=page('units')
   assert.match(unit,/aria-current="step">[^]*?<span>人工编码/)
   workspace.data={...data,book:[]}
   assert.match(page('units'),/使用当前编码表/)
   workspace.data=data
   const longUnits=Array.from({length:9},(_,i)=>({...units[0],id:String(i+1)}))
   workspace.data={...data,units:longUnits}
   for(const [target,first] of [[1,1],[5,3],[9,5]]){
     ctx.route.params=new URLSearchParams("unit="+target)
     const panel=page('units').split('<aside class="iu-list"')[1].split('</aside>')[0]
     assert.match(panel,/aria-label="跳转单元"/)
     assert.equal((panel.match(/class="iu-unit"/g)||[]).length,5)
     assert(panel.includes('aria-pressed="true"><strong>单元 '+target+'<'))
     assert(panel.includes('<strong>单元 '+first+'<'))
   }
   ctx.route.params=new URLSearchParams("source=existing")
   workspace.data={...data,units:longUnits,locked:true}
   assert.doesNotMatch(page('agreement'),/disabled=""[^>]*>连续选 3 个/)
   workspace.data.usage={'验证':['2']}
   assert.match(page('agreement'),/disabled=""[^>]*>连续选 3 个/)
   workspace.data=data
   assert.match(unit,/口述样例/);assert.match(unit,/没有可关联的原片/)
   assert.doesNotMatch(unit,/待核消息|<video/)
   assert.doesNotMatch(unit.split('<aside class="iu-list"')[1].split('</aside>')[0],/00:00:/)
   assert(unit.indexOf('口述样例')<unit.indexOf('事件 1 定码'))
   assert.doesNotMatch(unit,/class="link-btn" disabled="">00:00:01/)
   assert.doesNotMatch(unit,/锁定人工编码/);assert.doesNotMatch(unit,/fixture/)
   assert.match(page('agreement'),/独立完成/)
   const params=new URLSearchParams()
   for(const f of ['Review','Sources','Export'])assert(!fs.readFileSync(req.resolve('./src/pages/'+f),'utf8').includes('navigate("units")'))
   assert.equal(taskStage("units",null,params),"empty")
   assert.equal(taskStage("units",data,params),"units")
   data.human={'1':[]}
   assert.equal(nextUncoded(data),1)
   assert.match(page('units'),/aria-pressed="true"><strong>单元 2<\/strong>/)
   assert.equal(nextUncoded({...data,human:{'2':[]}},1),0)
   data.human={'1':[],'2':[]}
   const ready=page('units')
   assert.match(ready,/锁定人工编码/)
   assert.doesNotMatch(ready,/保存人工编码|保存并下一单元/)
   data.locked=true
   assert.equal(taskStage("units",data,params),"agreement")
   assert.equal(taskStage("units",data,new URLSearchParams("read=1")),"units")
   assert.equal(taskStage("units",data,new URLSearchParams("unit=1&run=r")),"units")
   assert.doesNotMatch(page('agreement'),/aria-label="结果来源"/)
   workspace.models=[{config_id:"mock",name:"模拟",model_id:"mock"}]
   const create=page('agreement')
   for(const field of ['起始单元','结束单元','样本用途'])assert(create.includes('aria-label="'+field+'"'))
   assert(!create.includes('<select'));assert.match(create,/请选择结束单元/);assert.doesNotMatch(create,/保存并对照|选择 JSON 文件|结果来源/)
   workspace.data={...data,units:[units[0]]}
   const selected=page('agreement')
   assert.match(selected,/不调用模型/);assert.match(selected,/选择 JSON 文件/)
   assert.match(selected,/aria-label="结果来源"/);assert.match(selected,/disabled="">保存并对照/)
   workspace.data={...workspace.data,usage:{'验证':['1']}}
   assert.match(page('agreement'),/已用于独立验证/)
   assert.doesNotMatch(page('agreement'),/选择 JSON 文件|保存并对照/)
   workspace.data=data
   assert.doesNotMatch(create,/账单金额|本批费用|登记费用|实际金额/)
   data.runs=[batch]
   const html=page('agreement')
   assert.match(html,/导出一致性 CSV/);assert.match(html,/批次与费用/)
   assert.match(html,/校准样本一致率 50.0%/)
   assert.doesNotMatch(html,/AI 编码准确率|目标 90%/)
   workspace.data={...data,runs:[{...batch,purpose:'验证'}]}
   assert.match(page('agreement'),/AI 编码准确率 50.0%/)
   workspace.data=data
   assert.doesNotMatch(html,/保存并对照/)
   assert(!html.includes('<th>操作</th>')&&!html.includes('回看与复核'))
   assert(!html.includes('aria-label="回看单元 2"'))
   assert.equal((html.match(/class="btn btn-primary"/g)||[]).length,1)
   assert.match(html,/更多操作/)
   assert.match(html,/人工编码<\/span><strong>无编码<\/strong>.*AI 编码<\/span><strong>未返回/)
   workspace.data={...data,human:{...data.human,'2':[{codes:['X'],note:""}]}}
   assert.match(page("agreement"),/人工编码<\/span><strong>观察项/)
   workspace.data=data
   assert.match(html,/参与比较的单元.*完全一致.*不一致.*AI 未返回.*<td>2<\/td><td>1<\/td><td>0<\/td><td>1<\/td>/)
   assert.match(html,/未返回的单元计入总数/)
   assert.match(html,/<details class="iu-tools iu-breakdown"><summary>逐条对比/)
   assert.match(html,/<details class="iu-tools"><summary>一致率、逐指标统计与计算说明<\/summary><div class="iu-stats"/)
   assert(html.indexOf('核对差异')<html.indexOf('编码完全一致率'))
   assert.match(html,/核对差异/);assert.match(html,/待核对|待复核/)
   assert.deepEqual(reviewQueue(batch),['2'])
   assert.deepEqual(reviewQueue({...batch,reviews:{2:{status:'草稿'}}}),['2'])
   for (const status of ['不纳入','通过复核'])assert.deepEqual(reviewQueue({...batch,reviews:{2:{status}}}),[])
   assert.deepEqual(reviewQueue({...batch,stats:undefined}),['1','2'])
   assert.equal(billAmount("0"),0);assert.equal(billAmount("0.0001"),.0001)
   for(const v of [""," ","3元","-1","1e4","NaN","0x10","1000001","Infinity"])assert.equal(billAmount(v),null)
   assert.deepEqual(expenseSummary([batch]),{recorded:null,missing:1})
   assert.deepEqual(expenseSummary([{cost:0}]),{recorded:0,missing:0})
   assert.deepEqual(expenseSummary([{cost:.1},{cost:.2},batch]),{recorded:.3,missing:1})
   assert.match(page('units'),/核对差异/)
   ctx.route.params=new URLSearchParams('all=1')
   assert.match(page('agreement'),/<td>一致<\/td>/)
   assert.match(page('agreement'),/aria-label="回看单元 1"/)
   assert.doesNotMatch(html,/<td>一致<\/td>/)
   ctx.route.params=params
   console.log('PASS W51 stage, resume, single primary action, review queue, import and billing separation')
   console.log("PASS W50 task clock, range controls, sample choices and threshold precision")
   assert.match(html,/返回覆盖率 50.0%/)
   data.usage={'校准':['1','2'],'验证':['2']}
   const conflict=page('agreement')
   ctx.route.params=new URLSearchParams('new=1')
   assert.match(page('agreement'),/可选范围 1/)
   ctx.route.params=params
   assert.match(sampleIssue(data,'校准',1,2),/单元 2 已用于独立验证/)
   assert.equal(availableRanges(data,'验证'),'无')
   assert.equal(availableRanges({...data,units:[1,2,3,4,5].map(id=>({id:String(id)}))},'校准'),'1、3–5')
   assert.match(conflict,/校准与验证时段重叠/)
   assert.equal(compareBatches(data,batch,"").group.length,0)
   assert.match(agreementCsv(data),/校准与验证时段重叠/)
   delete data.usage
   const noReply={...batch,id:'missing',answers:{},stats:{...batch.stats,paired:0,exact:0,overall:0,agreement:null}}
   assert.equal(compareBatches({...data,runs:[noReply]},noReply,"0").group.length,0)
   const recorded={...batch,cost:2.71,prompt:'private prompt',reviews:{1:{status:'草稿',events:[],empty:false}},
     stats:{...batch.stats,total:4,paired:3,overall:.25,agreement:1/3,metrics:[{code:'X',tp:1,fn:1,fp:1,tn:0,precision:.5,recall:.5,f1:.5,kappa:-.5}]}}
   const report=agreementCsv({...data,runs:[recorded,noReply]})
   assert(report.startsWith("\ufeff")&&report.includes("'=fixture")&&!report.includes('private prompt')&&!report.includes('口述样例'))
   const lines=report.slice(1).split("\r\n").map(s=>s.slice(1,-1).split('","'))
   assert(lines.length===4&&lines.every(row=>row.length===30))
   assert.deepEqual(lines[1].slice(11,19),['4','3','1','0.75','1','0.25',String(1/3),'2.71'])
   assert.equal(lines[2].at(-2),'-0.5')
   assert.equal(lines[3][17],'')
   assert.equal((report.match(/2\.71/g)||[]).length,1)
   const detail=unitCsv(data,recorded)
   assert.equal((detail.match(/2\.71/g)||[]).length,1)
   assert.match(detail,/未定码/)
   console.log("PASS W47–48 usage conflicts, missing answers, agreement export and nonduplicated costs")

   assert.match(html,/编码完全一致/);assert.match(html,/50.0%/);assert.match(html,/100.0%/)
   ctx.route.params=new URLSearchParams("run=r&unit=2")
   assert.match(page('units'),/分歧原因/)
   const flagged={...excerpt.units[0].records[0],reversed:true,t:2500}
   workspace.data={...data,units:[units[0],{...units[1],records:[flagged]}]}
   const warningPage=page('units')
   assert.equal((warningPage.match(/待核消息/g)||[]).length,1)
   assert.match(warningPage,/单元 2 · 待复核.*待核消息 1 条/)
   assert.match(warningPage,/时钟逆序，待核对 · 回复归属待核对/)
   assert.match(warningPage,/请对照原序核实/)
   workspace.data=data
   console.log('PASS W52 unit-only warning counts, dual flags, status and no media')
   const reviewBatch={...batch,sample:['4','5','6'],reviews:{6:{status:'草稿',events:[],empty:false}}}
   workspace.data={...data,units: Array.from({length:6},(_,i)=>({...units[0],id:String(i+1)})),runs:[reviewBatch]}
   ctx.route.params=new URLSearchParams('run=r&unit=6')
   const statusPage=page('units')
   assert.match(statusPage,/<details class="iu-muted"><summary>还有 1 个单元待核对<\/summary>本批 3 个单元.*待复核 2 · 草稿 1/)
   assert.doesNotMatch(statusPage,/不纳入 0|通过复核 0/)
   assert.match(statusPage,/单元 2 · 未抽取/);assert.match(statusPage,/单元 6 · 草稿/)
   ctx.route.params=new URLSearchParams('run=r&unit=1')
   assert.match(page('units'),/单元 1 · 未抽取/)
   assert.doesNotMatch(statusPage,/已提交人工编码/)
   assert.match(unitCsv(workspace.data,reviewBatch),/未定码/)
   workspace.data=data
   ctx.route.params=new URLSearchParams("run=r&unit=2")
   console.log('PASS W50 review progress uses only selected units and distinguishes drafts')
   assert.match(page('units'),/单元来源与判断历史/)
   ctx.route.params=new URLSearchParams("source=existing")
   data.runs.push({...batch,id:"other"})
   assert.match(page('agreement'),/部分批次未填费用/)
   data.runs.pop()
   const csv=unitCsv(data,batch)
   assert(!csv.includes("口述样例")&&csv.includes("单元编号")&&csv.includes("分歧原因"))
   const runs=[.6,.8,.9,.9,.7].map((score,i)=>({...batch,id:String(i),cost:[1,2,3,3,2][i],stats:{...batch.stats,overall:score}}))
   const fixture={...data,runs:[...runs,{...runs[0],sample:["1"]},{...runs[0],purpose:"验证"}]}
   const malformed={...runs[0],answers:{1:[{codes:[]}]}}
   assert.equal(compareBatches({...fixture,runs:[malformed,...runs,noReply]},batch,"80").group.length,5)
   assert.equal(compareBatches(fixture,malformed,"80").group.length,0)
   const near={...runs[0],stats:{...batch.stats,total:2499,paired:2499,exact:1999,overall:1999/2499}}
   assert.equal(compareBatches({...fixture,runs:[near]},near,"80").cheapest.length,0)
   const ranked=compareBatches(fixture,batch,"80")
   assert.equal(ranked.group.length,5)
   assert.deepEqual(ranked.best,[runs[2],runs[3]])
   assert.deepEqual(ranked.middle,[runs[1]])
   assert.deepEqual(ranked.cheapest,[runs[1]])
   assert.equal(compareBatches(fixture,batch,"").cheapest.length,0)
   runs[3].cost=null
   assert.equal(compareBatches(fixture,batch,"80").complete,false)
   assert.equal(compareBatches({...fixture,assisted:true},batch,"80").group.length,0)
   console.log("PASS W45 same sample, price, thresholds, ties, missing costs, CSV minimization")
   assert(csv.includes("'=fixture"));assert(csv.includes('无编码'));assert(csv.includes('未返回'))
   data.assisted=true;data.locked=false;data.human={};delete batch.stats
   ctx.route.params=new URLSearchParams("source=existing")
   assert.match(page('units'),/当前版本用于辅助编码/)
   assert.doesNotMatch(page('units'),/开始试编码|预览发送内容/)
   const assisted=page('agreement')
   assert.doesNotMatch(assisted,/导出一致性 CSV/)
   assert.equal(agreementCsv(data),'')
   assert.doesNotMatch(assisted,/<span>人工编码<|<span>AI 对照</)
   assert.match(assisted,/<span>辅助复核</)
   assert.doesNotMatch(assisted.split('class="iu-compare"')[1].split('class="iu-head"')[0],/人工编码/)
   console.log('PASS W57 material entry, unit window, sample shortcuts and pending comparison')
   console.log('PASS W56 stage hints, book recovery, sample gates, missing results, collapsed statistics and assisted path')
   assert.match(assisted,/不计一致性/);assert.doesNotMatch(assisted,/trial-counts|已配对一致率|编码完全一致|Kappa/)
   assert.match(unitCsv(data,batch),/非独立/)
   ctx.route.params=new URLSearchParams("run=r&unit=2")
   assert.match(page('units'),/保存草稿/)
   const css=fs.readFileSync(req.resolve('./src/style.css'),'utf8')
   assert.match(css,/\.iu :focus-visible/)
   assert.match(css,/@media\(max-width:830px\)[^]*?\.iu-grid/)
   assert.match(css,/\.iu-panel [^{]*\{[^}]*var\(--bg2\)/)
   console.log("PASS W37–41 timeline, unavailable media, lock state, mixed labels, CSV, assisted separation and responsive styles")
 }finally{React.useState=original;ctx=previous}
}
checkUnitPages()

// W51: exercise the component handlers without opening the user's file chooser or saving files.
async function checkTrialActions(){
 const {UnitsPage,unitCsv,agreementCsv}=req('./src/pages/Units')
 const {File,resolveObjectURL}=require('node:buffer')
 const previous=ctx,doc=global.document
 const hooks={useState:React.useState,useRef:React.useRef,useEffect:React.useEffect}
 const units=['1','2'].map(id=>({id,start:Number(id)*1000,end:Number(id)*1000+1000,records:[]}))
 const data={set_id:'set',units,auto:[1000,2000],cuts:[1000,2000],book:base.book,policy:{},runs:[],locked:true,
   human:{'1':[{codes:['X']}],'2':[{codes:['X']}]}}
 const ws={data,models:[],versions:[{set_id:'set'}]}
 const notices=[],routes=[],calls=[],downloads=[]
 const walk=n=>Array.isArray(n)?n.flatMap(walk):n?.props?[n,...walk(n.props.children)]:[]
 let values=[],cursor=0
 const draw=(node,more={})=>{cursor=0;return walk(node.type({...node.props,...more}))}
 function pageChild(name,path='units?set=set'){
   const [mode,params]=path.split('?')
   ctx.route={path:mode,params:new URLSearchParams(params)}
   values=[ws]
   const child=draw({type:UnitsPage,props:{mode}}).find(n=>n.type.name===name)
   assert(child,name);values=[]
   return child
 }
 const save=async(body,done)=>{
   calls.push(body)
   if(body.action==='review')data.runs[0].reviews[body.unit]=body
   if(body.action==='cost')data.runs[0].cost=body.cost
   done('set')
 }
 try{
   ctx={state:normalizeState(base),route:{},navigate:path=>routes.push(path),toast:s=>notices.push(s)}
   React.useEffect=()=>{}
   React.useRef=current=>({current})
   React.useState=initial=>{
     const i=cursor++
     if(!(i in values))values[i]=typeof initial==='function'?initial():initial
     return [values[i],v=>{values[i]=typeof v==='function'?v(values[i]):v}]
   }
   const list=Array.from({length:7},(_,i)=>({...units[0],id:String(i+1),records:i===0?[{id:'m',kind:'chat',uncertain:true}]:[]}))
   const checkJump=pageChild('Bench','units?unit=7')
   const jumpTimeline=draw(checkJump).find(n=>n.type.name==='Timeline')
   values=[]
   const jump=draw(jumpTimeline,{data:{...data,units:list},index:6,statuses:new Map([['7','草稿']])}).find(n=>n.props['aria-label']==='跳转单元')
   assert.match(jump.props.children[0].props.children,/单元 1 · 未抽取 · 待核消息 1 条/)
   assert.match(jump.props.children[6].props.children,/单元 7 · 草稿/)
   console.log('PASS W57 jump list carries offscreen evidence warnings and draft status')
   const prep=pageChild('Prepare','prepare?new=1')
   const prepare=()=>draw(prep)
   const drop=(...files)=>prepare().find(n=>n.props.onDrop).props.onDrop({preventDefault(){},dataTransfer:{files}})
   const message=()=>prepare().find(n=>n.props.placeholder?.includes('WorkBuddy')).props
   const firstFile=new File(['00:01 学生 示例'],'one.txt')
   const secondFile=new File(['00:02 学生 新示例'],'two.txt')
   await drop(firstFile,secondFile)
   assert.equal(message().value,'')
   assert.match(notices.pop(),/一份对话文件/)
   await drop(firstFile)
   assert.equal(message().value,'00:01 学生 示例')
   message().onChange({target:{value:'00:03 学生 手动输入'}})
   await drop(secondFile)
   const replacement=()=>prepare().find(n=>n.props.title==='替换当前输入')
   assert(replacement())
   replacement().props.onClose()
   assert.equal(message().value,'00:03 学生 手动输入')
   await drop(secondFile)
   walk(replacement().props.footer).find(n=>n.props.children==='替换输入').props.onClick()
   assert.equal(message().value,'00:02 学生 新示例')
   prepare().find(n=>n.props.placeholder==='时:分:秒 或秒数').props.onChange({target:{value:''}})
   assert(prepare().find(n=>n.props.children==='生成交互资料').props.disabled)
   console.log('PASS W57 drop, reject multiple files, paste, replacement cancellation and empty end')
   const form=pageChild('Experiment')
   const fields=()=>draw(form,{save})
   const choose=async file=>{
     const target={files:file?[file]:[],value:'old'}
     await fields().find(n=>n.props.type==='file').props.onChange({target})
     if(file)assert.equal(target.value,'')
   }
   const submit=()=>fields().find(n=>n.type==='button'&&n.props.children==='保存并对照').props
   const quick=label=>fields().find(n=>n.props.children===label).props
   assert(quick('连续选 3 个').disabled)
   quick('只选这一个').onClick()
   assert.equal(fields().find(n=>n.props['aria-label']==='结束单元').props.value,'1')
   units.push({...units[1],id:'3'})
   quick('连续选 3 个').onClick()
   assert.equal(fields().find(n=>n.props['aria-label']==='结束单元').props.value,'3')
   assert.equal(calls.length,0)
   fields().find(n=>n.props['aria-label']==='结束单元').props.onChange('2')
   units.pop()
   fields().find(n=>n.props.placeholder==='填写实际使用的模型').props.onChange({target:{value:'fixture'}})
   const input=text=>new File([text],'results.json',{type:'application/json'})
   await choose(input('{"1":[]}'));await choose(null)
   assert.equal(submit().disabled,false)
   for(const bad of [input('  '),{text:async()=>{throw Error('read failed')}}]){
     await choose(bad)
     assert(fields().some(n=>n.props.role==='alert'))
     assert.equal(submit().disabled,true);await submit().onClick();assert.equal(calls.length,0)
     await choose(input('{"1":[]}'))
   }
   const raw='{"1":[], "2":[]}\n'
   await choose(input(raw))
   assert(!fields().some(n=>n.props.role==='alert'))
   await submit().onClick()
   assert.deepEqual([calls[0].action,calls[0].answers_json,calls[0].cost],['import',raw,null])
   console.log('PASS W51 JSON file, cancellation, failed replacement, retry and raw body')
   const batch={id:'run',model:'fixture',sample:['1','2'],answers:JSON.parse(raw),purpose:'校准',cost:.15,reviews:{},
     stats:{total:2,paired:2,exact:0,agreement:0,overall:0,metrics:[],
       detail:units.map(({id})=>({id,missing:false,match:false,lost:['X'],extra:[]}))}}
   data.runs.push(batch)
   data.usage={'校准':batch.sample,'验证':[]}
   const bench=pageChild('Bench','units?run=run&unit=1&all=1')
   const editor=()=>draw(bench,{save})
   const timeline=editor().find(n=>n.type.name==='Timeline')
   const video={currentTime:0}
   ctx.state.files=[{media_id:'v',sha256:'match'}]
   const evidence=[500,1456].map(t=>({id:String(t),kind:'audio',actor:'student',text:'test',t}))
   const showVideo=sha256=>draw(timeline,{data:{...data,video:{media_id:'v',sha256},units:[{...units[0],records:evidence}]}})
   React.useRef=()=>({current:video})
   assert(!showVideo('wrong').some(n=>n.type==='video'))
   const pane=showVideo('match')
   assert(pane.some(n=>n.type==='video'&&n.props.src.endsWith('/media/v')))
   const stamps=pane.filter(n=>n.props.className==='link-btn')
   stamps[0].props.onClick();assert.equal(video.currentTime,1)
   stamps[1].props.onClick();assert.equal(video.currentTime,1.456)
   React.useRef=current=>({current})
   console.log('PASS W52 matching video only, cross-boundary evidence and millisecond seek')
   const decide=label=>editor().find(n=>n.type==='button'&&n.props.children===label).props
   assert(!editor().some(n=>n.props['aria-label']==='复核状态'))
   assert.equal(decide('通过复核').disabled,true)
   await decide('保存草稿').onClick()
   assert.equal(calls[1].status,'草稿');assert.equal(routes.length,0)
   await decide('不纳入').onClick()
   assert.equal(calls[2].unit,'1');assert.equal(calls[2].status,'不纳入')
   assert.equal(routes.length,0)
   assert.equal(decide('通过复核').disabled,true)
   editor().find(n=>n.props.type==='checkbox').props.onChange({target:{checked:true}})
   assert.equal(decide('通过复核').disabled,false)
   await decide('通过复核').onClick()
   assert.deepEqual([calls[3].unit,calls[3].empty,calls[3].status,routes[0]],['2',true,'通过复核','agreement?set=set&run=run&all=1'])
   assert.equal(batch.stats.exact,0)
   console.log('PASS W51 two consecutive reviews, explicit blank, final navigation and retained filter')
   const results=pageChild('Results',routes[0])
   const resultNodes=draw(results)
   const actions=resultNodes.find(n=>n.type.name==='MoreActions')
   assert(actions.props.primary)
   const spare={...data,units:[...units,{id:'3',start:3000,end:4000,records:[]}],human:{...data.human,'3':[]}}
   assert(draw(results,{data:spare}).some(n=>n.props.children==='选择验证样本'))
   values=[]
   global.document={createElement(tag){
     assert.equal(tag,'a')
     return {click(){downloads.push({name:this.download,file:resolveObjectURL(this.href)})}}
   }}
   for(const [label,name,text] of [['导出一致性 CSV','一致性_set.csv',agreementCsv(data)],['导出单元 CSV','交互单元_set_run.csv',unitCsv(data,batch)]]){
     const buttons=draw(actions).filter(n=>n.type==='button'&&n.props.children===label)
     assert.equal(buttons.length,1)
     buttons[0].props.onClick()
     const download=downloads.at(-1)
     assert.equal(download.name,name)
     assert.match(download.file.type,/^text\/csv/)
     assert.deepEqual(Buffer.from(await download.file.arrayBuffer()),Buffer.from(text))
   }
   assert.equal(downloads.length,2)
   assert.deepEqual(notices,[])
   console.log('PASS W51 unique export controls, CSV names, MIME types and bytes')
   const expenses=resultNodes.find(n=>n.type.name==='Expenses')
   values=[]
   batch.cost=null
   const costs=()=>draw(expenses,{save})
   const register=()=>costs().find(n=>n.props.children==='登记费用')
   const modal=()=>costs().find(n=>n.props.title==='登记服务商账单')
   const confirm=()=>walk(modal().props.footer).find(n=>n.props.className==='btn btn-primary').props
   const fill=value=>costs().find(n=>n.props.inputMode==='decimal').props.onChange({target:{value}})
   register().props.onClick();assert(confirm().disabled)
   fill('3元');assert(confirm().disabled)
   fill('0.0001');assert(!confirm().disabled)
   modal().props.onClose();assert(!modal());assert.equal(calls.length,4)
   register().props.onClick();assert(confirm().disabled)
   fill('0');assert(!confirm().disabled);await confirm().onClick()
   assert.deepEqual(calls[4],{action:'cost',run:'run',cost:0})
   assert(!modal()&&!register());assert.equal(batch.stats.exact,0)
   console.log('PASS W51 billing cancellation, invalid input, small amount and single zero bill')

   // A three-turn session reopened with only the middle judgment already saved.
   const trial={...spare,locked:false,runs:[],usage:{},human:{'2':[]}}
   ws.data=trial
   const humanPage=pageChild('Bench')
   const writes=[]
   const human=()=>draw(humanPage,{save:async(body,after)=>{
     writes.push(body.action)
     if(body.action==='human')trial.human[body.unit]=body.events
     if(body.action==='lock')trial.locked=true
     after('set')
   }})
   const button=label=>human().find(n=>n.type==='button'&&n.props.children===label)?.props
   const current=()=>human().find(n=>n.type.name==='Timeline').props.index
   const markEmpty=()=>human().find(n=>n.props.type==='checkbox').props.onChange({target:{checked:true}})
   assert.equal(current(),0);assert(!button('锁定人工编码'))
   assert(button('保存并下一单元').disabled)
   markEmpty()
   human().find(n=>n.type.name==='Timeline').props.pick(2)
   human().find(n=>n.props.title==='当前单元尚未保存').props.onClose()
   assert.equal(current(),0);assert(!button('保存并下一单元').disabled)
   console.log('PASS W57 shortcut range only and guarded jump cancellation')
   await button('保存并下一单元').onClick()
   assert.equal(current(),2);assert(!button('锁定人工编码'))
   markEmpty()
   await button('保存人工编码').onClick()
   assert(!button('保存人工编码'));assert(button('锁定人工编码'))
   const lockDialog=()=>human().find(n=>n.props.title==='锁定人工编码').props
   lockDialog().onClose()
   assert.deepEqual(writes,['human','human'])
   button('锁定人工编码').onClick()
   await walk(lockDialog().footer).find(n=>n.props.children==='确认锁定').props.onClick()
   assert.deepEqual(writes,['human','human','lock'])
   assert.equal(routes.at(-1),'agreement?set=set')
   assert(pageChild('Experiment',routes.at(-1)))
   assert(pageChild('Bench','units?set=set&read=1'))
   assert(!button('保存人工编码')&&!button('锁定人工编码'))
   console.log('PASS W51 three turns, resume, skip submitted, final save, cancel, lock and read-only')
 }finally{
   Object.assign(React,hooks);ctx=previous;global.document=doc
 }
}

// Media clock only. No browser decoding or recording access.
function checkUnitPlayback(){
 const {bindUnitPlayback,bindRecording,editedCuts}=req('./src/pages/Units')
 const previous=global.window
 let serial=0
 const timers=new Map()
 const video=Object.assign(new EventTarget(),{
   currentTime:0,readyState:0,paused:true,seeking:false,playbackRate:1,
   fire(name){this.dispatchEvent(new Event(name))},
   pause(){this.paused=true;this.fire('pause')},
   play(){this.paused=false;this.fire('play')}
 })
 try{
   global.window={...previous,clearTimeout:id=>timers.delete(id),setTimeout:(fn,delay)=>{
     timers.set(++serial,{fn,delay});return serial
   }}
   const clear=bindUnitPlayback(video,1250,5250)
   video.readyState=1;video.fire('loadedmetadata')
   assert.equal(video.currentTime,1.25)
   video.play()
   assert.equal(timers.get(serial).delay,4000)
   video.currentTime=2.25;video.playbackRate=2;video.fire('ratechange')
   assert.equal(timers.get(serial).delay,1500);assert.equal(timers.size,1)
   video.seeking=true;video.currentTime=.5;video.fire('seeking')
   assert.equal(video.currentTime,1.25);assert.equal(timers.size,0)
   video.seeking=false;video.fire('seeked')
   video.currentTime=5.3;timers.get(serial).fn()
   assert(video.paused);assert.equal(video.currentTime,5.25);assert.equal(timers.size,0)
   video.paused=false;video.fire('timeupdate');video.fire('seeked')
   assert(!video.paused)
   video.fire('play');assert.equal(video.currentTime,1.25)
   video.currentTime=8;video.fire('seeking');assert(video.paused)
   assert.equal(video.currentTime,5.25)
   video.play();clear();assert(video.paused);assert.equal(timers.size,0)
   const finish=bindUnitPlayback(video,5250,9000)
   video.play();video.currentTime=6;video.fire('timeupdate')
   assert(!video.paused);assert.equal(timers.size,1)
   video.pause();assert.equal(timers.size,0)
   finish();video.currentTime=10;video.fire('timeupdate')
   assert.equal(video.currentTime,10)
   const original=[1250,5250]
   const split=editedCuts(original,0,5250,2000)
   assert.deepEqual(split,[1250,2000,5250])
   assert.deepEqual(editedCuts(split,0,2000),original)
   assert.equal(editedCuts(original,0,5250,5250),undefined)
   assert.equal(editedCuts(original,1,8000),undefined)
   const sound=Object.assign(new EventTarget(),{paused:true,currentTime:0,play(){this.paused=false;return Promise.resolve()},pause(){this.paused=true}})
   Object.assign(video,{currentTime:1.25,volume:.65,muted:false,playbackRate:1})
   const unbind=bindRecording(video,sound,{start:0,end:2400},2000,()=>assert.fail('playback'))
   video.play();video.fire('playing');assert(video.muted&&sound.paused)
   assert.equal(timers.size,1);assert.equal(timers.get(serial).delay,750)
   video.currentTime=2.5;timers.get(serial).fn();assert(!sound.paused);assert.equal(sound.currentTime,.5)
   video.playbackRate=2;video.fire('ratechange');assert.equal(sound.playbackRate,2)
   assert(Math.abs(timers.get(serial).delay-950)<.01)
   video.fire('waiting');assert(sound.paused);assert.equal(timers.size,0);video.fire('playing');assert(!sound.paused)
   video.fire('seeking');assert(sound.paused);video.currentTime=3;video.fire('seeked');assert.equal(sound.currentTime,1)
   video.currentTime=4.4;timers.get(serial).fn();assert(sound.paused);assert.equal(timers.size,0)
   video.currentTime=3;video.fire('timeupdate');video.pause();assert(sound.paused)
   video.play();video.fire('playing');assert.equal(timers.size,1)
   unbind();assert(!video.muted);assert.equal(timers.size,0);video.play();video.fire('playing');assert(sound.paused)
   console.log('PASS W55 split, merge, offset, speed, buffering, seek, trim, pause, cleanup')
   console.log('PASS W52 media clock, speed, bounds, replay, switch and cleanup')
 }finally{global.window=previous}
}
checkUnitPlayback()

{
 const {verification,matchRate}=req('./src/pages/Units')
 const sheet={locked:true,human:{1:[],2:[],3:[],4:[],5:[]}}
 const batch={purpose:'验证',sample:Object.keys(sheet.human),answers:{1:[],2:[],3:[],4:[]},stats:{total:5,exact:4,paired:4}}
 assert.equal(verification(sheet,batch),'低于 89%，未达到 90% 目标')
 const sample=Array.from({length:100},(_,i)=>String(i+1))
 const human=Object.fromEntries(sample.map(id=>[id,[]]))
 for(const exact of [88,89,90,91,100]){
   const run={purpose:'验证',sample,answers:human,stats:{total:100,exact,paired:100,overall:exact/100,metrics:[]}}
   const result={locked:true,human,runs:[run]}
   const verdict=verification(result,run)
   assert.equal(verdict,exact>=90?'达到 90% 目标':exact===89?'达到 89%，未达到 90% 目标':'低于 89%，未达到 90% 目标')
   assert(req('./src/pages/Units').agreementCsv(result).includes(verdict))
 }
 assert.equal(verification(sheet,{...batch,stats:{total:5,exact:3,paired:3}}),'低于 89%，未达到 90% 目标')
 assert.match(verification(sheet,{...batch,purpose:'校准'}),/校准仅供/)
 assert.match(verification({...sheet,assisted:true},batch),/不计一致性/)
 for(const extra of [{locked:false},{human:{}},{usage:{校准:['4']}}])assert.equal(verification({...sheet,...extra},batch),'暂不判定')
 assert.equal(verification(sheet,{...batch,stats:{total:5,exact:0,paired:0}}),'暂不判定')
 assert.equal(matchRate(.88999999),'<89%')
 assert.equal(matchRate(.89999999),'<90%')
 assert.equal(matchRate(.9),'90.0%')
 console.log('PASS W61 89/90 thresholds and CSV, W58, missing, calibration, isolation and precision')
}

{
 const {mainRef,StudentEvidence}=req('./src/pages/Student')
 const {studentPath}=req('./src/utils')
 assert.equal(studentPath('T&1',{set_id:'set_A',unit:'2'}),'student?task=T%261&ref=set_A.2')
 const a={take:1,unit:'1',status:'通过复核',run:'x',set_id:'a'}
 const b={take:2,unit:'1',status:'待定码',set_id:'b'}
 assert.equal(mainRef({refs:[b,a]}),a)
 assert.equal(mainRef({refs:[{...a,status:'一致'},{...b,status:'草稿'}]}).status,'草稿')
 assert.equal(mainRef({refs:[b,{...a,status:'待复核'}]}).status,'待复核')
 const html=view(StudentEvidence,{round:{refs:[a,b],records:[
  {take:1,t:0,actor:'student',kind:'chat',text:'虚构问题'},
  {take:2,t:5000,actor:'student',kind:'screen',text:'虚构修改',available:false}]}})
 assert.match(html,/虚构问题/);assert.match(html,/虚构修改/);assert.match(html,/原件待核对/)
 const shell=fs.readFileSync(req.resolve('./src/components/AppShell'),'utf8')
 assert.match(shell,/path: "student", label: "学生分析"/)
 assert.doesNotMatch(shell,/path: "(review|runs)", label:/)
 console.log('PASS W59 one queue item per interaction, multiple sources, missing media, shared navigation')
}
