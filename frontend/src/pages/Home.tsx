import { reviewKey, reviewPoint, resumePath, fmtTime, reviewStatus } from "../utils";
import { Fragment, useEffect, useRef, useState } from "react";
import { uploadRoster, downloadFile, getJson, postJson, postJsonRaw } from "../api/client";
import { useApp } from "../store";
import { downloadBlob } from "../utils";
import { BatchAction, DeleteButton, Modal } from "../components/Modal";
import { NewSessionModal } from "../components/NewSessionModal";
import { IconRestore, IconTrash, IconArrowRight, IconClock, IconDownload, IconFolder, IconPlus, IconSearch } from "../components/Icons";

type Project = {pending?:number; project_id:string; name:string; student_count:number; session_count:number; has_demo:number; archived_at:string|null};
type Counts = {confirmed:number; pending:number; excluded:number; total:number};
type Take = Counts & {session_id:string; task:string; take_no:number; materials:number; version_no:number|null};
type Metric = {version:number; code:string; label:string; count:number};
type Student = Counts & {student_id:string; metrics:Metric[]; alias:string; group:string|null; sessions:Take[]; included:boolean};
type Summary = {students:number; sessions:number; included:number; confirmed:number; pending:number; mean:number|null};
type Report = {
  project_id:string; name:string; revision:string; summary:Summary; students:Student[];
  phase_conflicts?:{alias:string;session_id:string;event_id:string}[];
  evidence_conflicts?:{alias:string;session_id:string;event_id:string}[];
  groups:(Summary & {name:string|null})[];
  metrics:(Metric & {students:number})[];
};
const base = "/api/v1/projects";
const projectLink = (id:string) => "home?project="+encodeURIComponent(id);
const message = (e:unknown) => e instanceof Error ? e.message : "读取失败，请重试";

function useResource<T>(url:string) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState("");
  const [version, update] = useState(0);
  useEffect(() => {
    let active = true;
    setError("");
    getJson<T>(url).then(value => {if (active) setData(value)})
      .catch(err => {if (active) setError(message(err))});
    return () => { active = false };
  }, [url, version]);
  return {data, error, reload:() => update(x => x+1)};
}

export function HomePage() {
  const {route, state} = useApp();
  const id = route.params.get("project") ||
    (route.params.get("view")==="sessions" && !state?.demo ? state?.project_id : undefined);
  return <div className="page home-page">
    {id ? <ProjectPage key={id} id={id}/> : <ProjectList/>}
  </div>;
}

