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
assert.match(materials,/视频分析/)
assert.match(materials,/自定义时间段/)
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
assert.match(textExport,/附表导出未定位消息/)
ctx.route.params=new URLSearchParams()
ctx.state=normalizeState({...base,events:[suggestion]})
console.log('PASS W14 A2/A4: conflict labels, count exclusion and transcript JSON')
assert.match(review,/<details class="bench-options"><summary>复核工具/)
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
assert.match(view(SourcesPage),/拖入录屏（MP4）/)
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
   for(const part of ['当前选段 00:00–10:00','草稿 2','1 条跨界','1 条未定位','通过复核','aria-pressed="true">逐条'])assert(first.includes(part),part)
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
   if(item.id==='10')throw new Error('已关联行为')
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
   for(const x of ['批量删除材料','删除材料「t.txt」','已删除材料','批量恢复材料','r.txt'])assert(page.includes(x),x)
   ctx.state=normalizeState({...base,files:[{name:'linked.txt',kind:'text',media_id:'m3',linked_to_event:true}]})
   const protectedPage=view(SourcesPage)
   assert.match(protectedPage,/已关联行为/)
   assert.doesNotMatch(protectedPage,/批量删除材料/)
   assert.match(protectedPage,/disabled="" aria-label="删除材料「linked.txt」"/)
   ctx.state=normalizeState({...base,files:[{name:'手工补录',kind:'manual',media_id:'m4',linked_to_event:true,manual_start_ms:1230}]})
   const manual=view(SourcesPage)
   assert.match(manual,/class="btn btn-sm btn-remove" aria-label="删除材料「手工补录 · 00:01.230 · m4」" aria-haspopup="dialog"><svg[^>]+>.*?<\/svg>删除<\/button>/)
   assert.match(manual,/class="btn btn-sm">查看/)
   assert.match(manual,/class="btn btn-sm"><svg[^>]+>.*?<\/svg>批量删除材料/)
   ctx.state.files[0].delete_reason='已有复核记录'
   const locked=view(SourcesPage)
   assert.match(locked,/已有复核记录，暂不可删除/)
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
   assert(draw().some(n=>n.props.className==='inline-error'&&n.props.children.includes('已关联行为')))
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
   press(inner(SourcesPage),'重新关联')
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
         const namedEntry=/projectLink\(p\.project_id\)|aria-expanded=\{shown\}|eventTime\(e\)|setDraftRange\(a,b\)/.test(text)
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
checkQueue().then(checkReviewRange).then(checkBatch).then(checkManualPreview).then(checkUnsavedForms).then(checkErrors).then(checkVideoBatches).catch(e=>{console.error(e);process.exitCode=1})
