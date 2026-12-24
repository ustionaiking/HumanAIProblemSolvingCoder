import {useEffect, useRef, useState, type ReactNode} from "react";
import {useApp} from "../store";
import {getJson, postJsonRaw} from "../api/client";
import {ClipRange, DurationChoice, rangeClock as time} from "../components/Timeline";
import {IconChevronRight, IconUpload, IconClock, IconFile, IconCheckCircle} from "../components/Icons";
import {parseClockMs as trialTime,studentPath} from "../utils";
import {Choice} from "../components/Choice";
import {CodeSelect} from "../components/CodeSelect";
import {Modal} from "../components/Modal";
import type {CodeItem} from "../types";

type Mode="prepare"|"units"|"agreement";
type RecordLine={clock?:string;order?:number;reversed?:boolean;uncertain?:boolean;t:number;end:number;id:string;kind:string;actor:string;text:string;original?:string;source:string;cross:boolean};
type Slice={media_id:string;start:number;end:number};
type Unit={video?:Slice;audio?:Slice;id:string;start:number;end:number;records:RecordLine[]};
type Coding={codes:string[];note:string};
type Answers=Record<string,Coding[]>;
type Metric={code:string;tp:number;fp:number;fn:number;tn:number;precision:number;recall:number;f1:number;kappa:number};
type Batch={id:string;model:string;provider:string;prompt:string;at:string;purpose:string;cost:number|null;sample:string[];answers:Answers;
  reviews:Record<string,{status:string;cause?:string;events:Coding[];empty?:boolean}>;stats:{total:number;paired:number;exact:number;agreement:number;overall:number;
  detail:{id:string;missing:boolean;match:boolean;lost:string[];extra:string[]}[];metrics:Metric[]}};
export type Sheet={
  self_supplied?:boolean;
  segmentation_only?:boolean;
  usage?:Record<string,string[]>;
  student_id:string;task_id:string;session_id:string;project_id:string;anchor?:string;
  sync?:{first:number;last:number;last_clock:string;reversed:number;uncertain:number};
  unit_keys?:Record<string,{unit_id:string;logical_id:string}>;
  lineage?:{unit_id:string;previous_id:string;relation:string}[];
  history?:{ordinal:number;revision:number;source:string;status:string;cause:string;events:Coding[];recorded_at:string;batch_id:string;judgment_id:string}[];
  chat_id?:string;include_audio?:boolean;audio?:{media_id:string;sha256:string;offset_ms:number};
  observations?:string;observations_outside?:number;inputs:unknown[];include_chat:boolean;offset:number;assisted:boolean;set_id:string;revision:number;start:number;end:number;auto:number[];cuts:number[];units:Unit[];
  outside:number;repeated:number;missing:number;reason:string;video?:{media_id:string;sha256:string};book:CodeItem[];book_version:string|null;
  human:Answers;locked:boolean;runs:Batch[];policy:{label_mode?:string}};
export type Workspace={uploads?:{set_id:string;created_at:string;count:number}[];data:Sheet|null;versions:{set_id:string;created_at:string;count?:number}[];models:{config_id:string;name:string;model_id:string}[]};
type Input=Record<string,unknown>;
type Save=(body:Input,after?:(key:string)=>void)=>Promise<void>;
type Preview={preview:Sheet;fingerprint:string};
type Ticket={token:string;model:string;text:string;endpoint:string};
export {trialTime};
const clock=(ms:number)=>(ms<0?"-":"")+time(Math.abs(ms));
const pct=(x:number)=>x==null?"—":(100*x).toFixed(1)+"%";
export const matchRate=(x:number)=>{
  if(x==null)return "—";
  for(const line of [89,90])if(x<line/100&&Number((100*x).toFixed(4))>=line)return "<"+line+"%";
  const rounded=(x*100).toFixed(1);
  return (Math.abs(Number(rounded)-100*x)<1e-10?rounded:String(Number((100*x).toFixed(4))))+"%";
};
const purposeName=(p:string)=>p==="校准"?"试编码校准":p==="验证"?"独立验证":p;
const roles:Record<string,string>={student:"学生",ai:"AI",researcher:"实验员",unknown:"待核对"};
const kinds:Record<string,string>={chat:"对话",audio:"语音",screen:"操作"};
const labels=(events?:Coding[])=>events?Array.from(new Set(events.flatMap(e=>e.codes))).join("、")||"无编码":"未返回";
const blank=()=>({codes:[],note:""});

function useLeave(dirty:boolean) {
  const {setGuard}=useApp();
  useEffect(()=>{
    if(!dirty)return;
    setGuard({message:"当前输入尚未保存，离开会丢失修改。"});
    return ()=>setGuard(null);
  },[dirty,setGuard]);
}

function csvText(table:unknown[][]){
    const cell=(value:unknown)=>{
      const s=String(value??"");
      return '"'+(typeof value==="string"&&/^\s*[=+@-]/.test(s)?"'":"")+s.replaceAll('"','""')+'"';
    };
    return "\ufeff"+table.map(row=>row.map(cell).join(",")).join("\r\n");
}

function opposite(data:Sheet,purpose:string){
  return data.usage?.[purpose==="校准"?"验证":"校准"]??[];
}

function batchWarning(data:Sheet,batch:Batch){
  const used=new Set(opposite(data,batch.purpose));
  if(batch.sample.some(id=>used.has(id)))return data.self_supplied?"校准与验证材料重复":"校准与验证时段重叠";
  if(!batch.stats.paired)return "没有已配对单元";
  if(Object.values(batch.answers).some(events=>events.some(e=>!e.codes.length)))return "旧结果含空白事件";
  return "";
}

export function verification(data:Sheet,batch:Batch){
  if(data.assisted||batch.purpose==="辅助")return "辅助编码不计一致性";
  if(batch.purpose==="校准")return "校准仅供调整，不作达标判断";
  const s=batch.stats;
  if(!data.locked||batch.purpose!=="验证"||!s||batchWarning(data,batch)||
    !s.total||s.total!==batch.sample.length||new Set(batch.sample).size!==s.total||
    s.paired>s.total||s.exact>s.paired||s.exact<0||
    batch.sample.some(id=>!Object.hasOwn(data.human,id)))return "暂不判定";
  if(s.exact*100>=s.total*90)return "达到 90% 目标";
  return s.exact*100>=s.total*89?"达到 89%，未达到 90% 目标":"低于 89%，未达到 90% 目标";
}

export function agreementCsv(data:Sheet){
  if(data.assisted||!data.locked||!data.runs.length)return "";
  const rows:unknown[][]=[["记录类型","版本","编码表","批次","模型","来源","时间","样本用途","首单元","末单元","核对提示",
    "抽取","已配对","未返回","覆盖率","完全匹配数","全样本完全匹配率","已配对一致率","费用（元）",
    "指标","名称","共同识别 TP","漏判 FN","多判 FP","共同未选 TN","精确率","召回率","F1","Kappa","AI 编码准确率判定（人工参照，参考线 89%，目标 ≥ 90%）"]];
  for(const run of data.runs){
    const s=run.stats;
    const meta=[data.set_id,data.book_version,run.id,run.model,run.provider,run.at,run.purpose,
      run.sample[0],run.sample.at(-1),batchWarning(data,run)];
    rows.push(["批次",...meta,s.total,s.paired,s.total-s.paired,s.paired/s.total,s.exact,s.overall,s.agreement,run.cost,...Array(10).fill(""),verification(data,run)]);
    for(const m of s.metrics)rows.push(["指标",...meta,...Array(8).fill(""),m.code,data.book.find(c=>c.id===m.code)?.label,
      m.tp,m.fn,m.fp,m.tn,m.precision,m.recall,m.f1,m.kappa,""]);
  }
  return csvText(rows);
}

function explicitlyEmpty(review?:Batch["reviews"][string]){
  return review?.empty??(review?.status==="通过复核"&&!review.events.some(e=>e.codes.length));
}

export function unitCsv(data:Sheet,batch?:Batch){
    const table=[["版本","编码表","单元","起点毫秒","终点毫秒","人工","模型","批次","样本用途","AI","对照结果","漏判","多判","复核状态","复核编码","分歧原因","项目编号","学生编号","任务编号","录制编号","单元编号","逻辑单元编号","版本修订","起点变化","费用（元）"],
      ...data.units.map(u=>{
        const r=batch?.stats?.detail.find(d=>d.id===u.id), review=batch?.reviews[u.id];
        return [data.set_id,data.book_version,u.id,u.start,u.end,data.assisted?"非独立":data.human[u.id]?labels(data.human[u.id]):"未提交",
          batch?.model,batch?.id,batch?.purpose,batch?.sample.includes(u.id)?labels(batch.answers[u.id]):"",data.assisted?(batch?.sample.includes(u.id)?"辅助":"未抽取"):!r?"未抽取":r.missing?"未返回":r.match?"一致":"差异",
          r?.lost.join("、"),r?.extra.join("、"),review?.status,review?(explicitlyEmpty(review)||review.events.some(e=>e.codes.length)?labels(review.events):"未定码"):"",
          review?.cause,data.project_id,data.student_id,data.task_id,data.session_id,data.unit_keys?.[u.id]?.unit_id,
          data.unit_keys?.[u.id]?.logical_id,data.revision,data.self_supplied?"自备资料":data.auto.includes(u.start)?"沿用":"新增",batch?.sample[0]===u.id?batch.cost:null];
      })];
    if(data.self_supplied)table[0][23]="资料来源";
    return csvText(table);
}

function MoreActions({data,batch,primary=false,children}:{data:Sheet;batch?:Batch;primary?:boolean;children:ReactNode}){
  const [confirm,ask]=useState(false);
  function save(kind:"units"|"stats"|"json") {
    const csv=kind!=="json";
    const text=kind==="stats"?agreementCsv(data):csv?unitCsv(data,batch):JSON.stringify(data,null,2);
    const link=document.createElement("a");
    link.href=URL.createObjectURL(new Blob([text],{type:csv?"text/csv;charset=utf-8":"application/json"}));
    link.download=(kind==="stats"?"一致性_":"交互单元_")+data.set_id.slice(-6)+(kind==="units"&&batch?"_"+batch.id.slice(-6):"")+(csv?".csv":".json");
    link.click();setTimeout(()=>URL.revokeObjectURL(link.href),1000);
  }
  const stats=!!batch&&data.locked&&!data.assisted;
  return <>
    {primary&&<div className="row-actions">
      {stats&&<button className="btn btn-sm" onClick={()=>save("units")}>导出单元 CSV</button>}
      <button className="btn btn-sm btn-primary" onClick={()=>save(stats?"stats":"units")}>{stats?"导出一致性 CSV":"导出单元 CSV"}</button>
    </div>}
    <details className="iu-tools iu-more"><summary>更多操作</summary>
      <div className="row-actions">
        {!primary&&<button className="btn btn-sm" onClick={()=>save("units")}>导出单元 CSV</button>}
        {!primary&&stats&&<button className="btn btn-sm" onClick={()=>save("stats")}>导出一致性 CSV</button>}
        <button className="btn btn-sm" onClick={()=>ask(true)}>完整版本 JSON</button>
      </div>
      <p className="iu-muted">单元 CSV 记录逐条判断。{stats&&"一致性 CSV 包含本版本所有批次和逐指标统计。"}完整版本含原文。</p>
      {children}
    </details>
    {confirm&&<Modal title="导出含原文的完整版本" onClose={()=>ask(false)} footer={<>
      <button className="btn" onClick={()=>ask(false)}>取消</button>
      <button className="btn btn-primary" onClick={()=>{ask(false);save("json")}}>确认导出原文</button></>}>
      <p>包含学生对话、过程记录、提示词与历次判断。请核对授权和保存位置。只需统计时请使用 CSV。</p></Modal>}</>;
}

