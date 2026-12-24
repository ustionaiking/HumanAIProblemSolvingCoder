import { Choice } from "../components/Choice";
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { getState, getJson, postJson, postJsonRaw, mediaUrl } from "../api/client";
import { useApp } from "../store";
import type { AppState, RecognizeKind, RecognizeStatus, WorkspaceSettings } from "../types";
import { ClipsPage } from "./Clips";
import { audioStartLabel, coverageParts, type Coverage, reviewStatus, analysisPath, rememberAnalysis, type AnalysisMode, reviewRecords, videoRanges, evidenceHasTime, fmtDuration, fmtRange, fmtTime } from "../utils";
import { IconAlert, IconArrowRight, IconCheck, IconSearch, IconSparkles, IconMonitor, IconClip, IconClock, IconBook, IconFile } from "../components/Icons";

export function RunsPage() {
  const { state, route } = useApp();
  if (!state) return null;
  if (route.params.get("analysis")==="1") return <ClipsPage/>;
  return <RunsInner state={state} />;
}

const RECOG_NAME: Record<RecognizeKind, string> = { transcribe: "口述转写", ocr: "屏幕文字识别" };
const RETRY_NAME: Record<RecognizeKind, string> = { transcribe: "口述转写", ocr: "画面识别" };

const RECOG_EMPTY: RecognizeStatus = {
  running: false,
  session: "",
  stage: "",
  detail: "",
  error: "",
  added: 0,
  finished: 0,
  results: {},
  available: {
    transcribe: { ok: false, reason: "正在检查本机识别环境…" },
    ocr: { ok: false, reason: "正在检查本机识别环境…" },
  },
};

/** 本机识别面板：仅对当前选段裁片做 Whisper 转写 / Mac Vision 屏幕 OCR（按需、不联网、不下载模型）。 */
function RecognizePanel({ state, hasClip, report }: { state: AppState; hasClip: boolean; report:(message:string)=>void }) {
  const { applyState, toast } = useApp();
  const [status, setStatus] = useState<RecognizeStatus>(RECOG_EMPTY);
  const [kinds, setKinds] = useState<Record<RecognizeKind, boolean>>({ transcribe: true, ocr: false });
  const [audio,setAudio] = useState("");
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [doneMsg, setDoneMsg] = useState<string | null>(null);
  const finishedRef = useRef(0);
  const hasVideo = state.files.some((f) => f.kind === "video");
  const running = status.running && status.session === state.id;
  useEffect(()=>{
    report(running?"识别中":error||status.error?"识别异常，请展开查看":status.state==="paused"?"已暂停":"");
    return ()=>report("");
  },[report,running,error,status.error,status.state]);

  // 识别结束后的处理：成功、部分成功、全部失败都在这里生成提示
  const finishRef = useRef<(next: RecognizeStatus) => Promise<void>>(async () => undefined);
  finishRef.current = async (next: RecognizeStatus) => {
    const failed = (Object.keys(next.results || {}) as RecognizeKind[]).filter((k) => !next.results[k]?.ok);
    if (next.added > 0) {
      // 部分成功也保留结果：列出成功类别与新增条数，同时明确失败类别及原因
      const okText = (Object.keys(next.results || {}) as RecognizeKind[])
        .filter((k) => next.results[k]?.ok)
        .map((k) => `${RECOG_NAME[k]}新增 ${next.results[k]?.added ?? 0} 条`)
        .join("，");
      const failText = failed
        .map((k) => `${RECOG_NAME[k]}未完成：${next.results[k]?.reason || "未知原因"}`)
        .join("；");
      setDoneMsg(
        `${okText}${state.book.length ? "，可继续运行编码" : ""}。` +
          (failText ? ` ${failText}。失败类别的已有证据未被改动，可手工补录后继续复核。` : ""),
      );
      setError(failText || null);
      applyState(await getState());
      toast(failText ? "本机识别部分完成，请在复核页人工核定主体" : "本机识别完成，请在复核页人工核定主体");
    } else if (next.error) {
      setError(next.error);
    } else {
      setDoneMsg("本机识别完成，但没有识别到新的文字证据；可手工补录。");
    }
  };

  // 进入页面：探测一次本机识别环境；若本会话已有识别在跑，由下面的轮询接着跟踪
  useEffect(() => {
    let cancelled = false;
    getJson<RecognizeStatus>("/api/recognize?session="+state.id)
      .then((next) => {
        if (cancelled) return;
        setStatus(next);
        if (!next.running && next.session === state.id && next.finished && next.state!=="cancelled") {
          finishedRef.current = next.finished;
          void finishRef.current(next);
        }
      })
      .catch(() => {
        /* 环境探测失败时保持默认提示 */
      });
    return () => {
      cancelled = true;
    };
  }, [state.id]);

  // 识别进行中：持续轮询状态（点击「执行」后开始，结束后停止），阶段与完成提示都来自这里
  useEffect(() => {
    if (!running) return;
    let cancelled = false;
    let timer: number | undefined;
    const poll = async () => {
      try {
        const next = await getJson<RecognizeStatus>("/api/recognize?session="+state.id);
        if (cancelled) return;
        setStatus(next);
        if (next.running) {
          timer = window.setTimeout(() => void poll(), 1500);
          return;
        }
        if (next.session === state.id && next.finished && next.finished !== finishedRef.current) {
          finishedRef.current = next.finished;
          await finishRef.current(next);
        }
      } catch {
        // 单次查询失败不打断跟踪，稍后重试
        timer = window.setTimeout(() => void poll(), 3000);
      }
    };
    timer = window.setTimeout(() => void poll(), 800);
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
    };
    // state.id 用于确认结果属于当前会话；提示内容通过 finishRef 取最新值
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running, state.id]);

  const selected = (Object.keys(kinds) as RecognizeKind[]).filter((k) => kinds[k]);
  const blockedReason = !hasClip
    ? "尚未确认选段：本机识别只处理当前选段，请先到「分析范围」确认范围。"
    : !selected.length
      ? "请至少选择一种识别类型。"
      : selected.find((k) => !status.available[k].ok)
        ? status.available[selected.find((k) => !status.available[k].ok)!].reason
        : selected.includes("ocr") && !hasVideo
          ? "当前会话只有录音、没有画面，无法做屏幕文字识别。"
          : null;

  const start = async () => {
    if (blockedReason || starting) return;
    setStarting(true);
    setError(null);
    setDoneMsg(null);
    try {
      const next = await postJsonRaw<RecognizeStatus>("/api/recognize?session="+state.id, { kinds: selected, audio_id:audio||null });
      setStatus(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : "本机识别启动失败，请稍后重试。");
    } finally {
      setStarting(false);
    }
  };

  const control = async (action:string) => {
    setStarting(true);
    try{
      await postJsonRaw("/api/v1/sessions/"+state.id+"/runs/"+status.run_id+"/actions",{action});
      setStatus(await getJson<RecognizeStatus>("/api/recognize?session="+state.id));
    } catch(e){setError(e instanceof Error?e.message:"操作失败")}
    finally{setStarting(false)}
  };

  const retry = async (kind: RecognizeKind) => {
    if (!status.run_id || starting) return;
    const branch = kind === "transcribe" ? "asr" : "ocr";
    const chunks = (status.failed_chunks || []).filter((x) => x.branch === branch).map((x) => x.chunk_no);
    if (!chunks.length) return;
    setStarting(true);
    setError(null);
    setDoneMsg(null);
    try {
      await postJsonRaw(`/api/v1/sessions/${state.id}/runs/${status.run_id}/actions`, {
        action: "retry", chunks, branches: [kind === "transcribe" ? "asr" : "ocr"],
      });
      const next = await getJson<RecognizeStatus>("/api/recognize?session="+state.id);
      setStatus(next);
      // 竞态兜底：重试分支可能在这第一次回读前就完成（裁片已缓存、测试桩极快），
      // 此时轮询循环不会启动，必须在这里直接判定完成并生成提示。
      if (!next.running && next.session === state.id && next.finished && next.finished !== finishedRef.current) {
        finishedRef.current = next.finished;
        await finishRef.current(next);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "重试失败，请稍后重试。");
    } finally {
      setStarting(false);
    }
  };

  const option = (kind: RecognizeKind, title: string, desc: string, extra?: string) => {
    const avail = status.available[kind];
    const disabled = !avail.ok || Boolean(extra);
    return (
      <label className={`recog-option${disabled ? " is-disabled" : ""}`}>
        <input
          type="checkbox"
          checked={kinds[kind]}
          disabled={disabled || running}
          onChange={(e) => setKinds((prev) => ({ ...prev, [kind]: e.target.checked }))}
        />
        <span className="recog-option-main">
          <span className="recog-option-title">{title}</span>
          <span className="recog-option-desc">{extra || (avail.ok ? desc : avail.reason)}</span>
        </span>
      </label>
    );
  };

  return (
    <section className="card recog-card">
      <div className="runs-card-head">
        <h2 className="card-title">本机识别（按需）</h2>
        <span className={`badge ${running ? "badge-blue" : "badge-gray"}`}>{running ? "识别中" : "未运行"}</span>
      </div>
      <p className="runs-note recog-intro">
        只有录屏或录音、没有字幕时，可对当前选段执行本机识别。仅处理选段裁片，不处理全片；不联网、不下载模型、不产生费用。
        识别结果是机器建议：主体一律记为「未知」，须研究者人工回看并填写理由后才能核定为学生行为；识别不可用时可改用手工补录。
      </p>
      <div className="recog-options">
        {option("transcribe", "口述转写 · 本机 Whisper", "把选段内语音转成带时间的文字证据")}
        {option("ocr", "屏幕文字识别 · Mac Vision", "每 4 秒取一帧识别画面文字，作为录屏证据", hasVideo ? undefined : "当前会话没有录屏画面")}
      </div>
      {state.files.some(f=>f.kind==="audio")&&hasVideo&&<label>选择录音
        <Choice className="input" disabled={running||starting} value={audio} onChange={nextValue=>setAudio(nextValue)}>
          <option value="">录屏原声</option>{state.files.filter(f=>f.kind==="audio").map(f=>
            <option key={f.media_id} value={f.media_id}>{f.name} · {f.state==="missing"?"找不到原文件":f.aligned?audioStartLabel(f.offset_ms):"请确认录音时间"}</option>)}
        </Choice></label>}
      {(running||status.state==="paused")&&<div className="x-options">
        <button className="btn" disabled={starting} onClick={()=>control(running?"pause":"resume")}>{running?"暂停后续分段":"继续识别"}</button>
        <button className="btn" disabled={starting} onClick={()=>control("cancel")}>取消剩余任务</button>{status.detail}
      </div>}
      {running ? (
        <p className="recog-status" role="status">
          {status.stage}…
        </p>
      ) : null}
      {error ? (
        <div className="inline-error" role="alert">
          <IconAlert size={15} />
          <span>{error}</span>
        </div>
      ) : null}
      {doneMsg ? (
        <div className={`recog-done${error ? " is-partial" : ""}`} role={error ? "alert" : "status"}>
          <IconCheck size={14} />
          <span>{doneMsg}</span>
        </div>
      ) : null}
      {(["transcribe", "ocr"] as RecognizeKind[]).filter((kind) => status.results[kind] && !status.results[kind]?.ok).map((kind) => (
        <button key={kind} type="button" className="btn btn-block recog-retry" disabled={running || starting} onClick={() => void retry(kind)}>
          仅重试{RETRY_NAME[kind]}（保留其他来源与人工校订）
        </button>
      ))}
      <button type="button" className="btn btn-block" onClick={() => void start()} disabled={Boolean(blockedReason) || running || starting || status.state==="paused"}>
        {starting ? "正在启动…" : running ? "本机识别进行中…" : "对当前选段执行本机识别"}
      </button>
      {blockedReason && !running ? <p className="recog-blocked">{blockedReason}</p> : null}
    </section>
  );
}

