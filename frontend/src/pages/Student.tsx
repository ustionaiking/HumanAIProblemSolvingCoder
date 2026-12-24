import {useEffect,useRef,useState} from "react";
import {getJson,postJson,postJsonRaw} from "../api/client";
import {useApp} from "../store";
import {Choice} from "../components/Choice";
import {rangeClock as time} from "../components/Timeline";
import {analysisPath,studentPath as link} from "../utils";
import {Bench,bindUnitPlayback,type Sheet,type Workspace} from "./Units";

type Clip={media_id:string;start:number;end:number};
type Source={session_id:string;take:number;set_id?:string;has_input?:boolean;files:{
  media_id:string;filename:string;state:string;linked?:boolean;kind:string}[]};
type Ref={session_id:string;take:number;set_id:string;revision:number;unit:string;run?:string;
  status:string;start:number;end:number;video?:Clip;audio?:Clip};
type Round={title:string;refs:Ref[];records:{t:number;take:number;actor:string;kind:string;text:string;
  source:string;available?:boolean;uncertain?:boolean;reversed?:boolean;cross?:boolean}[]};
type Task={task_id:string;name:string;sources:Source[];units:Round[]};
type Student={student_id:string;project_id:string;reviewer_id:string;task_id:string;tasks:Task[]};
const roles:Record<string,string>={student:"学生",ai:"AI",researcher:"实验员",unknown:"待核对"};
const kinds:Record<string,string>={chat:"对话",screen:"屏幕操作",audio:"口述"};
const url=(sid:string)=>"/api/v1/sessions/"+encodeURIComponent(sid);
const target=(r:Ref)=>r.set_id+"."+r.unit;
const pending=(r:Ref)=>["待定码","待复核","草稿"].includes(r.status);

export function mainRef(round:Round){
  const refs=round.refs;
  return refs.find(r=>r.status==="通过复核"||r.status==="不纳入")??
    refs.find(r=>r.status==="草稿")??refs.find(r=>!!r.run)??
    refs.find(r=>r.status==="已定码"||r.status==="待对照")??refs[0];
}

function Playback({clip,sid,video}:{clip:Clip;sid:string;video:boolean}){
  const el=useRef<HTMLMediaElement|null>(null);
  const [failed,fail]=useState(false);
  useEffect(()=>{if(el.current)return bindUnitPlayback(el.current,clip.start,clip.end)},[clip.start,clip.end]);
  const Player=video?"video":"audio";
  return <div><Player controls playsInline ref={v=>{el.current=v}} preload="metadata"
    onError={()=>fail(true)} src={url(sid)+"/media/"+encodeURIComponent(clip.media_id)}/>
    {failed&&<p role="alert">无法读取原件，请在材料中核对。</p>}</div>
}

export function StudentEvidence({round}:{round:Round}){
  return <div className="iu-evidence">
    <h3>交互过程</h3>
    {!round.records.length&&<p className="iu-muted">这段还没有文字记录，请核对原片。</p>}
    {round.records.map((x,i)=><article key={i}>
      <div><b>{roles[x.actor]||"待核对"} · {kinds[x.kind]||x.kind}</b>　<small>材料组 {x.take} · {time(x.t)}</small></div>
      <p>{x.text}</p><small>{x.source}{x.available===false?" · 仅保留历史快照，原件待核对":""}{x.reversed||x.uncertain?" · 消息顺序或归属待核对":""}{x.cross?" · 跨单元":""}</small>
    </article>)}
    {round.refs.map(r=>!r.video&&!r.audio?null:<details key={target(r)}>
      <summary>材料组 {r.take} · 回放 {time(r.start)} – {time(r.end)}</summary>
      {r.video&&<Playback video clip={r.video} sid={r.session_id}/>}
      {r.audio&&<Playback video={false} clip={r.audio} sid={r.session_id}/>}
    </details>)}
  </div>
}