// Keep native controls. The media clock can stall during buffering or jump after a seek.
export function bindUnitPlayback(video:HTMLMediaElement,startMs:number,endMs:number){
  const start=startMs/1000,end=endMs/1000;
  let timer:number|undefined;
  let atEnd=false;
  function cancel(){window.clearTimeout(timer)}
  function reset(){atEnd=false;video.currentTime=start}
  function update(){
    cancel();
    if(video.currentTime<start){reset();return}
    if(video.currentTime>=end){
      // A stale seeked/timeupdate can arrive after play() but before the play event.
      if(!atEnd&&!video.paused)video.pause();
      atEnd=true;
      if(video.currentTime>end)video.currentTime=end;
      return;
    }
    atEnd=false;
    if(!video.paused&&!video.seeking&&video.playbackRate>0){
      timer=window.setTimeout(update,Math.max(16,(end-video.currentTime)*1000/video.playbackRate));
    }
  }
  function play(){
    if(video.currentTime>=end)reset();
    update();
  }
  const handlers={loadedmetadata:reset,play,playing:update,ratechange:update,seeking:update,
    seeked:update,timeupdate:update,pause:cancel};
  video.pause();
  for(const [name,fn] of Object.entries(handlers))video.addEventListener(name,fn);
  if(video.readyState>=1)reset();
  return ()=>{
    cancel();
    for(const [name,fn] of Object.entries(handlers))video.removeEventListener(name,fn);
    video.pause();
  };
}

// The video is the master clock. Only one track should be audible.
export function bindRecording(video:HTMLVideoElement,audio:HTMLAudioElement,clip:Slice,offset:number,failed:()=>void){
  let waiting=false,active=true,timer:number|undefined;
  const muted=video.muted;
  video.muted=true;
  const start=clip.start/1000,end=clip.end/1000;
  function stop(){window.clearTimeout(timer);audio.pause()}
  function fallback(){if(active){stop();failed()}}
  function sync(){
    window.clearTimeout(timer);
    const target=video.currentTime-offset/1000;
    if(!active||video.paused||video.seeking||waiting||video.playbackRate<=0||target>=end){
      audio.pause();return;
    }
    // Native timeupdate can skip a short overlap, especially at higher speeds.
    const boundary=target<start?start:end;
    timer=window.setTimeout(sync,Math.max(10,(boundary-target)*1000/video.playbackRate));
    if(target<start){audio.pause();return}
    audio.playbackRate=video.playbackRate;
    audio.volume=video.volume;
    if(audio.paused||Math.abs(audio.currentTime-target)>.15)audio.currentTime=target;
    if(audio.paused)audio.play().catch(err=>{if(err.name!=="AbortError")fallback()});
  }
  const handlers={playing:()=>{waiting=false;sync()},waiting:()=>{waiting=true;stop()},
    seeking:stop,seeked:sync,timeupdate:sync,pause:stop,ended:stop,
    ratechange:sync,volumechange:()=>{if(!video.muted)video.muted=true;sync()}};
  for(const [name,fn] of Object.entries(handlers))video.addEventListener(name,fn);
  audio.addEventListener("error",fallback);
  if(audio.error)fallback();else sync();
  return ()=>{
    active=false;
    for(const [name,fn] of Object.entries(handlers))video.removeEventListener(name,fn);
    audio.removeEventListener("error",fallback);
    stop();video.muted=muted;
  };
}

type EditCuts={disabled:boolean;apply:(cuts:number[],selected:number)=>void};
export function editedCuts(cuts:number[],index:number,end:number,at?:number){
  const next=cuts.slice();
  if(at===undefined){
    if(index+1>=cuts.length)return;
    next.splice(index+1,1);
  }else{
    if(!(at>cuts[index]&&at<end))return;
    next.splice(index+1,0,at);
  }
  return next;
}

function Timeline({data,index,pick,children,statuses,edit,continuous}:{continuous?:boolean;data:Sheet;edit?:EditCuts;statuses?:Map<string,string>;index:number;pick:(n:number)=>void;children?:ReactNode}){
  const {state,toast}=useApp();
  const video=useRef<HTMLVideoElement>(null),audio=useRef<HTMLAudioElement>(null);
  const [original,setOriginal]=useState(false),[point,setPoint]=useState("");
  const unit=data.units[index]||data.units[0];
  const present=(m?:{media_id:string;sha256:string})=>!!m&&!state!.demo&&state!.files.some(f=>
    f.state!=="archived"&&f.state!=="missing"&&f.media_id===m.media_id&&(!f.sha256||f.sha256===m.sha256));
  const canPlay=present(data.video);
  const canHear=!!unit?.audio&&present(data.audio)&&unit.audio.media_id===data.audio!.media_id;
  const playable=canPlay||canHear;
  const external=canHear&&(!canPlay||!original);
  const delta=data.audio?.offset_ms??0;
  function seek(t:number){
    if(video.current)video.current.currentTime=Math.max(t,unit.start)/1000;
    else if(audio.current&&unit.audio)audio.current.currentTime=Math.min(unit.audio.end,Math.max(t-delta,unit.audio.start))/1000;
  }
  useEffect(()=>{
    setPoint("");
    if(unit&&video.current)return bindUnitPlayback(video.current,unit.start,unit.end);
    if(unit?.audio&&audio.current)return bindUnitPlayback(audio.current,unit.audio.start,unit.audio.end);
  },[unit?.start,unit?.end,data.set_id,canPlay,canHear,data.video?.media_id,data.audio?.media_id,delta]);
  useEffect(()=>{
    if(external&&video.current&&audio.current&&unit.audio){
      return bindRecording(video.current,audio.current,unit.audio,delta,()=>{
        setOriginal(true);toast("录音播放失败，已切回录屏原声","err");
      });
    }
  },[external,canPlay,unit?.audio,delta]);
  function adjust(split:boolean){
    if(!edit||edit.disabled)return;
    const cursor=video.current?video.current.currentTime*1000:audio.current?audio.current.currentTime*1000+delta:NaN;
    const at=point.trim()?trialTime(point):Math.round(cursor);
    const cuts=editedCuts(data.cuts,index,unit.end,split?at:undefined);
    if(!cuts){toast("请在本段起止时间之间选择切分点","err");return}
    edit.apply(cuts,split?index+1:index);
  }
  if(!unit)return <p>未发现学生发送时刻。请检查角色与范围，或手工填写起点。</p>;
  const boundaries=!children&&!statuses;
  const warnings=data.units.map(u=>u.records.filter(r=>r.reversed||r.uncertain).length);
  const missing=["audio","screen"].filter(k=>!unit.records.some(r=>r.kind===k)).map(k=>kinds[k]).join("和");
  const firstVisible=Math.max(0,Math.min(index-2,data.units.length-5));
  const evidence=data.self_supplied?(
    <div className="iu-evidence" key={unit.id}>
      <h3>自备资料 · 单元 {unit.id}</h3>
      {unit.records.map(x=><article key={x.id}><p>{x.text}</p></article>)}
    </div>
  ):(
    <div className="iu-evidence" key={unit.id}>
      <h3>{playable||continuous?"过程记录":"单元 "+unit.id+" · 过程记录"}</h3>
      {!playable&&<p className="iu-muted">{state!.demo?"虚构示例 · 仅展示文字证据":"当前没有可关联的原片"} · {time(unit.start)} – {time(unit.end)}</p>}
      {missing&&<p className="iu-muted">本轮暂无{missing}记录{!playable&&!unit.records.some(r=>r.kind==="audio")?"，无法判断是否发言":""}。</p>}
      {warnings[index]>0&&<p className="iu-note">消息按时间排列。请对照原序{playable?"和录屏":""}核实先后顺序及回复归属。</p>}
      {!unit.records.length&&<p>暂无对应证据。</p>}
      {unit.records.map(x=><article key={x.id}>
        <div>{playable?<button className="link-btn" onClick={()=>seek(x.t)}>{time(x.t)}</button>:<span className="iu-muted">{time(x.t)}</span>}　<b>{kinds[x.kind]} · {roles[x.actor]}</b></div>
        <p>{x.text}</p><small>{x.source}{x.clock&&(" · 原序 "+x.order+" · "+x.clock)}
          {x.reversed?" · 时钟逆序，待核对":""}{x.uncertain?" · 回复归属待核对":""}{x.cross?" · 跨越边界":""}</small>
        {x.original&&x.original!==x.text&&<details><summary>校订前原文</summary>{x.original}</details>}
      </article>)}
    </div>
  );
  return <div className={"iu-grid"+(!playable&&!children&&!edit?" iu-text-preview":"")}>
    <aside className="iu-list" aria-label="交互单元列表">
      {continuous?<><h3>完整时段</h3><p>{time(unit.start)} – {time(unit.end)}</p><p>{unit.records.length} 条记录</p></>:<>
      {data.units.length>5?<Choice aria-label="跳转单元" className="input" value={unit.id}
        onChange={id=>pick(data.units.findIndex(u=>u.id===id))}>
        {data.units.map((u,i)=>{
          const status=boundaries?time(u.start):statuses?statuses.get(u.id)??"未抽取":data.human[u.id]?"已提交":"未提交";
          const warning=warnings[i]?" · 待核消息 "+warnings[i]+" 条":"";
          return <option key={u.id} value={u.id}>{"单元 "+u.id+" · "+status+warning}</option>;
        })}
      </Choice>:<h3>{data.self_supplied?"自备资料":"交互单元"}</h3>}
      {data.units.slice(firstVisible,firstVisible+5).map((u,i)=>
      <button className="iu-unit" key={u.id} aria-pressed={unit.id===u.id} onClick={()=>pick(firstVisible+i)}>
        <strong>单元 {u.id}{boundaries?"":statuses?" · "+(statuses.get(u.id)??"未抽取"):data.human[u.id]?" · 已提交":""}</strong>{(boundaries||canPlay||canHear)&&<span>{time(u.start)} – {time(u.end)}</span>}
        {warnings[firstVisible+i]>0&&<span>待核消息 {warnings[firstVisible+i]} 条</span>}</button>)}</>}</aside>
    {!playable&&evidence}
    {(playable||children||edit)&&<div className="iu-media">
      {canPlay&&<video controls playsInline ref={video} src={"/api/v1/sessions/"+state!.id+"/media/"+data.video!.media_id}/>}
      {external&&<audio ref={audio} controls={!canPlay} hidden={canPlay} style={{width:"100%"}} preload="auto"
        src={"/api/v1/sessions/"+state!.id+"/media/"+data.audio!.media_id}/>}
      {canPlay&&canHear&&<Choice aria-label="播放声音" className="input" value={original?"video":"audio"}
        onChange={key=>setOriginal(key==="video")}><option value="audio">独立录音</option><option value="video">录屏原声</option></Choice>}
      {data.audio&&<p className="iu-muted">{!unit.audio?"本段没有对应录音":!canHear?"原录音不可用":
        "录音 "+time(unit.audio.start)+" – "+time(unit.audio.end)+(unit.audio.end-unit.audio.start<unit.end-unit.start?"（仅覆盖部分时段）":"")}</p>}
      {playable&&data.units.length>1&&<div className="iu-strip">{data.units.map((u,i)=><button key={u.id} title={"单元 "+u.id+" · "+time(u.start)}
        aria-label={"定位单元 "+u.id} aria-pressed={unit.id===u.id} style={{flexGrow:u.end-u.start}} onClick={()=>pick(i)}/>)}</div>}
      {playable&&!continuous&&<h3>单元 {unit.id}　{time(unit.start)} – {time(unit.end)}</h3>}
      {edit&&<div className="row-actions">
        <input aria-label="切分时间" className="input iu-time" style={{width:"min(100%, 14em)"}} disabled={edit.disabled}
          value={point} placeholder={playable?"留空用播放位置":"输入切分时间"} onChange={e=>setPoint(e.target.value)}/>
        <button className="btn btn-sm" disabled={edit.disabled||(!playable&&!point.trim())} onClick={()=>adjust(true)}>在这里切开</button>
        <button className="btn btn-sm" disabled={edit.disabled||index+1>=data.units.length} onClick={()=>adjust(false)}>合并下一段</button>
      </div>}
      {children}
    </div>}
    {playable&&evidence}
  </div>;
}

