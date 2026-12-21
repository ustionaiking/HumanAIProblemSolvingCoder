import { Choice } from "../components/Choice";
import { Fragment, useEffect, useRef, useState, type CSSProperties } from "react";
import { BatchAction, DeleteButton } from "../components/Modal";
import { postJson } from "../api/client";
import { useApp } from "../store";
import type { AppState } from "../types";
import {
  analysisPath, videoRanges,
  fmtDuration,
  fmtRange,
  fmtTime,
  materialSummary,

  parseTimeToMs,
} from "../utils";
import { useClipPlayback } from "../hooks/useClipPlayback";
import { DurationChoice, ClipRange, rangeClock as clock, type Part } from "../components/Timeline";
import { PlayerCard } from "../components/PlayerCard";
import { IconAlert, IconClip } from "../components/Icons";

// The zoom window is purely visual. Draft and playback boundaries stay in original milliseconds.
function focusWindow(a:number,b:number,total:number):[number,number] {
  const span=Math.min(total,Math.max(30000,Math.min(3*(b-a),Math.round((total+b-a)/2))));
  const left=Math.max(0,Math.min(total-span,Math.round((a+b-span)/2)));
  return [left,left+span];
}

export function ClipsPage() {
  const { state } = useApp();
  if (!state) return null;
  return <ClipsInner key={state.id} state={state} />;
}

