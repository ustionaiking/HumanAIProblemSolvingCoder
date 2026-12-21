import { Choice } from "../components/Choice";
import { useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { ApiError, downloadFile, uploadPreview, postJsonRaw, putJsonRaw, getJson } from "../api/client";
import { useApp } from "../store";
import type { AppState, CodeItem } from "../types";
import {
  downloadBlob,
  extOf,
  fmtBytes,
  type CsvBookPreview,
} from "../utils";
import { BatchAction, Modal, DeleteButton, RemoveTrigger } from "../components/Modal";
import {
  IconAlert,
  IconChevronRight,
  IconDownload,
  IconPlus,
  IconSearch,
  IconUpload,
} from "../components/Icons";

const TRIAL_BOOK = "行迹_人智协同模拟编码表.xlsx";

export function CodebookPage() {
  const { state } = useApp();
  if (!state) return null;
  return <CodebookInner key={state.id} state={state} />;
}

type Revision = {book_version:string; version_no:number; name?:string};
type Template = Revision & {history?:Revision[]};
type Editor = {kind:"create"|"add"|"edit"|"remove"; item?:CodeItem};
const blankCode=():CodeItem=>({id:"",label:"",definition:"",inclusion_guidance:"",exclusion_guidance:"",examples:"",counterexamples:""});
const templateLabel=(v:Revision)=>(v.name||"编码体系")+" · v"+v.version_no;
const trashHint="从可选模板中移除，可随时恢复。已绑定的录制和历史编码保持不变。";

function IndicatorEditor({editor,state,busy,save,close}:{
  editor:Editor;state:AppState;busy:boolean;close:()=>void;
  save:(data:CodeItem[],name:string)=>Promise<void>;
}) {
  const {kind,item}=editor;
  const [name,setName]=useState("");
  const [rows,setRows]=useState([item||blankCode()]);
  const [picked,setPicked]=useState<string[]>(item?[item.id]:[]);
  const [confirm,setConfirm]=useState(kind==="remove"&&!!item);
  const [error,setError]=useState("");
  const [dirty,setDirty]=useState(false);
  const removing=kind==="remove";
  const clean=rows.map(c=>({...c,id:c.id.trim(),label:c.label.trim(),definition:c.definition.trim()}));
  const data=removing?state.book.filter(c=>!picked.includes(c.id))
    :kind==="create"?clean:kind==="edit"?state.book.map(c=>c.id===item?.id?clean[0]:c):[...state.book,...clean];
  const ids=new Set(data.map(c=>c.id));
  const orphan=data.find(c=>c.parent_id&&!ids.has(c.parent_id));
  const issue=!data.length?"至少保留一项指标。如需删除整套，请删除模板。"
    :orphan?"请同时选择下级指标 "+orphan.id+"，或保留其父级。"
    :ids.size<data.length?"编号重复，请修改后保存。":"";
  const incomplete=removing?!picked.length:(!name.trim()&&kind==="create")||clean.some(c=>!c.id||!c.label||!c.definition);
  const update=(index:number,key:string,value:string)=>{
    setDirty(true);setError("");
    setRows(rows.map((row,i)=>i===index?{...row,[key]:value}:row));
  };
  async function submit(){
    if(busy||issue||incomplete)return;
    if(removing&&!confirm){setConfirm(true);return}
    setError("");
    try{await save(data,name.trim())}
    catch(e){setError(e instanceof Error?e.message:"未能保存，请重试")}
  }
  return <Modal title={kind==="create"?"新建模板":kind==="add"?"新增指标":kind==="edit"?"编辑指标":confirm?"确认删除指标":"批量删除指标"}
    subtitle={kind==="create"?"保存后用于当前录制。":"仅更新当前模板和本次录制，其他录制和历史编码不变。"}
    busy={busy} dirty={dirty} onClose={close} width={600}
    footer={cancel=><>
      <button className="btn" disabled={busy} onClick={()=>confirm&&!item?setConfirm(false):cancel()}>{confirm&&!item?"返回修改":"取消"}</button>
      <button className={confirm?"btn btn-danger-ghost":"btn btn-primary"} disabled={busy||!!issue||incomplete||(!dirty&&kind==="edit")} onClick={submit}>
        {busy?"保存中…":removing?(confirm?"确认删除":"核对所选项")+"（"+picked.length+"）":kind==="create"?"创建并启用":"保存修改"}
      </button></>}>
    {removing?<div className="batch-list">
      {(confirm?state.book.filter(c=>picked.includes(c.id)):state.book).map(c=><label key={c.id}>
        {!confirm&&<input type="checkbox" checked={picked.includes(c.id)} disabled={busy}
          onChange={e=>setPicked(e.target.checked?[...picked,c.id]:picked.filter(id=>id!==c.id))}/>}
        <span>{c.id}　{c.label}</span>
      </label>)}
    </div>:<>
      {kind==="create"&&<label className="field">模板名称<input className="input" value={name} disabled={busy} maxLength={80}
        onChange={e=>{setDirty(true);setName(e.target.value)}}/></label>}
      {rows.map((row,i)=><fieldset className="indicator-entry" key={i} disabled={busy}>
        <div className="form-grid-2">
          <label className="field">编号<input className="input" maxLength={80} disabled={kind==="edit"} value={row.id} onChange={e=>update(i,"id",e.target.value)}/></label>
          <label className="field">指标名称<input className="input" value={row.label} onChange={e=>update(i,"label",e.target.value)}/></label>
        </div>
        <label className="field">定义<textarea className="input" value={row.definition} onChange={e=>update(i,"definition",e.target.value)}/></label>
        <details open={kind==="edit"}><summary>纳入条件、排除条件与示例</summary>
          {Object.entries({inclusion_guidance:"纳入条件",exclusion_guidance:"排除条件",examples:"正例",counterexamples:"反例"}).map(([k,label])=>
            <label className="field" key={k}>{label}<textarea className="input" value={row[k as keyof CodeItem]||""} onChange={e=>update(i,k,e.target.value)}/></label>)}
        </details>
        {rows.length>1&&<button className="btn btn-sm" onClick={()=>setRows(rows.filter((_,j)=>j!==i))}>移除此项</button>}
      </fieldset>)}
      {kind!=="edit"&&<button className="btn" disabled={busy} onClick={()=>setRows([...rows,blankCode()])}><IconPlus size={16}/>再加一项</button>}
    </>}
    {removing&&<p>删除后保留 {data.length} 项。{state.policy?.exclusive_groups?.length?"互斥组将移除所选指标，不足两项的组会取消。":""}</p>}
    {(issue||error)&&<p role="alert" className="inline-error">{issue||error}</p>}
  </Modal>
}

async function saveTemplate(state:AppState,fields:Record<string,unknown>) {
  const receipt=await postJsonRaw<{active_book:string}>("/api/v1/projects/"+state.project_id+"/books/save",{
    ...fields,session_id:state.id,reviewer_id:state.reviewer_id,expected_active_book:state.active_book||null
  });
  const next=await getJson<AppState>("/api/v1/sessions/"+state.id+"/state?reviewer_id="+encodeURIComponent(state.reviewer_id||""))
    .catch(()=>{throw new Error("模板已保存，但页面未更新。请刷新后核对，无需重复保存。")});
  if(next.active_book!==receipt.active_book)throw new Error("模板已保存，当前录制又切换了模板。请刷新后核对。");
  return next;
}

function CodebookInner({ state }: { state: AppState }) {
  const { toast,refresh,applyState } = useApp();
  const [versions,setVersions]=useState<Template[]>([]);
  const [deleted,setDeleted]=useState<Template[]>([]);
  const [supported,setSupported]=useState<boolean|null>(null);
  const [editor,setEditor]=useState<Editor|null>(null);
  const [saving,setSaving]=useState(false);
  const root="/api/v1/projects/"+state.project_id;
  const [targets,setTargets]=useState<{session_id:string;student:string;task:string;take_no:number;can_apply_book:number}[]>([]);
  const [reload,setReload]=useState(0);
  const reloadBooks=()=>setReload(v=>v+1);
  const bound=(v:Revision)=>v.book_version===state.active_book;
  const contains=(v:Template)=>bound(v)||v.history?.some(bound);
  const current=versions.find(contains);
  const archived=deleted.find(contains);
  const activeVersion=versions.find(bound);
  const canEdit=!!supported&&!!activeVersion&&!saving;
  useEffect(()=>{
    let live=true;
    if(state.project_id&&!state.demo)getJson<{books:Template[];deleted_books?:Template[];sessions:typeof targets}>(root+"/catalog")
      .then(data=>{
        if(!live)return;
        setVersions(data.books);setDeleted(data.deleted_books||[]);setSupported(!!data.deleted_books);
        setTargets(data.sessions.filter(s=>s.can_apply_book));
      }).catch(e=>{if(live)toast(e.message,"err")});
    return ()=>{live=false};
  },[state.active_book,root,reload]);
  const changeTemplate=(version:string,action:"trash"|"restore")=>
    postJsonRaw<void>(root+"/books/"+encodeURIComponent(version)+"/"+action,{});
  const batchItems=(list:Template[])=>list.map(v=>({id:v.book_version,label:templateLabel(v),
    detail:contains(v)?"当前录制正在使用":undefined}));
  async function bind(version:string){
    await putJsonRaw("/api/v1/sessions/"+state.id+"/book",{book_version:version,expected_active_book:state.active_book||null});
    await refresh();
  }
  const activate=async(version:string)=>{
    setSaving(true);
    try{await bind(version);toast("已切换模板，历史编码保留原定义")}
    catch(e){toast(e instanceof Error?e.message:"切换失败","err");reloadBooks()}
    finally{setSaving(false)}
  };
  async function save(data:CodeItem[],name:string){
    if(!editor||saving)return;
    const create=editor.kind==="create";
    const ids=new Set(data.map(c=>c.id));
    const groups=(state.policy?.exclusive_groups||[]).map(g=>g.filter(id=>ids.has(id))).filter(g=>g.length>1);
    setSaving(true);
    try{
      const preview=await uploadPreview<{preview_id:string}>(root+"/books/preview?name=template.json",
        new File([JSON.stringify(data)],"template.json"));
      const next=await saveTemplate(state,{
        preview_id:preview.preview_id,version_name:name,manual_create:create,edit_version:create?undefined:state.active_book,
        label_mode:create?"multiple":state.policy?.label_mode,exclusive_groups:create?[]:groups});
      applyState(next);
      setEditor(null);setQuery("");
      if(create||editor.kind==="add")setSelectedId(data[create?0:state.book.length].id);
      toast(create?"已创建并启用模板":"已保存修改，原定义可在历史版本查看");
    }finally{setSaving(false);reloadBooks()}
  }
  const [selectedId, setSelectedId] = useState<string | null>(() => {
    return state.book.find((b) => b.id === "C02")?.id || state.book[0]?.id || null;
  });
  const [query, setQuery] = useState("");
  const [importOpen, setImportOpen] = useState<"local"|"trial"|null>(null);
  const [downloading, setDownloading] = useState(false);

  useEffect(() => {
    if (state.book.length === 0) {
      setSelectedId(null);
      return;
    }
    if (!selectedId || !state.book.some((b) => b.id === selectedId)) {
      setSelectedId(state.book[0].id);
    }
  }, [state.book, selectedId]);

  const selected = state.book.find((b) => b.id === selectedId) || state.book[0] || null;

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return state.book;
    return state.book.filter((b) => b.id.toLowerCase().includes(q) || b.label.toLowerCase().includes(q));
  }, [state.book, query]);

  const duplicates = useMemo(() => {
    const seen = new Set<string>();
    const dup = new Set<string>();
    for (const b of state.book) {
      if (seen.has(b.id)) dup.add(b.id);
      seen.add(b.id);
    }
    return dup;
  }, [state.book]);

  const downloadTemplate = async () => {
    if (downloading) return;
    setDownloading(true);
    try {
      const { blob, filename } = await downloadFile("/api/template", "xingji-codebook-template.xlsx");
      downloadBlob(blob, filename || "xingji-codebook-template.xlsx");
      toast("已开始下载编码表模板");
    } catch (err) {
      toast(err instanceof Error ? err.message : "下载模板失败", "err");
    } finally {
      setDownloading(false);
    }
  };

  const actions = (
    <div className={selected ? "head-actions" : "empty-actions"}>
          <button type="button" className="btn" onClick={() => void downloadTemplate()} disabled={downloading}>
            <IconDownload size={16} />
            {downloading ? "正在下载…" : "下载模板"}
          </button>
          {!state.demo && <button type="button" className="btn" disabled={saving} onClick={()=>setImportOpen("trial")}>
            试用模拟编码表
          </button>}
          {supported&&<button type="button" className="btn" disabled={saving} onClick={()=>setEditor({kind:"create"})}><IconPlus size={16}/>新建模板</button>}
          <button type="button" className="btn btn-primary" onClick={() => setImportOpen("local")}>
            <IconPlus size={16} />
            导入编码表
          </button>
    </div>
  );
  return (
    <div className="page codebook-page">
      <div className="page-head home-head">
        <h1 className="page-title">编码体系</h1>
        {selected && actions}
      </div>

      {supported===false&&<p className="hint-warn">请保存工作，待任务结束后重启行迹并刷新，以启用模板管理。</p>}
      {(versions.length>0||deleted.length>0)&&<section className="card template-tools" aria-label="模板管理">
        <div className="x-options">
          <label>当前模板 <Choice className="input" value={current?.book_version||""} disabled={saving||!versions.length} onChange={activate}>
            {!current&&<option value="" disabled>{archived?"已删除 · "+(archived.name||"编码体系"):"未选择"}</option>}
            {versions.map(v=><option key={v.book_version} value={v.book_version}>{v.name||"编码体系"}{versions.filter(x=>x.name===v.name).length>1?" · v"+v.version_no:""}</option>)}
          </Choice></label>
          {!!current?.history?.length&&<details className="template-history" key={current.book_version}>
            <summary>历史版本（{current.history.length}）{!activeVersion?" · 正在使用旧版":""}</summary>
            <label>切换版本 <Choice className="input" disabled={saving} value={state.active_book||""} onChange={activate}>
            {[current,...current.history].map((v,i)=><option key={v.book_version} value={v.book_version}>v{v.version_no}{i===0?" · 最新":""}</option>)}
          </Choice></label></details>}
          {state.active_book&&<span className="muted-note">{state.policy?.label_mode==="single"?"单选":"多选"} {state.policy?.exclusive_groups?.map(g=>"互斥组 "+g.join(" / ")).join("，")}</span>}
          {current&&!activeVersion&&<button className="btn btn-sm" disabled={saving} onClick={()=>activate(current.book_version)}>切到最新版后编辑</button>}
        </div>
        {archived&&<p className="muted-note">此模板已从目录删除。本次录制仍保留原定义，恢复模板后可继续编辑。</p>}
        <div className="x-options">
          {current&&supported&&<DeleteButton text="删除模板" title={"删除模板「"+templateLabel(current)+"」"} detail={trashHint} disabled={saving}
            onDelete={async()=>{await changeTemplate(current.book_version,"trash");reloadBooks();toast("模板已删除，可在恢复模板中找回")}}/>}
          {supported&&<BatchAction title="批量删除模板" disabled={saving} hint={trashHint}
            items={batchItems(versions)} run={v=>changeTemplate(v.id,"trash")} refresh={reloadBooks}/>}
          <BatchAction title="恢复模板" disabled={saving} hint="恢复到可选目录，不切换当前录制的模板。"
            items={batchItems(deleted)} run={v=>changeTemplate(v.id,"restore")} refresh={reloadBooks}/>
        {activeVersion && !!state.book.length && !state.book.some(c=>c.definition.includes("示例，使用前请替换")) &&
          <BatchAction key={activeVersion.book_version} title="批量应用编码表" disabled={saving}
            hint={`将 v${activeVersion.version_no} · ${activeVersion.name||"编码体系"} 应用于本项目未绑定编码表、没有行为和在途分析的录制。已有版本不会被替换。`}
            items={targets.map(s=>({id:s.session_id,label:s.student,detail:s.task+" · 第 "+s.take_no+" 次录制"}))}
            run={item=>putJsonRaw("/api/v1/sessions/"+item.id+"/book",{
              book_version:activeVersion.book_version,expected_active_book:null,batch:true,source_session_id:state.id
            })} refresh={()=>setReload(v=>v+1)}/>}
        </div>
      </section>}
      {editor&&<IndicatorEditor editor={editor} busy={saving} state={state} close={()=>setEditor(null)} save={save}/>}
      {!selected ? (
        <section className="card cb-empty">
          <div className="empty-icon"><IconUpload size={24} /></div>
          <h2 className="empty-title">{versions.length ? "请选择上方的编码表版本" : "尚未导入编码表"}</h2>
          <p className="empty-desc">支持 Excel（.xlsx）和 CSV 文件</p>
          {actions}
        </section>
      ) : (
      <div className="two-col two-col-codebook">
        <aside className="card codebook-list-card">
          <div className="codebook-list-head">
            <h2 className="card-title">{state.demo ? "行为编码示例" : "行为编码表"}</h2>
            <span className="badge badge-blue">{state.demo ? "v0.1" : `${state.book.length} 项`}</span>
          </div>

          <div className="search-box">
            <IconSearch size={16} />
            <input
              className="search-input"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="查找编号或指标"
              aria-label="查找编码编号或指标名称"
            />
          </div>

          <div className="code-list" role="listbox" aria-label="编码列表">
            {filtered.length === 0 ? (
              <p className="muted-note code-empty">
                没有匹配的编码
              </p>
            ) : (
              filtered.map((b) => {
                const active = b.id === selected.id;
                return (
                  <button
                    key={b.id}
                    type="button"
                    role="option"
                    aria-selected={active}
                    className={`code-row${active ? " is-active" : ""}`}
                    onClick={() => setSelectedId(b.id)}
                  >
                    <span className="code-row-id">{b.id}</span>
                    <span className="code-row-label">{b.label}</span>
                    <IconChevronRight size={15} className="code-row-chev" />
                  </button>
                );
              })
            )}
          </div>

        </aside>

        <section className="card codebook-detail-card">
              <div className="cb-detail-head">
                <div>
                  <span className="badge badge-blue">{selected.id}</span>
                  <h2 className="cb-title">{selected.label}</h2>
                </div>
                {supported&&<div className="x-options">
                  <button className="btn btn-sm" disabled={!canEdit} onClick={()=>setEditor({kind:"add"})}><IconPlus size={16}/>新增指标</button>
                  <button className="btn btn-sm" disabled={!canEdit} onClick={()=>setEditor({kind:"edit",item:selected})}>编辑</button>
                  <RemoveTrigger text="删除指标" label={"删除指标 "+selected.label} disabled={!canEdit} onClick={()=>setEditor({kind:"remove",item:selected})}/>
                  <button className="btn btn-sm" disabled={!canEdit} onClick={()=>setEditor({kind:"remove"})}>批量删除指标</button>
                </div>}
              </div>
              <div className="cb-divider" />
              <div className="cb-sections">
                <div className="cb-section">
                  <div className="cb-section-label">操作性定义</div>
                  <p className="cb-text">{selected.definition || "（未填写定义）"}</p>
                </div>
                {selected.inclusion_guidance && <div className="cb-section">
                  <div className="cb-section-label">纳入条件</div>
                  <p className="cb-text">{selected.inclusion_guidance}</p>
                </div>}
                {selected.exclusion_guidance && <div className="cb-section">
                  <div className="cb-section-label">排除条件</div>
                  <p className="cb-text">{selected.exclusion_guidance}</p>
                </div>}
                {selected.examples && <div className="cb-example cb-example-good">
                  <div className="cb-example-label">正例</div>
                  <p className="cb-text">{selected.examples}</p>
                </div>}
                {selected.counterexamples && <div className="cb-example cb-example-bad">
                  <div className="cb-example-label">反例</div>
                  <p className="cb-text">{selected.counterexamples}</p>
                </div>}
              </div>
          {duplicates.size > 0 && (
            <div className="cb-foot" role="alert">
              <span className="cb-check cb-check-bad">
                <IconAlert size={15} /> 重复编号：{[...duplicates].join("、")}
              </span>
            </div>
          )}
        </section>
      </div>
      )}

      {importOpen ? <ImportBookModal state={state} trial={importOpen==="trial"} onClose={() => setImportOpen(null)} /> : null}
    </div>
  );
}