function Purpose({assisted,set}:{assisted:boolean;set:(x:boolean)=>void}){
  return <label>编码方式<Choice className="input" value={assisted?"assist":"independent"} onChange={v=>set(v==="assist")}>
    <option value="independent">一致性检验 · 人工独立编码后与 AI 对照</option><option value="assist">辅助编码 · AI 编码后由人工复核</option>
  </Choice></label>;
}

function Prepare({url,save,busy,source}:{url:string;save:Save;busy:boolean;source?:Sheet}){
  const {state,navigate,toast}=useApp();
  const [text,setText]=useState(()=>source?.inputs?.length?JSON.stringify(source.inputs,null,2):"");
  const [observations,setObservations]=useState(source?.observations??"");
  const [replacement,replace]=useState<string>();
  const [fileName,setFileName]=useState(""),[dragging,setDragging]=useState(false);
  const incoming=useRef("");
  function applyFile(content:string){
    change();setText(content);setFileName(incoming.current);
  }
  async function readFile(file:File){
    if(loading||busy)return;
    if(!/\.(txt|csv|json|md)$/i.test(file.name))return toast("请选择 MD、TXT、CSV 或 JSON 文件","err");
    setLoading(true);
    try{
      const content=await file.text();
      if(!content.trim())return toast("所选文件为空，请重新选择","err");
      incoming.current=file.name;
      if(text)replace(content);else applyFile(content);
    }catch{toast("文件读取失败","err")}finally{setLoading(false)}
  }
  const recording=state!.files.find(f=>f.kind==="video"&&f.state!=="archived");
  const sound=state!.files.find(f=>f.kind==="audio"&&f.state!=="archived"&&!state!.demo);
  const chats=state!.files.filter(f=>f.kind==="text"&&f.media_id&&/\.(md|txt)$/i.test(f.name)&&f.state!=="archived"&&!state!.demo);
  const [chat,setChat]=useState(text||source?.include_chat===false?"manual":source?.chat_id??(chats.length===1?chats[0].media_id!:chats.length?"":"manual"));
  const selected=chats.find(f=>f.media_id===chat);
  const audioOnly=!!sound&&!recording;
  const [withAudio,setWithAudio]=useState(source?.include_audio??true);
  const hasVideo=!!(recording||source?.video);
  const main=recording||sound;
  const locator=useRef<HTMLVideoElement>(null);
  const total=main?.duration_ms||Math.round((state!.media||state!.demo?state!.duration:0)*1000);
  const [start,setStart]=useState(time(source?.start??0)),[end,setEnd]=useState(source?time(source.end):total?time(total):"");
  const [offset,setOffset]=useState(clock(source?.offset??0)),[reason,setReason]=useState(source?.reason||"");
  const [cuts,setCuts]=useState(source?.cuts.map(time).join(", ")),[view,setView]=useState<Preview>(),[index,pick]=useState(0);
  const [continuous,setContinuous]=useState(false);
  const [confirm,setConfirm]=useState(false),[loading,setLoading]=useState(false),[dirty,setDirty]=useState(false);
  useLeave(dirty);
  const [aligned,align]=useState(false);
  const data=view?.preview;
  const needsCheck=!!(data?.anchor&&(data.video||data.audio));
  const workbuddy=selected?/\.md$/i.test(selected.name):/^## [👤🤖]/mu.test(text)||!!(source?.anchor&&text.includes('"clock"'));
  const fileInput=useRef<HTMLInputElement>(null),materials=useRef<HTMLDetailsElement>(null);
  const begin=trialTime(start),finish=trialTime(end),shift=trialTime(offset,!workbuddy);
  const valid=begin>=0&&finish>begin&&(!total||finish<=total);
  const issue=selected?.state==="missing"?"对话文件缺失，请重新选择文件。":recording&&sound&&withAudio&&!sound.aligned?"请先在研究材料中确认录音时间，或取消勾选录音。":
    chat!=="manual"&&!selected?"请选择本次录制对应的一份对话。":!valid?(total?"请在"+(audioOnly?"录音":"录屏")+"时长内填写起止时间，结束时间须晚于开始时间。":"请填写任务开始和结束时间，结束时间须晚于开始时间。"):
    !Number.isFinite(shift)?(workbuddy?"首次发送时间不能为负，请按时:分:秒填写。":"请按时:分:秒填写时间差，可用负数。"):"";
  const trackStart=valid?begin:0,trackEnd=valid?finish:total;
  const points=cuts?.trim()?cuts.trim().split(/[,，\s]+/).map(v=>trialTime(v)):[];
  const invalidCuts=points.some((t,i)=>!(t>=begin&&t<finish)||(i>0&&t<=points[i-1]));
  const needsReason=!!data&&data.cuts.join()!==data.auto.join()&&!reason.trim();
  function params(manual:boolean):Input{
    return {segmentation_only:true,text:selected?"":text,observations,start:begin,end:finish,offset:shift,
      include_chat:!!selected||(!text.trim()&&!chats.length&&!source?.chat_id),chat_id:selected?.media_id,include_audio:!recording||withAudio,...(manual?{cuts:points}:{})};
  }
  function selectRange(a:number,b:number){
    change();setStart(time(a));setEnd(time(b));
  }
  function normalize(value:number,set:(s:string)=>void){
    if(Number.isFinite(value))set(clock(value));
  }
  function change(){setDirty(true);setContinuous(false);setView(undefined);setCuts(undefined)}
  async function preview(manual:boolean,updated?:number[],selectedIndex=0,whole=false){
    if(issue||loading||busy||(manual&&invalidCuts))return;
    locator.current?.pause();
    setLoading(true);
    try{
      const result=await postJsonRaw<Preview>(url,{action:"preview",...params(manual),...(whole?{cuts:[begin]}:updated?{cuts:updated}:{})});
      if(!result.preview?.segmentation_only||typeof result.preview.include_audio!=="boolean"||result.preview.chat_id!==(selected?.media_id??null)){
        setView(undefined);align(false);
        throw new Error("当前服务未按所选材料切片。请重启行迹并刷新页面。");
      }
      setContinuous(whole);align(false);setView(result);setCuts(result.preview.cuts.map(time).join(", "));pick(selectedIndex);
      if(updated)setDirty(true);else requestAnimationFrame(()=>materials.current?.scrollIntoView({block:"start"}));
    }catch(e){toast(e instanceof Error?e.message:"请求失败","err")}finally{setLoading(false)}
  }
  const editor=<label className="iu-wide">对话记录<textarea className="input" rows={3} value={text}
          placeholder={"导入 WorkBuddy 单会话，或粘贴带时间的对话\n00:02:15 学生 请增加卡片功能\n00:02:46 AI 已完成"}
          onChange={e=>{change();setFileName("");setText(e.target.value)}}/></label>;
  const notices=data?[
    data.repeated&&`合并重复起点 ${data.repeated} 个`,
    data.missing&&`跳过无时标记录 ${data.missing} 条`,
    data.outside&&`范围外导入 ${data.outside} 条`,
    data.observations_outside&&`范围外补录 ${data.observations_outside} 条`,
    data.sync?.reversed&&`本次导入涉及逆序的消息 ${data.sync.reversed} 条`,
    data.sync?.uncertain&&`回复归属待核对 ${data.sync.uncertain} 条`
  ].filter(Boolean):[];
  return <>
    {replacement!=null&&<Modal title="替换当前输入" onClose={()=>replace(undefined)} footer={<>
      <button className="btn" onClick={()=>replace(undefined)}>取消</button><button className="btn btn-primary" onClick={()=>{
        applyFile(replacement);replace(undefined)}}>替换输入</button></>}>仅替换编辑区的文字，已保存的版本不变。</Modal>}
    <details ref={materials} className="iu-inputs" open={!data}>
      <summary hidden={!data}>修改时段与材料　{time(begin)} – {time(finish)}</summary>
    {source&&<p className="iu-note">已载入上次记录。要沿用原边界，请在下方点「重新预览」。{!selected&&"扩大时段前请重新导入完整对话。"}</p>}
    <section className="card iu-panel iu-prepare">
      <div className="iu-setup">
      <div className="iu-block">
      <div className="iu-head"><h2 className="card-title"><IconFile size={20}/>选择对话</h2>
        {!state!.demo&&<button className="btn btn-sm" disabled={busy||loading} onClick={()=>navigate("sources")}>研究材料</button>}
      </div>
      <fieldset disabled={loading||busy} className="iu-form">
        {(!!chats.length||chat!=="manual")&&<label className="iu-wide">本次对话
          <Choice className="input" aria-label="本次对话" value={selected||chat==="manual"?chat:""} disabled={loading||busy}
            onChange={key=>{change();setChat(key);setOffset(clock(0))}}>
            {!selected&&chat!=="manual"&&<option value="" disabled>请选择一份对话</option>}
            {chats.map(f=><option value={f.media_id} key={f.media_id}>{f.name}</option>)}
            <option value="manual">另行导入或粘贴</option>
          </Choice></label>}
        {chat==="manual"&&<>
          <div className={"iu-wide iu-drop"+(dragging?" is-over":"")}
            onDragOver={e=>{e.preventDefault();setDragging(true)}}
            onDragLeave={()=>setDragging(false)}
            onDrop={e=>{
              e.preventDefault();setDragging(false);
              if(e.dataTransfer.files.length!==1)return toast("每次请选择一份对话文件","err");
              return readFile(e.dataTransfer.files[0]);
            }}>
            {fileName?<IconCheckCircle size={26}/>:<IconUpload size={26}/>}
            <strong>{fileName|| (text.trim()?"已载入对话":"将对话文件拖到这里")}</strong>
            <span className="iu-muted">Markdown、TXT、CSV 或 JSON</span>
            <button className="btn btn-sm" onClick={()=>fileInput.current?.click()}>{text.trim()?"更换文件":"导入对话"}</button>
            <input hidden ref={fileInput} type="file" aria-label="选择对话文件" accept=".txt,.csv,.json,.md" onChange={e=>{
              const file=e.target.files?.[0];e.target.value="";if(file)readFile(file);
            }}/>
          </div>
          <details className="iu-wide"><summary>{source?.inputs?.length?"查看或编辑已载入的对话":text.trim()?"查看或编辑对话":"直接粘贴对话"}</summary>{editor}</details>
        </>}
      </fieldset>
      {main&&<div className="iu-head">
        <span className="iu-muted">{recording?"录屏 · "+recording.name:"录音 · "+sound?.name}</span>
        {recording&&sound&&<div className="row-actions">
          <label><input type="checkbox" disabled={loading||busy} checked={withAudio} onChange={e=>{change();setWithAudio(e.target.checked)}}/>
            同时使用录音 · {sound.name} {sound.aligned?"（时间已确认）":"（时间未确认）"}</label>
          {!sound.aligned&&<button className="btn btn-sm" onClick={()=>navigate("sources")}>确认录音时间</button>}
        </div>}
      </div>}
      </div>
      <div className="iu-block">
      <div className="iu-head"><h2 className="card-title"><IconClock size={20}/>任务时段</h2>
        {total>0&&<span className="iu-muted">{audioOnly?"录音":"录屏"}时长　{time(total)}</span>}
      </div>
      <fieldset disabled={loading||busy} className="iu-form iu-times">
        <label>任务开始<input className="input iu-time" value={start} onBlur={()=>normalize(begin,setStart)}
          onChange={e=>{change();setStart(e.target.value)}}/></label>
        <label>任务结束<input className="input iu-time" value={end} placeholder="时:分:秒 或秒数" onBlur={()=>normalize(finish,setEnd)}
          onChange={e=>{change();setEnd(e.target.value)}}/></label>
        <p className="iu-muted iu-wide">结束时间以学生完成任务为准，请排除访谈。</p>
        {total>0&&<details className="iu-wide iu-range" open={begin>0||undefined}>
          <summary>在时间轴上选段</summary>
          <div className="iu-duration">从起点取时长<DurationChoice bounded start={trackStart} end={trackEnd} total={total}
            previous={0} disabled={!valid||loading||busy} change={b=>selectRange(begin,b)}/></div>
          <ClipRange start={trackStart} end={trackEnd} total={total} cursor={trackStart}
            disabled={!valid||loading||busy} onChange={selectRange}/>
        </details>}
        <details className="iu-wide iu-sync" open={workbuddy&&!!main||shift!==0||undefined}>
          <summary>{workbuddy?"核对首次发送时间":"调整对话时间"}</summary>
          <label>{workbuddy?(hasVideo?"学生第一次发送消息的时间（录屏）":sound?"学生第一次发送消息的时间（录音）":"首次发送的相对时间"):hasVideo?"对话与录屏的时间差":sound?"对话与录音的时间差":"对话时间调整量"}<input className="input iu-time" value={offset}
            onBlur={()=>normalize(shift,setOffset)} onChange={e=>{change();setOffset(e.target.value)}}/></label>
          <p className="iu-muted">{workbuddy?"按完整会话的第一条学生消息定位。":"已同步时保持为零。提前 2 秒填 -00:00:02。"}</p>
          {workbuddy&&main&&main.media_id&&!state!.demo&&<details><summary>在{recording?"录屏":"录音"}中定位</summary>
            <video ref={locator} controls preload="none" style={{width:"100%"}} src={"/api/v1/sessions/"+state!.id+"/media/"+main.media_id}/>
            <button className="btn btn-sm" onClick={()=>{
              const player=locator.current;if(!player)return;
              player.pause();change();setOffset(clock(Math.round(player.currentTime*1000)));
            }}>用当前播放位置</button>
          </details>}
        </details>
      </fieldset>
      </div>
      </div>
      <details className="iu-tools" open={!!source?.observations||undefined}>
        <summary>补录、校对与格式说明{observations.trim()?" · 已补录":""}</summary>
        <fieldset className="iu-form" disabled={loading||busy}>
        <details className="iu-wide"><summary>录屏、语音与文字校对</summary><div className="row-actions">
          <button className="btn btn-sm" onClick={()=>navigate("runs?extract=1")}>识别屏幕操作</button>
          <button className="btn btn-sm" onClick={()=>navigate(state!.end>state!.start?"runs?local=1":"clips?analysis=1")}>录音转文字</button>
          <button className="btn btn-sm" onClick={()=>navigate("transcript")}>校对文字</button></div></details>
        <details className="iu-wide" open={!!source?.observations||undefined}>
          <summary>补录操作和口述（按{audioOnly?"录音":"录屏"}时间）</summary>
          <p>每行写一条可见操作或原话。角色可填操作、口述、实验员、待核口述。补录时间不随对话时间调整。</p>
          <textarea className="input" aria-label="补录操作和口述" rows={4} value={observations}
            placeholder={"00:03:10 操作 点击卡片两次\n00:03:13 口述 没有反应"}
            onChange={e=>{change();setObservations(e.target.value)}}/>
        </details>
        <details className="iu-wide"><summary>导入说明</summary>
          WorkBuddy 可直接选单个会话的 Markdown 文件。无录屏时首条发送默认为 0 秒。有录屏时请对照原会话首次发送时刻填写录屏时间，核对最后一条的时间。任务完成时间由研究者确定，排除访谈。
          其他文本每行填写相对时间、角色、正文。CSV 表头 time,role,content，JSON 消息数组可用 start_ms、role、content、kind。角色可用 user、assistant、学生、AI、口述、操作、实验员。时间调整只影响新导入的记录。请先为没有时间的摘要补上时间。已有转写、屏幕证据及仅提取的操作描述会自动加入。</details>
        </fieldset>
      </details>
      {issue&&end.trim()&&<p className="iu-note" role="alert">{issue}</p>}
      <div className="iu-head iu-footer">
        <p className="iu-muted">{!end.trim()?"请填写任务结束时间。":"按时间汇集对话、口述和操作记录。"}</p>
        <button className={data?"btn btn-sm":"btn btn-primary"} disabled={!!issue||loading||busy} onClick={()=>preview(false,undefined,0,true)}>{loading?"正在读取…":data?"重新生成资料":"生成交互资料"}</button>
      </div>
    </section>
    </details>
    {continuous&&data?<section className="card iu-panel">
      <div className="iu-head"><h2>交互资料</h2>
        <button className="btn btn-primary" disabled={loading||busy||!!issue} onClick={()=>preview(false)}>
          {data.auto.length?"按学生发送时间划分":"手动划分交互单元"}</button></div>
      <p className="iu-muted">{data.auto.length?"识别到 "+data.auto.length+" 个发送时间。每次发送开始一轮，最后一轮到任务结束。":"未识别到学生发送时间。可手动填写每轮的起点。"}</p>
      {data.auto[0]>data.start&&<p className="iu-muted">首次发送前的资料不自动归入首轮。如需纳入，请调整起点。</p>}
      {!!notices.length&&<p className="iu-muted">{notices.join(" · ")}</p>}
      <Timeline data={data} index={0} pick={pick} continuous/>
    </section>:(view||cuts!==undefined)&&<section className="card iu-panel">
      <div className="iu-head"><h2>核对交互单元</h2>
        {data&&<strong>共 {data.units.length} 个单元</strong>}</div>
      <details open={(!!source&&!data)||data?.units.length===0||undefined}><summary>手动调整单元起点</summary>
        <p className="iu-muted">用逗号分隔时间。增加起点可拆分单元，删除起点可合并相邻单元。</p>
        <div className="iu-form">
          <label className="iu-wide">单元起点<textarea disabled={loading||busy} rows={2} className="input" value={cuts??""}
            onChange={e=>{setDirty(true);setCuts(e.target.value);setView(undefined)}}/></label>

        </div>
      {invalidCuts&&<p className="iu-note" role="alert">起点须在任务时段内，按时间先后排列且不重复。</p>}
      <div className="row-actions iu-recheck">
        <button className="btn btn-sm" disabled={busy||loading||!!issue||invalidCuts||!points.length} onClick={()=>preview(true)}>重新预览</button>
        {needsReason&&<span className="iu-muted">请填写调整原因后保存。</span>}
      </div>
      </details>
      {data&&<>
        {!!notices.length&&<p className="iu-muted">{notices.join(" · ")}</p>}
        {data.sync&&<div className="iu-note">
          <b>WorkBuddy · 原会话首次发送 {data.anchor} → {time(data.sync.first)}，本次导入末条消息 {data.sync.last_clock} → {time(data.sync.last)}</b>
          {data.sync.first<data.start&&<p>首次发送早于本段起点，仍使用原来的发送时间，无需改填本段第一条消息的时间。</p>}
          {needsCheck?<label><input type="checkbox" checked={aligned} onChange={e=>align(e.target.checked)}/> 已核对同一学生、同一任务及首末时间</label>:
          <p>当前仅按对话相对时间划分，尚未确认消息在录屏中的时间。</p>}</div>}
        <Timeline data={data} index={index} pick={pick}
          edit={{disabled:loading||busy,apply:(next,i)=>preview(true,next,i)}}/>
        {data.cuts.join()!==data.auto.join()&&<label className="iu-wide">调整原因<input className="input" value={reason}
          onChange={e=>{setDirty(true);setReason(e.target.value)}} placeholder="手动调整后必填"/></label>}
        <div className="iu-head iu-footer"><span className="iu-muted">保存后可在「学生分析」逐轮查看。</span>
          <button className="btn btn-primary" disabled={!data.units.length||busy||loading||needsReason||(needsCheck&&!aligned)} onClick={()=>setConfirm(true)}>保存划分</button></div></>}
    </section>}
    {confirm&&data&&<Modal title="确认交互单元划分" onClose={()=>setConfirm(false)} busy={busy} footer={<>
      <button className="btn" data-initial-focus disabled={busy} onClick={()=>setConfirm(false)}>取消</button>
      <button className="btn btn-primary" disabled={busy} onClick={()=>save({action:"freeze",aligned,parent:source?.set_id,...params(true),reason,fingerprint:view.fingerprint},
        key=>navigate("prepare?set="+key,{force:true,replace:true}))}>确认保存</button></>}>
      <p>保存 {data.units.length} 个交互单元及对应的过程记录。原始材料和已保存的版本会保留。</p></Modal>}
  </>;
}