function ProjectList() {
  const {navigate, route, state, applyState, toast, refresh} = useApp();
  const [trash, setTrash] = useState(false);
  const {data,error,reload} = useResource<{items:Project[]}>(base+"?archived="+trash);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const form = route.params.get("new");
  const point=state && reviewPoint(state);
  const pending=state?.events.filter(e=>reviewStatus(e)==="pending").length||0;
  const projects = data?.items.filter(p => !!p.archived_at===trash && (!p.has_demo || p.student_count>0)) || [];
  useEffect(() => { input.current?.focus() }, [form]);

  const firstProject = !trash && !!data && !error && !projects.length;
  const newProject = <button className="btn btn-primary" onClick={() => {setName(""); setProblem(""); navigate("home?new=project")}}>
    <IconPlus size={16}/>新建项目
  </button>;
  async function create() {
    if (!name.trim() || busy) return;
    if (projects.some(p => p.name===name.trim())) {
      setProblem("已有同名项目，请从列表进入或换一个名称。"); return;
    }
    setBusy(true);
    try {
      const p = await postJsonRaw<Project>(base, {name:name.trim()});
      navigate(projectLink(p.project_id), {replace:true});
    } catch(e) {setProblem(message(e))} finally {setBusy(false)}
  }
  async function demo() {
    setBusy(true);
    try {
      applyState(await postJson("/api/demo", {}));
      navigate("review");
    } catch(e) {toast(message(e),"err")} finally {setBusy(false)}
  }
  return <>
    <div className="page-head">
      <div>
        <h1 className="page-title">{trash ? "项目回收站" : "项目管理"}</h1>
      </div>
    </div>
    {!trash && state?.id && <div className="project-resume">
      <div className="resume-info">
        <span className="resume-label"><IconClock size={16}/>上次打开</span>
        <strong>{state.project} / {state.student} · 第 {state.take_no||1} 次录制</strong>
        <span className="muted-note">{point?"上次停在 "+fmtTime(point.cursor,true)+" · ":""}草稿 {pending} 条</span>
      </div>
      <button className="btn btn-primary" onClick={() => navigate(resumePath(state))}>
        {pending?"继续复核":point||state.events.length?"继续工作":state.media?"选择分析范围":"查看材料"} <IconArrowRight size={14}/></button></div>}
    <section className="card sessions-card">
      <div className="directory-head">
        <h2 className="card-title">{trash ? "已删除项目" : "研究项目"}{data && !error && <span className="directory-count">{projects.length}</span>}</h2>
        <div className="head-actions">
          <BatchAction key={String(trash)} title={trash?"批量恢复项目":"批量删除项目"} disabled={busy || !!error}
            hint={trash?"所选项目将回到研究项目列表。":"移入回收站，可恢复。保留原始文件、学生、录制与复核记录。"}
            items={projects.map(p=>({id:p.project_id,label:p.name,detail:p.student_count+" 名学生 · "+p.session_count+" 次录制 · "+p.project_id.slice(-6)}))}
            run={p=>postJsonRaw(base+"/"+p.id+(trash?"/restore":"/archive"),{})}
            refresh={async()=>{reload();await refresh()}} />
          <button className="btn btn-sm" disabled={busy} onClick={()=>setTrash(!trash)}>{!trash && <IconTrash size={16}/>}{trash ? "返回项目" : "回收站"}</button>
          {!trash && <>
            <button className="btn" disabled={busy} onClick={demo}>查看示例</button>
            {!firstProject && newProject}
          </>}
        </div>
      </div>
      {error ? <button className="link-btn" onClick={reload}>{error} · 重试</button> :
        !data ? "正在读取项目…" : !projects.length ?
        <div className="project-empty"><span className="empty-icon"><IconFolder size={26}/></span><h2>{trash ? "回收站为空" : "暂无项目"}</h2>{!trash && newProject}</div> :
        <div className="table-wrap"><table className="table project-table">
          <thead><tr><th>项目名称</th><th>学生人数</th><th>录制次数</th>{!trash&&<th>草稿</th>}<th className="th-right">操作</th></tr></thead>
          <tbody>{projects.map(p => <tr key={p.project_id}>
            <td>{trash ? p.name : <button className="link-btn" onClick={() => navigate(projectLink(p.project_id))}><IconFolder size={17}/>{p.name}</button>}
              {projects.some(other => other.name===p.name && other!==p) && <small> · {p.project_id.slice(-6)}</small>}</td>
            <td className="td-strong">{p.student_count} 人</td><td>{p.session_count} 次</td>{!trash&&<td>{p.pending===undefined?"—":p.pending+" 条"}</td>}
            <td className="td-right"><span className="row-actions">{trash ? <button className="btn btn-sm" disabled={busy} onClick={async () => {
              setBusy(true);
              try {
                await postJsonRaw(base+"/"+p.project_id+"/restore", {});
                toast("项目已恢复"); reload(); await refresh();
              } catch(e) { toast(message(e),"err") } finally { setBusy(false) }
            }}><IconRestore size={16}/>恢复项目</button> :
              <DeleteButton title={`删除项目「${p.name}」`} disabled={busy}
                detail={`项目将移入回收站，可随时恢复。保留 ${p.student_count} 名学生、${p.session_count} 次录制及全部复核记录，原始文件不会删除。`}
                onDelete={async () => {
                  await postJsonRaw(base+"/"+p.project_id+"/archive", {});
                  toast("项目已移入回收站"); reload(); await refresh();
                }} />}</span></td>
          </tr>)}</tbody>
        </table></div>}
    </section>
    {form==="project" && <Modal title="新建项目" onClose={() => navigate("home",{replace:true})} busy={busy} dirty={!!name}
      footer={<button className="btn btn-primary" disabled={busy || !name.trim()} onClick={create}>创建项目</button>}>
      <label className="field"><span className="field-label">项目名称</span>
        <input className="input" ref={input} placeholder="例如：第二阶段实验" value={name} maxLength={80}
          onChange={e => {setName(e.target.value);setProblem("")}} /></label>
      {problem && <p role="alert" className="inline-error">{problem}</p>}
    </Modal>}
    {form==="student" && <NewSessionModal defaultProject="" sessions={[]} focusStudent
      onClose={() => navigate("home",{replace:true})} onCreated={() => {}}/>}
  </>;
}