function ClipsInner({ state }: { state: AppState }) {
  const { applyState, toast, navigate, setGuard, route } = useApp();
  const analyzing = route.params.get("analysis")==="1";
  const method=route.params.get("manual")==="1"?"manual":route.params.get("extract")==="1"?"extract":undefined;
  const durationMs = Math.max(0, Math.round(state.duration * 1000));
  const hasClip = state.end > state.start && durationMs > 0;
  const confirmedStart = hasClip ? Math.round(state.start * 1000) : 0;
  const confirmedEnd = hasClip ? Math.round(state.end * 1000) : 0;

  const initRange = (): [number, number] => {
    if (hasClip) return [confirmedStart, confirmedEnd];
    return [0, Math.min(600000, durationMs || 600000)];
  };
  const [initial] = useState<[number, number]>(() => {
    const from = route.params.get("fromMs") || "";
    const to = route.params.get("toMs") || "";
    if (analyzing && route.params.get("rangeSession") === state.id &&
        /^\d+$/.test(from) && /^\d+$/.test(to) && Number(from) < Number(to) && Number(to) <= durationMs)
      return [Number(from), Number(to)];
    return initRange();
  });
  useEffect(() => {
    if (!route.params.has("rangeSession")) return;
    const params = new URLSearchParams(route.params);
    for (const key of ["rangeSession","fromMs","toMs"]) params.delete(key);
    navigate(route.path+"?"+params, {replace:true, force:true});
  }, [route, navigate]);
  const [draftStartMs, setDraftStartMs] = useState(initial[0]);
  const [draftEndMs, setDraftEndMs] = useState(initial[1]);
  const [zoom,setZoom]=useState<[number,number]|null>(()=>analyzing && initial[1]-initial[0]<durationMs/3
    ? focusWindow(...initial,durationMs) : null);
  const [phase,setPhase] = useState("keep");
  const [startText, setStartText] = useState<string>(() => clock(initial[0]));
  const [endText, setEndText] = useState<string>(() => clock(initial[1]));
  const initialDraft = useRef<[number, number]>(initRange());

  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);

  const setDraftRange = (sMs: number, eMs: number) => {
    setDraftStartMs(sMs);
    setDraftEndMs(eMs);
    setStartText(clock(sMs));
    setEndText(clock(eMs));
  };

  // 首次载入保留时间轴带来的草稿，之后仅在已保存的边界变化时同步。
  const previous = useRef([confirmedStart, confirmedEnd]);
  useEffect(() => {
    if (previous.current[0] === confirmedStart && previous.current[1] === confirmedEnd) return;
    previous.current = [confirmedStart, confirmedEnd];
    if (hasClip) {
      setDraftRange(confirmedStart, confirmedEnd);

    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.id, confirmedStart, confirmedEnd]);

  const validationError = (() => {
    if (!Number.isFinite(parseTimeToMs(startText)) || !Number.isFinite(parseTimeToMs(endText)) || !Number.isFinite(draftStartMs) || !Number.isFinite(draftEndMs)) return "请输入有效时间，格式为 HH:MM:SS 或 MM:SS。";
    if (draftStartMs < 0) return "开始时间不能小于 00:00:00。";
    if (draftEndMs > durationMs) return `结束时间不能超过录制时长 ${fmtTime(durationMs)}。`;
    if (draftStartMs >= draftEndMs) return "开始时间必须早于结束时间。";
    if (draftEndMs - draftStartMs > 600000 && !state.files.some(f=>f.kind==="video" && f.state==="ready"))
      return "仅音频单次最多 10 分钟。";
    return null;
  })();
  const draftValid = !validationError && durationMs > 0;

  const isConfirmedSame =
    hasClip && phase === "keep" && draftStartMs === confirmedStart && draftEndMs === confirmedEnd;

  const initialRange = initialDraft.current;
  const dirty =
    draftValid &&
    (hasClip
      ? !isConfirmedSame
      : draftStartMs !== initialRange[0] || draftEndMs !== initialRange[1]);

  const confirm = async (): Promise<boolean> => {
    if (!draftValid || savingRef.current) return false;
    const affected = state.events.filter(e=>e.status!=="excluded" && !e.phase_conflict &&
      e.start<draftEndMs && e.end>draftStartMs && e.phase!==phase).length;
    const overlap = state.workspace.filters.segments?.some(([a,b,label])=>a<draftEndMs && b>draftStartMs && label!==phase);
    const warning = affected ? `其中 ${affected} 条行为与新阶段不符，将标为阶段待核对。原判断保留，暂不计入统计。` : "";
    if (phase!=="keep" && (affected || overlap) && !window.confirm(warning+"确认将所选范围改为当前研究阶段？")) return false;
    savingRef.current = true;
    setSaving(true);
    try {
      const next = await postJson((phase==="keep"?"/api/clip/range":"/api/clip")+"?session="+state.id, { ...(phase==="keep"?{range_only:true}:{phase}), start: draftStartMs / 1000, end: draftEndMs / 1000 });
      applyState(next);setPhase("keep");
      toast(`已确认选段 ${fmtRange(draftStartMs / 1000, draftEndMs / 1000)}`);
      return true;
    } catch (err) {
      toast(err instanceof Error ? err.message : "确认选段失败，请重试。", "err");
      return false;
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };
  const confirmRef = useRef(confirm);
  confirmRef.current = confirm;

  useEffect(() => {
    if (!dirty) {
      setGuard(null);
      return;
    }
    setGuard({
      message: "当前选段草稿尚未确认，离开将丢失未确认的修改。",
      saveLabel: "确认选段并离开",
      onSave: async () => confirmRef.current(),
      onDiscard: () => {
        if (hasClip) {
          setDraftRange(confirmedStart, confirmedEnd);

        } else {
          setDraftRange(initialRange[0], initialRange[1]);

        }
      },
    });
    const onBefore = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBefore);
    return () => {
      window.removeEventListener("beforeunload", onBefore);
      setGuard(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dirty, phase, draftStartMs, draftEndMs, hasClip, confirmedStart, confirmedEnd]);

  const previewStart = draftValid ? draftStartMs : 0;
  const previewEnd = draftValid ? draftEndMs : durationMs;
  const [edge,setEdge]=useState<Part>("start");
  const playback = useClipPlayback({
    sessionId: state.id,
    media: state.media,
    demo: state.demo,
    clipStartMs: previewStart,
    clipEndMs: previewEnd,
    initialCursorMs: edge==="end" ? Math.max(previewStart,previewEnd-1) : previewStart,
  });

  const onStartChange = (v: string) => {
    setEdge("start");
    setStartText(v);
    const ms = parseTimeToMs(v);
    if (Number.isFinite(ms)) {
      setDraftStartMs(ms);
    }
  };
  const onEndChange = (v: string) => {
    setEdge("end");
    setEndText(v);
    const ms = parseTimeToMs(v);
    if (Number.isFinite(ms)) {
      setDraftEndMs(ms);
    }
  };
  const normalizeInput = (which: "start" | "end") => {
    if (which === "start") {
      const ms = parseTimeToMs(startText);
      if (!Number.isFinite(ms)) return;
      setDraftStartMs(ms);
      setStartText(clock(Number.isFinite(ms) ? ms : draftStartMs));
    } else {
      const ms = parseTimeToMs(endText);
      if (!Number.isFinite(ms)) return;
      setDraftEndMs(ms);
      setEndText(clock(Number.isFinite(ms) ? ms : draftEndMs));
    }
  };

  if (durationMs <= 0) {
    return (
      <div className="page">
        <div className="page-head">
          <div>
            <h1 className="page-title">{analyzing?"视频分析 · 自定义时间段":"选择分析范围"}</h1>
          </div>
        </div>
        <section className="card review-empty">
          <div className="empty-icon">
            <IconClip size={24} />
          </div>
          <h2 className="empty-title">{state.id ? "暂无可选取的音视频" : "请先新建研究会话"}</h2>
          <p className="empty-desc">
            {state.id
              ? "纯文字材料可跳过选段，直接编码。"
              : "导入录屏或录音后即可选择片段。"}
          </p>
          <div className="empty-actions">
            <button type="button" className="btn btn-primary" onClick={() => navigate(state.id ? "sources" : "home?new=project")}>
              {state.id ? "去导入材料" : "新建项目 / 会话"}
            </button>
            {state.id && <button type="button" className="btn" onClick={() => navigate("runs")}>
              视频分析
            </button>}
          </div>
        </section>
      </div>
    );
  }

  const draftLen = draftValid ? draftEndMs - draftStartMs : 0;

  const proceed = phase!=="exclude";
  const hasVideo=state.files.some(f=>f.kind==="video"&&f.state==="ready");
  const studio=analyzing && hasVideo && !state.demo;
  const Frame=studio?"section":Fragment;
  const [left,right]=studio && zoom && zoom[1]<=durationMs && zoom[0]<=previewStart && zoom[1]>=previewEnd
    ? zoom : [0,durationMs];
  const zoomed=right-left<durationMs;
  const full = hasVideo ? videoRanges(state) : [];
  const batchCount=phase==="exclude"?0:phase!=="keep"?Math.ceil(draftLen/600000):
    videoRanges({...state,start:draftStartMs/1000,end:draftEndMs/1000},true).length;
  const startFull = () => {
    if (!full.length || savingRef.current) return;
    if (dirty && !window.confirm("使用完整视频将放弃未保存的选段修改，是否继续？")) return;
    navigate(analysisPath(state,"runs",true,method),{force:true});
  };

  const timeFields = (
    <div className="form-grid-2">
            <label className="field">
              <span className="field-label">开始时间</span>
              <input
                className="input"
                value={startText}
                onChange={(e) => onStartChange(e.target.value)}
                onBlur={() => normalizeInput("start")}
                placeholder="00:05:00"
                disabled={saving}
                inputMode="text"
              />
            </label>
            <label className="field">
              <span className="field-label">结束时间</span>
              <input
                className="input"
                value={endText}
                onChange={(e) => onEndChange(e.target.value)}
                onBlur={() => normalizeInput("end")}
                placeholder="00:10:00"
                disabled={saving}
                inputMode="text"
              />
            </label>
          </div>
  );

  return (
    <div className={studio?"page clips-page video-analysis":"page clips-page"}>
      <div className="page-head">
        <div>
          <h1 className="page-title">{analyzing?"视频分析 · 自定义时间段":"选择分析范围"}</h1>
        </div>
      </div>

      <div className="two-col two-col-narrow">
        <div className="col-main">
          <Frame>
          <PlayerCard
              state={state}
              cursorMs={playback.cursorMs}
              clipStartMs={previewStart}
              clipEndMs={previewEnd}
              playing={playback.playing}
              speed={playback.speed}
              onTogglePlay={playback.togglePlay}
              onSeek={playback.seek}
              onCycleSpeed={playback.cycleSpeed}
              mediaRef={playback.mediaRef}
              onMediaReady={playback.handleMediaReady}
              mediaError={playback.mediaError}
              onMediaError={(msg) => {
                playback.setMediaError(msg);
                playback.pause();
              }}
            />
          </Frame>
          <section className="card scope-card" aria-label="录制范围">
            <div className="scope-head">
              <h2 className="card-title">{studio?"分析范围":"录制范围"}</h2>
              {studio && full.length>0 ? <div className="xj-switch" role="group" aria-label="分析范围">
                <button type="button" aria-pressed={false} disabled={saving} onClick={startFull}>完整视频</button>
                <button type="button" aria-pressed={true} aria-disabled="true">自定义时间段</button>
              </div> : <span className="scope-meta">{draftValid ? clock(draftStartMs)+" – "+clock(draftEndMs) : "请调整时间"}</span>}
            </div>
            {studio && <div className="scale-tools">
              <span>录制时长 {fmtTime(durationMs)} · {zoomed?"局部时间轴":"完整时间轴"}</span>
              {draftValid && durationMs>30000 && draftLen<durationMs &&
                <button className="link-btn" type="button" disabled={saving}
                  onClick={()=>setZoom(zoomed?null:focusWindow(previewStart,previewEnd,durationMs))}>
                  {zoomed?"显示全片":"放大选区"}
                </button>}
            </div>}
            <ClipRange offset={left} recordingEnd={zoomed?durationMs:undefined}
              start={previewStart-left} end={previewEnd-left} total={right-left} cursor={playback.cursorMs-left}
              disabled={saving} onChange={(a,b,part)=>{
                setEdge(part);
                const lo=a+left,hi=b+left,width=Math.max(right-left,hi-lo);
                if(zoomed && lo<left)setZoom([lo,lo+width]);
                else if(zoomed && hi>right)setZoom([hi-width,hi]);
                setDraftRange(lo,hi);
              }}/>
            {studio && timeFields}
            <div className="trim-help"><span>拖两端改起止，拖中间平移，在空白处划出新选区。</span>
              <button type="button" className="btn btn-sm" disabled={saving} onClick={()=>{
                setEdge("start");setDraftRange(...initRange());
              }}>还原选区</button>
            </div>
          </section>
        </div>

        <aside className="card clips-panel">
          {!studio && full.length>0 && <div className="field">
            <button className="btn btn-block" disabled={saving} onClick={startFull}>
              完整视频{full.length>1 ? "（共 "+full.length+" 批）" : ""}
            </button>
            <span className="field-hint">自动跳过排除区间。每批最多处理 10 分钟，行为按实际起止记录。</span>
          </div>}
          <h2 className="card-title">{analyzing?"指定片段":"选择处理范围"}</h2>

          <div className="field">
            <span className="field-label">从起点取时长</span>
            <DurationChoice start={draftStartMs} end={draftEndMs} total={durationMs} previous={confirmedEnd-confirmedStart}
              disabled={saving} audio={!hasVideo} change={end=>setDraftRange(draftStartMs,end)}/>
            {hasVideo&&draftValid&&<span className="field-hint">选区 {clock(draftLen)} · {batchCount} 批，已跳过排除时段</span>}
          </div>

          {!studio && timeFields}

          <div className="kv-list">
            <div className="kv-row">
              <span className="kv-key">选中时长</span>
              <span className="kv-val">{draftValid ? fmtDuration(draftLen / 1000) : "—"}</span>
            </div>
            <div className="kv-row">
              <span className="kv-key">关联材料</span>
              <span className="kv-val">{materialSummary(state.files)}</span>
            </div>
          </div>

          {studio && draftValid && draftLen<=600000 && phase!=="exclude" &&
            <p className="field-hint">下一步选择编码方式，确认发送前不会上传。</p>}
          {draftValid && draftLen>600000 && phase!=="exclude" && <p className="hint-info">视频分析将分 {batchCount} 批处理，每批最多 10 分钟。</p>}
          {validationError ? (
            <div className="inline-error" role="alert">
              <IconAlert size={15} />
              <span>{validationError}</span>
            </div>
          ) : null}

          <details className="phase-edit"><summary>研究阶段 · {phase==="keep"?"保留原标记":"将更改阶段"}</summary>
          <label className="field">更改所选时段的阶段
            <Choice className="input" value={phase} onChange={nextValue=>setPhase(nextValue)}>
              <option value="keep">仅选择范围，保留原标记</option><option value="task">正式任务</option><option value="interview">访谈</option><option value="exclude">排除区间</option>
            </Choice>
          </label>
          <BatchAction key={state.id} title="批量删除阶段标记" disabled={saving}
            hint="删除后对应区间按正式任务处理，包括原先排除的区间。保留原判断，阶段不符的记录暂不计入统计。"
            items={(state.workspace.filters.segments || []).map(([a,b,label])=>({
              id:[a,b,label].join("-"), label:fmtRange(a/1000,b/1000),
              detail:label==="exclude"?"排除区间":label==="interview"?"访谈":"正式任务",a,b,phase:label
            }))}
            run={async item=>{
              const next=await postJson("/api/clip/delete?session="+state.id,{segment:[item.a,item.b,item.phase]});
              if(item.a===draftStartMs && item.b===draftEndMs && item.phase===phase) setPhase("task");
              applyState(next);
            }} refresh={()=>{}}/>
          {state.workspace.filters.segments?.map(([a,b,label])=>
            <div className="phase-entry" key={a}><button className="link-btn" onClick={()=>{setDraftRange(a,b);setPhase("keep")}}>
              {fmtRange(a/1000,b/1000)} · {label==="task"?"正式任务":label==="interview"?"访谈":"排除"}
            </button>
            <DeleteButton title={`删除 ${fmtRange(a/1000,b/1000)} 的阶段标记`} disabled={saving}
              detail={label==="exclude" ? "删除后该时段将重新纳入正式任务分析。原视频和已有结果不变。" : "未标记的时段按正式任务处理。保留原判断，阶段不符的记录暂不计入统计。"}
              onDelete={async () => {
                const next = await postJson("/api/clip/delete?session="+state.id, { segment:[a,b,label] });
                if (a===draftStartMs && b===draftEndMs && phase===label) setPhase("task");
                applyState(next);
                toast("阶段标记已删除");
              }} />
            </div>)}
          </details>
          {dirty && draftValid ? <p className="hint-info">正在本机预览新选区，确认后才会保存。</p> : null}

          <button
            type="button"
            className="btn btn-primary btn-block"
            onClick={async () => {
              if ((isConfirmedSame || await confirm()) && proceed) navigate(analysisPath(state,"runs",false,method),{force:true});
            }}
            disabled={!draftValid || saving || (!proceed && isConfirmedSame)}
            style={{ marginTop: 16 } as CSSProperties}
          >
            {saving ? "正在确认…" : proceed ? "使用所选片段" : isConfirmedSame ? "当前选段已确认" : "确认选段"}
          </button>
        </aside>
      </div>
    </div>
  );
}
