import { analysisPath } from "../utils";
import { useEffect, useMemo, useRef, useState, type ChangeEvent, type DragEvent } from "react";
import { getJson, mediaUrl, postJsonRaw, postRaw } from "../api/client";
import { useApp } from "../store";
import type { AppState, FileItem, WorkspaceSettings } from "../types";
import {
  ALLOWED_UPLOAD_EXT,
  evidenceActorLabel,
  extOf,
  fileType,
  fileTypeLabel,
  evidenceHasTime,
  fmtBytes,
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

function materialLabel(file: FileItem) {
  if (file.kind !== "manual") return file.name;
  const time = file.manual_start_ms == null ? "未定位" : fmtTime(file.manual_start_ms,true);
  return file.name+" · "+time+" · "+file.media_id?.slice(-6);
}

function removalBlock(file: FileItem) {
  if (file.kind==="manual") return file.delete_reason || "";
  return file.linked_to_event ? "已关联行为" : "";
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
  const alignAudio=async()=>{
    if(!audioFile?.media_id||points.some(p=>!p.trim()||!Number.isFinite(Number(p))||Number(p)<0))return;
    const [a,b,c,d]=points.map(p=>Math.round(+p*1000));
    if(c<=a||d<=b){toast("第二个校时点须晚于第一个","err");return}
    const res=await fetch("/api/v1/sessions/"+state.id+"/media/"+audioFile.media_id+"/alignment",{
      method:"PATCH", headers:{"X-Xingji":"1","X-Request-Id":crypto.randomUUID(),"Content-Type":"application/json"},
      body:JSON.stringify({anchors:[{video_ms:a,audio_ms:b},{video_ms:c,audio_ms:d}],offset_ms:Math.round((a-b+c-d)/2),reason:"研究者核对两个时间点"})});
    const result=await res.json();
    if(!res.ok){toast(result.error,"err");return}
    await refresh();setCalibrate(false);toast(result.message);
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
    id:file.media_id!, label:materialLabel(file), file,
    detail:file.kind==="manual"?"手工记录 · 包含对应的行为草稿":fileTypeLabel(file.name)+" · "+(file.external?"本地引用":"项目副本")+" · "+file.media_id?.slice(-6)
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
      toast(action==="delete"?"已移入已删除材料，可随时恢复":"材料已恢复");
      await refresh();
    } catch (err) {
      const message=err instanceof Error ? err.message : "操作失败";
      if(action==="delete") setRemoveError(message);
      else toast(message,"err");
    } finally {setMaterialBusy(false)}
  }
  const deleteHint = "移入本次录制的“已删除材料”，可恢复。手工补录与对应的行为草稿一起移除。原文件、项目副本和校订保留。";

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
        fail(`不支持的文件类型 .${ext || "?"}，仅支持 MP4 / M4A / WAV / TXT / SRT / CSV。`);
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
        fail("已有录屏。请先移除可删除的录屏，或添加另一次录制。");
        continue;
      }
      if (ft === "audio" && hasAudioFile(cur.files)) {
        fail("已有独立录音。请先移除可删除的录音，或添加另一次录制。");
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
    toast("材料导入处理完成，请核对下方材料配对表", "info");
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
            const error=err instanceof Error ? err.message : "引用失败";
            setUploads(prev=>[...prev,{key:crypto.randomUUID(),name:path.split("/").pop()||"材料",status:"error",error}]);
          }
        }
        await refresh();
        toast("已引用 "+added+" 份，重复 "+skipped+" 份，失败 "+(paths.length-added-skipped)+" 份","info");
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
      toast("该文件已在当前会话中注册（摘要一致），未重复导入", "info");
    } else {
      toast("已引用本地文件（保留原位置，未复制）");
    }
    await refresh();
  };

  const relinkFile = async (file: FileItem, path: string) => {
    await postJsonRaw(`/api/v1/sessions/${state.id}/media/${file.media_id}/relink`, { path });
    toast(`已重新关联 ${file.name}；证据与编码保持不变`);
    await refresh();
  };

  const pendingUploads = uploads.filter((u) => u.status !== "done");
  const errorCount = uploads.filter((u) => u.status === "error").length;

  return (
    <div className="page sources-page">
      <div className="page-head home-head">
        <div>
          <h1 className="page-title">研究材料 · {studentLabel}</h1>
          {videoBlocked && <p className="page-desc">录屏无法读取，请重新关联文件。</p>}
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
            <h2 className="drop-title">{videoFile?"添加录音或文字（可选）":"拖入录屏（MP4）"}</h2>
            {state.demo ? <p className="drop-desc">演示会话不能导入文件，请先新建会话。</p> :
              <details className="drop-desc">
                <summary>操作日志 CSV 格式</summary>
                必填 start_ms、action，可选 end_ms、actor。时间按原片毫秒填写。
              </details>}
          </div>
          {state.demo ? (
            <button type="button" className="btn btn-primary" onClick={() => state.demo || !state.project_id ? navigate("home") : setNewOpen(true)}>
              新建真实会话
            </button>
          ) : saveMode === "reference" ? (
            <>
              <button type="button" className={videoFile?"btn":"btn btn-primary"} disabled={refBusy} onClick={() => void referencePick()}>
                {refBusy ? "正在选择…" : "选择本地文件（引用）"}
              </button>
              <input
                ref={inputRef}
                type="file"
                multiple
                accept=".mp4,.m4a,.wav,.txt,.srt,.csv"
                className="visually-hidden"
                onChange={onPick}
                aria-label="选择本地材料文件（复制模式）"
              />
            </>
          ) : (
            <>
              <button type="button" className={videoFile?"btn":"btn btn-primary"} onClick={() => inputRef.current?.click()}>
                选择本地文件
              </button>
              <input
                ref={inputRef}
                type="file"
                multiple
                accept=".mp4,.m4a,.wav,.txt,.srt,.csv"
                className="visually-hidden"
                onChange={onPick}
                aria-label="选择本地材料文件"
              />
            </>
          )}
        </div>
        <div className="drop-formats">MP4 / M4A / WAV / TXT / SRT / CSV</div>
        {!state.demo ? (
          <div className="drop-hint">
            {saveMode === "reference"
              ? "可多选文件，引用保留原路径，拖入会复制。"
              : "可多选文件，复制到本地项目。"}
          </div>
        ) : null}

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
          <div className="sources-title-wrap">
            <h2 className="card-title">
              已导入材料
            </h2>
            <span className="badge badge-blue">{state.files.length} 份材料</span>
          </div>
          <div className="material-tools">
          <BatchAction title="批量删除材料" hint={deleteHint} disabled={disabled}
            items={fileItems(state.files.filter(canRemove))} run={item=>changeFile(item.file,"delete")} refresh={refresh} />
          {audioFile && videoFile && <button
            type="button"
            className="btn btn-sm"
            onClick={()=>setCalibrate(true)}
          >
            调整时间偏移
          </button>}
          </div>
        </div>

        <div className="table-wrap">
          <table className="table sources-table">
            <thead>
              <tr>
                <th>文件</th>
                <th>材料类型</th>
                <th>时长或范围</th>
                <th>对齐方式</th>
                <th>检验</th>
                <th className="th-right">操作</th>
              </tr>
            </thead>
            <tbody>
              {state.files.length === 0 ? (
                <tr>
                  <td colSpan={6} className="td-empty">
                    暂无材料
                  </td>
                </tr>
              ) : (
                state.files.map((f) => {
                  const ft = fileType(f.name);
                  const entries = state.evidence.filter(e=>e.media_id===f.media_id);
                  const chatCount = entries.length;
                  const chatTimed = entries.some(evidenceHasTime);
                  const rolesOk = chatCount>0 && entries.every(e=>e.actor==="student" || e.actor==="ai");
                  const range =
                    ft === "video" || ft === "audio"
                      ? state.duration > 0
                        ? fmtTime(f.duration_ms || state.duration * 1000)
                        : "—"
                      : ft === "text"
                        ? chatCount > 0
                          ? `${chatCount} 条消息`
                          : fmtBytes(f.size)
                        : fmtBytes(f.size);
                  const align =
                    ft === "video"
                      ? "原片基准"
                      : extOf(f.name)==="csv"?"原片毫秒": ft === "audio"
                        ? "偏移 "+(f.offset_ms||0)+" ms"
                        : ft === "text"
                          ? chatTimed
                            ? "消息时间戳"
                            : "无时间文本"
                          : "字幕时间";
                  const check =
                    ft === "video"
                      ? videoBlocked ? { label: "请检查视频文件", tone: "amber" } : { label: "可读取", tone: "green" }
                      : ft === "audio"
                        ? { label: f.state==="unaligned"?"未对齐":"可用", tone: f.state==="unaligned"?"amber":"green" }
                        : ft === "text"
                          ? rolesOk
                            ? { label: "角色已核对", tone: "green" }
                            : { label: "待核对", tone: "amber" }
                          : { label: "已读取", tone: "green" };
                  const actionLabel =
                    ft === "video" ? "预览" : ft === "audio" ? "试听" : "查看";
                  return (
                    <tr key={f.media_id || f.name}>
                      <td className="td-strong">
                        {materialLabel(f)}
                        {f.external ? <span className="badge badge-gray sources-ref-badge">引用</span> : null}
                      </td>
                      <td>{f.kind==="manual"?"手工记录":fileTypeLabel(f.name)}</td>
                      <td>{f.kind==="manual"?entries.length+" 条":range}</td>
                      <td>{f.kind==="manual"?"手工定位":align}</td>
                      <td>
                        <span className={`badge badge-${check.tone}`}>{check.label}</span>
                      </td>
                      <td className="td-right">
                        <span className="row-actions">
                          {f.external && f.media_id && (ft === "video" || ft === "audio") ? (
                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={() => {
                                setPathTarget(f);
                                setPathError("");
                                setPathOpen(true);
                              }}
                            >
                              重新关联
                            </button>
                          ) : null}
                          <button type="button" className="btn btn-sm" onClick={() => setPreview(f)}>
                            {actionLabel} <IconArrowUpRight size={13} />
                          </button>
                          {showRemove(f) && <RemoveTrigger label={"删除材料「"+materialLabel(f)+"」"}
                            disabled={disabled || !!removalBlock(f)}
                            describedBy={removalBlock(f)?"protected-"+f.media_id:undefined}
                            onClick={()=>confirmRemoval(f)}/>}
                        </span>
                        {showRemove(f) && removalBlock(f) && <small className="material-protection" id={"protected-"+f.media_id}>
                          {removalBlock(f)}，暂不可删除
                        </small>}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {hasAudioFile(state.files) && hasVideoFile(state.files) && (
          <div className="sources-note">整片分析可选录屏原声。独立录音需在选段后打开「本机处理工具」转写，不会随视频发送。</div>
        )}

        <div className="sources-foot">
          {videoFile && !videoBlocked && !state.demo && <button className="btn btn-sm" onClick={()=>navigate(analysisPath(state,"choose"))}>自定义时间段</button>}
          {state.evidence.length > 0 && (
            <button type="button" className="btn" onClick={() => navigate("transcript")}>文字校对（可选）</button>
          )}
          <button type="button" className="btn btn-primary"
            disabled={videoBlocked || !(state.duration>0 || state.evidence.length)}
            onClick={() => navigate(videoFile && !state.demo ? analysisPath(state,"runs") : state.duration>0 ? "clips?analysis=1" : "runs")}>
            {videoFile && !state.demo ? "视频分析" : "开始分析"}
            <IconArrowRight size={16} />
          </button>
        </div>
      </section>}

      {state.deleted_files.length>0 && <details className="card sources-card material-trash">
        <summary>已删除材料（{state.deleted_files.length}）</summary>
        <div className="material-tools">
          <span>仅限本次录制，删除不会释放磁盘空间。</span>
          <BatchAction title="批量恢复材料" hint="恢复所选材料及校订。手工补录会一并恢复对应行为。已有音视频不会被覆盖。"
            items={fileItems(state.deleted_files)} disabled={disabled} run={item=>changeFile(item.file,"restore")} refresh={refresh} />
        </div>
        {state.deleted_files.map(f=><div className="material-trash-row" key={f.media_id}>
          <span>{f.kind==="manual" ? materialLabel(f)+" · 含行为草稿" : f.name+" · "+(f.external?"引用":"副本")+" · "+f.media_id?.slice(-6)}</span>
          <button className="btn btn-sm" disabled={disabled} onClick={()=>void updateFile(f,"restore")}><IconRestore size={16}/>恢复</button>
        </div>)}
      </details>}
      {removing && <Modal title={"删除材料「"+materialLabel(removing)+"」？"} width={460}
        busy={materialBusy} onClose={()=>setRemoving(null)} footer={<>
          <button className="btn" disabled={materialBusy} onClick={()=>setRemoving(null)}>取消</button>
          <button className="btn btn-danger-ghost" disabled={materialBusy}
            onClick={()=>void updateFile(removing,"delete")}>确认删除</button>
        </>}>
        <p className="delete-detail">{removing.kind==="manual"
          ? "这条补录和对应的行为草稿会一起移入“已删除材料”，随时可以恢复。"
          : "这份材料会移入“已删除材料”，随时可以恢复。原文件、项目副本和校订都会保留。"}</p>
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
          title={pathTarget === "new" ? "引用本地文件" : `重新关联 ${pathTarget.name}`}
          hint={
            pathTarget === "new"
              ? "输入文件的绝对路径（例如 /Users/你/Desktop/录屏.mp4）。引用后文件保留在原位置，不复制进项目。"
              : "原文件已被移动或改名时，输入它的新位置。摘要一致才会更新；证据与编码保持不变。"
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

      {calibrate&&<Modal title="录音与原片校时" onClose={()=>setCalibrate(false)}
        footer={<button className="btn btn-primary" disabled={points.some(p=>!p.trim())} onClick={()=>alignAudio().catch(()=>toast("校时未保存","err"))}>确认偏移</button>}>
        <p>输入两个相同事件在原片和录音中的位置，单位为秒。偏移仅用于后续转写，保留已有证据。</p>
        {["原片位置 1","录音位置 1","原片位置 2","录音位置 2"].map((label,i)=>
          <label key={i} className="field">{label}<input type="number" className="input" min="0" step=".001" value={points[i]}
            onChange={e=>setPoints(points.map((v,j)=>i===j?e.target.value:v))}/></label>)}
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
        <span className="field-label">文件绝对路径</span>
        <input
          className="input"
          value={path}
          onChange={(e) => setPath(e.target.value)}
          placeholder="/Users/…/录屏.mp4"
          autoFocus
          disabled={busy}
          aria-label="文件绝对路径"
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

  return (
    <Modal
      title={`${ft === "audio" ? "试听" : ft === "video" ? "预览" : "查看"} · ${materialLabel(file)}`}
      subtitle={file.kind==="manual"?"手工记录":`${fileTypeLabel(file.name)} · ${fmtBytes(file.size)}${state.demo ? " · 虚构样例" : ""}`}
      onClose={onClose}
      width={780}
      footer={
        <div className="modal-actions">
          <span className="modal-foot-note">
            {ft === "audio"
              ? "这里播放原始录音，转写时按已设置的时间偏移对齐。"
              : ft === "video"
                ? "录屏原片支持按 Range 读取；仅用于核对，不在此处运行模型。"
                : "文字证据保留角色与原文；没有时间的文字不生成虚假时间戳。"}
          </span>
          {onRemove && <RemoveTrigger label={"删除材料「"+materialLabel(file)+"」"} onClick={onRemove}/>}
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
            <p className="muted-note">原片总时长 {state.duration > 0 ? fmtTime(state.duration * 1000) : "未知"}；支持 Range 分段读取。</p>
          </div>
        ) : (
          <div className="preview-empty">当前会话没有可预览的视频文件，可能素材已失效，请重新导入对应材料。</div>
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
            <p className="muted-note">独立录音按原片时间 +0.00 s 对齐；若首尾漂移需人工核对，本版不自动合并。</p>
          </div>
        ) : (
          <div className="preview-empty">当前会话没有可试听的录音文件，请重新导入对应材料。</div>
        )
      ) : (
        <div className="preview-text">
          {showList.length === 0 ? (
            <div className="preview-empty">尚未解析到文字证据。导入 TXT / SRT / CSV 后，可在复核页对照原文。</div>
          ) : (
            <div className="text-panel-list">
              {showList.map((ev, i) => (
                <div key={ev.id} className="text-msg is-static">
                  <span className="text-msg-meta">
                    <span className="text-msg-idx">#{i + 1}</span>
                    <span className={`role-chip role-${ev.actor}`}>{evidenceActorLabel(ev.actor)}</span>
                    {evidenceHasTime(ev) ? <span className="text-msg-time">{fmtTime(ev.t)}</span> : <span className="text-msg-notime">无时间</span>}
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
