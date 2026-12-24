import { analysisPath } from "../utils";
import { useEffect, useMemo, useRef, useState, type ChangeEvent, type DragEvent } from "react";
import { getJson, mediaUrl, postJsonRaw, postRaw } from "../api/client";
import { useApp } from "../store";
import type { AppState, EvidenceItem, FileItem, WorkspaceSettings } from "../types";
import {
  ALLOWED_UPLOAD_EXT,
  evidenceActorLabel,
  extOf,
  fileType,
  fileTypeLabel,
  evidenceHasTime,
  audioStartLabel,
  parseClockMs,
  fmtTime,
  hasAudioFile,
  hasVideoFile,
} from "../utils";
import { NewSessionModal } from "../components/NewSessionModal";
import { BatchAction, Modal, RemoveTrigger } from "../components/Modal";
import { FictionalFrame } from "../components/ScenePreview";
import { IconRestore, IconAlert, IconArrowRight, IconArrowUpRight, IconFolder, IconPlus, IconX } from "../components/Icons";

interface UploadStatus {
  key: string;
  name: string;
  status: "uploading" | "done" | "error";
  error?: string;
}

function materialLabel(file: FileItem, state: AppState) {
  if (file.kind !== "manual") return file.name;
  const records = [...state.files, ...state.deleted_files].filter(f => f.kind === "manual")
    .sort((a,b) => (a.media_id || "").localeCompare(b.media_id || ""));
  return "手动记录 " + (records.findIndex(f=>f.media_id===file.media_id) + 1);
}

function materialStatus(file: FileItem, entries: EvidenceItem[], hasVideo: boolean, hasAudio: boolean,
  videoBlocked: boolean): [string, "red" | "amber" | "green" | "gray"] {
  if (file.state === "missing") return [file.external ? "找不到原文件" : "找不到文件", "red"];
  if (file.kind === "manual") return ["已保存", "green"];
  const type = fileType(file.name);
  if (type === "video") return videoBlocked ? ["无法播放", "red"] : ["可播放", "green"];
  if (type === "audio") {
    if (!hasVideo) return ["可试听", "green"];
    return file.aligned ? [audioStartLabel(file.offset_ms), "green"] : ["请确认录音时间", "amber"];
  }
  if (type !== "text" || extOf(file.name)==="csv" || !entries.length) return ["已导入", "green"];
  if (entries.some(e=>e.actor!=="student" && e.actor!=="ai")) return ["请确认发言人", "amber"];
  if (extOf(file.name)==="md" && (hasVideo || hasAudio)) return ["划分时确认首次发送时间", "gray"];
  if (entries.every(e=>evidenceHasTime(e))) return ["已记录发送时间", "green"];
  return entries.some(e=>evidenceHasTime(e)) ? ["部分未标注时间", "amber"] : ["未标注时间", "gray"];
}

function removalBlock(file: FileItem) {
  if (file.kind==="manual") return file.delete_reason || "";
  return file.linked_to_event ? "已用于行为编码" : "";
}

export function SourcesPage() {
  const { state } = useApp();
  if (!state) return null;
  return <SourcesInner key={state.id} state={state} />;
}

