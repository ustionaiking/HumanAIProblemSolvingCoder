import { Fragment, useEffect, useRef, useState } from "react";
import { uploadRoster, downloadFile, getJson, postJson, postJsonRaw } from "../api/client";
import { useApp } from "../store";
import { downloadBlob } from "../utils";
import { BatchAction, DeleteButton, Modal } from "../components/Modal";
import { NewSessionModal } from "../components/NewSessionModal";
import { IconRestore, IconTrash, IconChevronRight, IconChevronDown, IconClock, IconDownload, IconFolder, IconPlus, IconSearch } from "../components/Icons";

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

function useProjectTools(disabled:boolean) {
  const [shown,setShown]=useState(false);
  const trigger=useRef<HTMLButtonElement>(null);
  const close=()=>setShown(false);
  const toggle=<button type="button" ref={trigger} className="btn" disabled={disabled}
    aria-expanded={shown} aria-controls={shown?"project-tools":undefined} onClick={()=>setShown(v=>!v)}>
    更多<IconChevronDown size={15}/></button>;
  function escape(event:React.KeyboardEvent) {
    if(shown && event.key==="Escape" && event.currentTarget.contains(event.target as Node)){
      close();
      trigger.current?.focus();
    }
  }
  return {shown,close,toggle,escape};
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
  const projects = data?.items.filter(p => !!p.archived_at===trash && (!p.has_demo || p.student_count>0)) || [];
  useEffect(() => { input.current?.focus() }, [form]);

  const tools=useProjectTools(busy);
  const firstProject = !trash && !!data && !error && !projects.length;
  const newProject = <button className="btn btn-primary" disabled={busy} onClick={() => {setName(""); setProblem(""); navigate("home?new=project")}}>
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
  function switchTrash() {
    tools.close();
    setTrash(!trash);
  }
  const demoButton=<button className="btn btn-sm" disabled={busy} onClick={demo}>查看示例</button>;
  const showActions=trash||tools.shown;
  return <div onKeyDown={tools.escape}>
    <div className="page-head">
      <h1 className="page-title">{trash ? "项目回收站" : "项目管理"}</h1>
      <div className="head-actions">
        {trash?<button className="btn" disabled={busy} onClick={switchTrash}>返回项目</button>:<>
          {state?.id&&<button className="btn" disabled={busy} title={state.project+" / "+state.student+" / "+state.task}
            onClick={()=>navigate("student")}><IconClock size={16}/>继续分析</button>}
          {tools.toggle}
          {newProject}
        </>}
      </div>
    </div>
    <section className="card sessions-card project-directory">
      {showActions&&<div className="project-tools" id="project-tools">
        {!trash&&<>
          <button className="btn btn-sm" disabled={busy} onClick={switchTrash}><IconTrash size={16}/>回收站</button>
          {!firstProject&&demoButton}
        </>}
        <BatchAction key={String(trash)} title={trash?"批量恢复项目":"批量删除项目"} disabled={busy || !!error}
          hint={trash?"所选项目将恢复到项目列表。":"项目移入回收站后可恢复，原始文件和复核记录保留。"}
          items={projects.map(p=>({id:p.project_id,label:p.name,detail:p.student_count+" 人 · "+p.session_count+" 次录制 · "+p.project_id.slice(-6)}))}
          run={p=>postJsonRaw(base+"/"+p.id+(trash?"/restore":"/archive"),{})}
          refresh={async()=>{reload();await refresh()}} />
      </div>}
      {error ? <button className="link-btn" onClick={reload}>{error} · 重试</button> :
        !data ? "正在读取项目…" : !projects.length ?
        <div className="project-empty"><span className="empty-icon"><IconFolder size={26}/></span><h2>{trash ? "回收站为空" : "暂无项目"}</h2>{!trash && demoButton}</div> :
        <div className="table-wrap project-scroll"><table className="table project-table project-list" aria-label={trash?"已删除项目":"研究项目"}>
          <thead><tr><th>项目名称</th><th>学生人数</th><th>录制次数</th>{!trash&&<th>待确认行为数</th>}{showActions&&<th className="th-right">操作</th>}</tr></thead>
          <tbody>{projects.map(p => <tr key={p.project_id}>
            <td>{trash ? p.name : <button className="link-btn" onClick={() => navigate(projectLink(p.project_id))}><IconFolder size={17}/>{p.name}</button>}
              {projects.some(other => other.name===p.name && other!==p) && <small> · {p.project_id.slice(-6)}</small>}</td>
            <td>{p.student_count}</td><td>{p.session_count}</td>{!trash&&<td>{p.pending??"—"}</td>}
            {showActions&&<td className="td-right"><span className="row-actions">{trash ? <button className="btn btn-sm" disabled={busy} onClick={async () => {
              setBusy(true);
              try {
                await postJsonRaw(base+"/"+p.project_id+"/restore", {});
                toast("项目已恢复"); reload(); await refresh();
              } catch(e) { toast(message(e),"err") } finally { setBusy(false) }
            }}><IconRestore size={16}/>恢复项目</button> :
              <DeleteButton title={`删除项目「${p.name}」`} disabled={busy}
                detail={`移入回收站后可恢复。保留 ${p.student_count} 名学生、${p.session_count} 次录制、复核记录和原始文件。`}
                onDelete={async () => {
                  await postJsonRaw(base+"/"+p.project_id+"/archive", {});
                  toast("项目已移入回收站"); reload(); await refresh();
                }} />}</span></td>}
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
  </div>;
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
  const tools=useProjectTools(busy);
  useEffect(()=>{tools.close();expand("")},[analysis]);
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

  async function open(t:Take,materials=false) {
    setBusy(true);
    try {
      const next = await postJson("/api/switch",{id:t.session_id,project_id:id});
      if (!alive.current || next.project_id!==id) return;
      applyState(next);
      navigate(materials?"sources":"student");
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
  return <div onKeyDown={tools.escape}>
    <div className="page-head">
      <h1 className="page-title">{p.name}</h1>
      <div className="head-actions">{analysis ?
        <><button className="btn" disabled={busy} onClick={reload}>刷新</button>
          <button className="btn btn-primary" disabled={busy} onClick={save}><IconDownload size={16}/>导出 Excel</button></> :
        <>{tools.toggle}
          <button className="btn" disabled={busy} onClick={()=>setModal("excel")}>导入名单</button>
          <button className="btn btn-primary" disabled={busy} onClick={()=>setModal("new")}><IconPlus size={16}/>添加学生</button></>}</div>
    </div>
    <div className="project-tabs">
      <button aria-pressed={!analysis} onClick={()=>navigate(projectLink(id))}>学生名单 · {summary.students}</button>
      <button aria-pressed={analysis} onClick={()=>navigate(projectLink(id)+"&tab=analysis")}>项目分析</button>
      {!analysis&&p.students.length>0&&<div className="roster-search">
        <div className="project-search"><IconSearch size={16}/><input className="input" aria-label="查找学生" placeholder={details?"姓名、学号或编号":"学生编号或分组"} value={search} onChange={e=>setSearch(e.target.value)}/></div>
        <button className="btn btn-sm" disabled={busy} onClick={()=>setHidden(!hidden)}>{hidden?"显示实名":"隐藏实名"}</button>
      </div>}
    </div>
    <section className={"card sessions-card"+(analysis?"":" project-directory")} tabIndex={-1} ref={section} aria-label={analysis?"项目分析":"学生名单"}>
      {analysis && <Analysis report={p}/>}
      {analysis&&p.students.length>0&&<div className="sessions-head">
        <h2 className="card-title">学生明细</h2>
        <div className="project-search"><IconSearch size={16}/><input className="input" aria-label="查找学生" placeholder="学生编号或分组" value={search} onChange={e=>setSearch(e.target.value)}/></div>
      </div>}
      {!analysis&&tools.shown&&<div className="project-tools" id="project-tools">
          <button className="btn btn-sm" disabled={busy} onClick={()=>setModal("list")}>粘贴编号</button>
          <BatchAction title="批量添加录制" disabled={busy} hint="每人新增一次录制，沿用首个任务。新学生默认使用主体任务。"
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
      </div>}
      {!analysis&&!hidden&&nameError&&<button className="link-btn" onClick={reload}>实名信息读取失败，重试</button>}
      {!matches.length ? <p className="project-empty">{p.students.length?"没有匹配的学生":"暂无学生"}</p> :
        <div className="table-wrap project-scroll"><table className={"table project-table roster-table"+(analysis?"":" roster-compact")} aria-label={analysis?"学生分析明细":"学生名单"}>
          <thead><tr><th>学生编号</th>{details&&<><th>姓名</th><th className="roster-extra">学号</th></>}<th>分组</th><th>录制次数</th><th className="roster-extra">已确认行为数</th><th className="roster-extra">待确认行为数</th>
            <th>{analysis?"是否参与统计":"编码检查进度"}</th><th className="th-right">操作</th></tr></thead>
          <tbody>{matches.map(s=>{
            const shown=expanded===s.student_id;
            const identity=details?.get(s.student_id);
            const hasDetails=!!(s.sessions.length||identity?.major||identity?.batch||!analysis||s.metrics.length);
            const completed=s.total-s.pending;
            return <Fragment key={s.student_id}><tr className={shown?"project-selected":undefined}>
              <td>{hasDetails?<button className="link-btn" aria-expanded={shown} onClick={()=>expand(shown?"":s.student_id)}>
                {shown?<IconChevronDown size={15}/>:<IconChevronRight size={15}/>}{s.alias}</button>:s.alias}</td>
              {details&&<><td>{identity?.name||"—"}</td><td className="roster-extra">{identity?.number||"—"}</td></>}
              <td>{s.group||"—"}</td><td>{s.sessions.length}</td><td className="roster-extra">{s.included?s.confirmed:"—"}</td><td className="roster-extra">{s.pending}</td>
              <td>{analysis ? s.included?"已参与":"未参与" : s.total ?
                <div className="project-progress"><span aria-hidden="true"><i style={{width:100*completed/s.total+"%"}}/></span>{completed} / {s.total}</div>
                : s.sessions.length?"未开始":"—"}</td>
              <td className="td-right"><span className="row-actions">{s.sessions.length ?
                <button className="btn btn-sm" disabled={busy} onClick={()=>open(s.sessions.find(t=>t.session_id===state?.id)??s.sessions[0])}>学生分析</button> :
                <button className="btn btn-sm" disabled={busy} onClick={()=>setModal(s)}><IconPlus size={15}/>添加录制</button>}
              </span></td>
            </tr>
            {shown&&hasDetails&&<tr><td className="project-takes" colSpan={details?9:7}>
              <div className="take-toolbar">
                {!analysis&&<>
                  {identity?.number&&<span className="roster-detail">学号　{identity.number}</span>}
                  <span className="roster-detail">已确认行为数　{s.included?s.confirmed:"—"}</span>
                  <span className="roster-detail">待确认行为数　{s.pending}</span>
                </>}
                {identity?.major&&<span>专业　{identity.major}</span>}
                {identity?.batch&&<span>批次　{identity.batch}</span>}
                <span className="row-actions">{s.sessions.length?
                  <button className="btn btn-sm" disabled={busy} onClick={()=>setModal(s)}><IconPlus size={15}/>添加录制</button>:
                  !analysis&&<DeleteButton title={`删除学生「${s.alias}」`} text="删除学生" disabled={busy}
                    detail="名单信息和身份对照将永久删除，原始 Excel 文件不受影响。"
                    onDelete={async () => {
                      await postJsonRaw(root+"/students/"+s.student_id+"/delete", {});
                      expand(""); reload(); toast("已从名单删除");
                    }} />}</span>
              </div>
              {analysis && s.metrics.length>0 && <table className="table take-table" aria-label="个人指标">
                <thead><tr><th>指标</th><th>指标编号</th><th>编码表</th><th>次数</th></tr></thead>
                <tbody>{s.metrics.map(m=><tr key={m.version+":"+m.code}><td>{m.label}</td><td>{m.code}</td><td>v{m.version}</td><td>{m.count}</td></tr>)}</tbody>
              </table>}
              {s.sessions.length>0&&<table className="table take-table" aria-label={s.alias+" 录制明细"}>
                <thead><tr><th>任务</th><th>第几次录制</th><th>材料数</th><th>编码表</th><th>待确认行为数</th><th className="th-right">操作</th></tr></thead>
                <tbody>{s.sessions.map(t=><tr key={t.session_id}>
                  <td>{t.task}</td><td>{t.take_no}</td><td>{t.materials}</td><td>{t.version_no?"v"+t.version_no:"—"}</td><td>{t.pending}</td>
                  <td className="td-right"><span className="row-actions"><button className="btn btn-sm" disabled={busy} onClick={()=>open(t,true)}>{t.materials?"查看材料":"导入材料"}</button></span></td>
                </tr>)}</tbody>
              </table>}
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
  </div>;
}

function Analysis({report:p}:{report:Report}) {
  const s=p.summary;
  return <>
    <div className="project-totals">
      {[["名单人数",s.students],["纳入人数",s.included],["已确认行为数",s.confirmed],["人均确认行为数",s.mean??"—"],["待确认行为数",s.pending]].map(([label,value])=>
        <div key={label}><span>{label}</span><strong>{value}</strong></div>)}
    </div>
    {!!p.phase_conflicts?.length && <details className="page-desc">
      <summary>请确认研究阶段 · {p.phase_conflicts.length} 条，暂不计入统计</summary>
      <p>在对应录制的选段页核对阶段标记。原判断已保留，阶段匹配后重新计入。</p>
      {p.phase_conflicts.map(c=><p key={c.session_id+c.event_id}>{c.alias} · {c.session_id} · {c.event_id}</p>)}
    </details>}
    {!!p.evidence_conflicts?.length && <details className="page-desc">
      <summary>请检查原始材料 · {p.evidence_conflicts.length} 条，暂不计入统计</summary>
      <p>全部有效支持证据已标为无关，请回到对应录制核对文字和行为判断。</p>
      {p.evidence_conflicts.map(c=><p key={c.session_id+c.event_id}>{c.alias} · {c.session_id} · {c.event_id}</p>)}
    </details>}
    <details className="page-desc">
      <summary>统计说明</summary>
      <p>只统计通过复核的学生行为。同一行为有多个指标时只计一次。人均值按纳入人数计算。</p>
      <p>有已确认行为，或所有行为都已排除的学生参与统计。暂无行为或只有待确认记录的学生暂不参与。</p>
    </details>
    <div className="project-breakdown">
      <h2 className="card-title">指标统计</h2>
      {!p.metrics.length ? <p className="page-desc">本项目暂无通过复核的编码。</p> :
        <div className="table-wrap"><table className="table"><thead><tr>
          <th>编码表</th><th>指标编号</th><th>指标名称</th><th>出现次数</th><th>涉及人数</th>
        </tr></thead><tbody>{p.metrics.map(m=><tr key={m.version+":"+m.code}><td>v{m.version}</td>
          <td>{m.code}</td><td>{m.label}</td><td>{m.count}</td><td>{m.students}</td></tr>)}</tbody></table></div>}
    </div>
    {p.groups.some(g=>g.name) && <div className="project-breakdown">
      <h2 className="card-title">分组统计</h2>
      <div className="table-wrap"><table className="table"><thead><tr>
        <th>分组</th><th>名单人数</th><th>纳入人数</th><th>已确认行为数</th><th>人均确认行为数</th><th>待确认行为数</th>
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
  return <Modal title="批量添加学生" subtitle="第一列为学生编号，第二列可填分组。每人一行，请勿粘贴真实姓名或学号。"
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
    subtitle="请在「汇总」或首张表的前 10 行内填写表头。必填列为姓名、学号。"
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
