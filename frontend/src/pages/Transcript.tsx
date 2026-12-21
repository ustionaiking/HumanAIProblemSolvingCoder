import { Choice } from "../components/Choice";
import { BatchAction } from "../components/Modal";
import { analysisPath } from "../utils";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, getJson, mediaUrl, postJsonRaw, putJsonRaw } from "../api/client";
import { useApp } from "../store";
import { fmtTime } from "../utils";
import { IconAlert, IconArrowRight, IconCheck, IconRefresh, IconSearch } from "../components/Icons";

type Actor = "student" | "ai" | "researcher" | "unknown";
type Status = "pending" | "corrected" | "doubt" | "excluded";

interface EvidenceDraft {
  base_revision: number;
  draft_version: number;
  updated_at: string;
  form: { corrected_text?: string; actor?: Actor; status?: Status; note?: string };
}

interface EvidenceRow {
  id: string;
  text: string;
  corrected_text: string;
  actor: Actor;
  original_actor: Actor;
  start_ms: number | null;
  end_ms: number | null;
  origin: string;
  source: string;
  ordinal: number;
  status: Status;
  note: string;
  revision: number;
  draft: EvidenceDraft | null;
  anchor: { message_id?: number };
}

interface EvidenceResponse {
  items: EvidenceRow[];
  untimed: EvidenceRow[];
}

const ACTORS: { value: Actor; label: string }[] = [
  { value: "student", label: "学生" },
  { value: "ai", label: "AI" },
  { value: "unknown", label: "未知" },
  { value: "researcher", label: "研究者" },
];
const STATUS_LABEL: Record<Status, string> = { pending: "待校对", corrected: "已校对", doubt: "存疑", excluded: "无关" };
const SOURCE_LABEL: Record<string, string> = { srt: "字幕", txt: "对话", whisper: "本机转写", ocr: "画面文字", frame: "画面", manual: "手工补录", legacy: "旧存档" };

function actorText(actor: Actor): string {
  return ACTORS.find((x) => x.value === actor)?.label || "未知";
}