export function StudentPage(){
  const {state,route,navigate,applyState,studentLabel,toast}=useApp();
  const [report,setReport]=useState<Student>(),[error,fail]=useState(""),[busy,wait]=useState(false);
  const [sheet,setSheet]=useState<Sheet>(),[readError,setReadError]=useState("");
  const sid=state!.id, params=route.params;
  const root=url(sid)+"/student-analysis?reviewer_id="+encodeURIComponent(state!.reviewer_id||"");
  const alive=useRef(true);
  useEffect(()=>{
    alive.current=true;
    let active=true;
    if(sid)getJson<Student>(root).then(v=>{if(active)setReport(v)}).catch(e=>{if(active)fail(e.message)});
    return ()=>{active=false;alive.current=false};
  },[root,sid]);
  const task=report?.tasks.find(t=>t.task_id===(params.get("task")||report.task_id))??report?.tasks[0];
  const units=task?.units??[];
  const selected=units.find(u=>u.refs.some(r=>target(r)===params.get("ref")))??units.find(u=>pending(mainRef(u)))??units[0];
  const index=units.indexOf(selected);
  const ref=selected?.refs.find(r=>target(r)===params.get("ref"))??(selected&&mainRef(selected));
  const endpoint=ref?url(ref.session_id)+"/units?"+new URLSearchParams({set_id:ref.set_id,reviewer_id:report!.reviewer_id}):"";
  useEffect(()=>{
    let active=true;
    setReadError("");
    if(endpoint)getJson<Workspace>(endpoint).then(w=>{
      if(!active)return;
      if(!w.data||w.data.revision!==ref.revision)throw Error("编码记录已更新，请刷新后核对。");
      setSheet(w.data);
    }).catch(e=>{if(active)setReadError(e.message)});
    return ()=>{active=false};
  },[endpoint,ref?.revision]);
  // Keep the final unsaved lock confirmation on the same interaction after a save.
  useEffect(()=>{
    if(task&&ref&&!params.has("tool")&&!params.has("ref"))navigate(link(task.task_id,ref),{replace:true});
  },[task?.task_id,ref?.set_id,ref?.unit,params]);
  // Enter a recording-only tool after the existing unsaved-changes guard has run.
  useEffect(()=>{
    const dest=params.get("tool"), source=task?.sources.find(s=>s.session_id===params.get("sid"));
    if(!dest||!source||!task||!report||!["runs","review","sources","prepare","units","agreement","codebook"].includes(dest))return;
    let active=true;
    const open=async()=>{
      const next=source.session_id===sid?state!:await postJson("/api/switch",{id:source.session_id,
        project_id:report.project_id,reviewer_id:report.reviewer_id});
      if(!active)return;
      if(next.id!==source.session_id||next.student_id!==report.student_id||next.project_id!==report.project_id||
         next.reviewer_id!==report.reviewer_id)throw Error("学生或复核者已变化，请重新选择。");
      if(next.id!==sid)applyState(next);
      let path:string=dest;
      if(dest==="runs"||dest==="review")path=analysisPath(next,dest);
      if((dest==="agreement"||dest==="units"||dest==="prepare")&&source.set_id){
        const run=params.get("batch");
        path+="?set="+source.set_id+(run?"&run="+encodeURIComponent(run):"");
      }
      navigate(path,{replace:true,force:true});
    };
    open().catch(e=>{if(active){toast(e.message,"err");navigate(link(task.task_id,ref),{replace:true})}});
    return ()=>{active=false};
  },[report,params,sid]);
  if(!sid)return <div className="page"><button className="btn btn-primary" onClick={()=>navigate("home")}>选择学生</button></div>;
  if(error)return <div className="page" role="alert">{error}</div>;
  if(!task||!report)return <div className="page">正在读取学生材料…</div>;
  const open=(source:Source|Ref,tool:string,force=false)=>{
    const [name,q]=tool.split("?"),batch=new URLSearchParams(q).get("run");
    navigate(link(task.task_id,ref)+"&"+new URLSearchParams({tool:name,sid:source.session_id,...(batch?{batch}:{})}),{force});
  };
  if(["runs","review","sources","prepare","units","agreement","codebook"].includes(params.get("tool")||"")&&task.sources.some(s=>s.session_id===params.get("sid")))return <div className="page">正在定位材料…</div>;
  const data=sheet&&ref&&sheet.set_id===ref.set_id&&sheet.revision===ref.revision?sheet:null;
  const save=async(body:Record<string,unknown>,after?:(key:string)=>void)=>{
    if(!data||busy)return;
    wait(true);
    try{
      await postJsonRaw(endpoint,{...body,set_id:ref.set_id,revision:data.revision,reviewer_id:report.reviewer_id});
      const [fresh,workspace]=await Promise.all([getJson<Student>(root),getJson<Workspace>(endpoint)]);
      if(!alive.current)return;
      setSheet(workspace.data??undefined);setReport(fresh);
      toast("已保存","ok");after?.(ref.set_id);
    }catch(e){toast(e instanceof Error?e.message:"保存失败，请刷新核对","err")}
    finally{if(alive.current)wait(false)}
  };
  const files=task.sources.flatMap(s=>s.files);
  const hasInput=task.sources.some(s=>s.has_input);
  const unused=files.filter(f=>!f.linked).length;
  const first=task.sources.find(s=>!s.set_id&&s.files.length)||task.sources[0];
  const start=Math.max(0,Math.min(index-2,units.length-5));
  const pick=(u:Round)=>navigate(link(task.task_id,mainRef(u)));
  const advance=(stay:boolean)=>{
    const next=!stay&&[...units.slice(index+1),...units.slice(0,index)].map(mainRef).find(pending);
    navigate(link(task.task_id,next||ref),{replace:true,force:true});
  };
  return <div className="page iu stu">
    <div className="page-head"><div><h1 className="page-title">{studentLabel} · 学生分析</h1>
      <p className="page-desc">{task.name} · {units.length} 个交互单元{files.length?" · "+files.length+" 份文件":""}{hasInput?" · 含导入或补录文字":""}
        {unused>0?" · "+unused+" 份未关联":""}</p></div>
      {report.tasks.length>1&&<Choice className="input" aria-label="切换任务" value={task.task_id}
        disabled={busy} onChange={id=>navigate(link(id))}>
        {report.tasks.map(t=><option key={t.task_id} value={t.task_id}>{t.name}</option>)}</Choice>}
    </div>
    <section className="card iu-panel">
      <details className="iu-tools"><summary>全部材料与来源</summary>
        <p className="iu-muted">每组显示最近一次确认的划分。只合并能核实为同一次发送的交互，时间按各自原片显示。早期版本可在交互单元划分中查看。</p>
        {task.sources.map(s=><div className="stu-source" key={s.session_id}>
          <h3>材料组 {s.take} · {s.set_id?"已划分":"待划分"}</h3>
          {s.files.map(f=><p key={f.media_id}>{f.filename} · {f.state==="missing"?"找不到原文件":f.state==="unaligned"?"请确认录音时间":f.linked?"已关联":"未关联"}</p>)}
          {s.has_input&&<p>另含直接导入的对话或人工补录</p>}
          <div className="row-actions">
            <button className="btn btn-sm" disabled={busy} onClick={()=>open(s,"sources")}>研究材料</button>
            {(s.set_id||s.files.length>0)&&<button className="btn btn-sm" disabled={busy} onClick={()=>open(s,"prepare")}>{s.set_id?"查看划分":"划分交互单元"}</button>}
            {s.files.some(f=>f.kind==="video"&&f.state==="ready")&&<button className="btn btn-sm" disabled={busy} onClick={()=>open(s,"runs")}>分析录屏</button>}
            <button className="btn btn-sm" disabled={busy} onClick={()=>open(s,"review")}>查看行为记录</button>
          </div></div>)}
      </details>
      {!selected?<><p>还没有确认的交互单元。可用对话划分，也可以按学生发送消息的时间手动划分。</p>
        <button className="btn btn-primary" onClick={()=>open(first,first.files.length?"prepare":"sources")}>{first.files.length?"划分交互单元":"导入材料"}</button></>:
      <div className="iu-grid">
        <aside className="iu-list" aria-label="学生交互单元">
          {units.length<=5&&<h3>交互单元</h3>}
          <Choice className={"input"+(units.length<=5?" stu-short":"")} aria-label="跳转交互单元" disabled={busy}
            value={String(index)} onChange={i=>pick(units[Number(i)])}>
            {units.map((u,i)=><option key={i} value={String(i)}>第 {i+1} 轮 · {mainRef(u).status} · {u.title.slice(0,24)}</option>)}</Choice>
          {units.slice(start,start+5).map((u,i)=><button className="iu-unit" key={target(u.refs[0])} disabled={busy}
            aria-pressed={selected===u} onClick={()=>pick(u)}><strong>第 {start+i+1} 轮 · {(selected===u?ref:mainRef(u)).status}</strong>
            <span>{u.title}</span></button>)}
        </aside>
        <StudentEvidence round={selected} key={target(ref)}/>
        <div className="stu-decision">
          {selected.refs.length>1?<details key={target(ref)}><summary>材料组 {ref.take} · 单元 {ref.unit} · 共 {selected.refs.length} 个来源</summary>
            <label>当前编辑的来源<Choice className="input" aria-label="当前编辑的来源" value={target(ref)}
            disabled={busy} onChange={id=>navigate(link(task.task_id,selected.refs.find(r=>target(r)===id)))}>
            {selected.refs.map(r=><option key={target(r)} value={target(r)}>材料组 {r.take} · 单元 {r.unit} · {r.status}</option>)}</Choice></label></details>:
            <p className="iu-muted">第 {index+1} 轮 · 材料组 {ref.take} · 单元 {ref.unit}</p>}
          {readError?<p role="alert">{readError}</p>:!data?<p>正在读取记录…</p>:data.segmentation_only?<><h2>交互资料已就绪</h2>
            <p>可直接逐轮查看。检验 AI 准确率时，须先独立完成人工编码。辅助编码只用于复核。</p>
            <div className="row-actions">
              <button className="btn btn-sm" disabled={busy} onClick={()=>open(ref,"units")}>前往试编码</button>
              <button className="btn btn-sm" disabled={busy} onClick={()=>open(ref,"agreement")}>进入辅助编码</button>
            </div></>:!data.book.length?
            <button className="btn btn-primary" onClick={()=>open(ref,"units")}>设置编码表</button>:
            !ref.run&&(data.locked||data.assisted)?<><p>本轮尚未加入 AI 对照批次。</p>
            <button className="btn btn-primary" onClick={()=>open(ref,"agreement")}>查看 AI 对照</button></>:
            <Bench key={target(ref)} data={data} busy={busy} save={save}
              focus={{unit:ref.unit,run:ref.run,advance,open:path=>open(ref,path)}}/>}
        </div>
      </div>}
    </section>
  </div>
}