// A draft remains pending. Only the current batch determines the review queue.
export function reviewQueue(batch:Batch){
  const ids=batch.stats?batch.stats.detail.filter(d=>!d.match).map(d=>d.id):batch.sample;
  return ids.filter(id=>!["不纳入","通过复核"].includes(batch.reviews[id]?.status));
}

export function nextUncoded(data:Sheet,current=-1){
  for(let i=1;i<=data.units.length;i++){
    const index=(current+i)%data.units.length;
    if(index!==current&&!data.human[data.units[index].id])return index;
  }
  return -1;
}

type Focus={unit:string;run?:string;open:(link:string)=>void;advance:(stay:boolean)=>void};
function Decision({children}:{children?:ReactNode}){return <div className="iu-media">{children}</div>}
export function Bench({data,save,busy,focus}:{data:Sheet;save:Save;busy:boolean;focus?:Focus}){
  const Panel=focus?Decision:Timeline;
  const {route,navigate}=useApp();
  const requested=data.units.findIndex(u=>u.id===(focus?focus.unit:route.params.get("unit")));
  const [index,pick]=useState(()=>requested>=0?requested:Math.max(0,nextUncoded(data)));
  const unit=data.units[index];
  const batch=data.runs.find(r=>r.id===(focus?focus.run:route.params.get("run")));
  const [dirty,mark]=useState(false),[lock,ask]=useState(false);
  const [edits,setEdits]=useState<Coding[]>(),[empty,setEmpty]=useState(false);
  const [pending,setPending]=useState<number>();
  const [cause,setCause]=useState<string>();
  const uid=data.unit_keys?.[unit.id]?.unit_id;
  const history=data.history?.filter(h=>String(h.ordinal)===unit.id)??[];
  const review=batch?.reviews[unit.id];
  const statuses=batch&&new Map(batch.sample.map(id=>[id,batch.reviews[id]?.status??"待复核"]));
  const progress=statuses&&["待复核","草稿","不纳入","通过复核"].map(label=>{
    const count=Array.from(statuses.values()).filter(s=>s===label).length;
    return count?`${label} ${count}`:"";
  }).filter(Boolean).join(" · ");
  const base=batch?review?.events:data.human[unit.id];
  const events=edits??(base?.length?base:[blank()]);
  const saved=Object.keys(data.human).length;
  const editable=!!data.book.length&&(!data.assisted||!!batch)&&(batch?batch.sample.includes(unit.id):!data.locked);
  const noCode=dirty?empty:batch?explicitlyEmpty(review):!!base&&!base.some(x=>x.codes.length);
  useLeave(dirty);
  function jump(i:number){mark(false);setEdits(undefined);setEmpty(false);setCause(undefined);pick(i);setPending(undefined)}
  function change(i:number,event:Coding){
    setEdits(events.map((e,j)=>i===j?event:e));mark(true);setEmpty(false);
  }
  const back="agreement?set="+data.set_id+(batch?"&run="+batch.id:"")+(route.params.has("all")?"&all=1":"");
  const complete=saved===data.units.length&&!dirty;
  const next=nextUncoded(data,index);
  const queue=batch?reviewQueue(batch):[];
  const other=queue.find(id=>Number(id)>index+1)??queue.find(id=>id!==unit.id);
  const pendingReview=queue.includes(unit.id);
  const hasDecision=noCode||events.some(e=>e.codes.length);
  function submit(status:"通过复核"|"不纳入"|"草稿"){
    if(busy||(!batch||status==="通过复核")&&!hasDecision)return;
    return save({action:batch?"review":"human",unit:unit.id,run:batch?.id,cause:cause??review?.cause??"",
      events:events.filter(e=>e.note.trim()||e.codes.length),empty:noCode,status},()=>{
      if(focus){
        jump(index);
        if(!batch&&next<0&&saved<data.units.length)ask(true);
        else focus.advance(!!batch&&status==="草稿");
        return;
      }
      if(!batch){
        jump(next<0?index:next);
        if(next<0&&saved<data.units.length)ask(true);
      }else if(status==="草稿"||!pendingReview)jump(index);
      else if(other)jump(Number(other)-1);
      else navigate(back,{force:true,replace:true});
    });
  }
  return <>
    <div className="iu-head"><h2>{batch?(data.assisted?"辅助复核":focus?"复核编码":"核对差异")+" · "+batch.model:data.assisted?"日常辅助 · 不计一致性":data.locked?"人工编码已锁定":"人工独立编码"}</h2>
      <div className="row-actions">
        {batch?(focus?null:<details className="iu-muted"><summary>{queue.length?`还有 ${queue.length} 个单元待核对`:"本批已无待办"}</summary>
          本批 {batch.sample.length} 个单元　{progress}</details>):
          !data.assisted&&<span>已提交人工编码 {saved} / {data.units.length} 个单元</span>}
        {data.locked||data.assisted?<button className="btn btn-sm" onClick={()=>focus?focus.open(back):navigate(back)}>{data.assisted?"查看辅助批次":focus?"查看一致性":"返回一致性分析"}</button>:
          complete&&<button className="btn btn-sm btn-primary" disabled={busy} onClick={()=>ask(true)}>锁定人工编码</button>}
      </div></div>
    {complete&&!data.locked&&!data.assisted&&<p className="iu-note" role="status">所有单元已提交。核对无误后锁定人工编码，进入 AI 对照。锁定后不能修改人工判断。</p>}
    <Panel data={data} statuses={statuses} index={index} pick={n=>{if(!busy&&n!==index)dirty?setPending(n):jump(n)}}>
      {batch&&<div className="iu-note"><b>{!data.assisted&&"人工 "+labels(data.human[unit.id])+" · "}AI {batch.sample.includes(unit.id)?labels(batch.answers[unit.id]):"未抽取"}</b>
        {batch.answers[unit.id]?.map((e,i)=><p key={i}>{e.codes.join("、")} {e.note}</p>)}</div>}
      <h3>{batch?"确认编码结果":data.locked?"人工编码":"我的判断"}</h3>
      {events.map((event,i)=><div className="iu-event" key={i}>
        <label>事件 {i+1}<CodeSelect ariaLabel={"事件 "+(i+1)+" 定码"} options={data.book} value={event.codes} disabled={!editable||busy||noCode}
          multiple={data.policy.label_mode!=="single"} onChange={codes=>change(i,{...event,codes})}/></label>
        <textarea aria-label={"事件 "+(i+1)+" 依据"} className="input" rows={2} placeholder="记录可观察行为和定码依据" disabled={!editable||busy}
          value={event.note} onChange={e=>{change(i,{...event,note:e.target.value});setEmpty(noCode)}}/>
      </div>)}
      {editable&&<><div className="iu-head">
        {!noCode&&events.at(-1)?.codes.length!==0&&<button className="btn btn-sm" disabled={busy} onClick={()=>{mark(true);setEdits([...events,blank()])}}>添加事件</button>}
        <label><input type="checkbox" disabled={busy||events.some(x=>x.codes.length>0)} checked={noCode}
          onChange={e=>{mark(true);setEmpty(e.target.checked)}}/> 明确无编码</label></div>
        {batch&&!data.assisted&&batch.stats.detail.some(d=>d.id===unit.id&&!d.match)&&
          <label>分歧原因<Choice className="input" aria-label="分歧原因" value={cause??review?.cause??""}
              onChange={s=>{mark(true);setCause(s);setEmpty(noCode)}}>
            <option value="">待核对</option>
            {["材料缺失","边界偏差","规则模糊","模型判断差异","其他"].map(s=><option key={s} value={s}>{s}</option>)}
          </Choice></label>}
        {batch?<div>
          <p className="iu-muted">{review?.status??"待复核"}{!focus&&pendingReview&&(other?" · 通过或不纳入后转到单元 "+other:" · 通过或不纳入后返回结果")}</p>
          <div className="row-actions iu-review-actions">
            <button className="btn btn-sm" disabled={busy} onClick={()=>submit("草稿")}>保存草稿</button>
            <button className="btn btn-sm" disabled={busy} onClick={()=>submit("不纳入")}>不纳入</button>
            <button className="btn btn-sm btn-primary" disabled={busy||!hasDecision} onClick={()=>submit("通过复核")}>通过复核</button>
          </div>
        </div>:!complete&&<button className="btn btn-primary" disabled={busy||!hasDecision}
          onClick={()=>submit("草稿")}>{focus?"保存人工编码":next<0?"保存人工编码":"保存并下一单元"}</button>}</>}
      <details><summary>单元来源与判断历史 · {history.length} 条</summary>
        <p>单元编号 {uid}</p>
        {data.lineage?.filter(l=>l.unit_id===uid).map(l=><p key={l.previous_id}>{l.relation==="重编"?"沿用原边界":"与旧单元重叠，关系待核对"} · {l.previous_id}</p>)}
        {history.map(h=><article key={h.judgment_id}>
          <strong>修订 {h.revision} · {h.source} · {h.source==="复核"&&h.status!=="通过复核"&&!h.events.some(e=>e.codes.length)?"未选指标":labels(h.events)}</strong>
          <p>{h.status} {h.cause} {h.recorded_at} {h.batch_id}</p>
          {h.events.map((e,i)=><p key={i}>{e.codes.join("、")} {e.note}</p>)}</article>)}
      </details>
      <details><summary>查看编码表 · {data.book_version||"未启用"}</summary>
        {data.book.map(c=><p key={c.id}>{c.id} {c.label}　{c.definition}</p>)}</details>
    </Panel>
    {lock&&<Modal title="锁定人工编码" busy={busy} onClose={()=>ask(false)} footer={<>
      <button className="btn" data-initial-focus="" onClick={()=>ask(false)}>取消</button><button className="btn btn-primary" disabled={busy}
      onClick={()=>save({action:"lock"},()=>{ask(false);if(focus)focus.open(back);else navigate(back)})}>确认锁定</button></>}>
      <p>已完成 {saved} 个单元的人工独立编码。锁定后不能改写人工答案。请确认判断时未参考 AI 编码建议。</p></Modal>}
    {pending!=null&&<Modal title="当前单元尚未保存" onClose={()=>setPending(undefined)} footer={<>
      <button className="btn" onClick={()=>setPending(undefined)}>继续编辑</button>
      <button className="btn btn-primary" onClick={()=>jump(pending)}>放弃并切换</button></>}>切换会丢失本次输入。</Modal>}
  </>;
}