function ImportBookModal({ state, trial, onClose }: { state: AppState; trial: boolean; onClose: () => void }) {
  const { applyState, toast } = useApp();
  const inputRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<(CsvBookPreview & {preview_id:string}) | null>(null);
  const sequence = useRef(0);
  const [versionName,setVersionName]=useState("");
  const [headers,setHeaders]=useState<string[]>([]);
  const [mapping,setMapping]=useState<Record<string,number>>({});
  const labels:Record<string,string>={id:"编号 *",label:"名称 *",definition:"定义 *",parent_id:"父级",inclusion_guidance:"纳入条件",
    exclusion_guidance:"排除条件",examples:"正例",counterexamples:"反例",keywords:"关键词",exclude:"排除词",mode:"匹配方式",priority:"优先级"};
  const [mode,setMode]=useState("multiple");
  const [groups,setGroups]=useState("");
  const books = "/api/v1/projects/"+state.project_id+"/books";
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);

  const onPick = async (e: ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    e.target.value = "";
    if (f) await loadFile(f);
  };

  const loadFile = async (f:File) => {
    setError(null);
    ++sequence.current;setMapping({});setHeaders([]);setVersionName(f.name.replace(/\.[^.]+$/,""));
    setPreview(null);
    const ext = extOf(f.name);
    if (ext !== "csv" && ext !== "xlsx") {
      setFile(null);
      setError("请选择 CSV 或 XLSX 格式的编码表文件。");
      return;
    }
    if (f.size === 0) {
      setFile(null);
      setError("文件内容为空。");
      return;
    }
    if (f.size > 4 * 1024 * 1024) {
      setFile(null);
      setError("编码表不能超过 4 MB。");
      return;
    }
    setFile(f);
    await inspect(f);
  };

  const inspect=async(f:File,fields?:Record<string,number>)=>{
    const ticket=++sequence.current;
    setPreview(null);setError(null);
    try{
      const path=books+"/preview?name="+encodeURIComponent(f.name)+(fields?"&mapping="+encodeURIComponent(JSON.stringify(fields)):"");
      const value=await uploadPreview<{preview_id:string;rows:CodeItem[];count:number;headers:string[];mapping:Record<string,number>}>(path,f);
      if(ticket!==sequence.current)return;
      setHeaders(value.headers);setMapping(value.mapping);
      setPreview({...value,total:value.count,errors:[],header:value.headers});
    }catch(err){
      if(ticket!==sequence.current)return;
      if(err instanceof ApiError&&Array.isArray(err.details.headers)){
        setHeaders(err.details.headers);setMapping(err.details.mapping as Record<string,number>);
      }
      setError(err instanceof Error?err.message:"预览失败");
    }
  };

  useEffect(()=>{
    if (!trial) return;
    const controller=new AbortController();
    async function loadTrial(){
      try{
        const response=await fetch("/assets/"+encodeURIComponent(TRIAL_BOOK),{signal:controller.signal});
        if (!response.ok) throw new Error();
        const blob=await response.blob();
        if (!controller.signal.aborted) await loadFile(new File([blob],TRIAL_BOOK));
      }catch{
        if (!controller.signal.aborted) setError("无法读取内置模拟表。请关闭后重试，或使用本地文件导入。");
      }
    }
    void loadTrial();
    return ()=>{controller.abort();++sequence.current};
  },[trial]);

  const submit = async () => {
    if (!file || !preview || submittingRef.current) return;
    if (preview && preview.errors.length > 0) return;
    setError(null);
    submittingRef.current = true;
    setSubmitting(true);
    try {
      const next = await saveTemplate(state,{preview_id:preview.preview_id,version_name:versionName,label_mode:mode,
        exclusive_groups:mode==="multiple"?groups.split(/[；;]/).filter(g=>g.trim()).map(g=>g.trim().split(/[,，、 ]+/)):[]});
      applyState(next);
      toast(`已导入并应用编码表（${next.book.length} 项）`);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "导入编码表失败，请检查文件。");
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const hasErrors = Boolean(preview && preview.errors.length > 0);

  return (
    <Modal
      title={trial?"试用模拟编码表":"导入编码表"}
      onClose={onClose}
      dirty={!trial && Boolean(file) && !submitting}
      dirtyMessage="已选择的编码表尚未导入，关闭将丢失本次选择。"
      busy={submitting}
      width={760}
      footer={
        <div className="modal-actions">
          <span className="modal-foot-note">{trial?"只应用于当前录制，已有记录保留原版本。":"仅读取首张表，需包含编号、名称和定义。"}</span>
          <div className="modal-actions-right">
            <button type="button" className="btn" onClick={onClose} disabled={submitting}>
              取消
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void submit()}
              disabled={!file || !preview || hasErrors || submitting || state.demo}
            >
              {submitting ? "正在导入并应用…" : "导入并应用"}
            </button>
          </div>
        </div>
      }
    >
      <div className="import-steps">
        <div className="import-step">
          <span className="step-no">1</span>
          <div className="import-step-body">
            {trial ? <>
              <div className="import-step-title">人智协同问题解决 · 试编码</div>
              <p className="muted-note">D1–D4 是分类。请用 B 开头的 11 个二级指标标记学生行为。示例与关键词仅供试用。</p>
              <a className="link-btn" href={"/assets/"+encodeURIComponent(TRIAL_BOOK)} download={TRIAL_BOOK}>
                <IconDownload size={15}/>{TRIAL_BOOK}
              </a>
              {!file && !error && <p role="status">正在读取模拟表…</p>}
            </> : <>
            <div className="import-step-title">选择编码表文件</div>
            <div className="import-file-row">
              <button type="button" className="btn" onClick={() => inputRef.current?.click()} disabled={submitting}>
                <IconUpload size={16} />
                选择 CSV / XLSX 文件
              </button>
              <span className="import-file-name">{file ? `${file.name} · ${fmtBytes(file.size)}` : "尚未选择文件"}</span>
              <input
                ref={inputRef}
                type="file"
                accept=".csv,.xlsx"
                className="visually-hidden"
                onChange={(e) => void onPick(e)}
                aria-label="选择编码表文件"
              />
            </div></>}
          </div>
        </div>

        {file && <><div className="import-step">
          <span className="step-no">2</span>
          <div className="import-step-body">
            <div className="import-step-title">逐行预览与错误报告</div>
            {file&&headers.length>0&&<details open={!!error||!preview}>
              <summary>列名映射 · 核对或调整对应字段</summary>
              <div className="x-options">{Object.entries(labels).map(([key,label])=>
                <label key={key}>{label}<Choice className="input" disabled={submitting} value={mapping[key]??-1}
                  onChange={nextValue=>{++sequence.current;setMapping({...mapping,[key]:Number(nextValue)});setPreview(null);setError(null)}}>
                  <option value={-1}>不导入</option>
                  {headers.map((h,i)=><option key={i} value={i}>{i+1} · {h||"空表头"}</option>)}
                </Choice></label>)}</div>
              <button className="btn" disabled={submitting} onClick={()=>inspect(file,mapping)}>按此映射重新预览</button>
            </details>}
            {preview ? (
              <>
                <div className="import-summary">
                  <span className="badge badge-blue">共 {preview.total} 行编码</span>
                  {preview.errors.length === 0 ? (
                    <span className="badge badge-green">校验通过</span>
                  ) : (
                    <span className="badge badge-red">{preview.errors.length} 个问题</span>
                  )}
                </div>
                <div className="table-wrap">
                  <table className="table import-table">
                    <thead>
                      <tr>
                        <th>编号</th>
                        <th>名称</th>
                        <th>定义</th>
                        <th>纳入条件</th>
                        <th>排除条件</th><th>父级</th><th>正例</th><th>反例</th>
                      </tr>
                    </thead>
                    <tbody>
                      {preview.rows.slice(0, 5).map((r, i) => (
                        <tr key={`${r.id}-${i}`}>
                          <td className="td-strong">{r.id || "—"}</td>
                          <td>{r.label || "—"}</td>
                          <td>{r.definition || "—"}</td>
                          <td>{r.inclusion_guidance || "—"}</td>
                          <td>{r.exclusion_guidance || "—"}</td><td>{r.parent_id||"—"}</td><td>{r.examples||"—"}</td><td>{r.counterexamples||"—"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {preview.total > 5 ? <p className="muted-note">仅预览前 5 行，共 {preview.total} 行。</p> : null}
                {preview.errors.length > 0 ? (
                  <div className="inline-error inline-error-block" role="alert">
                    <IconAlert size={16} />
                    <div>
                      <strong>请修正以下问题后再导入：</strong>
                      <ul className="error-list">
                        {preview.errors.map((msg, i) => (
                          <li key={i}>{msg}</li>
                        ))}
                      </ul>
                    </div>
                  </div>
                ) : null}
              </>
            ) : (
              <div className="info-box">
                {error?"请调整映射或修正文件后再预览，当前体系保持不变。":"应用前请完成工作表校验与预览。"}
              </div>
            )}
          </div>
        </div>

        <div className="import-step">
          <span className="step-no">3</span>
          <div className="import-step-body">
            <div className="import-step-title">保存版本并应用</div>
            <label className="field">版本名称<input className="input" value={versionName} maxLength={80} onChange={e=>setVersionName(e.target.value)}/></label>
            <div className="x-options"><Choice className="input" aria-label="选码方式" value={mode} onChange={nextValue=>setMode(nextValue)}>
              <option value="multiple">允许多选</option><option value="single">只能单选</option></Choice>
              {mode==="multiple"&&<label>互斥组<input className="input" value={groups} placeholder="例如 A,B；C,D" onChange={e=>setGroups(e.target.value)}/></label>}</div>
            {state.book.length > 0 && <p className="muted-note">导入后启用新版本，旧版本保留只读。</p>}
          </div>
        </div></>}
      </div>

      {error ? (
        <div className="inline-error" role="alert">
          <IconAlert size={16} />
          <span>{error}</span>
        </div>
      ) : null}
    </Modal>
  );
}