function RunsInner({ state }: { state: AppState }) {
  const { applyState, toast, navigate, studentLabel, route } = useApp();
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const runningRef = useRef(false);
  const mode:AnalysisMode = route.params.get("manual")==="1" ? "manual" :
    route.params.get("extract")==="1" && state.duration>0 ? "extract" : "assist";
  const [modelBusy,setModelBusy] = useState(false);
  const extract = mode === "extract";
  // A13 手动检查遗漏：默认关闭；开启后才显示手动触发入口。
  const [missedEnabled, setMissedEnabled] = useState(false);
  const [recognition,setRecognition]=useState("");
  const [missedBusy, setMissedBusy] = useState(false);

  useEffect(() => {
    getJson<WorkspaceSettings>("/api/v1/settings")
      .then((s) => setMissedEnabled(Boolean(s.missed_check_enabled)))
      .catch(() => undefined);
  }, []);

  const hasClip = state.end > state.start;
  const video=state.files.some(f=>f.kind==="video" && f.state==="ready");
  const full = !!state.id && (route.params.get("full")===state.id || (!hasClip && video)) && !state.demo && state.duration>0;
  useEffect(()=>{
    if (!state.demo && (full || hasClip)) rememberAnalysis(state.id,full,mode);
  },[state.id,state.demo,full,hasClip,mode]);
  const videoSelection = !full && !state.demo && hasClip && state.workspace.filters.phase!=="exclude" && state.files.some(f=>f.kind==="video"&&f.state==="ready");

  const configQuery = "?fromAnalysis="+encodeURIComponent(state.id)+(full?"&full="+encodeURIComponent(state.id):"")+
    (extract?"&extract=1":"");
  const textOnly = state.duration <= 0 && state.evidence.length > 0;
  const ready = state.workspace.filters.phase!=="exclude" && Boolean(state.ready) && (hasClip || textOnly);
  const clipText = hasClip
    ? `${fmtRange(state.start, state.end)} · ${fmtDuration(state.end - state.start)}`
    : textOnly
      ? state.evidence.some((e) => evidenceHasTime(e))
        ? "仅字幕/文字材料（无音视频原片，按条目时间初筛）"
        : "纯文字材料（未标注时间，按消息顺序初筛）"
      : "尚未确认选段";
  const bookText = `${state.demo ? "行为编码示例" : state.book.length ? "研究者编码表" : "未导入编码表"} · ${state.book.length} 项`;
  const modelText = state.demo ? "离线演示 · 固定样例响应" : "离线文字规则初筛 · 不调用外部模型";

  const hasAudio = state.demo || state.evidence.some((e) => e.kind === "audio");
  const hasChat = state.demo || state.evidence.some((e) => e.kind === "chat");
  const hasScreen = state.demo || state.evidence.some((e) => e.kind === "screen");

  const steps = state.demo
    ? ["读取虚构材料", "按录屏时间排列记录", "载入示例候选编码", "进入编码工作台"]
    : ["准备本机选区", "文字规则初筛（本机）", "生成候选事件", "进入编码工作台"];

  const run = async () => {
    if (!ready || runningRef.current) return;
    runningRef.current = true;
    setRunning(true);
    setError(null);
    try {
      const next = await postJson("/api/run?session="+state.id, {});
      applyState(next);
      toast(state.demo ? "已载入本段演示候选" : "本段文字初筛完成，已生成候选");
      const pending = next.events.find((e) => reviewStatus(e) === "pending");
      navigate(pending ? `review?event=${pending.id}` : "review", { force: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : "运行失败，请稍后重试。");
    } finally {
      runningRef.current = false;
      setRunning(false);
    }
  };

  const missedCheck = async () => {
    if (missedBusy || !hasClip || !window.confirm("仅在当前选段补入遗漏的待审候选？已有记录保持不变。")) return;
    setMissedBusy(true);
    setError(null);
    try {
      const result = await postJsonRaw<{ added: number; note: string }>(`/api/v1/sessions/${state.id}/missed-check`, {
        start_ms: Math.round(state.start * 1000),
        end_ms: Math.round(state.end * 1000),
      });
      toast(result.added > 0
        ? `查漏完成：补入 ${result.added} 条待审候选（原有结果未改动）`
        : "查漏完成：该时段没有发现遗漏的证据");
      applyState(await getState());
    } catch (err) {
      setError(err instanceof Error ? err.message : "查漏失败，请稍后重试。");
    } finally {
      setMissedBusy(false);
    }
  };

  const studio = video && (full || videoSelection);
  const range = (
        <div className="run-context">
          <div className="run-line"><strong>分析范围</strong>
            {video && <div className="xj-switch" role="group" aria-label="分析范围">
              <button disabled={modelBusy||running} aria-pressed={full}
                onClick={()=>navigate(analysisPath(state,"runs",true,mode))}>完整视频</button>
              <button disabled={modelBusy||running} aria-pressed={!full}
                onClick={()=>navigate(analysisPath(state,"choose",false,mode))}>自定义时间段</button>
            </div>}
          </div>
          <span className="range-summary">{full ? "全片共 "+videoRanges(state).length+" 批" :
            hasClip ? fmtRange(state.start,state.end)+(videoSelection?" · "+videoRanges(state,true).length+" 批":"")+" · "+(state.workspace.filters.phase==="interview"?"访谈":state.workspace.filters.phase==="exclude"?"排除区间":state.workspace.filters.phase==="mixed"?"按阶段分批":"正式任务") : "文字材料"}</span>
          {!textOnly && !video && !full && <button className="link-btn" disabled={modelBusy||running} onClick={()=>navigate(analysisPath(state,"choose",false,mode))}>调整时间</button>}
        </div>
  );
  const choices = (
    <>
        <div className="run-choice-row">
          <strong className="card-title">编码方式</strong>
          <div className="mode-cards" role="group" aria-label="编码方式">
            {([["assist",textOnly?"本机文字初筛":"AI 辅助编码",textOnly?"本机规则筛选文字":"识别行为并推荐编码"],
              ["extract","人工主导编码","提取行为和时间，人工定码"],
              ["manual","完全人工编码","手动添加行为并定码"]] as const).map(([id,name,hint])=>
              (id!=="extract" || !textOnly) && <button key={id} type="button" aria-pressed={mode===id}
                disabled={modelBusy||running} onClick={()=>navigate(analysisPath(state,"runs",full,id),{replace:true})}>
                {studio && <i className="mode-symbol" aria-hidden="true">
                  {id==="assist"?<IconSparkles size={20}/>:id==="extract"?<IconMonitor size={20}/>:<IconClip size={20}/>}
                </i>}
                <strong>{name}</strong><span>{hint}</span></button>)}
          </div>
        </div>
        {studio && <button type="button" className="btn analysis-book" disabled={modelBusy||running}
          onClick={()=>navigate("codebook"+configQuery)}>
          <span><IconBook size={24}/>编码体系</span>
          <span>{state.active_book ? <>{state.policy?.name && <b>{state.policy.name}</b>}{state.book.length} 项指标</> : "选择编码表"}<IconArrowRight size={20}/></span>
        </button>}
        {mode==="manual" && <div className="x-options"><button className="btn btn-primary" onClick={()=>navigate(analysisPath(state,"review",full,mode))}>进入编码工作台</button></div>}
    </>
  );

  return (
    <div className={studio?"page runs-page video-analysis":"page runs-page"}>
      <div className="page-head">
        <div>
          <h1 className="page-title">视频分析</h1>
          {studio ? <p className="page-desc analysis-meta">
            <span><IconFile size={16}/>{studentLabel} · {state.task || "任务录屏"}</span>
            <span><IconClock size={15}/>{fmtTime(Math.round(state.duration*1000))}</span>
          </p> : <p className="page-desc">{studentLabel}　{state.task}</p>}
        </div>
      </div>

      {!full && !state.demo && !hasClip && !textOnly && <section className="card x-panel">
        <h2 className="card-title">{state.duration ? "尚未选择范围" : "暂无材料"}</h2>
        <div><button className="btn btn-primary" onClick={()=>navigate(state.duration?"clips?analysis=1":"sources")}>{state.duration?"选择分析范围":"导入材料"}</button></div>
      </section>}
      {studio && mode==="manual" && <section className="full-analysis video-studio">
        <LocalBatchPreview key={String(full)} state={state} parts={videoRanges(state,videoSelection)} range={range}/>
        <div className="card x-panel batch-settings">{choices}</div>
      </section>}
      {!studio && !state.demo && (full || hasClip || textOnly) && <section className="card x-panel run-choice">
        {range}
        {choices}
      </section>}
      {mode!=="manual" && <>
      {(full||videoSelection) && <FullVideo studio={studio?{range,choices}:undefined} selected={videoSelection} key={[state.id,state.active_book,mode,full,videoSelection,state.start,state.end].join(":")} state={state} extract={extract} configQuery={configQuery} onBusy={setModelBusy}/>}
      {!full && !state.demo && hasClip && state.workspace.filters.phase==="exclude" && <p>此时段已排除，请调整分析范围。</p>}
      {!full && !videoSelection && !state.demo && hasClip && state.workspace.filters.phase!=="exclude" && <ModelCoding key={[state.id,state.start,state.end,state.active_book,mode].join(":")} state={state} extract={extract} configQuery={configQuery} onBusy={setModelBusy}/>}
      {!extract && !full && (state.demo || hasClip || textOnly) && <details className="analysis-tools" open={state.demo || textOnly || route.params.has("local")}>
      <summary>{state.demo?"示例分析":textOnly?"文字分析":"本机处理工具"}{recognition&&" · "+recognition}</summary>
      {!state.demo && hasClip && <SegmentQueue state={state}/>}
      {!state.demo ? <RecognizePanel state={state} hasClip={hasClip} report={setRecognition} /> : null}
      {(state.demo || state.evidence.length>0 || !hasClip) && <div className="two-col two-col-narrow">
        <section className="card runs-task-card">
          <div className="runs-card-head">
            <h2 className="card-title">本机文字初筛</h2>
            <span className={`badge ${ready ? "badge-green" : "badge-amber"}`}>{ready ? "准备就绪" : "未就绪"}</span>
          </div>

          <div className="task-rows">
            <div className="task-row">
              <span className="task-key">研究会话</span>
              <span className="task-val">
                {state.project || "未命名项目"} / {studentLabel}
              </span>
              <button type="button" className="link-btn task-edit" onClick={() => navigate("sources")}>
                修改
              </button>
            </div>
            <div className="task-row">
              <span className="task-key">录制范围</span>
              <span className="task-val">{clipText}</span>
              <button type="button" className="link-btn task-edit" onClick={() => navigate(analysisPath(state,"choose"))}>
                修改
              </button>
            </div>
            <div className="task-row">
              <span className="task-key">编码体系</span>
              <span className="task-val">{bookText}</span>
              <button type="button" className="link-btn task-edit" onClick={() => navigate("codebook"+configQuery)}>
                修改
              </button>
            </div>
            <div className="task-row">
              <span className="task-key">所选模型</span>
              <span className="task-val">{modelText}</span>
              <button type="button" className="link-btn task-edit" onClick={() => navigate("models"+configQuery)}>
                修改
              </button>
            </div>
          </div>

          <h3 className="section-title">证据来源</h3>
          <div className="source-rows">
            <div className={`source-row${hasAudio ? "" : " is-off"}`}>
              <span className={`chk-box${hasAudio ? " is-checked" : ""}`} aria-hidden="true">
                {hasAudio ? <IconCheck size={13} /> : null}
              </span>
              <span className="tag tag-blue">口述转写</span>
              <span className="source-desc">{hasAudio ? "保留时间和说话人标记" : "当前会话没有口述转写证据"}</span>
            </div>
            <div className={`source-row${hasChat ? "" : " is-off"}`}>
              <span className={`chk-box${hasChat ? " is-checked" : ""}`} aria-hidden="true">
                {hasChat ? <IconCheck size={13} /> : null}
              </span>
              <span className="tag tag-purple">人机对话</span>
              <span className="source-desc">{hasChat ? "区分学生消息与 AI 回复" : "当前会话没有对话证据"}</span>
            </div>
            <div className={`source-row${hasScreen ? "" : " is-off"}`}>
              <span className={`chk-box${hasScreen ? " is-checked" : ""}`} aria-hidden="true">
                {hasScreen ? <IconCheck size={13} /> : null}
              </span>
              <span className="tag tag-orange">录屏操作</span>
              <span className="source-desc">{hasScreen ? "查看动作前后画面，核对测试结果" : "当前会话没有录屏操作证据"}</span>
            </div>
          </div>
          <p className="runs-note">证据不足或来源冲突的记录需人工复核。本机初筛使用当前选段的全部已配对证据，不支持逐项排除来源。</p>
        </section>

        <aside className="card runs-preview-card">
          <h2 className="card-title">执行预览</h2>
          <ol className="run-steps">
            {steps.map((s, i) => (
              <li key={s} className="run-step">
                <span className="run-step-no">{i + 1}</span>
                <span className="run-step-text">{s}</span>
              </li>
            ))}
          </ol>

          <div className="model-divider" />

          <div className="kv-list runs-kv">
            <div className="kv-row">
              <span className="kv-key">外发材料</span>
              <span className="kv-val">无</span>
            </div>
            <div className="kv-row">
              <span className="kv-key">模型费用</span>
              <span className="kv-val">¥ 0.00</span>
            </div>
          </div>

          <div className="info-box">
            {state.demo
              ? "本次仅演示流程，使用预先写好的候选。不会调用云端模型或读取真实文件。"
              : "初筛结果经人工确认后才进入主表。"}
          </div>

          {!ready ? (
            <div className="inline-error" role="alert">
              <IconAlert size={15} />
              <span>
                {!hasClip && !textOnly
                  ? "尚未确认选段：请先到「分析范围」确认处理范围。"
                  : !state.book.length
                    ? "尚未导入编码表：请先到「编码体系」导入并应用。"
                    : "当前会话尚未就绪：请确认已导入材料并完成选段。"}
              </span>
            </div>
          ) : null}
          {error ? (
            <div className="inline-error" role="alert">
              <IconAlert size={15} />
              <span>{error}</span>
            </div>
          ) : null}

          <button type="button" className="btn btn-primary btn-block runs-run-btn" onClick={() => void run()} disabled={!ready || running}>
            {running ? "正在运行…" : state.demo ? "只运行本段演示" : "运行本段文字初筛"}
            {!running ? <IconArrowRight size={16} /> : null}
          </button>
          {missedEnabled && !state.demo ? (
            <button type="button" className="btn btn-block runs-missed-btn" disabled={missedBusy || !hasClip} onClick={() => void missedCheck()}>
              <IconSearch size={15} />
              {missedBusy ? "正在检查…" : `检查遗漏（仅 ${fmtRange(state.start, state.end)}）`}
            </button>
          ) : null}
          {!ready && !state.demo && hasClip ? (
            <button type="button" className="link-btn runs-fix-link" onClick={() => navigate(analysisPath(state,"choose"))}>
              去检查选段
            </button>
          ) : null}
        </aside>
      </div>}

      </details>}
      </>}
    </div>
  );
}

export function AnalysisSummary({state,whole}:{state:AppState;whole:boolean}) {
  const events=reviewRecords(state,whole);
  const suggested=events.filter(e=>e.origin==="auto" && e.codes.length>0).length;
  const unresolved=events.filter(e=>reviewStatus(e)==="pending");
  return <section aria-label="分析结果概览" className="run-summary">
    <strong>当前范围</strong>
    <span>行为记录 <b>{events.length}</b></span><span>有编码建议 <b>{suggested}</b></span>
    <span>草稿 <b>{unresolved.length}</b></span><span>草稿中无建议 <b>{unresolved.filter(e=>!e.codes.length).length}</b></span>
  </section>;
}

type WorkbenchPlan = {
  collapsed:boolean;
  blocked:boolean;
  open:()=>void;
  coverage:(data:Coverage|null)=>void;
  inspecting?:(active:boolean)=>void;
};
type AnalysisProps = {studio?:{range:ReactNode;choices:ReactNode};desk?:WorkbenchPlan;selected?:boolean;configQuery:string;state:AppState;extract:boolean;onBusy:(busy:boolean)=>void};
interface Target { endpoint?:string; provider:string; multimodal:boolean; config_id:string; name:string; model_id:string; last_test_ok:boolean; is_current:boolean }
interface Preview {
  segment_key?:string; clip:string; include_audio:boolean; local_only:boolean; boundary_count:number;
  token:string; targets:string[]; count:number; images:string[]; prompt:string;
  start_ms:number; end_ms:number; phase:string; prompt_version:number; book_version:string;
}
type Suggestion = Record<string,{codes:string[];reason:string}>;
const sourceNames = {srt:"字幕",txt:"原始对话",log:"操作记录",whisper:"口述转写",ocr:"屏幕文字",frame:"抽帧（最多 8 张）"};

// A preview belongs to one mode and range. Leaving the page invalidates unused tickets.
function usePreviewTicket(url:string) {
  const [plan,show]=useState<Preview|null>(null);
  const active=useRef(true);
  const token=useRef("");
  useEffect(()=>{
    active.current=true;
    return ()=>{
      active.current=false;
      if(token.current) void postJsonRaw(url+"cancel",{token:token.current}).catch(()=>undefined);
    };
  },[url]);
  function setPlan(value:Preview|null) {
    if(!active.current){
      if(value) void postJsonRaw(url+"cancel",{token:value.token}).catch(()=>undefined);
      return;
    }
    token.current=value?.token||"";
    show(value);
  }
  return [plan,setPlan] as const;
}

function NextSegment({state}:{state:AppState}){
  const {applyState,toast}=useApp();
  const [busy,setBusy]=useState(false);
  const next=async()=>{
    const start=state.end,end=Math.min(state.duration,start+600);
    setBusy(true);
    try{
      applyState(await postJson("/api/clip/range?session="+state.id,{start,end,range_only:true}));
      toast("已切换到下一段，请核对范围后运行");
    }catch(e){toast(e instanceof Error?e.message:"无法切换","err")}
    finally{setBusy(false)}
  };
  return state.end<state.duration ? <button className="btn btn-sm" disabled={busy} onClick={next}>下一段 · {fmtRange(state.end,Math.min(state.duration,state.end+600))}</button> : null;
}

function ModelCoding({state,extract,onBusy,configQuery}:AnalysisProps) {
  const {navigate,refresh} = useApp();
  const [models,setModels]=useState<Target[]>([]);
  const modelKey="model:"+state.project_id+":"+state.task;
  const [primary,setPrimary]=useState("");
  const [other,setOther]=useState("");
  const [sources,setSources]=useState<string[]>([]);
  const [withAudio,setWithAudio]=useState(false);
  const canVideo=!!primary && state.files.some(f=>f.kind==="video" && f.state==="ready") &&
    [primary,other].filter(Boolean).every(id=>models.some(m=>m.config_id===id && supportsVideo(m)));
  const resetVideo=()=>{
    setWithAudio(false);
    setSources(prev=>prev.filter(k=>k!=="video"));
  };

  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [resultInfo,setResultInfo]=useState<{added:number;preserved:number}|null>(null);
  const [sending,setSending]=useState(false);
  const pending=reviewRecords(state,false).filter(e=>reviewStatus(e)==="pending").length;
  const [comparison,compare]=useState<{names:string[]; answers:Suggestion[]}|null>(null);
  const url="/api/v1/sessions/"+state.id+"/model-coding/";
  const [plan,setPlan]=usePreviewTicket(url);
  useEffect(()=>{
    let disposed=false;
    getJson<{models:Target[]}>("/api/v1/models").then(data=>{
      if(disposed) return;
      const available=data.models.filter(m=>m.last_test_ok);
      setModels(available);
      const saved=localStorage.getItem(modelKey);
      const current=available.find(m=>m.is_current)?.config_id;
      const chosen=available.find(m=>m.config_id===saved) || available.find(m=>m.config_id===current) || available[0];
      setPrimary(chosen?.config_id||"");
      if(chosen && supportsVideo(chosen) && state.files.some(f=>f.kind==="video" && f.state==="ready")) setSources(["video"]);
    }).catch(e=>setError(e.message));
    return ()=>{disposed=true};
  },[]);
  const process = async () => {
    onBusy(true);setBusy(true);setError("");compare(null);
    try {
      if(!plan){
        setPlan(await postJsonRaw<Preview>(url+"preview",{models:[primary,other].filter(Boolean),sources,extract_only:extract,include_audio:sources.includes("video")&&withAudio}));
      }else{
        setSending(true);setPlan(null);
        const result=await postJsonRaw<{added:number;preserved:number;answers:Suggestion[]}>(url+"confirm",{confirm:true,token:plan.token});
        if(other) compare({names:plan.targets,answers:result.answers});
        setPlan(null);
        await refresh();
        setResultInfo({added:result.added,preserved:result.preserved});
      }
    }catch(e){setPlan(null);setError(e instanceof Error?e.message:"无法完成模型编码")}
    finally{setBusy(false);setSending(false);onBusy(false)}
  };
  const options=models.map(m=><option key={m.config_id} value={m.config_id}>{m.name} · {m.model_id}</option>);
  return <section className="card x-panel">
    <strong>{resultInfo?"分析结果":plan?"3　确认发送范围":"3　准备分析"}</strong>
    {resultInfo ? <div className="run-result" role="status">
      <AnalysisSummary state={state} whole={false}/>
      <strong>分析完成 · 新增 {resultInfo.added} 条{resultInfo.preserved>0?"，保留 "+resultInfo.preserved+" 条已有记录":""}</strong>
      <button className="btn btn-primary" onClick={()=>navigate(analysisPath(state,"review",state.end<=state.start,extract?"extract":"assist"))}>进入编码工作台</button>
      <NextSegment state={state}/>
      <button className="btn btn-sm" onClick={()=>{setResultInfo(null);compare(null)}}>重新分析</button>
    </div> : !state.active_book ? <div><button className="btn btn-primary" onClick={()=>navigate("codebook"+configQuery)}>选择编码表</button></div> :
    !models.length ? <div><button className="btn btn-primary" onClick={()=>navigate("models"+configQuery)}>连接分析模型</button></div> :
      <fieldset disabled={busy||!!plan}>
        <details className="run-settings" open={!sources.length}><summary>高级设置 · {models.find(m=>m.config_id===primary)?.name || "选择模型"} · {withAudio?"含原声":"不含原声"}</summary>
        <div className="x-options">
          {models.length>1 ? <label>分析模型 <Choice className="input" value={primary} onChange={nextValue=>{resetVideo();setPrimary(nextValue);localStorage.setItem(modelKey,nextValue);setOther("")}}><option value="">请选择</option>{options}</Choice></label> :
            models.length===1 && <span className="model-detail">{models[0].model_id}</span>}
          <label><input type="checkbox" disabled={!canVideo||sources.includes("frame")} checked={sources.includes("video")}
            onChange={e=>{if(e.target.checked) setSources([...sources,"video"]); else resetVideo()}}/> 连续视频</label>
          {sources.includes("video")&&<label><input type="checkbox" checked={withAudio}
            onChange={e=>setWithAudio(e.target.checked)}/> 附带录屏原声</label>}
          {sources.includes("video")&&state.files.some(f=>f.kind==="audio")&&<span>单独导入的录音不会随视频发送，可在本机转成文字。</span>}
        </div>
        <div className="x-options">
          <NextSegment state={state}/>
          <button className="link-btn" onClick={()=>navigate("codebook"+configQuery)}>编码表 · {state.book.length} 项</button>
          <button type="button" className="link-btn" onClick={()=>navigate("models"+configQuery)}>模型设置</button>
          {models.length>1 && <label>对照模型 <Choice className="input" value={other} onChange={nextValue=>{resetVideo();setOther(nextValue)}}><option value="">关闭</option>{options.filter(o=>o.key!==primary)}</Choice></label>}
          {Object.entries(sourceNames).map(([k,label])=><label key={k}><input type="checkbox" checked={sources.includes(k)} disabled={k==="frame"&&sources.includes("video")}
            onChange={e=>setSources(e.target.checked?[...sources,k]:sources.filter(x=>x!==k))}/> {label}</label>)}
        </div>
        {(!canVideo || sources.includes("frame")) && <p className="muted-note">{sources.includes("frame") ? "抽帧与连续视频只能选一项。" : "连续视频需要录屏，且所选模型均须支持千问 Omni Flash 多模态。"}</p>}
        {other && <p className="muted-note">仅主模型建议进入复核。</p>}
        </details>
      </fieldset>}
    {plan&&<div className="x-preview">
      <strong>核对外发内容 · {plan.count} 条证据 · {extract?"仅提取证据，不发送编码表":"编码建议 · 提示词 v"+plan.prompt_version+" · 指标版 "+plan.book_version}</strong>
      {plan.targets.map((t,i)=><p key={i}>{t}</p>)}
      {plan.clip&&<div>
        <p>{fmtRange(plan.start_ms/1000,plan.end_ms/1000)} · {plan.include_audio?"含录屏原声":"仅画面，无音轨"} · 请播放核对实际发送的选段</p>
        <video controls preload="metadata" aria-label="外发选段预览" src={"data:video/mp4;base64,"+plan.clip}/>
      </div>}
      {plan.boundary_count>0&&<p>另有 {plan.boundary_count} 条跨段记录仅在本机待审。</p>}
      {!plan.local_only&&<details><summary>展开本次发送的指令与证据原文</summary><pre>{plan.prompt}</pre></details>}
      <div className="x-options">{plan.images.map((img,i)=><img width="180" alt={"F"+(i+1)} key={i} src={"data:image/png;base64,"+img}/>)}</div>
      {!plan.local_only&&<p>确认后会向以上服务发送材料，可能产生费用。已发出的请求无法撤回。</p>}
    </div>}
    {error&&<p className="inline-error" role="alert">{error}</p>}
    <div className="x-options">
      {!resultInfo && state.active_book && models.length>0 && !plan && !busy && <span className="muted-note">先预览，确认后才发送</span>}
      {!resultInfo && state.active_book && models.length>0&&<button className="btn btn-primary" disabled={busy||!primary||!sources.length||(sources.includes("video")&&!canVideo)||!state.active_book||primary===other} onClick={process}>
        {busy?(sending?"等待模型返回…":"正在本机预览…"):(plan?.local_only?"生成本机待审记录":plan?(extract?"确认发送并提取证据":"确认发送并生成候选"):"开始分析")}</button>}
      {plan&&<button className="btn" disabled={busy} onClick={()=>{setPlan(null);void postJsonRaw(url+"cancel",{token:plan.token}).catch(()=>setError("已取消本次操作，预览将在十分钟内失效"))}}>取消发送</button>}
      {!resultInfo && !busy && !plan && pending>0 && <button className="btn btn-sm" onClick={()=>navigate(analysisPath(state,"review",state.end<=state.start,extract?"extract":"assist"))}>复核已有记录（{pending}）</button>}
    </div>
    {comparison&&<div className="table-wrap"><table className="table"><thead><tr><th>证据</th>{comparison.names.map((n,i)=><th key={i}>{n}</th>)}</tr></thead>
      <tbody>{Array.from(new Set(comparison.answers.flatMap(a=>Object.keys(a)))).map(k=><tr key={k}><td>{k}</td>{comparison.answers.map((a,i)=>
        <td key={i}>{a[k]?(a[k].codes.join("、")||"未编码")+" · "+a[k].reason:"无建议"}</td>)}</tr>)}</tbody>
    </table></div>}
  </section>;
}

function SegmentQueue({state}:{state:AppState}){
  const {refresh}=useApp();
  const queueKey="local-rule-queue:"+state.id+":"+state.active_book+":"+state.duration;
  const [selected,choose]=useState<number[]>(()=>{
    try{
      const data=JSON.parse(localStorage.getItem(queueKey)||"[]");
      return Array.isArray(data)?data.filter(n=>Number.isInteger(n)&&n>=0&&n<state.duration*1000):[];
    }catch{return []}
  });
  useEffect(()=>{localStorage.setItem(queueKey,JSON.stringify(selected))},[queueKey,selected]);
  const [busy,setBusy]=useState(false);
  const [failed,setFailed]=useState("");
  const stop=useRef(false);
  const [count,setCount]=useState(0);
  useEffect(()=>()=>{stop.current=true},[]);
  const step=300000;
  const duration=Math.round(state.duration*1000);
  const slots=Array.from({length:Math.ceil(duration/step)},(_,i)=>i*step);
  const run=async()=>{
    stop.current=false;setBusy(true);setFailed("");setCount(0);
    try{
      for(const start_ms of [...selected].sort((a,b)=>a-b)){
        if(stop.current) break;
        const result=await postJsonRaw<{state:string}>("/api/v1/sessions/"+state.id+"/runs",
          {start_ms,end_ms:Math.min(start_ms+step,duration),branches:["rules"],refresh:true,book_version:state.active_book});
        if(result.state!=="done") throw Error("该段未完成，已暂停队列");
        choose(prev=>prev.filter(x=>x!==start_ms));setCount(n=>n+1);
      }
    }catch(e){setFailed(e instanceof Error?e.message:"执行失败")}
    finally{setBusy(false);await refresh()}
  };
    return state.evidence.length>0 ? <details><summary>批量本机文字初筛 · 已选 {selected.length} 段</summary>
      <div className="x-options">{slots.map(a=><label key={a}><input type="checkbox" disabled={busy}
        checked={selected.includes(a)} onChange={e=>choose(e.target.checked?[...selected,a]:selected.filter(x=>x!==a))}/>
        {fmtRange(a/1000,Math.min(duration,a+step)/1000)}</label>)}</div>
      <button className="btn" disabled={!busy&&(!selected.length||!state.book.length)} onClick={()=>busy?stop.current=true:void run()}>
        {busy?"当前段结束后暂停":failed?"重试失败段并继续":"运行已选片段"}</button> 本轮完成 {count} 段 · 剩余 {selected.length} 段
      {failed&&<p className="inline-error">{failed}</p>}
    </details> : null;
}

function supportsVideo(model:Target) {
  return model.provider==="qwen" && model.model_id==="qwen3.8-omni-flash" && model.multimodal;
}

type VideoSegment = {phase_version?:string} & Pick<Preview,"start_ms"|"end_ms"|"phase"> & {segment_key:string;done:boolean};
type BatchRange = {key?:string;previousRuns?:number;done?:boolean;index?:number;start:number;end:number;phase:string};
const rangeText=(ms:number)=>fmtTime(ms,ms%1000!==0);
export function BatchList({parts,active,choose,disabled,chosen,change}:{
  parts:BatchRange[];active:number;choose:(i:number)=>void;disabled:boolean;
  chosen?:string[];change?:(ids:string[])=>void;
}){
  const available=parts.flatMap(p=>p.done||!p.key?[]:[p.key]);
  const [from,setFrom]=useState(String(parts.findIndex(p=>!p.done))),[to,setTo]=useState(String(parts.length-1-[...parts].reverse().findIndex(p=>!p.done)));
  const list=useRef<HTMLDivElement>(null);
  const all=useRef<HTMLInputElement>(null);
  const count=chosen?.length||0;
  useEffect(()=>{if(all.current)all.current.indeterminate=count>0&&count<available.length},[count,available.length]);
  function move(i:number,dir:number){
    let j=i+dir;
    while(parts[j]?.done)j+=dir;
    if(!parts[j])return;
    list.current?.querySelector<HTMLButtonElement>('[data-batch="'+j+'"]')?.focus();
    choose(j);
  }
  const options=parts.map((p,i)=><option key={i} value={i} disabled={p.done}>第 {p.index??i+1} 批</option>);
  return <div className="batch-picker">
    {chosen&&change&&parts.length>1&&<>
      <div className="x-options">
        <strong>共 {parts.length} 批 · 已选 {count} 批</strong>
        <label><input type="checkbox" ref={all} checked={!!count&&count===available.length} disabled={disabled||!available.length}
          onChange={e=>change(e.target.checked?available:[])}/>全选待处理</label>
        <button className="btn btn-sm" disabled={!count||disabled} onClick={()=>change([])}>清空</button>
      </div>
      <details><summary>按范围选</summary><div className="x-options">
        <Choice aria-label="起始批次" className="input" value={from} onChange={setFrom} disabled={disabled}>{options}</Choice>
        至 <Choice aria-label="结束批次" className="input" value={to} onChange={setTo} disabled={disabled}>{options}</Choice>
        <button className="btn btn-sm" disabled={disabled||+from>+to} onClick={()=>change([...new Set([...chosen,
          ...parts.slice(+from,+to+1).flatMap(p=>p.done||!p.key?[]:[p.key])])])}>加入所选</button>
      </div></details>
    </>}
    <div className="batch-parts" ref={list} aria-label="预览批次">
      {parts.map((part,i)=>{
        const id=part.key||"",n=part.index??i+1;
        const toggle=()=>{if(change&&chosen&&id&&!disabled&&!part.done)change(chosen.includes(id)?chosen.filter(k=>k!==id):[...chosen,id])};
        return <div className="batch-row" key={part.start} aria-current={active===i}
          onKeyDown={e=>{
            if(disabled)return;
            if(e.key==="ArrowDown"||e.key==="ArrowUp"){e.preventDefault();move(i,e.key==="ArrowDown"?1:-1)}
            if(chosen&&e.key===" "&&(e.target as HTMLElement).tagName!=="INPUT"){e.preventDefault();if(!e.repeat)toggle()}
          }}>
          {chosen&&<input type="checkbox" aria-label={"选择第 "+n+" 批"} checked={chosen.includes(id)}
            disabled={disabled||part.done} onChange={toggle}/>}
          <button type="button" className="btn btn-sm" data-batch={i} aria-disabled={disabled||part.done} disabled={part.done}
            onClick={()=>{if(!disabled)choose(i)}}>
            <span>第 {n} 批</span><span>{rangeText(part.start)} – {rangeText(part.end)}</span>
            <span>{part.phase==="interview"?"访谈":"正式任务"}{part.done?" · 已完成":chosen?" · 待处理":""}</span>
            <span>{part.done?"已跳过":active===i?"正在查看":"查看"}</span>
          </button>
        </div>
      })}
    </div>
  </div>
}

function LocalBatchPreview({state,parts,range}:{state:AppState;parts:BatchRange[];range?:ReactNode}){
  const [index,choose]=useState(0);
  const part=parts[index]||parts[0];
  if(!part)return range ? <div className="card video-range">{range}</div> : null;
  const a=part.start/1000,b=part.end/1000;
  const Frame=range?"section":Fragment;
  return <div className="batch-screen">
    <Frame>
    <strong>本地预览 · 第 {part.index??parts.indexOf(part)+1} 批</strong>
    {range && <span>{fmtRange(a,b)}</span>}
    <video key={part.start} controls playsInline preload="metadata" muted aria-label="分批预览本地视频"
      src={mediaUrl(state.id)+"#t="+a+","+b}
      onLoadedMetadata={e=>{e.currentTarget.currentTime=a}}
      onPlay={e=>{const v=e.currentTarget;if(v.currentTime<a||v.currentTime>=b-.02)v.currentTime=a}}
      onSeeking={e=>{const v=e.currentTarget;if(v.currentTime<a-.01||v.currentTime>b+.01)v.currentTime=a}}
      onTimeUpdate={e=>{const v=e.currentTarget;if(v.currentTime>=b&&!v.paused)v.pause()}}/>
    </Frame>
    <div className={range?"card video-range":undefined}>
      {range}
      <BatchList parts={parts} active={parts.indexOf(part)} choose={choose} disabled={false}/>
    </div>
  </div>
}

export function FullVideo({state,extract,onBusy,configQuery,selected,desk,studio}:AnalysisProps) {
  const {navigate,refresh,setGuard}=useApp();
  const url="/api/v1/sessions/"+state.id+"/model-coding/";
  const [plan,setPlan]=usePreviewTicket(url);
  const [models,setModels]=useState<Target[]>([]);
  const [model,setModel]=useState("");
  const [audio,setAudio]=useState(false);
  const [segments,setSegments]=useState<VideoSegment[]>([]);

  const [stage,setStage]=useState("");
  const [error,setError]=useState("");
  const [eta,setEta]=useState(0);
  const [paused,setPaused]=useState(false);
  const stop=useRef(false);
  const running=useRef(false);
  const mounted=useRef(false);
  const rawParts=videoRanges(state,selected);
  const [coverage,updateCoverage]=useState<Coverage|null>(null);
  const [checking,setChecking]=useState(false);
  const [repeat,setRepeat]=useState(false);
  const [chosen,setChosen]=useState<string[]>([]);
  const [result,setResult]=useState("");
  const [progress,setProgress]=useState({done:0,total:0});
  useEffect(()=>{
    desk?.inspecting?.(!!plan);
    return ()=>desk?.inspecting?.(false);
  },[!!plan,desk?.inspecting]);
  const [failed,fail]=useState("");
  const [unverified,setUnverified]=useState(false);
  const [retry,setRetry]=useState<BatchRange[]|null>(null);
  const [reload,recheck]=useState(0);
  const split=coverageParts(rawParts,coverage?.spans||[]);
  const priorRuns=(p:BatchRange)=>coverage?.spans.filter(([a,b,phase])=>p.phase===phase&&p.start<b&&a<p.end).length||0;
  const parts:BatchRange[]=retry ? retry.filter(p=>!coverage||priorRuns(p)===(p.previousRuns||0))
    : coverage && !repeat ? split.missing : rawParts;
  const ranges=parts.map(r=>[r.start,r.end]);
  const modelKey="model:"+state.project_id+":"+state.task;
  const [switching,setSwitching]=useState(false);
  const left=segments.filter(s=>!s.done);
  const queue=left.filter(s=>chosen.includes(s.segment_key));
  const numberOf=(s:VideoSegment)=>parts[segments.indexOf(s)]?.index??segments.indexOf(s)+1;
  const duration=queue.reduce((n,s)=>n+s.end_ms-s.start_ms,0);
  const busy=!!stage||switching;
  const options={models:[model],sources:["video"],include_audio:audio,extract_only:extract,
    repeat,bind_phases:true,coverage_key:coverage?.coverage_key};
  const [preserved,setPreserved]=useState(0);
  useEffect(()=>{
    mounted.current=true;
    let ignore=false;
    getJson<{models:Target[]}>("/api/v1/models").then(({models})=>{
      if(ignore) return;
      const available=models.filter(m=>m.last_test_ok && supportsVideo(m));
      setModels(available);
      const saved=localStorage.getItem(modelKey);
      setModel((available.find(m=>m.config_id===saved)||available.find(m=>m.is_current)||available[0])?.config_id||"");
    }).catch(e=>{if(!ignore)setError(e.message)});
    return ()=>{ignore=true;mounted.current=false;stop.current=true};
  },[]);
  const phaseKey=JSON.stringify(state.workspace.filters.segments);
  const rangeKey=[state.id,state.start,state.end,state.duration,state.active_book,extract,phaseKey].join(":");
  const previousRange=useRef(rangeKey);
  useEffect(()=>{
    if(previousRange.current===rangeKey)return;
    previousRange.current=rangeKey;
    if(plan)void postJsonRaw(url+"cancel",{token:plan.token}).catch(()=>undefined);
    setPlan(null);setSegments([]);setChosen([]);setResult("");setUnverified(false);setRepeat(false);setRetry(null);fail("");setError("");
  },[rangeKey]);
  useEffect(()=>{
    if(!model || !state.active_book || !state.reviewer_id)return;
    const first=videoRanges(state)[0];
    if(!first)return;
    let ignore=false;
    setChecking(true);updateCoverage(null);desk?.coverage(null);
    postJsonRaw<Coverage>(url+"coverage",{models:[model],sources:["video"],include_audio:audio,
      extract_only:extract,video_range:[first.start,first.end]}).then(data=>{
      if(!ignore){updateCoverage(data);desk?.coverage(data);setUnverified(false)}
    }).catch(e=>{if(!ignore)setError(e.message)}).finally(()=>{if(!ignore)setChecking(false)});
    return ()=>{ignore=true};
  },[url,model,state.active_book,audio,extract,phaseKey,reload]);
  useEffect(()=>{
    if(!busy || desk)return;
    setGuard({message:"离开将停止后续分析。已发送的请求仍可能产生费用，完成的片段会保留。",onDiscard:()=>{stop.current=true}});
    return ()=>setGuard(null);
  },[busy,setGuard]);
  const preview=(s:VideoSegment)=>postJsonRaw<Preview & {segment_key:string}>(url+"preview",{
    ...options,video_range:[s.start_ms,s.end_ms],segment_key:s.segment_key,phase_version:s.phase_version
  });
  const cancel=(p:Preview)=>postJsonRaw(url+"cancel",{token:p.token}).catch(()=>undefined);
  const matches=(ticket:Preview,part:VideoSegment)=>ticket.segment_key===part.segment_key &&
    ticket.start_ms===part.start_ms && ticket.end_ms===part.end_ms && ticket.phase===part.phase &&
    ticket.include_audio===audio && !!ticket.clip && (!plan||ticket.targets.join()===plan.targets.join());
  const chooseBatch=async(index:number)=>{
    const part=segments[index];
    if(!plan||!part||part.done||running.current||part.segment_key===plan.segment_key)return;
    running.current=true;stop.current=false;setSwitching(true);onBusy(true);setError("");
    try{
      const ticket=await preview(part);
      if(stop.current||!mounted.current){void cancel(ticket);return}
      if(!matches(ticket,part)){void cancel(ticket);throw Error("批次与原计划不一致，请重新预览。")}
      setPlan(ticket);
    }catch(e){
      void cancel(plan);setPlan(null);setError(e instanceof Error?e.message:"切换失败，请重新预览。");
    }finally{
      running.current=false;
      if(mounted.current){setSwitching(false);onBusy(false)}
    }
  };
  const process=async()=>{
    if(running.current || previousRange.current!==rangeKey || !ready || desk?.blocked || (plan&&!queue.length))return;
    let unfinished:VideoSegment[]=[];
    let awaitingResult=false;
    onBusy(true);setPreserved(0);fail("");running.current=true;stop.current=false;setPaused(false);setError("");setEta(0);
    try{
      if(!plan){
        setChosen([]);setProgress({done:0,total:0});setResult("");setStage("核对已完成的片段…");
        const data=await postJsonRaw<{segments:VideoSegment[]}>(url+"schedule",{...options,ranges});
        if(!Array.isArray(data.segments) || data.segments.length!==parts.length ||
          data.segments.some((s,i)=>!s?.segment_key || typeof s.done!=="boolean" ||
            (parts[i].key && parts[i].key!==s.segment_key) || s.start_ms!==parts[i].start || s.end_ms!==parts[i].end || s.phase!==parts[i].phase) ||
          new Set(data.segments.map(s=>s.segment_key)).size!==parts.length){
          setSegments([]);
          throw Error("分批计划与所选时段不一致，请刷新后重新预览。");
        }
        setSegments(data.segments);
        const available=data.segments.filter(s=>!s.done);
        setChosen(retry||data.segments.length===1?available.map(s=>s.segment_key):[]);
        const first=available[0];
        if(!first||stop.current)return;
        setStage("正在本机生成首个待处理片段…");
        const ticket=await preview(first);
        if(stop.current){void cancel(ticket);return}
        if(!matches(ticket,first)){void cancel(ticket);throw Error("预览范围与计划不一致，请重新核对。")}
        setPlan(ticket);
        return;
      }
      const start=Date.now();
      setPlan(null);
      setProgress({done:0,total:queue.length});
      unfinished=[...queue];
      for(const [i,part] of queue.entries()){
        if(stop.current)break;
        const position=numberOf(part);
        fail(rangeText(part.start_ms)+"–"+rangeText(part.end_ms));
        setStage("正在准备第 "+position+" 段");
        // Changing the preview invalidates the previous ticket. Always send in schedule order.
        const ticket=i===0 && plan.segment_key===part.segment_key ? plan : await preview(part);
        if(stop.current){void cancel(ticket);break}
        if(!matches(ticket,part)){
          void cancel(ticket);throw Error("发送范围或模型已变化，请重新核对。");
        }
        setStage("正在分析第 "+position+" 批");
        awaitingResult=true;
        const result=await postJsonRaw<{preserved:number}>(url+"confirm",{confirm:true,token:ticket.token});
        awaitingResult=false;
        unfinished.shift();
        setProgress({done:i+1,total:queue.length});
        setPreserved(n=>n+result.preserved);
        setSegments(old=>old.map(s=>s.segment_key===part.segment_key?{...s,done:true}:s));
        fail("");
        setEta(Math.round((Date.now()-start)/1000/(i+1)*(queue.length-i-1)));
      }
    }catch(e){setError(e instanceof Error?e.message:"分析已中止，请重新预览剩余时段。")}
    finally{
      if(plan && mounted.current){
        const rest=left.length-queue.length;
        if(unfinished.length){
          if(awaitingResult && !!state.reviewer_id)setUnverified(true);
          setRetry(unfinished.map(s=>{const p=parts[segments.indexOf(s)];
            return {...p,index:numberOf(s),key:s.segment_key,previousRuns:priorRuns(p)};
          }));
          setResult("所选 "+queue.length+" 批中还有 "+unfinished.length+" 批未完成，未选 "+rest+" 批不参与重试。");
        }else{
          setResult("已完成所选 "+queue.length+" 批"+(rest?"，还有 "+rest+" 批待处理":retry?"，已完成重试，请核对剩余范围":""));
          setRepeat(false);setRetry(null);
        }
        setChosen([]);recheck(n=>n+1);
        await refresh().catch(()=>setError("请刷新查看已保存结果"));
      }
      running.current=false;setStage("");onBusy(false);
    }
  };
  const scoped=reviewRecords(state,!selected);
  const ready=!!state.active_book && !!model && ranges.length>0 && !checking && !unverified && (!state.reviewer_id || !!coverage);
  const covered=!!coverage && !repeat && split.used>0 && split.remaining===0;
  const done=covered || (!coverage && segments.length>0 && left.length===0);
  const reset=()=>{setChosen([]);setResult("");setSegments([]);setRepeat(false);setRetry(null);fail("");setError("")};
  const todo=scoped.filter(e=>reviewStatus(e)==="pending").length;
  const localParts=parts.map(part=>({...part,done:segments.find(s=>
    s.start_ms===part.start && s.end_ms===part.end && s.phase===part.phase)?.done}));
  const viewResults=()=>desk?desk.open():navigate(analysisPath(state,"review",!selected,extract?"extract":"assist"));
  const inspectIndex=segments.findIndex(s=>s.segment_key===plan?.segment_key);
  if(desk?.collapsed)return null;
  const Frame=studio?"section":Fragment;
  return <section className={"full-analysis"+(desk?" desk-plan":studio?" video-studio":"")}>
    {!plan&&!desk&&!busy&&(parts.length>0||studio)&&<LocalBatchPreview range={studio?.range} key={rangeKey+":"+repeat} state={state} parts={localParts}/> }
    {plan&&<div className="batch-screen">
      <Frame>
      <strong aria-live="polite">{switching?"正在本机生成预览…":"实际裁片 · 正在查看第 "+numberOf(segments[inspectIndex])+" 批"}</strong>
      <video controls playsInline preload="metadata" aria-label="本批实际发送预览" key={plan.token} src={"data:video/mp4;base64,"+plan.clip}/>
      </Frame>
      <BatchList parts={segments.map((s,i)=>({index:numberOf(s),key:s.segment_key,done:s.done,start:s.start_ms,end:s.end_ms,phase:s.phase}))}
        active={inspectIndex} choose={i=>void chooseBatch(i)} disabled={busy} chosen={chosen} change={setChosen}/>
    </div>}
    <div className="x-panel batch-settings card">
    {studio && !plan && !busy && studio.choices}
    {(!studio||checking||done||plan||busy) && <strong className="analysis-stage">
      {checking?"正在核对历史范围…":done?"本段已分析":plan?"确认发送范围":busy?"正在处理":desk?"视频分析":"3　准备分析"}
    </strong>}
    {result&&!busy&&!plan&&<p role="status">{result}</p>}
    {retry&&!busy&&!plan&&<p>仅重试核实未完成的批次。<button className="btn btn-sm" onClick={reset}>退出重试</button></p>}
    {coverage && !busy && !plan && <>
      <p className="muted-note">当前配置已分析 {rangeText(split.used)} · 未分析 {rangeText(split.remaining)}
        {coverage.unknown>0?" · "+coverage.unknown+" 次历史运行覆盖待核实":""}
        {coverage.other>0?" · 另有 "+coverage.other+" 次其他配置运行":""}</p>

      {!retry && split.used>0 && <label className="repeat-range"><input type="checkbox" checked={repeat}
        onChange={e=>{reset();setRepeat(e.target.checked)}}/> 包含已分析的 {rangeText(split.used)}，重新分析整个选区</label>}
    </>}
    {done && desk && !busy && !scoped.length && <p className="muted-note">分析已完成，没有候选行为。可打开选段回看并补录。</p>}
    {failed && !busy && <p className="hint-warn">{failed} 处理异常，请核对已完成范围后再决定是否重试。</p>}
    {!busy && !plan && !!parts.length && <>
      <p className="muted-note batch-explanation">{studio
        ? <>共 {parts.length} 批，每批最多 10 分钟，末批 {rangeText(parts[parts.length-1].end-parts[parts.length-1].start)}。按阶段分批，跳过排除时段。</>
        : <>按录制顺序分为 {parts.length} 批，每批最长 10 分钟，末批 {rangeText(parts[parts.length-1].end-parts[parts.length-1].start)}。按研究阶段分批，跳过已排除的时段。</>}</p>

    </>}
    {!rawParts.length ? <p>没有可分析的时段，请在上方调整范围或检查排除区间。</p> :
      !state.active_book ? studio ? null : <div className="x-options"><button className="btn btn-primary" onClick={()=>navigate("codebook"+configQuery)}>选择编码表</button>
        {model && <span className="muted-note">已选视频模型 · {models.find(m=>m.config_id===model)?.model_id}</span>}</div> :
      !models.length ? <div><button className="btn btn-primary" onClick={()=>navigate("models"+configQuery)}>连接千问视频模型</button></div> : null}
    {!desk && done && !busy && <AnalysisSummary state={state} whole={!selected}/>}
    {!!model && !plan && !busy && <fieldset>
      <details className="run-settings"><summary>高级设置 · {models.find(m=>m.config_id===model)?.name} · {audio?"含原声":"仅画面"}</summary>
      <div className="x-options">
        {models.length>1 && <label>视频模型<Choice className="input" value={model} onChange={nextValue=>{setModel(nextValue);localStorage.setItem(modelKey,nextValue);reset()}}>
          {models.map(m=><option key={m.config_id} value={m.config_id}>{m.name}</option>)}</Choice></label>}
        <small className="muted-note">{models.find(m=>m.config_id===model)?.model_id} · {models.find(m=>m.config_id===model)?.endpoint?.split("/")[2]}</small>
        <label><input type="checkbox" checked={audio} onChange={e=>{setAudio(e.target.checked);reset()}}/>附带录屏原声</label>
        {!studio && state.active_book && <button className="link-btn" onClick={()=>navigate("codebook"+configQuery)}>编码体系 · {state.book.length} 项</button>}
      </div>
      </details>
    </fieldset>}
    {preserved>0&&<p>已保留原有判断，跳过 {preserved} 条记录。</p>}
    {busy&&!switching&&segments.length>0&&<div aria-live="polite">
      {progress.total>0&&<progress max={progress.total} value={progress.done}/>}
      <div className="x-options">{stage}
        {eta>0&&!paused&&<span>预计还需约 {fmtDuration(eta)}</span>}
      </div>
    </div>}
    {plan && <div className="x-preview">
      <strong aria-live="polite">{queue.length?"将发送第 "+queue.map(numberOf).join("、")+" 批":"请先勾选批次"}</strong>
      <p>{rangeText(duration)} · 预计调用 {queue.length} 次，可能产生费用。确认后按录制顺序发送，已发请求无法撤回。</p>
      <p>{extract?"仅提取证据，不发送编码表":"按编码表推荐"} · {models.find(m=>m.config_id===model)?.model_id} · {models.find(m=>m.config_id===model)?.endpoint?.split("/")[2]||plan.targets.join(" · ")}</p>
      <p>{audio?"含原声":"仅画面，无音轨"} · 不附加独立录音或文字材料。{repeat?"含已分析区间，保留原人工判断。":"跳过排除区间和已完成片段。"}</p>
      <details><summary>所选批次及当前预览提示词</summary>
        {queue.map(s=><p key={s.segment_key}>第 {numberOf(s)} 批 · {rangeText(s.start_ms)} – {rangeText(s.end_ms)}</p>)}
        <p>{plan.targets.join(" · ")}</p><pre>{plan.prompt}</pre>
      </details>
    </div>}
    {error && <p role="alert" className="inline-error">{error}</p>}
    <div className={studio?"x-options analysis-actions":"x-options"}>
      {ready && !done && !busy && !plan && <span className="muted-note">先预览，确认后才发送</span>}
      {ready && !done && !busy && <button className="btn btn-primary" disabled={!ready||desk?.blocked||(!!plan&&!queue.length)} onClick={process}>{plan?"确认发送 "+queue.length+" 批":"检查发送内容"}</button>}
      {busy && !switching && <button className="btn" disabled={paused} onClick={()=>{stop.current=true;setPaused(true)}}>{paused?"正在暂停…":"暂停后续处理"}</button>}
      {busy && !segments.length && <span role="status">{stage}</span>}
      {plan && !busy && <button className="btn" onClick={()=>{void cancel(plan);setPlan(null);setChosen([])}}>取消发送</button>}
      {!busy && !plan && (done||scoped.length>0||desk||result) && <button className={done?"btn btn-primary":"btn"}
        disabled={desk?.blocked} onClick={viewResults}>
        {desk?(todo?"打开选段复核 · "+todo+" 条待办":"打开选段回看"):done||!scoped.length?"进入编码工作台":"查看已有记录（草稿 "+todo+"）"}</button>}
      {!busy && !plan && error && !!model && <button className="btn btn-sm" onClick={()=>{setError("");recheck(n=>n+1)}}>重新核对进度</button>}
    </div>
    </div>
  </section>;
}