function ranges(ids:string[]=[]){
  const spans:number[][]=[];
  for(const id of ids){
    const last=spans.at(-1);
    if(last&&last[1]+1===Number(id))last[1]++;
    else spans.push([Number(id),Number(id)]);
  }
  return spans.map(([a,b])=>a===b?String(a):a+"–"+b).join("、")||"无";
}

export function sampleIssue(data:Sheet,purpose:string,first:number,last:number){
  if(!Number.isInteger(first)||!Number.isInteger(last)||first<1||last<first||last>data.units.length)
    return "请选择有效的起始和结束单元。";
  if(data.assisted)return "";
  const overlap=opposite(data,purpose).filter(key=>Number(key)>=first&&Number(key)<=last);
  return overlap.length?"单元 "+ranges(overlap)+" 已用于"+(purpose==="校准"?"独立验证":"试编码校准")+"，请调整范围。":"";
}

export function availableRanges(data:Sheet,purpose:string){
  const blocked=new Set(opposite(data,purpose));
  return ranges(data.units.map(u=>u.id).filter(id=>!blocked.has(id)));
}

function Experiment({data,models,url,busy,save,validation}:{validation:boolean;data:Sheet;models:Workspace["models"];url:string;busy:boolean;save:Save}){
  const {toast}=useApp();
  const [config,select]=useState("import"),[purpose,setPurpose]=useState(validation?"验证":"校准");
  const [model,setModel]=useState(""),[raw,setRaw]=useState(""),[prompt,setPrompt]=useState("");
  const input=useRef<HTMLInputElement>(null);
  const [fileName,setFileName]=useState(""),[fileError,setFileError]=useState("");
  const [first,setFirst]=useState(()=>{
    const used=new Set(opposite(data,validation?"验证":"校准"));
    return data.units.find(u=>!used.has(u.id))?.id??"1";
  }),[last,setLast]=useState(data.assisted||data.units.length===1?String(data.units.length):"");
  const [ticket,show]=useState<Ticket>(),[loading,wait]=useState(false);
  const local=config==="import";
  useLeave(!!(raw||prompt||model||ticket));
  const args={first:Number(first),last:Number(last),prompt,purpose,cost:null,
    config_id:config,set_id:data.set_id,revision:data.revision,...(!local&&data.assisted?{student_scope:true}:{})};
  const issue=sampleIssue(data,purpose,args.first,args.last);
  const calibrated=new Set(data.usage?.["校准"]);
  const exhausted=purpose==="校准"&&!issue&&data.units.every((u,i)=>calibrated.has(u.id)||(i+1>=args.first&&i+1<=args.last));
  async function submit(){
    if(busy||loading||issue||(local&&(!model.trim()||!raw.trim())))return;
    if(local){
      await save({...args,action:"import",model,answers_json:raw},()=>{setRaw("");setModel("");setPrompt("")})
    } else {
      wait(true);
      try{show(await postJsonRaw<Ticket>(url,{...args,action:"model_preview"}))}
      catch(e){toast(e instanceof Error?e.message:"请求失败","err")}finally{wait(false)}
    }
  }
  return <>
    <fieldset className="iu-form" disabled={busy||loading}>
      <div className="iu-wide iu-head"><h2>选择本次样本</h2>
        {last?<span className="iu-muted">已选 {args.last-args.first+1} / {data.units.length} 个{!data.self_supplied&&("　"+time(data.units[args.first-1].start)+" – "+time(data.units[args.last-1].end))}</span>:<span className="iu-muted">请选择结束单元，再添加 AI 编码结果。</span>}
      </div>
      {!data.assisted&&<label>样本用途<Choice aria-label="样本用途" className="input" value={purpose} onChange={p=>{
        setPurpose(p);
        const used=new Set(opposite(data,p));
        if(used.has(first))setFirst(data.units.find(u=>!used.has(u.id))?.id??first);
        if(data.units.length>1)setLast("");
      }}>
        <option value="校准">试编码校准</option><option value="验证">独立验证</option></Choice></label>}
      {data.units.length>1&&<>
      <label>起始单元<Choice aria-label="起始单元" className="input" value={first} onChange={v=>{setFirst(v);if(last&&Number(v)>args.last)setLast("")}}>
        {data.units.map(u=><option value={u.id} key={u.id}>{"单元 "+u.id+(data.self_supplied?"":" · "+time(u.start))}</option>)}</Choice></label>
      <label>结束单元<Choice aria-label="结束单元" className="input" value={last} onChange={setLast}>
        <option value="" disabled>请选择结束单元</option>
        {data.units.map(u=><option value={u.id} key={u.id} disabled={Number(u.id)<args.first}>{"单元 "+u.id+(data.self_supplied?"":" · "+time(u.end))}</option>)}</Choice></label></>}
      {data.units.length>1&&<div className="row-actions iu-wide iu-quick">
        <span className="iu-muted">从起始单元开始</span>
        {[1,3].map(count=>{
          const end=args.first+count-1;
          const problem=sampleIssue(data,purpose,args.first,end);
          return <button key={count} className="btn btn-sm" disabled={!!problem}
            title={problem||undefined} aria-pressed={args.last===end&&!problem}
            onClick={()=>setLast(String(end))}>{count===1?"只选这一个":"连续选 3 个"}</button>;
        })}
      </div>}
      {!data.assisted&&<div className="iu-wide iu-muted">
        <p>{purpose==="校准"?"用试编结果调整编码规则或提示词，请留出其他单元做独立验证。":"用未参与校准的单元检验人工与 AI 编码的一致性。"}</p>
        {!!(data.usage?.["校准"]?.length||data.usage?.["验证"]?.length)&&<details>
          <summary>可选范围 {availableRanges(data,purpose)}</summary>
          <p>已用于校准的单元　{ranges(data.usage?.["校准"])}</p>
          <p>已用于验证的单元　{ranges(data.usage?.["验证"])}</p>
        </details>}
      </div>}
      {last&&issue&&<p role="alert" className="iu-wide iu-note">{issue}</p>}
      {!data.assisted&&exhausted&&<p className="iu-wide iu-note" role="status">本批校准后，这个版本将没有单元可用于独立验证。可缩小范围，或另选未参与校准的材料做验证。</p>}
      {!issue&&<>
      <h2 className="iu-wide iu-divider">添加 AI 编码结果</h2>
      {models.length>0&&<label>结果来源<Choice className="input" aria-label="结果来源" value={config} onChange={select}>
        <option value="import">导入已有结果（本地）</option>
        {models.map(m=><option key={m.config_id} value={m.config_id}>{"在线调用 · "+m.name+" · "+m.model_id}</option>)}</Choice></label>}
      {local&&<label>模型与版本<input className="input" value={model} placeholder="填写实际使用的模型" onChange={e=>setModel(e.target.value)}/></label>}
      {!local&&data.assisted&&<p className="iu-wide iu-muted">预览会汇集该学生在同一任务、同一轮交互中已关联的文字证据。</p>}
      <p className="iu-wide iu-muted">{!models.length&&"如需在线调用，请先在侧栏的模型设置中配置。"}{local?"仅在本机读取和对照，不调用模型，不产生新的模型费用。":"预览不会发送材料。确认后才会调用模型，费用以服务商账单为准。"}</p>
      {local&&<div className="iu-wide row-actions iu-import">
        {(!raw.trim()||fileName)&&<button className="btn btn-sm" onClick={()=>input.current?.click()}><IconUpload size={16}/>{fileName?"更换文件":"选择 JSON 文件"}</button>}
        <input hidden type="file" accept=".json,application/json" ref={input} onChange={async e=>{
          const file=e.target.files?.[0];if(!file)return;
          e.target.value="";wait(true);
          setRaw("");setFileName("");setFileError("");
          try{
            const text=await file.text();
            if(!text.trim())return setFileError("所选文件为空，请重新选择或粘贴 JSON。");
            setRaw(text);setFileName(file.name);
          }catch{setFileError("文件无法读取，请重新选择或粘贴 JSON。")}finally{wait(false)}
        }}/>
        {fileError&&<span className="iu-note" role="alert">{fileError}</span>}
        {raw.trim()&&<span className="iu-muted" role="status">{fileName||"已填入编码结果"}</span>}
      </div>}
      {local&&<details className="iu-wide"><summary>{raw.trim()?"查看或修改 JSON":"直接粘贴 JSON"}</summary><label>AI 原始编码（JSON）<br/><span className="iu-muted">按单元编号粘贴。空数组 [] 表示无编码，省略编号表示未返回。</span>
        <textarea className="input" rows={3} value={raw} placeholder={JSON.stringify({[first]:[{codes:[data.book[0]?.id],note:"判断依据"}],...(last&&first!==last?{[last]:[]}:{})})}
          onChange={e=>{setRaw(e.target.value);setFileName("");setFileError("")}}/></label></details>}
      <details className="iu-wide" open={!local||undefined}><summary>{local?"附加提示词（选填）":"本次提示词"}</summary>
        <label>提示词（选填）<textarea className="input" rows={2} value={prompt} placeholder="填写本轮使用的规则、正反例或修订说明" onChange={e=>setPrompt(e.target.value)}/></label>

      </details>
      <div className="iu-wide iu-head"><span className="iu-muted">{data.assisted?"日常辅助不计入一致性。":data.self_supplied?"请核对是否已用其他格式或交互单元校准过本批材料。":"请核对其他录制是否为同一材料的副本，以及录音或对话时间是否有变化。"}</span>
        <div className="row-actions">
        <button className="btn btn-sm btn-primary" onClick={submit} disabled={!!issue||(local&&(!model.trim()||!raw.trim()))}>{local?(data.assisted?"导入辅助结果":"保存并对照"):"预览发送内容"}</button></div></div>
      </>}
    </fieldset>
    {ticket&&<Modal title={"外发文字至 "+ticket.model} width={760} busy={busy} onClose={()=>show(undefined)} footer={<>
      <button className="btn" data-initial-focus disabled={busy} onClick={()=>show(undefined)}>取消</button>
      <button className="btn btn-primary" disabled={busy} onClick={()=>save({...args,token:ticket.token,action:"model_confirm",confirm:true},
        ()=>{show(undefined);setPrompt("")}).finally(()=>show(undefined))}>{busy?"正在编码…":"确认发送并编码"}</button></>}>
      <p>{ticket.endpoint}</p><p>本次向服务商发送 {args.last-args.first+1} 个单元的文字，可能产生费用，以服务商账单为准。请核对授权并确认内容已脱敏。不会附加视频或人工编码。</p>
      {data.assisted&&<p>已按学生和任务合并同一轮的已关联文字。时间相对每轮起点，请核对全部内容。</p>}
      <pre className="iu-preview">{ticket.text}</pre></Modal>}
  </>;
}