function ProjectPage({id}:{id:string}) {
  const root = base+"/"+encodeURIComponent(id);
  const {state, applyState, toast, navigate, route, hidden, setHidden} = useApp();
  const {data:p, error, reload} = useResource<Report>(root+"/analysis");
  const [search, setSearch] = useState("");
  const [expanded, expand] = useState("");
  const [modal, setModal] = useState<"list"|"excel"|"new"|Student>();
  const [busy,setBusy] = useState(false);
  const analysis = route.params.get("tab")==="analysis";
  const [privateList,setPrivateList]=useState<Map<string,Identity>>();
  const [nameError,setNameError]=useState(false);
  useEffect(()=>{setSearch("")},[analysis,hidden]);
  useEffect(()=>{
    let active=true;
    setPrivateList(undefined);
    setNameError(false);
    if(analysis || hidden || !p?.students.length) return;
    postJsonRaw<Identity[]>(root+"/students/identities",{}).then(rows=>{
      if(active) setPrivateList(new Map(rows.map(row=>[row.student_id,row])));
    }).catch(()=>{if(active) setNameError(true)});
    return ()=>{active=false};
  },[root,p,analysis,hidden]);
  const section = useRef<HTMLElement>(null);
  const alive = useRef(true);
  useEffect(() => {alive.current=true; return () => {alive.current=false}}, []);
  useEffect(() => { section.current?.focus({preventScroll:true}); window.scrollTo(0,0) },[p,analysis]);

  async function open(t:Take) {
    setBusy(true);
    try {
      const next = await postJson("/api/switch",{id:t.session_id,project_id:id});
      if (!alive.current || next.project_id!==id) return;
      applyState(next);
      if(next.media && !reviewPoint(next) && localStorage.getItem(reviewKey(next))){
        toast("原片或选段有变化，请重新核对范围。");
        navigate("runs?analysis=1");
      }else navigate(resumePath(next));
    } catch(e) {toast(message(e),"err")} finally {setBusy(false)}
  }
  async function save() {
    if (!p) return;
    setBusy(true);
    try {
      const file = await downloadFile(root+"/analysis.xlsx?revision="+p.revision,"项目分析.xlsx");
      if (alive.current) downloadBlob(file.blob,p.name.replace(/[\\/:*?"<>|]/g,"_")+"-项目分析.xlsx");
    } catch(e) {toast(message(e),"err");reload()} finally {setBusy(false)}
  }
  if (error) return <button className="link-btn" onClick={reload}>{error} · 重试</button>;
  if (!p || p.project_id!==id) return <p>正在读取项目…</p>;
  const summary=p.summary;
  const details=analysis||hidden?undefined:privateList;
  const matches=p.students.filter(s => [s.alias,s.group||"",...(!details?[]:[details.get(s.student_id)?.name||"",details.get(s.student_id)?.number||"",details.get(s.student_id)?.batch||"",details.get(s.student_id)?.major||""])].some(x => x.toLowerCase().includes(search.trim().toLowerCase())));
  const person=typeof modal==="object" ? modal : undefined;
  const task=person?.sessions[0]?.task || "主体任务";
  const take=1+Math.max(0,...(person?.sessions.filter(t=>t.task===task).map(t=>t.take_no)||[]));
  return <>
    <div className="page-head">
      <div><button className="link-btn project-back" onClick={()=>navigate("home")}>← 研究项目</button>
        <h1 className="page-title">{p.name}</h1></div>
      <div className="head-actions">{analysis ?
        <><button className="btn" disabled={busy} onClick={reload}>刷新分析</button>
          <button className="btn btn-primary" disabled={busy} onClick={save}><IconDownload size={16}/>导出项目 Excel</button></> :
        <><button className="btn" onClick={()=>setModal("list")}>粘贴编号</button>
          <button className="btn" onClick={()=>setModal("excel")}>导入 Excel 名单</button>
          <button className="btn btn-primary" onClick={()=>setModal("new")}><IconPlus size={16}/>添加学生</button></>}</div>
    </div>
    <div className="project-tabs">
      <button aria-pressed={!analysis} onClick={()=>navigate(projectLink(id))}>学生名单 · {summary.students} 人</button>
      <button aria-pressed={analysis} onClick={()=>navigate(projectLink(id)+"&tab=analysis")}>项目分析</button>
    </div>
    <section className="card sessions-card" tabIndex={-1} ref={section} aria-label={analysis?"项目分析":"学生名单"}>
      {analysis && <Analysis report={p}/>}
      {p.students.length>0 && <div className="sessions-head">
        <h2 className="card-title">{analysis ? "学生明细 · 点击编号查看个人指标" : summary.sessions+" 次录制 · "+summary.pending+" 条草稿"}</h2>
        {!analysis && <>
          <BatchAction title="批量添加录制" disabled={busy} hint="为选中的学生各建一次空录制，沿用首个任务，新学生使用主体任务。"
            items={matches.map(s=>{
              const task=s.sessions[0]?.task || "主体任务";
              const take=1+Math.max(0,...s.sessions.filter(t=>t.task===task).map(t=>t.take_no));
              return {id:s.student_id,label:s.alias,detail:task+" · 第 "+take+" 次",task,take};
            })}
            run={item=>postJsonRaw(root+"/sessions",{student_id:item.id, task_name:item.task,take_no:item.take,keep_current:true})}
            refresh={reload}/>
          <BatchAction title="批量删除学生" disabled={busy}
            hint="仅列出当前筛选中没有录制的学生。名单记录及身份对照将永久删除，原始 Excel 文件不受影响。"
            items={matches.filter(s=>!s.sessions.length).map(s=>({id:s.student_id,label:s.alias,detail:s.group||""}))}
            run={item=>postJsonRaw(root+"/students/"+item.id+"/delete",{})}
            refresh={()=>{expand("");setPrivateList(undefined);reload()}}/>
        </>}
        {!analysis&&<button className="btn btn-sm" disabled={busy} onClick={()=>setHidden(!hidden)}>{hidden?"显示实名":"隐藏实名"}</button>}
        <div className="project-search"><IconSearch size={16}/><input className="input" aria-label="查找学生" placeholder={details?"搜索姓名、学号或编号":"搜索学生编号或分组"} value={search} onChange={e=>setSearch(e.target.value)}/></div>
      </div>}
      {!analysis&&!hidden&&nameError&&<button className="link-btn" onClick={reload}>姓名和学号读取失败，点击重试</button>}
      {!matches.length ? <p className="project-empty">{p.students.length?"没有匹配的学生":"暂无学生"}</p> :
        <div className="table-wrap"><table className="table project-table">
          <thead><tr><th>学生编号</th>{details&&<><th>姓名</th><th>学号</th></>}<th>分组</th><th>录制</th><th>通过复核的行为</th><th>草稿</th>
            <th>{analysis?"纳入分析":"复核进度"}</th><th className="th-right">操作</th></tr></thead>
          <tbody>{matches.map(s=>{
            const shown=expanded===s.student_id;
            const identity=details?.get(s.student_id);
            return <Fragment key={s.student_id}><tr>
              <td><button className="link-btn" aria-expanded={shown} onClick={()=>expand(shown?"":s.student_id)}>
                {shown?"▾":"▸"} {s.alias}</button></td>
              {details&&<><td>{identity?.name||"—"}</td><td>{identity?.number||"—"}</td></>}
              <td>{s.group||"—"}</td><td>{s.sessions.length} 次</td><td>{s.included?s.confirmed:"—"}</td><td>{s.pending}</td>
              <td>{analysis ? s.included?"已纳入":"未纳入" : s.total ? (s.total-s.pending)+" / "+s.total : s.sessions.length?"暂无行为":"未添加录制"}</td>
              <td className="td-right"><span className="row-actions">{s.sessions.length===1 ?
                <button className="btn btn-sm" disabled={busy} onClick={()=>open(s.sessions[0])}>{s.sessions[0].pending?"继续复核":s.sessions[0].materials?"查看记录":"导入材料"}</button> :
                s.sessions.length ? <button className="btn btn-sm" onClick={()=>expand(shown?"":s.student_id)}>{shown?"收起":"查看录制"}</button> :
                <button className="btn btn-sm" onClick={()=>setModal(s)}><IconPlus size={15}/>添加录制</button>}
                {!analysis && !s.sessions.length && <DeleteButton title={`删除学生「${s.alias}」`} disabled={busy}
                  detail="将永久删除该学生在本项目中的名单信息和身份对照，原始 Excel 文件不受影响。"
                  onDelete={async () => {
                    await postJsonRaw(root+"/students/"+s.student_id+"/delete", {});
                    expand(""); reload(); toast("已从名单删除");
                  }} />}</span></td>
            </tr>
            {shown && <tr><td className="project-takes" colSpan={details?9:7}>
              {identity&&(identity.major||identity.batch)&&<div>专业　{identity.major||"—"}　　批次　{identity.batch||"—"}</div>}
              {analysis && s.metrics.length>0 && <div><strong>个人指标</strong>
                {s.metrics.map(m=><span key={m.version+":"+m.code}>v{m.version} · {m.code} {m.label}　{m.count} 次</span>)}
              </div>}
              {s.sessions.map(t=><div key={t.session_id}>
                <strong>{t.task} · 第 {t.take_no} 次</strong>
                <span>{t.materials} 份材料 · {t.version_no?"编码表 v"+t.version_no:"未选编码表"} · 草稿 {t.pending} 条</span>
                <button className="btn btn-sm" disabled={busy} onClick={()=>open(t)}>{state?.id===t.session_id?"继续处理":t.pending?"继续复核":t.materials?"查看记录":"导入材料"}</button>
              </div>)}
              <button className="btn btn-sm" onClick={()=>setModal(s)}><IconPlus size={15}/>添加录制</button>
            </td></tr>}</Fragment>
          })}</tbody>
        </table></div>}
    </section>
    {modal==="excel" ? <ExcelRoster key={id} root={root} close={()=>setModal(undefined)}
      done={()=>{setPrivateList(undefined);setSearch("");reload()}}/> : modal==="list" ? <RosterModal root={root} close={()=>setModal(undefined)} done={reload}/> :
      modal && <NewSessionModal defaultProject={p.name} projectId={id}
        participant={person && {alias:person.alias,identity:[details?.get(person.student_id)?.name,details?.get(person.student_id)?.number].filter(Boolean).join(" · "),group:person.group,task,take}}
        sessions={p.students.flatMap(s=>s.sessions.map(t=>({...t,id:t.session_id,project:p.name,student:s.alias})))}
        onClose={()=>setModal(undefined)} onCreated={()=>navigate("sources")}/>}
  </>;
}

function Analysis({report:p}:{report:Report}) {
  const s=p.summary;
  return <>
    <div className="project-totals">
      {[["名单人数",s.students],["纳入人数",s.included],["通过复核的行为",s.confirmed],["人均通过复核的行为",s.mean??"—"],["草稿",s.pending]].map(([label,value])=>
        <div key={label}><span>{label}</span><strong>{value}</strong></div>)}
    </div>
    {!!p.phase_conflicts?.length && <details className="page-desc">
      <summary>阶段待核对 · {p.phase_conflicts.length} 条，已列入草稿，暂不计入指标</summary>
      <p>在对应录制的选段页核对阶段标记。原判断已保留，阶段匹配后重新计入。</p>
      {p.phase_conflicts.map(c=><p key={c.session_id+c.event_id}>{c.alias} · {c.session_id} · {c.event_id}</p>)}
    </details>}
    {!!p.evidence_conflicts?.length && <details className="page-desc">
      <summary>证据待核对 · {p.evidence_conflicts.length} 条，已列入草稿，暂不计入指标</summary>
      <p>全部有效支持证据已标为无关，请回到对应录制核对文字和行为判断。</p>
      {p.evidence_conflicts.map(c=><p key={c.session_id+c.event_id}>{c.alias} · {c.session_id} · {c.event_id}</p>)}
    </details>}
    {s.pending>0 && <p className="page-desc">仍有 {s.pending} 条草稿，结果可能变化。</p>}
    <details className="page-desc">
      <summary>统计口径</summary>
      <p>只统计通过复核的学生行为。同一行为有多个指标时只计一次。人均值按纳入人数计算。</p>
      <p>有通过复核的行为或全部行为均不纳入的学生计入分析。尚无行为或只有草稿的学生暂不计入。</p>
    </details>
    <div className="project-breakdown">
      <h2 className="card-title">指标统计</h2>
      {!p.metrics.length ? <p className="page-desc">本项目暂无通过复核的编码。</p> :
        <div className="table-wrap"><table className="table"><thead><tr>
          <th>编码表</th><th>代号</th><th>指标名称</th><th>出现次数</th><th>涉及人数</th>
        </tr></thead><tbody>{p.metrics.map(m=><tr key={m.version+":"+m.code}><td>v{m.version}</td>
          <td>{m.code}</td><td>{m.label}</td><td>{m.count}</td><td>{m.students}</td></tr>)}</tbody></table></div>}
    </div>
    {p.groups.some(g=>g.name) && <div className="project-breakdown">
      <h2 className="card-title">分组统计</h2>
      <div className="table-wrap"><table className="table"><thead><tr>
        <th>分组</th><th>名单人数</th><th>纳入人数</th><th>通过复核的行为</th><th>人均通过复核的行为</th><th>草稿</th>
      </tr></thead><tbody>{p.groups.map(g=><tr key={g.name||""}><td>{g.name||"未分组"}</td>
        <td>{g.students}</td><td>{g.included}</td><td>{g.confirmed}</td><td>{g.mean??"—"}</td><td>{g.pending}</td></tr>)}</tbody></table></div>
    </div>}
  </>;
}

function RosterModal({root,close,done}:{root:string;close:()=>void;done:()=>void}) {
  const [text,setText]=useState("");
  const [error,setError]=useState("");
  const [busy,setBusy]=useState(false);
  const {toast}=useApp();
  const lines=text.split(/\r?\n/).filter(line=>line.trim()).map(line=>line.split("\t").map(x=>x.trim()));
  if (["学生编号","匿名学生编号","匿名编号"].includes(lines[0]?.[0])) lines.shift();
  async function submit() {
    if (lines.some(row=>row.length>2 || !row[0])) {
      setError("请检查空编号或多余的列，只需学生编号和可选分组。"); return;
    }
    setBusy(true);
    try {
      const result=await postJsonRaw<{added:number}>(root+"/students", {items:lines.map(([alias,group_name])=>({alias,group_name}))});
      toast("已添加 "+result.added+" 名学生");
      done(); close();
    } catch(e) {setError(message(e))} finally {setBusy(false)}
  }
  return <Modal title="批量添加学生" subtitle="从 Excel 复制一列学生编号，可在第二列填写分组。每行一人，请勿粘贴姓名或真实学号。"
    onClose={close} busy={busy} dirty={!!text} footer={<button className="btn btn-primary" disabled={!lines.length||busy} onClick={submit}>添加 {lines.length} 名学生</button>}>
    <textarea className="input project-paste" aria-label="学生名单" placeholder={"S001\t实验组\nS002\t对照组"} value={text}
      onChange={e=>{setText(e.target.value);setError("")}}/>
    {error && <p role="alert" className="inline-error">{error}</p>}
  </Modal>;
}
type Identity={name:string|null;number:string|null;batch:string;major:string;alias:string;student_id:string};
type Preview={sheet:string;header:number;token:string;add:number;bind:number;skip:number;unbound:number;
  items:(Identity & {line:number;action:"add"|"bind"|"skip"})[]};

function ExcelRoster({root,close,done}:{root:string;close:()=>void;done:()=>void}) {
  const [file,setFile]=useState<File>();
  const [preview,setPreview]=useState<Preview>();
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [checked,setChecked]=useState(false);
  const {toast}=useApp();
  async function send(input:File,token?:string) {
    setBusy(true);setError("");setChecked(false);
    try {
      if(!/\.xlsx$/i.test(input.name)||input.size>5*1024*1024) throw new Error("请选择不超过 5 MB 的 .xlsx 文件");
      const result=await uploadRoster<Preview>(root+"/students/excel",input,token);
      if(!token) setPreview(result);
      else {
        toast("新增 "+result.add+" 人，关联 "+result.bind+" 人，跳过 "+result.skip+" 人");
        done(); close();
      }
    }catch(e){setPreview(undefined);setError(message(e))}finally{setBusy(false)}
  }
  return <Modal title="从 Excel 导入学生" width={820} busy={busy} onClose={close}
    subtitle="读取「汇总」或首张表，自动识别前 10 行中的表头。姓名、学号必填。批次、专业、学生编号、分组可选。"
    footer={<><button className="btn" disabled={busy} onClick={close}>取消</button>
      <button className="btn btn-primary" disabled={busy||!preview||!file||!checked||!(preview.add+preview.bind)}
        onClick={()=>file&&preview&&send(file,preview.token)}>{busy?"正在处理…":"确认导入"}</button></>}>
    <input type="file" accept=".xlsx" disabled={busy} aria-label="选择 Excel 学生名单" onChange={e=>{
      const f=e.target.files?.[0];e.target.value="";if(f){setFile(f);setPreview(undefined);void send(f)}
    }}/>
    {error&&<p className="inline-error" role="alert">{error}</p>}
    {preview&&<>
      <p className="page-desc">{file?.name} · {preview.sheet} · 第 {preview.header} 行表头</p>
      <p role="status">共 {preview.items.length} 人　新增 {preview.add}　关联已有 {preview.bind}　跳过 {preview.skip}</p>
      {preview.unbound>0&&<p>现有 {preview.unbound} 人未绑定学号。若名单中包含这些人，请在 Excel 填写原“学生编号”，避免重复建档。</p>}
      <div className="table-wrap" style={{maxHeight:"34vh",overflow:"auto"}}><table className="table">
        <thead><tr>{["行","编号","姓名","学号","批次","专业","操作"].map(x=><th key={x}>{x}</th>)}</tr></thead>
        <tbody>{preview.items.map(x=><tr key={x.line}><td>{x.line}</td><td>{x.alias}</td><td>{x.name}</td><td>{x.number}</td>
          <td>{x.batch||"—"}</td><td>{x.major||"—"}</td><td>{{add:"新增",bind:"关联",skip:"跳过"}[x.action]}</td></tr>)}</tbody>
      </table></div>
      {!!(preview.add+preview.bind)&&<label style={{display:"block",marginTop:12}}><input type="checkbox" checked={checked}
        onChange={e=>setChecked(e.target.checked)}/> 已核对编号和关联。实名资料将保存在项目数据库及完整备份中，分析报表仍用学生编号。</label>}
    </>}
  </Modal>;
}