function SourcesInner({ state }: { state: AppState }) {
  const { applyState, toast, navigate, refresh, studentLabel } = useApp();
  const inputRef = useRef<HTMLInputElement>(null);
  const [newOpen, setNewOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [uploads, setUploads] = useState<UploadStatus[]>([]);
  const [calibrate,setCalibrate]=useState(false);
  const videoFile=state.files.find(f=>f.kind==="video");
  const videoBlocked=videoFile && (videoFile.state!=="ready" || state.duration<=0);
  const audioFile=state.files.find(f=>f.kind==="audio");
  const [points,setPoints]=useState(["","","",""]);
  const [aligning,setAligning]=useState(false);
  const [a,b,c,d]=points.map(p=>parseClockMs(p.replaceAll("：",":")));
  const complete=points.every(p=>p.trim());
  const error=!complete?"":[a,b,c,d].some(t=>!Number.isFinite(t))?"请按时:分:秒填写，如 00:01:20，也可直接填秒数":
    c<=a||d<=b?"录屏与录音中的第二个时间都须晚于第一个":
    c>(videoFile?.duration_ms??Infinity)||d>(audioFile?.duration_ms??Infinity)?"填写的时间超过了文件时长":"";
  const offset=Math.round((a-b+c-d)/2);
  const drift=complete&&!error&&Math.abs((a-b)-(c-d))>500;
  const alignAudio=async()=>{
    if(!audioFile?.media_id||!complete||error||aligning)return;
    setAligning(true);
    try{
      const res=await fetch("/api/v1/sessions/"+state.id+"/media/"+audioFile.media_id+"/alignment",{
        method:"PATCH", headers:{"X-Xingji":"1","X-Request-Id":crypto.randomUUID(),"Content-Type":"application/json"},
        body:JSON.stringify({anchors:[{video_ms:a,audio_ms:b},{video_ms:c,audio_ms:d}],offset_ms:offset,reason:"研究者核对两个时间点"})});
      const result=await res.json();
      if(!res.ok){toast(result.error||"录音时间未保存","err");return}
      await refresh();setCalibrate(false);toast(result.state==="ready"?"已保存录音时间":"已暂停合用录音",result.state==="ready"?"info":"err");
    }catch{toast("请刷新查看录音时间是否已保存。","err")}
    finally{setAligning(false)}
  };
  const [preview, setPreview] = useState<FileItem | null>(null);
  const busyRef = useRef(false);
  // A03 材料保存方式：reference=引用原文件（不复制）；copy=复制进项目。从系统设置读取。
  const [saveMode, setSaveMode] = useState<"reference" | "copy">("reference");
  const [refBusy, setRefBusy] = useState(false);
  const [pathOpen, setPathOpen] = useState(false);
  const [pathBusy, setPathBusy] = useState(false);
  const [pathError, setPathError] = useState("");
  const [pathTarget, setPathTarget] = useState<"new" | FileItem>("new");

  useEffect(() => {
    getJson<WorkspaceSettings>("/api/v1/settings")
      .then((s) => setSaveMode(s.media_save_mode))
      .catch(() => undefined);
  }, []);

  const [removing, setRemoving] = useState<FileItem | null>(null);
  const [materialBusy, setMaterialBusy] = useState(false);
  const [removeError, setRemoveError] = useState("");
  const disabled = materialBusy || refBusy || uploads.some(u=>u.status==="uploading");
  const showRemove = (f:FileItem) => !state.demo && !!f.media_id && ["text","subtitle","video","audio","manual"].includes(f.kind);
  const canRemove = (f:FileItem) => showRemove(f) && !removalBlock(f);
  const fileItems = (files: FileItem[]) => files.map(file=>({
    id:file.media_id!, label:materialLabel(file,state), file,
    detail:file.kind==="manual" ? (file.manual_start_ms == null ? "未标注时间" : fmtTime(file.manual_start_ms,true))+" · 含行为草稿"
      : fileTypeLabel(file.name)+" · "+(file.external?"原文件":"项目副本")
  }));
  const changeFile = (file:FileItem, action:"delete"|"restore") =>
    postJsonRaw("/api/v1/sessions/"+state.id+"/media/"+file.media_id+"/"+action,
      {archive_revision:file.archive_revision ?? 0});
  const confirmRemoval = (file:FileItem) => {
    setPreview(null);
    setRemoveError("");
    setRemoving(file);
  };
  async function updateFile(file:FileItem, action:"delete"|"restore") {
    if (materialBusy) return;
    setMaterialBusy(true);
    try {
      await changeFile(file, action);
      setRemoving(null);
      toast(action==="delete"?"已移入回收站，可随时恢复":"材料已恢复");
      await refresh();
    } catch (err) {
      const message=err instanceof Error ? err.message : "操作失败";
      if(action==="delete") setRemoveError(message);
      else toast(message,"err");
    } finally {setMaterialBusy(false)}
  }
  const deleteHint = "移入本次录制的“回收站”，可恢复。手动补录与对应的行为草稿一起移除。原文件、项目副本和校订保留。";

  const uploadFiles = async (fileList: File[]) => {
    if (busyRef.current) return;
    if (state.demo) {
      toast("当前为虚构演示会话，不允许写入真实素材；请先新建会话。", "err");
      return;
    }
    if (fileList.length === 0) return;
    busyRef.current = true;
    let cur = state;
    const queue = [...fileList];
    for (const file of queue) {
      const key = `${file.name}-${file.size}-${Date.now()}-${Math.random()}`;
      const fail = (msg: string) => {
        setUploads((prev) => [...prev, { key, name: file.name, status: "error", error: msg }]);
      };
      const ext = extOf(file.name);
      if (!ALLOWED_UPLOAD_EXT.includes(ext)) {
        fail(`不支持的文件类型 .${ext || "?"}，仅支持 MP4 / M4A / WAV / MD / TXT / SRT / CSV。`);
        continue;
      }
      if (file.size === 0) {
        fail("文件内容为空，无法导入。");
        continue;
      }
      if (cur.files.some((f) => f.name === file.name)) {
        fail("当前会话中已存在同名材料，已跳过。");
        continue;
      }
      const ft = fileType(file.name);
      if (ft === "video" && hasVideoFile(cur.files)) {
        fail("已有录屏。请先移除原录屏，或添加另一次录制。");
        continue;
      }
      if (ft === "audio" && hasAudioFile(cur.files)) {
        fail("已有录音。请先移除原录音，或添加另一次录制。");
        continue;
      }
      setUploads((prev) => [...prev, { key, name: file.name, status: "uploading" }]);
      try {
        const next = await postRaw("/api/upload?session="+state.id, file, file.name);
        cur = next;
        applyState(next);
        setUploads((prev) => prev.map((u) => (u.key === key ? { ...u, status: "done" } : u)));
      } catch (err) {
        const msg = err instanceof Error ? err.message : "上传失败";
        setUploads((prev) => prev.map((u) => (u.key === key ? { ...u, status: "error", error: msg } : u)));
      }
    }
    busyRef.current = false;
    toast("已完成导入检查", "info");
  };

  const onPick = (e: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    e.target.value = "";
    void uploadFiles(files);
  };

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    void uploadFiles(Array.from(e.dataTransfer.files || []));
  };

  const onDragOver = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    if (!state.demo) setDragging(true);
  };

  // A03 引用模式：通过本机原生对话框选择文件，登记原位置，不复制。
  const referencePick = async () => {
    if (busyRef.current || refBusy || state.demo) return;
    setRefBusy(true);
    try {
      const picked = await getJson<{ supported: boolean; cancelled: boolean; path?: string; paths?: string[]; reason?: string }>(
        "/api/v1/file-picker",
      );
      if (!picked.supported) {
        setPathTarget("new");
        setPathError("");
        setPathOpen(true);
        toast(picked.reason || "当前系统不支持原生选择，请直接输入路径", "info");
        return;
      }
      if (picked.cancelled || !picked.path) return;
      const paths = picked.paths?.length ? picked.paths : [picked.path];
      if (paths.length===1) await registerReference(paths[0]);
      else {
        let added=0, skipped=0;
        for (const path of paths) {
          try {
            const result=await postJsonRaw<{duplicate:boolean}>("/api/v1/sessions/"+state.id+"/media/reference", {path});
            if(result.duplicate) skipped++; else added++;
          } catch (err) {
            const error=err instanceof Error ? err.message : "添加失败";
            setUploads(prev=>[...prev,{key:crypto.randomUUID(),name:path.split("/").pop()||"材料",status:"error",error}]);
          }
        }
        await refresh();
        toast("已添加 "+added+" 份，重复 "+skipped+" 份，失败 "+(paths.length-added-skipped)+" 份","info");
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : "选择文件失败", "err");
    } finally {
      setRefBusy(false);
    }
  };

  const registerReference = async (path: string) => {
    const result = await postJsonRaw<{
      media_id: string;
      duplicate: boolean;
      added_evidence: number;
      duration_ms?: number | null;
    }>(`/api/v1/sessions/${state.id}/media/reference`, { path });
    if (result.duplicate) {
      toast("这份材料已导入", "info");
    } else {
      toast("已添加原文件");
    }
    await refresh();
  };

  const relinkFile = async (file: FileItem, path: string) => {
    await postJsonRaw(`/api/v1/sessions/${state.id}/media/${file.media_id}/relink`, { path });
    toast(`已找到 ${file.name}，原有编码已保留`);
    await refresh();
  };

  const pendingUploads = uploads.filter((u) => u.status !== "done");
  const errorCount = uploads.filter((u) => u.status === "error").length;

  const importHelp = <details className="source-help"><summary>导入说明</summary>
    <p>支持 MP4、M4A、WAV、MD、TXT、SRT 和 CSV。拖入文件会复制到项目。</p>
    <p>操作记录 CSV 需包含 start_ms 和 action，可选 end_ms 和 actor。时间从录屏开始算起，单位为毫秒。</p>
  </details>;

  return (
    <div className="page sources-page" onKeyDown={event=>{
      if (event.key!=="Escape") return;
      const menu = (event.target as HTMLElement).closest<HTMLDetailsElement>(".source-options[open]");
      if (menu) { menu.open=false; menu.querySelector("summary")?.focus(); }
    }}>
      <div className="page-head home-head">
        <div>
          <h1 className="page-title">研究材料 · {studentLabel}</h1>
          {videoBlocked && <p className="page-desc">无法播放录屏，请检查文件位置。</p>}
        </div>
        <div className="head-actions">
          <button type="button" className="btn" onClick={() => state.demo || !state.project_id ? navigate("home") : setNewOpen(true)}>
            <IconPlus size={16} />
            添加录制
          </button>
        </div>
      </div>

      <section
        className={`card drop-card${dragging ? " is-dragging" : ""}${state.demo ? " is-demo" : ""}`}
        onDrop={onDrop}
        onDragOver={onDragOver}
        onDragLeave={() => setDragging(false)}
        aria-label="导入材料"
      >
        <div className="drop-main">
          <div className="drop-icon">
            <IconFolder size={24} />
          </div>
          <div className="drop-text">
            <h2 className="drop-title">{dragging ? "松开后复制到项目" : videoFile ? "添加其他材料" : "添加研究材料"}</h2>
            {state.demo && <p className="drop-desc">演示期间无法添加文件</p>}
          </div>
          {state.demo ? (
            <button type="button" className="btn btn-primary" onClick={() => state.demo || !state.project_id ? navigate("home") : setNewOpen(true)}>
              添加录制
            </button>
          ) : saveMode === "reference" ? (
            <>
              <button type="button" className={videoFile?"btn":"btn btn-primary"} disabled={refBusy} onClick={() => void referencePick()}>
                {refBusy ? "正在选择…" : "选择文件"}
              </button>
              <input
                ref={inputRef}
                type="file"
                multiple
                accept=".mp4,.m4a,.wav,.md,.txt,.srt,.csv"
                className="visually-hidden"
                onChange={onPick}
                aria-label="选择本地材料文件（复制模式）"
              />
            </>
          ) : (
            <>
              <button type="button" className={videoFile?"btn":"btn btn-primary"} onClick={() => inputRef.current?.click()}>
                选择文件
              </button>
              <input
                ref={inputRef}
                type="file"
                multiple
                accept=".mp4,.m4a,.wav,.md,.txt,.srt,.csv"
                className="visually-hidden"
                onChange={onPick}
                aria-label="选择本地材料文件"
              />
            </>
          )}
        </div>
        {!state.demo && !state.files.length && !state.evidence.length && importHelp}
        {pendingUploads.length > 0 ? (
          <div className="upload-list" aria-live="polite">
            {errorCount > 1 && <button type="button" className="link-btn"
              onClick={()=>setUploads(prev=>prev.filter(item=>item.status!=="error"))}>
              清除失败提示（{errorCount}）
            </button>}
            {pendingUploads.map((u) => (
              <div key={u.key} className={`upload-row upload-${u.status}`}>
                {u.status === "uploading" ? <span className="spinner" aria-hidden="true" /> : <IconAlert size={15} />}
                <span className="upload-name">{u.name}</span>
                <span className="upload-state">
                  {u.status === "uploading" ? "正在导入…" : u.error || "导入失败"}
                </span>
                {u.status==="error" && <button
                  type="button"
                  className="icon-btn icon-btn-sm"
                  aria-label={`移除 ${u.name} 的提示`}
                  onClick={() => setUploads((prev) => prev.filter((x) => x.key !== u.key))}
                >
                  <IconX size={14} />
                </button>}
              </div>
            ))}
          </div>
        ) : null}
      </section>

      {(state.files.length>0 || state.evidence.length>0) && <section className="card sources-card">
        <div className="sources-head">
          <h2 className="card-title">研究材料（{state.files.length}）</h2>
          <div className="material-tools">
            {!state.demo && <details className="source-options" name="material-actions">
              <summary className="btn btn-sm">更多</summary>
              <div className="source-options-body">
                <BatchAction title="批量删除材料" hint={deleteHint} disabled={disabled}
                  items={fileItems(state.files.filter(canRemove))} run={item=>changeFile(item.file,"delete")} refresh={refresh} />
                {importHelp}
              </div>
            </details>}
            {audioFile && videoFile && <button type="button" className="btn btn-sm" disabled={disabled||!!videoBlocked||audioFile.state==="missing"}
              onClick={()=>{setPoints(["","","",""]);setCalibrate(true)}}>
              {audioFile.aligned?"调整录音时间":"确认录音时间"}
            </button>}
            {!state.demo&&state.files.length>0&&<button type="button" className="btn btn-sm" disabled={disabled}
              onClick={()=>navigate("prepare")}>划分交互单元</button>}
          </div>
        </div>

        <div className="table-wrap">
          <table className="table sources-table">
            <thead>
              <tr>
                <th>材料名称</th>
                <th>类型</th>
                <th>时长 / 条数</th>
                <th>使用状态</th>
                <th className="th-right">操作</th>
              </tr>
            </thead>
            <tbody>
              {state.files.length === 0 ? (
                <tr>
                  <td colSpan={5} className="td-empty">
                    暂无材料
                  </td>
                </tr>
              ) : (
                state.files.map((f) => {
                  const ft = fileType(f.name);
                  const entries = state.evidence.filter(e=>e.media_id===f.media_id);
                  const manual = f.kind === "manual";
                  const missing = f.state === "missing";
                  const playable = ft === "video" || ft === "audio";
                  const length = f.duration_ms || (ft === "video" ? state.duration * 1000 : 0);
                  const amount = playable ? (length > 0 ? fmtTime(length) : "—")
                    : entries.length ? entries.length + " 条" : "—";
                  const [status,tone] = materialStatus(f, entries, !!videoFile, !!audioFile, !!videoBlocked);
                  const name = materialLabel(f,state);
                  const actionLabel = ft==="video"?"预览":ft==="audio"?"试听":"查看";
                  const relink = f.external && f.media_id && playable ? (
                    <button type="button" className="btn btn-sm source-relink" disabled={disabled} onClick={()=>{
                      setPathTarget(f);setPathError("");setPathOpen(true);
                    }}>重新选择原文件</button>
                  ) : null;
                  const more = showRemove(f) || (relink && !missing);
                  return (
                    <tr key={f.media_id || f.name}>
                      <td className="td-strong">{name}</td>
                      <td>{manual?"手动补录":fileTypeLabel(f.name)}</td>
                      <td>{amount}</td>
                      <td><span className={"badge badge-"+tone}>{status}</span></td>
                      <td className="td-right">
                        <div className="row-actions">
                          {missing && relink ? relink : <button type="button" className="btn btn-sm" disabled={missing && playable} onClick={()=>setPreview(f)}>
                            {actionLabel} <IconArrowUpRight size={13} />
                          </button>}
                          {more && <details className="source-options" name="material-actions">
                            <summary className="btn btn-sm" aria-label={name+"的更多操作"}>···</summary>
                            <div className="source-options-body">
                              {!missing && relink}
                              {showRemove(f) && <RemoveTrigger label={"删除材料「"+name+"」"}
                                disabled={disabled || !!removalBlock(f)}
                                describedBy={removalBlock(f)?"protected-"+f.media_id:undefined}
                                onClick={()=>confirmRemoval(f)}/>}
                              {removalBlock(f) && <span className="material-protection" id={"protected-"+f.media_id}>
                                {removalBlock(f)}，无法删除
                              </span>}
                            </div>
                          </details>}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        <div className="sources-foot">
          {videoFile && !videoBlocked && !state.demo && <button className="btn btn-sm" onClick={()=>navigate(analysisPath(state,"choose"))}>选择分析片段</button>}
          {state.evidence.length > 0 && (
            <button type="button" className="btn" onClick={() => navigate("transcript")}>校对文字</button>
          )}
          <button type="button" className="btn btn-primary"
            disabled={!state.id} onClick={() => navigate("student")}>
            查看学生分析
            <IconArrowRight size={16} />
          </button>
        </div>
      </section>}

      {state.deleted_files.length>0 && <details className="card sources-card material-trash">
        <summary>回收站（{state.deleted_files.length}）</summary>
        <div className="material-tools">
          <span>仅限本次录制，删除不会释放磁盘空间。</span>
          <BatchAction title="批量恢复材料" hint="恢复所选材料及校订。手动补录会一并恢复对应行为。已有音视频不会被覆盖。"
            items={fileItems(state.deleted_files)} disabled={disabled} run={item=>changeFile(item.file,"restore")} refresh={refresh} />
        </div>
        {state.deleted_files.map(f=><div className="material-trash-row" key={f.media_id}>
          <span>{f.kind==="manual" ? materialLabel(f,state)+" · 含行为草稿" : f.name+" · "+(f.external?"原文件":"项目副本")}</span>
          <button className="btn btn-sm" disabled={disabled} onClick={()=>void updateFile(f,"restore")}><IconRestore size={16}/>恢复</button>
        </div>)}
      </details>}
      {removing && <Modal title={"删除材料「"+materialLabel(removing,state)+"」？"} width={460}
        busy={materialBusy} onClose={()=>setRemoving(null)} footer={<>
          <button className="btn" disabled={materialBusy} onClick={()=>setRemoving(null)}>取消</button>
          <button className="btn btn-danger-ghost" disabled={materialBusy}
            onClick={()=>void updateFile(removing,"delete")}>确认删除</button>
        </>}>
        <p className="delete-detail">{removing.kind==="manual"
          ? "这条补录和对应的行为草稿会一起移入“回收站”，随时可以恢复。"
          : "这份材料会移入“回收站”，随时可以恢复。原文件、项目副本和校订都会保留。"}</p>
        {removeError && <p className="inline-error" role="alert">{removeError}</p>}
      </Modal>}
      {newOpen ? (
        <NewSessionModal
          projectId={state.project_id}
          defaultProject={state.project}
          sessions={state.sessions}
          onClose={() => setNewOpen(false)}
          onCreated={() => {
            setUploads([]);
          }}
        />
      ) : null}

      {pathOpen ? (
        <PathModal
          title={pathTarget === "new" ? "选择原文件" : `重新选择原文件 · ${pathTarget.name}`}
          hint={
            pathTarget === "new"
              ? "请粘贴文件的完整路径。文件保留在原位置。"
              : "原文件已被移动或改名时，输入它的新位置。摘要一致才会更新，原有编码已保留。"
          }
          busy={pathBusy}
          error={pathError}
          onClose={() => setPathOpen(false)}
          onSubmit={async (path) => {
            setPathBusy(true);
            setPathError("");
            try {
              if (pathTarget === "new") {
                await registerReference(path);
              } else {
                await relinkFile(pathTarget, path);
              }
              setPathOpen(false);
            } catch (err) {
              setPathError(err instanceof Error ? err.message : "操作失败");
            } finally {
              setPathBusy(false);
            }
          }}
        />
      ) : null}

      {calibrate&&<Modal title="确认录音和录屏的时间" busy={aligning} onClose={()=>setCalibrate(false)}
        footer={<>
          <button className="btn" data-initial-focus disabled={aligning} onClick={()=>setCalibrate(false)}>取消</button>
          <button className="btn btn-primary" disabled={!complete||!!error||aligning} onClick={alignAudio}>
            {aligning?"保存中…":drift?"暂不使用这份录音":"保存"}</button>
        </>}>
        <p>在录屏和录音里找出两处相同的内容，按先后顺序填写时间。</p>
        <table className="table audio-points">
          <thead><tr><th>位置</th><th>录屏时间</th><th>录音时间</th></tr></thead>
          <tbody>{["第一处","第二处"].map((point,row)=>
            <tr key={point}><th scope="row">{point}</th>{["录屏时间","录音时间"].map((label,col)=>{
              const i = row*2+col;
              return <td key={label}><input type="text" className="input" aria-label={point+label}
                disabled={aligning} placeholder="00:00:00" value={points[i]}
                onChange={e=>setPoints(points.map((v,j)=>i===j?e.target.value:v))}/></td>;
            })}</tr>)}</tbody>
        </table>
        {error?<p role="alert" className="inline-error">{error}</p>:complete&&(drift?
          <p role="alert" className="inline-error">两次计算结果相差超过半秒。请重新检查，或暂停合用录音。</p>:
          <p role="status">录音{audioStartLabel(offset)}。已保存的片段保持不变。</p>)}
      </Modal>}
      {preview ? <FilePreviewModal state={state} file={preview} onRemove={canRemove(preview) && !disabled ? ()=>confirmRemoval(preview) : undefined} onClose={() => setPreview(null)} /> : null}

      {errorCount > 0 ? <span className="visually-hidden" role="status">有 {errorCount} 个文件导入失败</span> : null}
    </div>
  );
}

function PathModal({ title, hint, busy, error, onClose, onSubmit }: {
  title: string;
  hint: string;
  busy: boolean;
  error: string;
  onClose: () => void;
  onSubmit: (path: string) => Promise<void>;
}) {
  const [path, setPath] = useState("");
  return (
    <Modal
      title={title}
      subtitle="仅本机路径，不会上传"
      onClose={() => {
        if (!busy) onClose();
      }}
      busy={busy}
      width={560}
      dirty={!!path.trim()}
      footer={cancel=>
        <div className="modal-actions">
          <button type="button" className="btn" disabled={busy} onClick={cancel}>
            取消
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || !path.trim()}
            onClick={() => void onSubmit(path.trim())}
          >
            {busy ? "正在处理…" : path ? "确认" : "请输入路径"}
          </button>
        </div>
      }
    >
      <p className="muted-note" style={{ marginTop: 0 }}>{hint}</p>
      <label className="field">
        <span className="field-label">文件位置</span>
        <input
          className="input"
          value={path}
          onChange={(e) => setPath(e.target.value)}
          placeholder="/Users/…/录屏.mp4"
          autoFocus
          disabled={busy}
          aria-label="文件位置"
        />
      </label>
      {error ? (
        <div className="inline-error" role="alert">
          <IconAlert size={15} />
          <span>{error}</span>
        </div>
      ) : null}
    </Modal>
  );
}

function FilePreviewModal({ state, file, onClose, onRemove }: { state: AppState; file: FileItem; onRemove?:()=>void; onClose: () => void }) {
  const ft = fileType(file.name);
  const chatList = useMemo(() => state.evidence.filter((e) => e.kind === "chat"), [state.evidence]);
  const mediaList = useMemo(() => state.evidence.filter((e) => e.kind === "audio" || e.kind === "screen"), [state.evidence]);
  const showList = ft === "text" || ft === "subtitle" || file.kind==="manual" ? (file.media_id?
    state.evidence.filter(e=>e.media_id===file.media_id):chatList.length?chatList:state.evidence) : [];

  const speakersKnown = ft==="text" && extOf(file.name)!=="csv" && showList.length>0 &&
    showList.every(e=>e.actor==="student" || e.actor==="ai");

  return (
    <Modal
      title={`${ft === "audio" ? "试听" : ft === "video" ? "预览" : "查看"} · ${materialLabel(file,state)}`}
      subtitle={file.kind==="manual" ? "手动补录 · "+(file.manual_start_ms==null?"未标注时间":fmtTime(file.manual_start_ms,true))
        : fileTypeLabel(file.name)+" · "+(state.demo?"演示材料":file.external?"原文件":"项目副本")+(speakersKnown ? " · 已识别发言人" : "")}
      onClose={onClose}
      width={780}
      footer={
        <div className="modal-actions">
          {onRemove && <RemoveTrigger label={"删除材料「"+materialLabel(file,state)+"」"} onClick={onRemove}/>}
          <button type="button" className="btn" onClick={onClose}>
            关闭
          </button>
        </div>
      }
    >
      {ft === "video" ? (
        state.demo ? (
          <div className="preview-demo">
            <FictionalFrame />
            <p className="muted-note">虚构演示画面（非真实学生素材）。真实会话导入 MP4 后，此处直接播放本地录屏。</p>
          </div>
        ) : state.media ? (
          <div className="preview-media">
            <video className="preview-video" src={file.media_id?"/api/v1/sessions/"+state.id+"/media/"+file.media_id:mediaUrl(state.id)} controls preload="metadata" playsInline />
          </div>
        ) : (
          <div className="preview-empty">无法播放，请检查录屏文件。</div>
        )
      ) : ft === "audio" ? (
        state.demo ? (
          <div className="preview-demo">
            <div className="audio-preview-fake">
              <span className="audio-title">虚构演示录音</span>
              <p className="muted-note">演示会话不包含真实录音文件；口述证据可在右侧文字列表与复核页查看。</p>
            </div>
            <div className="text-panel-list">
              {mediaList.map((ev) => (
                <div key={ev.id} className="text-msg is-static">
                  <span className="text-msg-meta">
                    <span className={`role-chip role-${ev.actor}`}>{evidenceActorLabel(ev.actor)}</span>
                    {evidenceHasTime(ev) ? <span className="text-msg-time">{fmtTime(ev.t)}</span> : null}
                  </span>
                  <span className="text-msg-body">{ev.text}</span>
                </div>
              ))}
            </div>
          </div>
        ) : state.media ? (
          <div className="preview-media">
            <audio className="preview-audio" src={file.media_id?"/api/v1/sessions/"+state.id+"/media/"+file.media_id:mediaUrl(state.id)} controls preload="metadata" />
            {hasVideoFile(state.files) && <p>{file.aligned ? "录音"+audioStartLabel(file.offset_ms) : "与录屏一起使用前，请确认录音时间。"}</p>}
          </div>
        ) : (
          <div className="preview-empty">无法试听，请检查录音文件。</div>
        )
      ) : (
        <div className="preview-text">
          {showList.length === 0 ? (
            <div className="preview-empty">暂无可查看的文字</div>
          ) : (
            <div className="text-panel-list">
              {showList.map((ev, i) => (
                <div key={ev.id} className="text-msg is-static">
                  <span className="text-msg-meta">
                    <span className="text-msg-idx">#{i + 1}</span>
                    <span className={`role-chip role-${ev.actor}`}>{evidenceActorLabel(ev.actor)}</span>
                    {evidenceHasTime(ev) ? <span className="text-msg-time">{fmtTime(ev.t)}</span> : <span className="text-msg-notime">未标注时间</span>}
                  </span>
                  <span className="text-msg-body">{ev.text}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