export function compareBatches(data:Sheet,batch:Batch,reference:string){
  const group=data.assisted||batchWarning(data,batch)?[]:data.runs.filter(r=>r.stats&&r.purpose===batch.purpose&&!batchWarning(data,r)&&
    r.sample.length===batch.sample.length&&r.sample.every((key,i)=>key===batch.sample[i]));
  const bestScore=Math.max(...group.map(r=>r.stats.overall));
  const best=group.filter(r=>r.stats.overall===bestScore);
  const complete=group.every(r=>r.cost!=null);
  const minCost=Math.min(...group.map(r=>r.cost??Infinity));
  const middle=complete?group.filter(r=>r.cost!>minCost&&r.stats.overall<bestScore&&!group.some(other=>
    (other.cost!<r.cost!&&other.stats.overall>=r.stats.overall)||
    (other.cost===r.cost&&other.stats.overall>r.stats.overall))):[];
  const valid=!!reference.trim()&&Number(reference)>=0&&Number(reference)<=100;
  const qualified=complete&&valid?group.filter(r=>r.stats.overall>=Number(reference)/100):[];
  const minimum=Math.min(...qualified.map(r=>r.cost??Infinity));
  const cheapest=qualified.filter(r=>r.cost===minimum);
  return {group,best,complete,middle,valid,cheapest};
}

function Comparison({data,batch}:{data:Sheet;batch:Batch}){
  const [reference,setReference]=useState("");
  const {group,best,complete,middle,valid,cheapest}=compareBatches(data,batch,reference);
  if(group.length<2)return null;
  const show=(runs:Batch[])=>runs.map(r=>r.model+"（第 "+(data.runs.indexOf(r)+1)+" 批，"+
    matchRate(r.stats.overall)+(r.cost==null?"，未填费用":"，"+r.cost+" 元")+"）").join("、");
  return <section className="iu-note">
    <h3>{new Set(group.map(r=>r.model)).size>1?"不同模型编码对比":"同一模型编码对比"} · {group.length} 批</h3>
    <p>{purposeName(batch.purpose)} · {sampleName(batch)}。以全部抽样单元为分母，未返回的单元计入分母。</p>
    <p>编码完全一致率最高　{show(best)}</p>
    {complete?<><p>兼顾费用与一致率　{show(middle)||"没有独立的折中批次"}</p>
      <details><summary>折中批次怎么算</summary>排除最低价和最高一致率两端。如果有其他批次一致率不低、费用不高，且至少一项更好，就排除该批次。</details>
      <label>试编参考线（%，按未舍入的一致率判断）<input type="number" className="input" min="0" max="100" step="any"
        placeholder="由研究者设定" value={reference} onChange={e=>setReference(e.target.value)}/></label>
      {reference&&<p>{valid?"达到参考线且费用最低　"+(show(cheapest)||"没有达标批次"):"请输入 0 到 100 之间的百分数。"}</p>}</>:
      <p>部分批次未填费用，补齐后再比较成本。</p>}
  </section>;
}

export function billAmount(text:string){
  const raw=text.trim(),value=Number(raw);
  if(!/^(?:\d+\.?\d*|\.\d+)$/.test(raw)||!Number.isFinite(value)||value>1000000)return null;
  if(value===0&&/[1-9]/.test(raw))return null;
  return value;
}

export function expenseSummary(runs:Batch[]){
  const amounts=runs.flatMap(r=>r.cost==null?[]:[r.cost]);
  const sum=amounts.reduce((a,b)=>a+b,0);
  return {missing:runs.length-amounts.length,recorded:amounts.length?Number(sum.toPrecision(14)):null};
}

function sampleName(run:Batch){
  return "单元 "+(run.sample.length===1?run.sample[0]:run.sample[0]+"–"+run.sample.at(-1));
}

function Expenses({data,batch,busy,save}:{data:Sheet;batch:Batch;busy:boolean;save:Save}){
  const [run,choose]=useState<Batch>(),[raw,enter]=useState("");
  const {missing,recorded}=expenseSummary(data.runs);
  const amount=billAmount(raw);
  const close=()=>{choose(undefined);enter("")};
  return <details className="iu-tools">
    <summary>批次与费用</summary>
    <p>{recorded==null?"尚未登记金额":"本版本已登记 "+recorded+" 元"}　未登记 {missing} 批</p>
    <p className="iu-muted">仅记录服务商账单，不会付款。导入已有结果时，可登记生成这批结果的历史费用。未知金额留空，未登记的批次不计入合计。</p>
    <div className="iu-scroll"><table className="table">
      <thead><tr><th>批次与来源</th><th>样本</th><th>{data.assisted?"已返回":"编码完全一致率"}</th><th>提示词</th><th>账单金额（元）</th></tr></thead>
      <tbody>{data.runs.map((r,i)=><tr key={r.id} className={r===batch?"iu-current":""}>
        <td>第 {i+1} 批 · {r.model} · {r.provider}<br/>{new Date(r.at).toLocaleString()}</td>
        <td>{purposeName(r.purpose)} · {sampleName(r)}</td>
        <td>{data.assisted?Object.keys(r.answers).length+" / "+r.sample.length:matchRate(r.stats.overall)}</td>
        <td>{r.prompt?<details><summary>展开</summary>{r.prompt}</details>:"—"}</td>
        <td>{r.cost??<div className="row-actions"><button className="btn btn-sm" disabled={busy} onClick={()=>choose(r)}>登记费用</button></div>}</td>
      </tr>)}</tbody>
    </table></div>
    {!data.assisted&&!batchWarning(data,batch)&&<Comparison data={data} batch={batch}/>}
    {run&&<Modal title="登记服务商账单" busy={busy} onClose={close} footer={<>
      <button className="btn" disabled={busy} onClick={close}>取消</button>
      <button className="btn btn-primary" disabled={busy||amount==null}
        onClick={()=>save({action:"cost",run:run.id,cost:amount},close)}>确认登记{amount!=null?" "+amount+" 元":""}</button></>}>
      <p>第 {data.runs.indexOf(run)+1} 批 · {run.model} · {sampleName(run)}</p>
      <label>实际金额（元）<input className="input" inputMode="decimal" value={raw} disabled={busy} onChange={e=>enter(e.target.value)}/></label>
      {raw&&amount==null&&<p role="alert">请输入 0 至 1000000 之间的十进制金额。</p>}
      <p>每批只能登记一次。此操作不会付款，也不会再次调用模型。</p>
    </Modal>}
  </details>;
}