export function TranscriptPage() {
  const { state, navigate, toast, setGuard, studentLabel, route, applyState } = useApp();
  const [rows, setRows] = useState<EvidenceRow[]>([]);
  const [untimed, setUntimed] = useState<EvidenceRow[]>([]);
  const [selectedId, setSelectedId] = useState(state?.workspace.evidence_id || "");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [query, setQuery] = useState(state?.workspace.filters.query || "");
  const [actorFilter, setActorFilter] = useState(state?.workspace.filters.actor || "");
  const [sourceFilter, setSourceFilter] = useState(state?.workspace.filters.source || "");
  const [showOriginal, setShowOriginal] = useState(false);
  const [form, setForm] = useState({ corrected_text: "", actor: "unknown" as Actor, status: "corrected" as Status, note: "" });
  const [committing,setCommitting]=useState(false);
  const [dirty, setDirty] = useState(false);
  const [saveState, setSaveState] = useState<"idle" | "editing" | "saving" | "saved" | "error">("idle");
  const [draftVersion, setDraftVersion] = useState(0);
  const videoRef = useRef<HTMLVideoElement>(null);
  const seqRef = useRef(0);
  const draftTimer = useRef<number | null>(null);
  const selectedRef = useRef<EvidenceRow | null>(null);
  const formRef = useRef(form);
  const dirtyRef = useRef(false);
  const draftVersionRef = useRef(0);
  const savingDraft = useRef(false);
  formRef.current = form;
  dirtyRef.current = dirty;
  draftVersionRef.current = draftVersion;

  const sid = state?.id || "";
  const [affected, setAffected] = useState<string[]>([]);
  const startMs = Math.round((state?.start || 0) * 1000);
  const endMs = Math.round((state?.end || 0) * 1000);
  const selected = useMemo(() => [...rows, ...untimed].find((x) => x.id === selectedId) || null, [rows, untimed, selectedId]);
  selectedRef.current = selected;

  const load = useCallback(async () => {
    if (!sid) return;
    const seq = ++seqRef.current;
    setLoading(true);
    setError("");
    try {
      const suffix = state?.media ? `?start_ms=${startMs}&end_ms=${endMs}` : "";
      const data = await getJson<EvidenceResponse>(`/api/v1/sessions/${sid}/evidence${suffix}`);
      if (seq !== seqRef.current) return;
      setRows(data.items);
      setUntimed(data.untimed);
      setSelectedId((current) => {
        if (current && [...data.items, ...data.untimed].some((x) => x.id === current)) return current;
        return state?.workspace.evidence_id && [...data.items, ...data.untimed].some((x) => x.id === state.workspace.evidence_id)
          ? state.workspace.evidence_id
          : data.items[0]?.id || data.untimed[0]?.id || "";
      });
    } catch (err) {
      if (seq === seqRef.current) setError(err instanceof Error ? err.message : "读取会话记录失败");
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, [sid, startMs, endMs, state?.media]);

  useEffect(() => {
    setAffected([]);
    setSelectedId(state?.workspace.evidence_id || "");
    setQuery(state?.workspace.filters.query || "");
    setActorFilter(state?.workspace.filters.actor || "");
    setSourceFilter(state?.workspace.filters.source || "");
  }, [sid]);

  useEffect(() => {
    seqRef.current += 1;
    setRows([]);
    setUntimed([]);
    void load();
    return () => { seqRef.current += 1; };
  }, [load]);

  const hydratedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!selected) {
      // 会话切换/清空：重置水合标记，下一次选中时重新载入表单
      hydratedRef.current = null;
      return;
    }
    // 竞态修复：selectedId 先到位、行数据后到时，旧的 [selectedId] 依赖会在 selected 仍为 null 时提前返回，
    // 且行到达后不再触发，导致草稿/校订永远不进表单。改为以 selected 驱动，并用已水合 ID 守卫：
    // 同一证据的刷新（load 重跑）不重置表单，避免擦掉正在输入的内容；换证据才重新载入。
    if (hydratedRef.current === selected.id) return;
    hydratedRef.current = selected.id;
    const draft = selected.draft;
    const next = {
      corrected_text: draft?.form.corrected_text ?? selected.corrected_text ?? "",
      actor: draft?.form.actor ?? selected.actor,
      status: draft?.form.status ?? (selected.status === "pending" ? "corrected" : selected.status),
      note: draft?.form.note ?? selected.note ?? "",
    };
    setForm(next);
    setDraftVersion(draft?.draft_version || 0);
    setDirty(false);
    setSaveState(draft ? "saved" : "idle");
    setError("");
    if (selected.start_ms !== null && videoRef.current) {
      videoRef.current.currentTime = selected.start_ms / 1000;
      videoRef.current.pause();
    }
  }, [selected]);

  const saveWorkspace = useCallback((cursorMs?: number) => {
    if (!sid || !selectedRef.current) return;
    const current = selectedRef.current;
    void putJsonRaw(`/api/v1/sessions/${sid}/workspace`, {
      route: "transcript", evidence_id: current.id, cursor_ms: cursorMs ?? current.start_ms ?? 0,
      filters: { start_ms: startMs, end_ms: endMs, actor: actorFilter, source: sourceFilter, query },
    }).catch(() => undefined);
  }, [sid, startMs, endMs, actorFilter, sourceFilter, query]);

  useEffect(() => {
    if (!selected) return;
    const timer = window.setTimeout(() => saveWorkspace(selected.start_ms ?? state?.workspace.cursor_ms ?? 0), 120);
    return () => window.clearTimeout(timer);
  }, [selectedId, selected, actorFilter, sourceFilter, query, saveWorkspace, state?.workspace.cursor_ms]);

  const saveDraft = useCallback(async (): Promise<boolean> => {
    const current = selectedRef.current;
    if (!current || !dirtyRef.current) return true;
    if (savingDraft.current) return false;
    savingDraft.current = true;
    const snapshot = formRef.current;
    setSaveState("saving");
    setError("");
    try {
      const result = await putJsonRaw<{ draft_version: number; updated_at: string }>(`/api/v1/sessions/${sid}/evidence/${current.id}/draft`, {
        reviewer_id:state?.reviewer_id,base_revision: current.revision,
        expected_draft_version: draftVersionRef.current,
        form: snapshot,
      });
      const saved = { ...result, base_revision: current.revision, form: snapshot };
      const update = (items: EvidenceRow[]) => items.map(row => row.id === current.id ? {...row,draft:saved} : row);
      setRows(update);
      setUntimed(update);
      if (selectedRef.current?.id !== current.id) return true;
      draftVersionRef.current = result.draft_version;
      setDraftVersion(result.draft_version);
      if (formRef.current !== snapshot) {
        setSaveState("editing");
        return false;
      }
      setDirty(false);
      setSaveState("saved");
      return true;
    } catch (err) {
      setSaveState("error");
      setError(err instanceof Error ? err.message : "草稿保存失败");
      return false;
    } finally {
      savingDraft.current = false;
    }
  }, [sid,state?.reviewer_id]);

  useEffect(() => {
    if(committing){
      setGuard({message:"正在提交校订，请等待保存完成。"});
      return ()=>setGuard(null);
    }
    if (!dirty) {
      setGuard(null);
      return;
    }
    setGuard({
      message: "当前校订还在编辑中。可先保存草稿再离开，切回本会话后仍会恢复。",
      saveLabel: "保存草稿并离开",
      onSave: () => saveDraft(),
    });
    return () => setGuard(null);
  }, [dirty, form, saveDraft, setGuard, committing]);

  useEffect(() => {
    if (!dirty) return;
    if (draftTimer.current) window.clearTimeout(draftTimer.current);
    draftTimer.current = window.setTimeout(() => { void saveDraft(); }, 500);
    return () => { if (draftTimer.current) window.clearTimeout(draftTimer.current); };
  }, [form, dirty, draftVersion, saveDraft]);

  useEffect(()=>{
    const shortcut=(e:KeyboardEvent)=>{
      if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==="s"&&!e.altKey&&!document.querySelector(".modal-overlay")){
        e.preventDefault();
        if(saveState!=="saving")void saveDraft();
      }
    };
    window.addEventListener("keydown",shortcut);
    return ()=>window.removeEventListener("keydown",shortcut);
  },[saveDraft,saveState]);

  const changeForm = (patch: Partial<typeof form>) => {
    setForm((old) => ({ ...old, ...patch }));
    setDirty(true);
    setSaveState("editing");
  };

  const selectRow = async (row: EvidenceRow) => {
    if (committing||row.id === selectedId) return;
    if (!(await saveDraft())) return;
    setSelectedId(row.id);
  };

  const saveCorrection = async (goNext = false): Promise<boolean> => {
    const current = selectedRef.current;
    if (!current) return false;
    if(committing)return false;
    const submitted = seqRef.current;
    if (!(await saveDraft()) || submitted !== seqRef.current) return false;
    setCommitting(true);
    setSaveState("saving");
    setError("");
    try {
      const result = await postJsonRaw<{ revision: number; affected_events:string[] }>(`/api/v1/sessions/${sid}/evidence/${current.id}/corrections`, {
        reviewer_id:state?.reviewer_id,expected_revision: current.revision,
        corrected_text: formRef.current.corrected_text,
        actor: formRef.current.actor,
        status: formRef.current.status,
        note: formRef.current.note,
        draft_version: draftVersionRef.current,
      });
      if (submitted !== seqRef.current) return false;
      setDirty(false);
      draftVersionRef.current=0;setDraftVersion(0);
      setSaveState("saved");
      toast(`已保存校订 · 第 ${result.revision} 版`);
      setAffected(result.affected_events);
      const oldId = current.id;
      const reload = load();
      const seq = seqRef.current;
      await reload;
      if (seq !== seqRef.current) return true;
      try {
        const updated = await getJson("/api/v1/sessions/"+sid+"/state");
        if (seq === seqRef.current) applyState(updated);
      } catch {
        if (seq === seqRef.current) setError("校订已保存，工作台状态更新失败，请刷新。");
      }
      if (goNext && seq === seqRef.current) {
        const next = rows[rows.findIndex((x) => x.id === oldId) + 1] || untimed[0];
        if (next) setSelectedId(next.id);
      }
      return true;
    } catch (err) {
      if (submitted !== seqRef.current) return false;
      setSaveState("error");
      let message = err instanceof Error ? err.message : "校订保存失败，请核对版本";
      if (err instanceof ApiError && err.status === 409) {
        const latest = err.details.current as { corrected_text?: unknown; revision?: unknown } | undefined;
        if (latest) message += ` 服务器最新为第 ${String(latest.revision)} 版：${String(latest.corrected_text || "")}。本人编辑框内容已保留。`;
      }
      setError(message);
      return false;
    }finally{setCommitting(false)}
  };

  const filtered = useMemo(() => rows.filter((row) => {
    if (actorFilter && row.actor !== actorFilter) return false;
    if (sourceFilter && row.origin !== sourceFilter) return false;
    if (query && !(row.text + row.corrected_text).toLowerCase().includes(query.toLowerCase())) return false;
    return true;
  }), [rows, actorFilter, sourceFilter, query]);
  const filteredUntimed = useMemo(() => untimed.filter((row) => {
    if (actorFilter && row.actor !== actorFilter) return false;
    if (sourceFilter && row.origin !== sourceFilter) return false;
    if (query && !(row.text + row.corrected_text).toLowerCase().includes(query.toLowerCase())) return false;
    return true;
  }), [untimed, actorFilter, sourceFilter, query]);

  if (!state) return null;
  if (state.empty || !sid) {
    return <section className="card empty-card"><h1>还没有研究会话</h1><p>请先在研究材料中新建会话。</p><button className="btn btn-primary" onClick={() => navigate("sources")}>前往研究材料</button></section>;
  }

  const renderRow = (row: EvidenceRow) => (
    <button type="button" key={row.id} className={`transcript-row${selectedId === row.id ? " is-active" : ""}`} onClick={() => void selectRow(row)}>
      <span className="transcript-row-time">{row.start_ms === null ? "无时间" : fmtTime(row.start_ms, true)}</span>
      <span className={`role-chip role-${row.actor}`}>{actorText(row.actor)}</span>
      <span className="transcript-row-source">{SOURCE_LABEL[row.origin] || row.source}</span>
      <span className="transcript-row-text">{row.corrected_text || row.text}</span>
      <span className={`transcript-status status-${row.status}`}>{STATUS_LABEL[row.status]}</span>
    </button>
  );

  return (
    <div className="page transcript-page">
      <div className="page-head">
        <div>
          <h1 className="page-title">文字校对</h1><button className="link-btn" onClick={()=>navigate(analysisPath(state,"review"))}>返回编码工作台</button>
          <p className="page-desc">{state.project} / {studentLabel} / {state.media ? `${fmtTime(startMs, true)}–${fmtTime(endMs, true)}` : "纯文字材料"}</p>
        </div>
        <div className="head-actions">
          <button type="button" className="btn" onClick={() => void load()}><IconRefresh size={15} />刷新</button>
          <button type="button" className="btn btn-primary" onClick={() => { void saveDraft().then((ok) => { if (ok) navigate("export?tab=transcript"); }); }}>
            导出会话记录<IconArrowRight size={16} />
          </button>
        </div>
      </div>

      {error ? <div className="inline-error" role="alert"><IconAlert size={16} /><span>{error}</span></div> : null}

      {affected.length>0 && <p className="page-desc" role="status">本次校订后，以下记录的全部支持证据均已标为无关，暂不计入统计。请回工作台核对 {affected.join("、")}</p>}
      <div className={`transcript-layout${showOriginal ? " is-material-open" : ""}`}>
        <section className="card transcript-player">
          <div className="card-head"><h2 className="card-title">原片回放</h2><span className="badge badge-gray">{selected?.start_ms === null ? "仅文字定位" : selected ? fmtTime(selected.start_ms, true) : "—"}</span></div>
          {state.media ? (
            <video ref={videoRef} className="transcript-video" src={mediaUrl(sid)} controls preload="metadata"
              onPause={(e) => saveWorkspace(Math.round(e.currentTarget.currentTime * 1000))}
              onSeeked={(e) => saveWorkspace(Math.round(e.currentTarget.currentTime * 1000))} />
          ) : (
            <div className="transcript-no-media">当前会话只有文字材料。无时间消息按原始顺序排列，不会放到 00:00。</div>
          )}
          <div className="transcript-player-note">点击右侧记录会跳至原片对应毫秒并暂停。切片仅改变当前视图，不清空记录。</div>
          {selected ? <button type="button" className="link-btn" onClick={() => setShowOriginal((x) => !x)}>{showOriginal ? "收起原始材料" : "查看原始材料"}</button> : null}
          {showOriginal && selected ? <div className="transcript-original-file"><strong>来源：</strong>{selected.source}<br /><strong>原文序号：</strong>{selected.anchor.message_id || selected.ordinal + 1}<br /><strong>原始主体：</strong>{actorText(selected.original_actor)}</div> : null}
        </section>

        <section className="card transcript-records">
          <div className="transcript-filters">
            <label className="transcript-search"><IconSearch size={15} /><input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索原文或校订" /></label>
            <Choice className="input" value={actorFilter} onChange={nextValue=> setActorFilter(nextValue)} aria-label="按发言者筛选">
              <option value="">全部发言者</option>{ACTORS.map((x) => <option key={x.value} value={x.value}>{x.label}</option>)}
            </Choice>
            <Choice className="input" value={sourceFilter} onChange={nextValue=> setSourceFilter(nextValue)} aria-label="按来源筛选">
              <option value="">全部来源</option>{Object.entries(SOURCE_LABEL).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </Choice>
          </div>
          <BatchAction key={sid} title="批量标为存疑" disabled={dirty || loading || saveState==="saving"} reason
            hint="仅列出当前筛选中尚未校对且没有草稿的记录，包含未定位文字。保留原文和发言者。"
            items={[...filtered,...filteredUntimed].filter(r=>r.status==="pending" && !r.revision && !r.draft).map(r=>({
              id:r.id,label:(r.start_ms===null?"未定位":fmtTime(r.start_ms,true))+" · "+r.source+" · "+(r.ordinal+1),
              detail:r.text.slice(0,120),actor:r.actor
            }))}
            run={(item,note)=>postJsonRaw("/api/v1/sessions/"+sid+"/evidence/"+item.id+"/corrections",{
              status:"doubt",expected_revision:0,corrected_text:"",actor:item.actor,note,batch:true
            })}
            refresh={async()=>{hydratedRef.current=null;await load()}}/>
          <BatchAction key={"draft-"+sid} title="删除校对草稿" disabled={dirty || loading || saveState==="saving"}
            hint="可选一条或多条。只删除当前筛选中勾选的个人草稿，无法撤销。保留原文和正式校订。"
            items={[...filtered,...filteredUntimed].flatMap(r=>r.draft ? [{
              id:r.id,label:(r.start_ms===null?"未定位":fmtTime(r.start_ms,true))+" · "+r.source+" · "+(r.ordinal+1),
              detail:r.text.slice(0,120),draft:r.draft
            }] : [])}
            run={({id,draft})=>postJsonRaw("/api/v1/sessions/"+sid+"/evidence/"+id+"/draft/delete",{
              expected_draft_version:draft.draft_version,updated_at:draft.updated_at
            })}
            refresh={async()=>{hydratedRef.current=null;await load()}}/>
          <div className="transcript-list">
            {loading ? <div className="td-empty">正在读取会话记录…</div> : null}
            {!loading && filtered.length === 0 && filteredUntimed.length === 0 ? <div className="td-empty">当前范围没有记录。可调整选段或筛选条件。</div> : null}
            {filtered.map(renderRow)}
            {filteredUntimed.length ? <div className="transcript-untimed-title">未定位文字 · 按原顺序</div> : null}
            {filteredUntimed.map(renderRow)}
          </div>
        </section>
      </div>

      {selected ? (
        <section className="card transcript-editor">
          <div className="card-head">
            <div><h2 className="card-title">正在校对 · {selected.id}</h2><span className="muted-note">正式校订第 {selected.revision} 版 {draftVersion ? `· 草稿第 ${draftVersion} 版` : ""}</span></div>
            <span className={`save-state is-${saveState}`}>{saveState === "editing" ? "编辑中" : saveState === "saving" ? "保存中…" : saveState === "saved" ? "草稿/校订已保存" : saveState === "error" ? "保存失败" : "尚未修改"}</span>
          </div>
          <div className="transcript-edit-grid">
            <div className="transcript-raw"><span className="field-label">原始转写（只读）</span><p>{selected.text}</p></div>
            <label className="field"><span className="field-label">人工校订</span><textarea className="input textarea" rows={3} disabled={committing} value={form.corrected_text} onChange={(e) => changeForm({ corrected_text: e.target.value })} placeholder="留空表示尚未校订；选择已校对时必填" /></label>
          </div>
          <div className="transcript-edit-meta">
            <label className="field"><span className="field-label">发言者</span><Choice className="input" disabled={committing} value={form.actor} onChange={nextValue=> changeForm({ actor: nextValue as Actor })}>{ACTORS.map((x) => <option key={x.value} value={x.value}>{x.label}</option>)}</Choice></label>
            <label className="field"><span className="field-label">记录状态</span><Choice className="input" disabled={committing} value={form.status} onChange={nextValue=> changeForm({ status: nextValue as Status })}><option value="corrected">已校对</option><option value="pending">待校对</option><option value="doubt">存疑</option><option value="excluded">无关（不导出）</option></Choice></label>
            <label className="field transcript-note"><span className="field-label">备注 / 存疑原因</span><input className="input" disabled={committing} value={form.note} onChange={(e) => changeForm({ note: e.target.value })} placeholder="例如：已回听原片并核对画面" /></label>
          </div>
          <div className="transcript-editor-actions">
            <button type="button" className="btn" title="保存草稿（⌘ / Ctrl + S）" disabled={!dirty||saveState==="saving"} onClick={()=>void saveDraft()}>保存草稿</button>
            <button type="button" className="btn" disabled={committing||saveState === "saving"} onClick={() => void saveCorrection(false)}><IconCheck size={15} />保存校订</button>
            <button type="button" className="btn btn-primary" disabled={committing||saveState === "saving"} onClick={() => void saveCorrection(true)}>保存并下一条<IconArrowRight size={15} /></button>
          </div>
        </section>
      ) : null}
    </div>
  );
}