function Results({data,batch,busy,save,children}:{data:Sheet;batch:Batch;busy:boolean;save:Save;children:ReactNode}){
  const {route,navigate}=useApp();
  const s=batch.stats;
  const queue=reviewQueue(batch);
  const missing=s?s.total-s.paired:batch.sample.filter(id=>!(id in batch.answers)).length;
  const differences=s?.detail.filter(x=>!x.match)??[];
  const [diff,filter]=useState(differences.length>0&&!route.params.has("all"));
  const warning=data.assisted?"":batchWarning(data,batch);
  const link="agreement?set="+data.set_id;
  const pending=queue[0];
  function describe(events?:Coding[]){
    if(!events)return "未返回";
    const codes=Array.from(new Set(events.flatMap(e=>e.codes)));
    return codes.map(code=>data.book.find(x=>x.id===code)?.label||code).join("、")||"无编码";
  }
  const review=(id:string)=>navigate("units?set="+data.set_id+"&run="+batch.id+"&unit="+id+(diff?"":"&all=1"));
  const validation=!warning&&batch.purpose==="校准"&&availableRanges(data,"验证")!=="无"&&!data.runs.some(r=>r.purpose==="验证");
  const name=(r:Batch,i:number)=>("第 "+(i+1)+" 批 · "+r.model+" · "+purposeName(r.purpose)+" · "+sampleName(r));
  return <>
    <div className="iu-head">
      {data.runs.length===1?<h2>{purposeName(batch.purpose)} · {batch.model}</h2>:<Choice className="input" aria-label="查看批次" value={batch.id}
        onChange={id=>navigate(link+"&run="+id)} disabled={busy}>
        {data.runs.map((r,i)=><option key={r.id} value={r.id}>{name(r,i)}</option>)}
      </Choice>}

    </div>
    {warning&&<p role="alert" className="iu-note">{warning}。本批仅供核对，不参与推荐。</p>}
    {data.assisted ? <p className="iu-outcome">辅助编码不计一致性。
      {missing>0&&<strong>AI 未返回 {missing} 个单元的结果。</strong>}</p> :
      <div className="iu-scroll"><table className="table trial-counts" aria-label="人工与 AI 编码对比">
        <thead><tr><th>参与比较的单元</th><th>完全一致</th><th>不一致</th><th>AI 未返回</th></tr></thead>
        <tbody><tr><td>{s.total}</td><td>{s.exact}</td><td>{s.paired-s.exact}</td><td>{missing}</td></tr></tbody>
      </table></div>}
    {!data.assisted&&<p className="iu-verdict" role="status">
      <strong>{batch.purpose==="校准"?"校准样本一致率":"AI 编码准确率"} {matchRate(s.overall)}</strong> · {verification(data,batch)}
      {missing>0&&<span className="iu-muted">　未返回的单元计入总数</span>}
    </p>}
    {!data.assisted&&<p className="iu-muted">{data.book_version && "编码表 "+data.book_version+" · "}以人工独立编码为准。{batch.purpose==="验证"&&"参考线 89%，目标 90%。"}</p>}
    {pending?<div className="iu-pending">
      <div className="iu-head">
        <h3>单元 {pending} · {batch.reviews[pending]?.status==="草稿"?"继续草稿":data.assisted?"待复核":"待核对"}</h3>
        {queue.length>1&&<span className="iu-muted">共 {queue.length} 个待办</span>}
      </div>
      <div className="iu-compare">
        {!data.assisted&&<div><span className="iu-muted">人工编码</span><strong>{describe(data.human[pending])}</strong></div>}
        <div><span className="iu-muted">AI 编码</span><strong>{describe(batch.answers[pending])}</strong></div>
      </div>
      <div className="iu-head">
        <span className="iu-muted">复核不会改写原始结果。</span>
        <button className="btn btn-primary" onClick={()=>review(pending)}>{data.assisted?"继续复核":"核对差异"}</button>
      </div>
    </div>:validation?<div className="iu-head iu-action">
      <p>本批已无待核对差异。<br/><span className="iu-muted">规则确定后，可用剩余单元做独立验证。</span></p>
      <button className="btn btn-primary" onClick={()=>navigate(link+"&run="+batch.id+"&new=validate")}>选择验证样本</button>
    </div>:<p className="iu-muted">{data.assisted?"本批复核完毕。":"本批已无待核对差异。复核不会改写原始统计。"}</p>}
    <details className="iu-tools iu-breakdown" open={route.params.has("all")||undefined}>
      <summary>逐条对比</summary>
      <div className="iu-head">
      <span className="iu-muted">{sampleName(batch)}</span>
      {!!differences.length&&<label><input type="checkbox" checked={diff} onChange={e=>filter(e.target.checked)}/> 仅看差异和缺失（{differences.length}）</label>}</div>
    <div className="iu-scroll iu-rows"><table className="table">
      <thead><tr><th>单元</th>{!data.assisted&&<th>人工编码</th>}<th>AI 编码</th>{!data.assisted&&<th>差异</th>}<th>确认状态</th></tr></thead>
      <tbody>{(data.assisted?batch.sample.map(id=>({id,match:true,missing:false,lost:[],extra:[]})):diff?differences:s.detail).map(x=>
        <tr key={x.id}><td>{x.id===queue[0]?"单元 "+x.id:
          <button className="link-btn" aria-label={"回看单元 "+x.id} onClick={()=>review(x.id)}>单元 {x.id}</button>}</td>{!data.assisted&&<td>{labels(data.human[x.id])}</td>}
          <td>{labels(batch.answers[x.id])}</td>
          {!data.assisted&&<td>{x.missing?"未返回":x.match?"一致":[x.lost.length?"AI 漏判 "+x.lost.join("、"):"",x.extra.length?"AI 多判 "+x.extra.join("、"):""].join(" ")}</td>}
          <td>{batch.reviews[x.id]?.status??(x.match&&!data.assisted?"可选复核":"待复核")} {batch.reviews[x.id]?.cause}</td>
        </tr>)}</tbody>
    </table></div>
    </details>
    {!data.assisted&&<details className="iu-tools"><summary>一致率、逐指标统计与计算说明</summary>
      <div className="iu-stats">{[["已配对",s.paired+" / "+s.total],["未返回",s.total-s.paired],["编码完全一致率",matchRate(s.overall)],["已配对一致率",matchRate(s.agreement)]].map(([k,v])=>
        <div key={k}><span>{k}</span><strong>{v}</strong></div>)}</div>
    <p className="iu-muted">返回覆盖率 {pct(s.paired/s.total)}。完全一致 {s.exact} 个，全样本分母 {s.total}，已配对分母 {s.paired}。逐指标仅统计已配对单元，同一单元内重复标签计一次。分母为零时显示 —。</p>
    <div className="iu-scroll"><table className="table"><thead><tr>{["指标","人工与 AI 均识别","AI 漏判","AI 多判","人工与 AI 均未选择","精确率","召回率","F1","Kappa"].map(x=><th key={x}>{x}</th>)}</tr></thead>
      <tbody>{s.metrics.map(m=><tr key={m.code}><td>{m.code} {data.book.find(x=>x.id===m.code)?.label}</td>
        {[m.tp,m.fn,m.fp,m.tn,pct(m.precision),pct(m.recall),pct(m.f1),m.kappa?.toFixed(3)??"—"].map((x,i)=><td key={i}>{x}</td>)}</tr>)}</tbody>
    </table></div>
    </details>}
    <MoreActions data={data} batch={batch} primary={!queue.length&&!validation}>
      <div className="row-actions">
      <button className="btn btn-sm" disabled={busy} onClick={()=>navigate(link+"&run="+batch.id+"&new=1")}>{data.assisted?"新增辅助批次":"新增对照"}</button>
      </div>
      <Expenses data={data} batch={batch} busy={busy} save={save}/>
      {children}
    </MoreActions>
  </>;
}

export function taskStage(mode:Mode,data:Sheet|null|undefined,params:URLSearchParams):Mode|"empty"|"begin"{
  if(mode==="prepare")return "prepare";
  if(!data)return "empty";
  if(data.segmentation_only)return "begin";
  if(mode==="units"&&(params.has("run")||params.has("unit")||params.has("read")))return "units";
  if(mode==="agreement"||data.locked||data.assisted)return "agreement";
  return "units";
}

function SavedUnits({data,selector,latest}:{data:Sheet;selector:ReactNode;latest:boolean}){
  const {navigate}=useApp();
  const [index,pick]=useState(0);
  return <section className="card iu-panel">
    <div className="iu-head"><h2>已划分 {data.units.length} 个交互单元</h2>{selector}</div>
    <Timeline data={data} index={index} pick={pick}/>
    {data.reason&&<p className="iu-muted">调整原因　{data.reason}</p>}
    <div className="iu-head"><div className="row-actions">
      <button className="btn btn-sm" onClick={()=>navigate("prepare?set="+data.set_id+"&edit=1")}>调整划分</button>
      <button className="btn btn-sm" onClick={()=>navigate("prepare?new=1")}>新建划分</button>
    </div>
    {latest?<button className="btn btn-primary" onClick={()=>navigate(studentPath(data.task_id,{set_id:data.set_id,unit:data.units[index].id}))}>查看学生分析</button>:
      <span className="iu-muted">正在查看历史划分。学生分析使用最新版本。</span>}</div>
  </section>;
}

function TrialSources({ws}:{ws:Workspace}){
  const {navigate}=useApp();
  const uploads=ws.uploads??[];
  const [selected,select]=useState(uploads[0]?.set_id);
  const [version,choose]=useState(ws.versions[0]?.set_id);
  return <section className="card iu-panel">
    <h2>选择试编码资料</h2>
    <div className="iu-head">
      <div><p className="iu-muted">文字或表格，可包含人工编码。</p></div>
      <button className="btn btn-primary" onClick={()=>navigate("units?source=upload")}><IconUpload size={16}/>上传研究资料</button>
    </div>
    <div className="iu-head iu-tools">
      <div><p className="iu-muted">{ws.data?"使用已划分的交互单元。":"当前材料组还没有已确认的划分，可先前往交互单元划分。"}</p></div>
      {ws.versions.length>1&&<Choice aria-label="已有交互单元版本" className="input" value={version} onChange={choose}>
        {ws.versions.map((v,i)=><option key={v.set_id} value={v.set_id}>{"版本 "+(ws.versions.length-i)+" · "+new Date(v.created_at).toLocaleString()+(v.count?" · "+v.count+" 个单元":"")}</option>)}
      </Choice>}
      <button className="btn" onClick={()=>navigate(version?"units?set="+version:"units?source=existing")}>选择交互单元</button>
    </div>
    {!!uploads.length&&<div className="iu-head iu-tools">
      <Choice aria-label="自备试编记录" className="input" value={selected} onChange={select}>
        {uploads.map(v=><option key={v.set_id} value={v.set_id}>{new Date(v.created_at).toLocaleString()+" · "+v.count+" 条 · "+v.set_id.slice(-6)}</option>)}
      </Choice>
      <button className="btn btn-sm" onClick={()=>navigate("units?set="+selected)}>继续自备试编</button>
    </div>}
  </section>;
}

function TrialUpload({url,save,busy,supported}:{url:string;save:Save;busy:boolean;supported:boolean}){
  const {state,navigate}=useApp();
  const picker=useRef<HTMLInputElement>(null);
  const [loading,wait]=useState(false),[error,fail]=useState(""),[confirm,ask]=useState(false);
  const [view,show]=useState<Preview & {name:string; input:Input}>();
  const data=view?.preview;
  const disabled=loading||busy;
  async function inspect(file:File){
    show(undefined);fail("");wait(true);
    try{
      if(!file.size||file.size>4*1024**2)throw new Error("请选择非空且不超过 4 MB 的文件。");
      const format=file.name.split(".").pop()?.toLowerCase();
      const encoded=await new Promise<string>((resolve,reject)=>{
        const reader=new FileReader();
        reader.onload=()=>resolve(String(reader.result).split(",")[1]);
        reader.onerror=()=>reject(new Error("无法读取文件，请重新选择。"));
        reader.readAsDataURL(file);
      });
      const input={file:encoded,format,book_version:state!.active_book};
      const result=await postJsonRaw<Preview>(url,{action:"trial_preview",...input});
      show({...result,name:file.name,input});
    }catch(e){fail(e instanceof Error?e.message:"无法预览资料")}finally{wait(false)}
  }
  return <section className="card iu-panel">
    <div className="iu-head"><h2>上传研究资料</h2>
      <button className="btn btn-sm" disabled={disabled} onClick={()=>navigate("units")}>返回选择资料</button></div>
    {!supported?<p className="iu-note" role="alert">当前服务版本不支持上传自备资料。请保存工作，等任务结束后重启行迹并刷新页面。已有交互单元仍可使用。</p>:
      state!.demo?<><p>虚构示例不接收研究资料，请打开自己的会话。</p>
      <button className="btn btn-primary" onClick={()=>navigate("home")}>选择研究会话</button></>:
      !state!.book.length?<><p>先启用本次试编的编码表，再上传资料。</p>
      <button className="btn btn-primary" onClick={()=>navigate("codebook")}>前往编码体系</button></>:<>
    <p>当前编码表 {state!.active_book} · {state!.book.length} 个指标</p>
    <div className="iu-muted">
      <p>预览不会保存资料。确认开始后，正文和人工编码会保存在当前会话的本机试编记录中。</p>
      <p>TXT、Markdown 用空行分隔单元。CSV、XLSX 首张表每行一个单元，列名为「材料」，可加「人工编码」。</p>
      <p>人工编码填写指标编号，多个编号用顿号分隔。留空表示待编，填「无编码」表示明确无匹配。文字和 CSV 请用 UTF-8。最多 4 MB、2000 条。</p>
    </div>
    <div className="row-actions iu-import">
      <input ref={picker} type="file" hidden accept=".txt,.md,.csv,.xlsx" onChange={e=>{
        const file=e.target.files?.[0];e.target.value="";if(file)void inspect(file);
      }}/>
      <button className={data?"btn btn-sm":"btn btn-primary"} disabled={disabled} onClick={()=>picker.current?.click()}>
        <IconUpload size={16}/>{loading?"正在预览…":data?"更换文件":"选择文件"}</button>
      {view&&<span className="iu-note">{view.name}</span>}
    </div>
    {error&&<p role="alert" className="iu-note">{error}</p>}
    {data&&view&&<>
      <div className="iu-head"><h3>共 {data.units.length} 条 · 已带入 {Object.keys(data.human).length} 条人工编码</h3>
        <button className="btn btn-primary" disabled={disabled} onClick={()=>ask(true)}>开始试编码</button></div>
      <div className="iu-evidence">{data.units.map(u=><article key={u.id}>
        <strong>单元 {u.id} · {data.human[u.id]?labels(data.human[u.id]):"待编码"}</strong><p>{u.records[0].text}</p>
      </article>)}</div>
      {confirm&&<Modal title="确认开始自备试编" busy={busy} onClose={()=>ask(false)} footer={<>
        <button className="btn" onClick={()=>ask(false)}>取消</button>
        <button className="btn btn-primary" disabled={busy} onClick={()=>save({...view.input,action:"trial_start",fingerprint:view.fingerprint},
          key=>navigate("units?set="+key,{replace:true,force:true}))}>确认开始</button></>}>
        <p>将在当前会话的本机试编记录中保存 {data.units.length} 条正文及已填的人工编码。原文件不加入材料库，不调用 AI。请确认人工判断是独立完成的，开始后仍可核对和修改，锁定后生效。</p>
      </Modal>}
    </>}
    </>}
  </section>;
}

export function UnitsPage({mode}:{mode:Mode}){
  const {state,route,navigate,toast,studentLabel}=useApp();
  const [ws,set]=useState<Workspace>(),[error,fail]=useState(""),[busy,wait]=useState(false);
  const [fork,askFork]=useState(false),[assisted,setAssisted]=useState(false);
  const params=route.params;
  const url="/api/v1/sessions/"+encodeURIComponent(state!.id)+"/units";
  useEffect(()=>{
    let active=true;
    if(state!.id)getJson<Workspace>(url+"?set_id="+encodeURIComponent(params.get("set")||""))
      .then(w=>{if(active)set(w)}).catch(e=>{if(active)fail(e.message)});
    return ()=>{active=false};
  },[url,params.get("set")]);
  const data=ws?.data;
  const choosing=mode==="units"&&!params.size;
  const uploading=mode==="units"&&params.get("source")==="upload";
  const stage=taskStage(mode,data,params);
  const requested=data?.runs.find(x=>x.id===params.get("run"));
  const batch=requested??data?.runs.at(-1);
  const creating=!batch||params.has("new");
  const ready=data?.locked||data?.assisted;
  const preparing=stage==="prepare";
  const editing=params.has("new")||params.has("edit");
  const assistedOnly=mode==="units"&&stage==="agreement"&&data?.assisted;
  const isAssisted=!choosing&&!uploading&&(stage==="begin"?mode==="agreement":!!data?.assisted&&!assistedOnly);
  const steps=isAssisted?["AI 编码","辅助复核"]:["人工编码","AI 对照","核对结果"];
  const current=stage==="units"?(requested?steps.length-1:0):
    !ready?0:creating?steps.length-2:steps.length-1;
  const save:Save=async(body,after)=>{
    wait(true);
    try{
      const response=await postJsonRaw<{set_id:string}>(url,{set_id:data?.set_id,revision:data?.revision,...body});
      if(body.action==="trial_start"){after?.(response.set_id);return}
      const next=await getJson<Workspace>(url+"?set_id="+response.set_id);
      set(next);
      after?.(response.set_id);
      if(body.action==="model_confirm"||body.action==="import"){
        navigate("agreement?set="+response.set_id+"&run="+next.data!.runs.at(-1)!.id,{force:true,replace:true});
      }
      toast("已保存","ok");
    }catch(e){toast(e instanceof Error?e.message:"请求失败","err")}finally{wait(false)}
  };
  const selector=data&&(ws.versions.length>1?<Choice aria-label="单元版本" className="input" value={data.set_id} disabled={busy}
    onChange={key=>navigate((preparing?"prepare":"units")+"?set="+key)}>{ws.versions.map((v,i)=>
      <option key={v.set_id} value={v.set_id}>{"版本 "+(ws.versions.length-i)+" · "+new Date(v.created_at).toLocaleString()}</option>)}</Choice>:<span>版本 1</span>);
  const versions=data&&(
        <details className="iu-tools"><summary>编码版本</summary>
          <div className="iu-head">{selector}
            <div className="row-actions">
              {data.locked&&stage!=="units"&&<button className="btn btn-sm" onClick={()=>navigate("units?set="+data.set_id+"&read=1")}>查看人工编码</button>}
              <button className="btn btn-sm" disabled={!state!.book.length||busy} onClick={()=>askFork(true)}>沿用单元重编</button>
            </div>
          </div>
          <p>{data.units.length} 个单元 · 编码表 {data.book_version||"未启用"}</p>
        </details>
  );
  return <div className="page iu">
    <div className="page-head"><div><h1 className="page-title">{preparing?"交互单元划分":isAssisted?"辅助编码":"试编码"}</h1>
      {state!.id&&<p className="page-desc">{studentLabel} · {state!.task} · 材料组 {state!.take_no||1}{data?.self_supplied&&" · 自备资料"}</p>}</div>
    {data&&!choosing&&!uploading&&!preparing&&!assistedOnly&&stage!=="begin"&&<ol className="iu-steps" aria-label={isAssisted?"辅助流程":"试编流程"}>
      {steps.map((step,i)=><li key={step} aria-current={i===current?"step":undefined}>
        {i>0&&<IconChevronRight size={15}/>}<span>{step}</span>
      </li>)}
    </ol>}
      {data&&preparing&&editing&&<button className="btn btn-sm" disabled={busy} onClick={()=>navigate("prepare?set="+data.set_id)}>返回已保存划分</button>}
      {data&&!choosing&&!uploading&&!assistedOnly&&stage==="agreement"&&batch&&creating&&<button className="btn btn-sm" onClick={()=>navigate("agreement?set="+data.set_id+"&run="+batch.id)}>返回结果</button>}
    </div>
    {!state!.id?<button className="btn btn-primary" onClick={()=>navigate("home")}>先选择学生</button>:error?<p role="alert">{error}</p>:!ws?<p>正在读取本机记录…</p>:
      choosing?<TrialSources ws={ws}/>:uploading?<TrialUpload supported={Array.isArray(ws.uploads)} url={url} save={save} busy={busy}/>:
      preparing&&data?.self_supplied?<button className="btn" onClick={()=>navigate("prepare")}>自备资料仅供试编，返回交互单元划分</button>:
      preparing?(data&&!editing?<SavedUnits key={data.set_id} data={data} selector={selector} latest={data.set_id===ws.versions[0]?.set_id}/>:
        <Prepare key={url+"-"+params.get("set")} url={url} busy={busy} save={save} source={params.has("edit")?data??undefined:undefined}/>):
      !data?<section className="card iu-panel">
        <h2>还没有已确认的交互单元</h2>
        <p>先保存这名学生的交互单元，再用同一批单元对照人工与 AI 编码。</p>
        <div className="row-actions">
          <button className="btn btn-sm btn-primary" onClick={()=>navigate("prepare")}>前往交互单元划分</button>
          <button className="btn btn-sm" onClick={()=>navigate("units?source=upload")}>上传研究资料</button>
        </div>
      </section>:assistedOnly?<section className="card iu-panel">
        <div className="iu-head"><h2>当前版本用于辅助编码</h2>{selector}</div>
        <p>辅助编码不计入独立验证。请选用未看过 AI 编码建议的材料。</p>
        <div className="row-actions"><button className="btn btn-sm" onClick={()=>navigate("agreement?set="+data.set_id)}>查看辅助编码</button></div>
      </section>:stage==="begin"?<section className="card iu-panel">
        <div className="iu-head"><h2>已确认 {data.units.length} 个交互单元</h2>{!isAssisted&&selector}</div>
        <p>{isAssisted?"由 AI 先编码，再由人工复核。本版本不计入独立验证。":
          "先按当前编码体系独立定码并锁定，再逐单元比对 AI 原始编码。已看过 AI 编码建议的材料不能用作独立参照。"}</p>
        {!isAssisted&&<p className="iu-muted">AI 编码准确率按人工与 AI 编码完全相同的单元数除以抽取总数计算。参考线 89%，目标 90%。</p>}
        {state!.book.length?<div className="iu-head">
          <span>当前编码表 {state!.active_book} · {state!.book.length} 个指标</span>
          <button className="btn btn-primary" disabled={busy} onClick={()=>save({action:"begin",book_version:state!.active_book,assisted:isAssisted})}>
            {isAssisted?"开始辅助编码":"开始试编码"}</button>
        </div>:<div className="iu-head"><p>请先启用编码表。</p><button className="btn btn-primary" onClick={()=>navigate("codebook")}>前往编码体系</button></div>}
      </section>:
      <section className="card iu-panel">
        {!data.book.length&&<div className="iu-head iu-note">
          <p>这个版本只保存了过程记录。{state!.book.length?"沿用当前单元，使用已启用的编码表开始编码。":"请先启用编码表，再回来沿用这些单元。"}</p>
          {state!.book.length?<button className="btn btn-sm" disabled={busy} onClick={()=>askFork(true)}>使用当前编码表</button>:
            <button className="btn btn-sm" disabled={busy} onClick={()=>navigate("codebook")}>去编码体系</button>}
        </div>}
        {stage==="units"?<>
          <Bench data={data} save={save} busy={busy}/>
          <MoreActions data={data} batch={requested}>{versions}</MoreActions>
        </>:!ready?<>
          <p>已完成 {Object.keys(data.human).length} / {data.units.length} 个单元。独立完成人工编码并锁定后，再与 AI 编码结果对照。</p>
          <button className="btn btn-primary" onClick={()=>navigate("units?set="+data.set_id)}>继续人工编码</button>
        </>:creating?<>{!!data.book.length&&<Experiment data={data} models={ws.models} url={url} busy={busy} save={save}
          validation={!data.assisted&&params.get("new")==="validate"}/>}{versions}</>:
          <Results key={batch.id} data={data} batch={batch} busy={busy} save={save}>{versions}</Results>}
        {fork&&<Modal title="使用当前编码表另存版本" busy={busy} onClose={()=>askFork(false)}
          footer={<><button className="btn" onClick={()=>askFork(false)}>取消</button><button className="btn btn-primary" disabled={busy} onClick={()=>save(
          {action:"fork",assisted},key=>navigate((assisted?"agreement":"units")+"?set="+key))}>确认另存</button></>}>
          <p>保留证据与区间，采用当前编码表 {state!.active_book}，不复制旧判断。已看过建议的样本不能再视为盲编。</p>
          {!data.self_supplied&&<Purpose assisted={assisted} set={setAssisted}/>}</Modal>}
      </section>}
  </div>;
}
