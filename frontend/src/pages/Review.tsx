import { Choice } from "../components/Choice";
import { BatchAction } from "../components/Modal";
import { Fragment, useLayoutEffect, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, postJson, postJsonRaw, putJsonRaw, getJson } from "../api/client";
import { useApp } from "../store";
import type { Actor, AppState, EventItem, EventStatus, EvidenceItem } from "../types";
import {
  coverageParts,videoRanges,reviewKey,reviewPoint,savePoint,recordingVersion,
  type Coverage,type ReviewPoint,reviewStatus, analysisPath, rememberAnalysis, reviewRecords, reviewPosition, reviewWhole, hasSavedSelection, actorLabel,
  codeText,
  evidenceActorLabel,
  evidenceHasTime,
  evidenceKindLabel,
  fmtTime,
  isUntimedEvent,
  parseTimeToMs,
  readLastEventId,
  sameSet,
  statusLabel,
  writeLastEventId,
} from "../utils";
import { useClipPlayback } from "../hooks/useClipPlayback";
import { PlayerCard } from "../components/PlayerCard";
import { FullVideo } from "./Runs";
import { Timeline, DurationChoice, ClipRange } from "../components/Timeline";
import { CodeSelect } from "../components/CodeSelect";
import { Modal } from "../components/Modal";
import { IconClip, IconArrowRight, IconAlert, IconArrowUpRight, IconPlus } from "../components/Icons";

const STATUS_TONE: Record<EventStatus, string> = {
  pending: "amber",
  confirmed: "green",
  excluded: "red",
  deferred: "amber",
};

function normFinalActor(ev: EventItem): Actor {
  const v = ev.final_actor;
  if (v === "student" || v === "ai" || v === "unknown" || v === "researcher") return v;
  return ev.actor;
}

const sourceLabel = (k:string) => ({srt:"字幕",txt:"对话",log:"操作记录",whisper:"转写",ocr:"屏幕文字",manual:"手工",frame:"画面"} as Record<string,string>)[k]||k;

function originLabel(event: EventItem, hidden:boolean) {
  if (event.origin==="manual") return "手工补录";
  if (event.method==="extract") return "行为提取";
  if (hidden) return "独立判断";
  if (event.method==="model") return "AI 建议";
  if (event.method==="rule") return "规则初筛";
  return "行为记录";
}

const timeLabel = (ms:number) => fmtTime(ms, ms % 1000 !== 0);
function eventTime(e: EventItem) {
  if (isUntimedEvent(e)) return "无时间";
  if (e.point || e.start === e.end) return timeLabel(e.start);
  return timeLabel(e.start)+"–"+timeLabel(e.end);
}
function lacksSuggestion(e: EventItem, hidden: boolean) {
  return !hidden && e.status==="pending" && e.method==="model" && !e.codes.length;
}

export function ReviewPage() {
  const { state, route, navigate } = useApp();
  if (!state) return null;
  if (route.params.get("all")==="0" && (state.end<=state.start || state.start<0 || (state.duration>0 && state.end>state.duration))) {
    return <section className="card review-empty"><h1 className="empty-title">原选段已失效</h1>
      <p>请重新核对复核范围。</p>
      <button className="btn" onClick={()=>navigate(analysisPath(state,"review",true,
        route.params.get("manual")==="1"?"manual":route.params.get("independent")==="1"?"extract":"assist"))}>查看整次录制</button>
    </section>;
  }
  return <ReviewInner state={state} />;
}

const draftReasons = ["稍后再看","证据不足","暂时无法判断","需补充材料","其他"];
const exclusionReasons = ["重复记录","与任务无关","非学生行为","其他"];
function untouched(e:EventItem) {
  return e.status==="pending" && e.origin==="auto" && !e.revision && !e.draft && !e.phase_conflict && !e.evidence_conflict;
}
function reviewLabel(e:EventItem) {
  const status = reviewStatus(e);
  if(status!=="pending") return statusLabel(status)+(e.draft?" · 有修改草稿":"");
  const detail = e.phase_conflict ? "阶段待核对" : e.evidence_conflict ? "证据待核对"
    : e.draft ? "已保存" : e.status==="deferred" ? "稍后再看" : e.revision ? "退回重审"
    : untouched(e) ? "未编辑" : "";
  return detail ? "草稿 · "+detail : "草稿";
}

export function reviewTotals(events:EventItem[]) {
  const counts={pending:0,confirmed:0,excluded:0,accepted:0,modified:0,manual:0,other:0,drafts:0};
  for(const event of new Map(events.map(e=>[e.id,e])).values()){
    const status=reviewStatus(event);
    counts[status]++;
    if(event.draft && status!=="pending") counts.drafts++;
    if(status!=="confirmed") continue;
    if(event.origin==="manual") counts.manual++;
    else if(event.method==="model" && event.decision==="accepted") counts.accepted++;
    else if(event.method==="model" && event.decision==="modified") counts.modified++;
    else counts.other++;
  }
  return counts;
}

export function ReviewStats({events,demo=false}:{events:EventItem[];demo?:boolean}) {
  const unique = [...new Map(events.map(e=>[e.id,e])).values()];
  const valid = unique.filter(e=>!e.evidence_conflict && !e.phase_conflict);
  const independent = demo ? [] : valid.filter(e=>e.origin==="auto" && e.method==="model" &&
    e.decision==="independent" && e.status==="confirmed" && e.final_actor==="student" &&
    e.codes.length && e.final_codes.length);
  const matches = independent.filter(e=>sameSet([...new Set(e.codes)], [...new Set(e.final_codes)])).length;
  const reviewed = valid.filter(e=>e.method==="model" && (e.status==="confirmed"
    ? e.decision==="accepted" || e.decision==="modified"
    : e.status==="excluded" && e.decision==="excluded"));
  const manual = valid.filter(e=>e.status==="confirmed" && e.origin==="manual" && e.generation===1).length;
  const errors = new Map<string,number>();
  for(const e of reviewed) {
    if(e.decision==="accepted")continue;
    const type=e.error_type || "其他";
    errors.set(type,(errors.get(type)||0)+1);
  }
  return <details className="bench-stats">
    <summary>本范围 AI 编码错误统计 · {reviewed.length ? reviewed.length+" 条已判定" : "暂无数据"} · 人工补录通过复核 {manual} 条</summary>
    {!!reviewed.length && <div className="x-options">
      {[["accepted","直接采纳"],["modified","修改后确认"],["excluded","不纳入"]].map(([key,label])=>{
        const n=reviewed.filter(e=>e.decision===key).length;
        return <span key={key}>{label} {n} 条（{(100*n/reviewed.length).toFixed(1)}%）</span>;
      })}
    </div>}
    {!!errors.size && <p>主要错误　{[...errors].sort((a,b)=>b[1]-a[1]).map(([k,v])=>k+" "+v+" 条").join(" · ")}</p>}
    <p className="muted-note">采纳统计按最新判定计一次，不含独立定码和草稿。</p>
    {!demo && <p>独立定码与模型建议一致 · {independent.length
      ? `${matches} / ${independent.length} 条（${(100*matches/independent.length).toFixed(1)}%）`
      : "暂无可比记录"}</p>}
    <p className="muted-note">仅对照已有建议的独立定码，全部编码相同才算一致。未检查漏识别，采纳率和一致比例都不能代表准确率或评分者信度。</p>
  </details>;
}

function storePreference(key:string,value:string|null) {
  try {
    if(value===null) localStorage.removeItem(key);
    else localStorage.setItem(key,value);
  } catch { /* 本机存储不可写时，仍可在当前页继续复核。 */ }
}

const widthKey="xingji:review-video-width";
const defaultWidth=59;
const boundWidth=(n:number,max=70)=>Math.round(Math.min(max,Math.max(44,n))*10)/10;

function initialWidth(){
  try {
    const saved=Number(localStorage.getItem(widthKey));
    if(saved>=44 && saved<=70)return saved;
  } catch { /* Preferences are optional. */ }
  return defaultWidth;
}

export function VideoDivider(){
  const [width,setWidth]=useState(initialWidth);
  const [max,setMax]=useState(70);
  const handle=useRef<HTMLDivElement>(null);
  const drag=useRef<{id:number;x:number;previous:number;base:number;unit:number}|null>(null);
  useLayoutEffect(()=>{
    const grid=handle.current?.parentElement;
    if(!grid)return;
    const measure=()=>{
      const reserve=Math.min(420,Math.max(374,grid.clientWidth-460));
      setMax(boundWidth(100-reserve*100/Math.max(1,grid.clientWidth)));
    };
    measure();
    const observer=new ResizeObserver(measure);
    observer.observe(grid);
    return ()=>observer.disconnect();
  },[]);
  const current=Math.min(width,max);
  useLayoutEffect(()=>{
    const grid=handle.current?.parentElement;
    if(!grid)return;
    grid.style.setProperty("--film-width",current+"%");
    return ()=>{grid.style.removeProperty("--film-width")};
  },[current]);
  function commit(value:number,reset=false){
    const next=reset?defaultWidth:boundWidth(value,max);
    setWidth(next);
    storePreference(widthKey,reset?null:String(next));
  }
  function cancel(e:{pointerId:number}){
    if(drag.current?.id===e.pointerId){setWidth(drag.current.previous);drag.current=null}
  }
  return <div ref={handle} className="video-divider" role="separator" aria-orientation="vertical" tabIndex={0}
    aria-label="调整录屏宽度" aria-valuemin={44} aria-valuemax={max} aria-valuenow={current}
    aria-valuetext={"工作区宽度的 "+current+"%"} title="左右拖动或按左右键调整宽度，双击或按回车恢复默认"
    onPointerDown={e=>{
      if(!e.isPrimary||e.button!==0||drag.current)return;
      e.currentTarget.setPointerCapture(e.pointerId);
      drag.current={id:e.pointerId,x:e.clientX,previous:width,base:current,unit:e.currentTarget.parentElement!.clientWidth/100};
    }}
    onPointerMove={e=>{
      const d=drag.current;
      if(d?.id===e.pointerId)setWidth(boundWidth(d.base+(e.clientX-d.x)/d.unit,max));
    }}
    onPointerUp={e=>{
      const d=drag.current;
      if(d?.id!==e.pointerId)return;
      drag.current=null;
      if(e.clientX!==d.x)commit(d.base+(e.clientX-d.x)/d.unit);
      else setWidth(d.previous);
    }}
    onLostPointerCapture={cancel} onPointerCancel={cancel}
    onDoubleClick={()=>commit(defaultWidth,true)}
    onKeyDown={e=>{
      if(drag.current||!["ArrowLeft","ArrowRight","Home","End","Enter"].includes(e.key))return;
      e.preventDefault();e.stopPropagation();
      if(e.key==="Enter")commit(defaultWidth,true);
      else if(e.key==="Home"||e.key==="End")commit(e.key==="Home"?44:max);
      else commit(current+(e.key==="ArrowRight"?1:-1)*(e.shiftKey?5:1));
    }}>
    <span aria-hidden="true"/>
  </div>;
}

function ReviewInner({ state }: { state: AppState }) {
  const { applyState, acceptDraft, toast, navigate, route, setGuard, refresh, studentLabel } = useApp();
  const storageKey = "review-scope:"+(state.reviewer_id?reviewKey(state):state.id);
  const manual = route.params.get("manual")==="1";
  const independent = route.params.get("independent")==="1";
  const method = manual?"manual":independent?"extract":"assist";
  const [hidden,setHidden]=useState(()=>manual||independent||localStorage.getItem(storageKey+":hidden")==="1");
  const [scope,setScope]=useState(()=>manual||independent?"all":localStorage.getItem(storageKey)||state.review_default_scope||"all");
  const [view,setView]=useState(()=>localStorage.getItem(storageKey+":view")||"single");
  const [source,setSource]=useState(()=>localStorage.getItem(storageKey+":source")||"");
  const [filter,setFilter]=useState(()=>{const old=localStorage.getItem(storageKey+":filter");return old==="deferred"?"pending":old||""});
  const [sample,setSample]=useState(()=>Number(localStorage.getItem(storageKey+":sample"))||3);
  const [seed,reshuffle]=useState(()=>Number(localStorage.getItem(storageKey+":seed"))||1);
  useEffect(()=>{
    Object.entries({view,source,filter,sample,seed}).forEach(([name,value])=>{
      storePreference(storageKey+":"+name,String(value));
    });
  },[storageKey,view,source,filter,sample,seed]);
  const session="/api/v1/sessions/"+state.id;
  const [history,setHistory]=useState<string[]>([]);
  const historyRequest=useRef(0);
  const whole = reviewWhole(state,route.params);
  useEffect(()=>{
    if(!state.demo) rememberAnalysis(state.id,whole,method);
  },[state.id,state.demo,whole,method]);
  const inClip=useMemo(()=>reviewRecords(state,whole,manual).sort((a,b)=>a.start-b.start),[state,whole,manual]);
  const events=useMemo(()=>{
    if(scope==="custom") return inClip.filter(e=>(!filter||reviewStatus(e)===filter)&&
      (!source||state.evidence.some(x=>e.refs.includes(x.id)&&x.origin===source)));
    if(scope!=="sample") return inClip;
    const rank=(id:string)=>Array.from(id).reduce((h,c)=>Math.imul(h^c.charCodeAt(0),16777619)>>>0,2166136261^seed);
    return [...inClip].sort((a,b)=>rank(a.id)-rank(b.id)).slice(0,sample).sort((a,b)=>a.start-b.start);
  },[scope,inClip,filter,source,sample,seed,state.evidence]);
  useEffect(()=>{storePreference(storageKey,scope)},[storageKey,scope]);
  const evidenceMap = useMemo(() => new Map(state.evidence.map((e) => [e.id, e])), [state.evidence]);


  const hasClip = !whole && state.end > state.start;
  const clipStartMs = hasClip ? Math.round(state.start * 1000) : 0;
  const clipEndMs = Math.round((hasClip ? state.end : (state.duration || Math.max(...events.map(e => e.end / 1000), 60))) * 1000);
  const rangeName = hasClip ? "当前选段 "+timeLabel(clipStartMs)+"–"+timeLabel(clipEndMs)
    : state.duration ? "整次录制" : "全部材料";
  const other = useMemo(()=>{
    const counts={untimed:0,crossing:0};
    if(hasClip) for(const e of state.events){
      if(manual && e.origin==="auto") continue;
      const position=reviewPosition(state,e);
      if(position==="untimed" || position==="crossing") counts[position]++;
    }
    return counts;
  },[state,hasClip,manual]);

  const video=!!recordingVersion(state) && !state.demo && !!state.duration;
  const restore=useMemo(()=>{
    if(!video || route.params.has("event"))return null;
    const saved=reviewPoint(state);
    return saved && saved.whole===whole && saved.method===method && (!saved.event||events.some(e=>e.id===saved.event))?saved:null;
  },[]);
  const initialId = useMemo(() => {
    const q = route.params.get("event");
    if (q && events.some((e) => e.id === q)) return q;
    if(restore?.event)return restore.event;
    const saved = readLastEventId(state.reviewer_id?reviewKey(state):state.id);
    const previous = events.find(e=>e.id===saved);
    if (previous && (previous.draft || reviewStatus(previous)==="pending")) return previous.id;
    return (events.find(e=>reviewStatus(e)==="pending") || previous || events[0])?.id || null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const [selectedId, setSelectedId] = useState<string | null>(initialId);
  const selected = events.find((e) => e.id === selectedId) || null;

  const [bounds,setBounds]=useState<[number,number]>(()=>[selected?.start??0,selected?.end??0]);
  const timeDirty=!!selected && (bounds[0]!==selected.start || bounds[1]!==selected.end);
  const resetTime=()=>{if(selected)setBounds([selected.start,selected.end])};

  const activeRow=useRef<HTMLButtonElement>(null);
  useEffect(()=>{
    const row=activeRow.current, list=row?.parentElement;
    if(!row || !list || video) return;
    const top=row.offsetTop, bottom=top+row.offsetHeight;
    if(top<list.scrollTop || bottom>list.scrollTop+list.clientHeight) {
      list.scrollTop=top-(list.clientHeight-row.offsetHeight)/2;
    }
  },[selectedId,view,scope]);
  const [oldBook,setOldBook]=useState<{version:string;items:AppState["book"]}|null>(null);
  const [bookFailure,setBookFailure]=useState("");
  const [bookAttempt,retryBook]=useState(0);
  const version=selected?.book_version;
  const book=!version||version===state.active_book?state.book:oldBook?.version===version?oldBook.items:[];
  const bookIds=new Set(book.map(b=>b.id));
  const historical=!!version && version!==state.active_book;
  const bookMessage=historical && oldBook?.version!==version
    ? bookFailure || "正在读取这条记录原来的编码表…"
    : !state.active_book && !historical ? "本次录制还没有绑定编码表。"
    : !book.length ? (historical?"这条记录原来的编码表没有可用指标。":"当前编码表没有可用指标。") : "";
  useEffect(()=>{
    setBookFailure("");
    if(!selected||!historical||oldBook?.version===version)return;
    let disposed=false;
    getJson<{book:AppState["book"]}>(session+"/events/"+selected.id).then(data=>{
      if(!disposed)setOldBook({version,items:data.book||[]});
    }).catch(()=>{if(!disposed)setBookFailure("原编码表读取失败，已保留当前编辑。")});
    return ()=>{disposed=true};
  },[session,version,state.active_book,selectedId,bookAttempt]);
  const [activeEvidenceId, setActiveEvidenceId] = useState<string | null>(null);
  const [spanSec, setSpanSec] = useState(36);

  const playback = useClipPlayback({
    sessionId: state.id,
    media: state.media,
    demo: state.demo,
    clipStartMs,
    clipEndMs,
    initialCursorMs: restore?.cursor ?? selected?.start ?? clipStartMs,
  });
  const { cursorMs, playing, speed, mediaError, mediaRef, seek, togglePlay, cycleSpeed, handleMediaReady, setMediaError, pause } =
    playback;

  const [entry,setEntry]=useState<[number,number]|null>(null);
  const [selection,selectRange]=useState<[number,number]|null>(null);
  const [readingResult,setReadingResult]=useState(()=>route.params.has("event"));
  const [processing,setProcessing]=useState(false);
  const [switchingRange,setSwitchingRange]=useState(false);
  const clock=Math.round(cursorMs);
  const point:ReviewPoint={start:clipStartMs,end:clipEndMs,whole,cursor:clock,event:selected?.id||null,method};
  const beforeSelection=useRef(point);
  const leaving=useRef(false);
  const latestPoint=useRef(point);
  latestPoint.current=selection ? beforeSelection.current : point;
  useEffect(()=>{
    if(!video)return;
    const store=()=>{if(!leaving.current)savePoint(state,latestPoint.current)};
    store();
    window.addEventListener("pagehide",store);
    return ()=>{window.removeEventListener("pagehide",store);store()};
  },[video,state.id,selectedId,playing,Math.floor(clock/2000)]);
  const pickRange=(a:number,b:number)=>{
    if(processing || saving || switchingRange || a>=b)return;
    if(dirty){toast(timeDirty?"请先保存或恢复原时间":"请先确认修改，或保存草稿","err");return}
    if(!selection) beforeSelection.current=point;
    pause();selectRange([a,b]);
  };
  const cancelRange=()=>{
    pause();
    seek(beforeSelection.current.cursor);
    selectRange(null);
  };
  const markKey=(e:React.KeyboardEvent)=>{
    if(!video||processing||e.metaKey||e.ctrlKey||e.altKey||e.repeat||addOpen||pendingSwitch||excluding)return;
    if((e.target as HTMLElement).closest("input,textarea,select,[role=combobox],[contenteditable=true],[role=menu],[role=dialog]"))return;
    const key=e.key.toLowerCase();
    if(key==="i" && clock<clipEndMs) pickRange(clock,selection && selection[1]>clock ? selection[1]:Math.min(clock+5000,clipEndMs));
    if(key==="o" && clock>clipStartMs) pickRange(selection && selection[0]<clock?selection[0]:Math.max(clipStartMs,clock-5000),clock);
  };

  // 若选中的事件失效（如切换会话后），回退到第一个待复核事件
  useEffect(() => {
    if (events.length === 0) {
      if (selectedId !== null) setSelectedId(null);
      return;
    }
    if (!selectedId || !events.some((e) => e.id === selectedId)) {
      const pending = events.find((e) => reviewStatus(e) === "pending");
      doSelectEvent((pending || events[0]).id);
    }
  }, [events, selectedId, state.id]);

  useEffect(() => {
    if (selectedId) writeLastEventId(state.reviewer_id?reviewKey(state):state.id, selectedId);
  }, [selectedId, state.id]);

  const visibleDraft=(e:EventItem)=>{
    if(!e.draft || e.draft.base_revision!==e.revision)return null;
    if(hidden && e.origin==="auto" && e.method!=="extract" && !e.draft.form.independent)return null;
    return e.draft;
  };
  const draft=selected?.draft && selected.draft.base_revision===selected.revision ? selected.draft : null;
  const formDraft=selected ? visibleDraft(selected) : null;
  const protectedDraft=!!draft && !formDraft;
  const confirmReplacement=()=>!protectedDraft || window.confirm("这会替换原辅助草稿。确认使用当前填写的内容？");
  const isModel = selected?.method==="model";
  const mask = hidden && selected?.origin==="auto" && selected.method!=="extract";
  const original = selected?.origin==="manual" ? evidenceMap.get(selected.refs[0])?.text || "" : "";
  const baseActor: Actor = formDraft?.form?.actor || (!protectedDraft && selected?.revision ? normFinalActor(selected) :
    mask ? "unknown" : selected?.actor || "student");
  const baseCodes = formDraft?.form?.codes ?? (!protectedDraft && selected?.revision ? selected.final_codes : mask ? [] : selected?.codes || []);
  const baseDescription = formDraft?.form?.description ?? (protectedDraft ? "" : selected?.final_description) ??
    (mask ? "" : selected?.description || original);
  const baseError = hidden ? "" : formDraft?.form?.error_type ?? selected?.error_type ?? "";
  const baseNote = formDraft?.form?.note ?? (!protectedDraft && (selected?.status==="confirmed" || selected?.status==="deferred") ? selected.note : "") ?? "";
  const baseReason = formDraft?.form?.draft_reason ?? (selected?.status==="deferred" ? "稍后再看" : "");
  const [draftReason,setDraftReason]=useState(baseReason);
  const [excluding,setExcluding]=useState(false);
  const [exclusion,setExclusion]=useState("");
  const [explanation,setExplanation]=useState("");
  const [summaryOpen,setSummaryOpen]=useState(false);
  const [compactEdit,setCompactEdit]=useState(false);
  const [inspecting,setInspecting]=useState(false);
  const editor=useRef<HTMLElement>(null);
  const scroller=useRef<HTMLDivElement>(null);
  const cancelExclusion=()=>{setExcluding(false);setExclusion("");setExplanation("")};
  const baseKey = JSON.stringify([selected?.id,selected?.revision,hidden,baseActor,baseCodes,baseDescription,baseNote,baseError,baseReason,draft?.draft_version]);
  const [description,setDescription]=useState(baseDescription);
  const [errorType,setErrorType]=useState(baseError);
  const [distinct,setDistinct]=useState(false);
  const overlaps=state.events.filter(e=>selected?.overlaps?.includes(e.id));
  const [actor, setActor] = useState<Actor>(baseActor);
  const [codes, setCodes] = useState<string[]>([...baseCodes]);
  const [note, setNote] = useState<string>(baseNote);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [autoSaving,setAutoSaving]=useState(false);
  const [draftError,setDraftError]=useState("");
  const ownDraft=useRef<EventItem["draft"]>(undefined);
  type ValidationField = "codes" | "actor" | "note" | "distinct";
  const [feedback, setFeedback] = useState<{message:string;field?:ValidationField} | null>(null);
  const formError = feedback?.message;
  const setFormError = (message:string|null, field?:ValidationField) => setFeedback(message ? {message,field} : null);
  const clearFieldError = (field:ValidationField) => {
    if (feedback?.field===field) setFeedback(null);
  };
  const [conflict, setConflict] = useState(false);
  const [remote,setRemote]=useState<EventItem|null>(null);
  const [pendingSwitch, setPendingSwitch] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [switchSaving, setSwitchSaving] = useState(false);
  const noteRef = useRef<HTMLTextAreaElement>(null);
  // 同步表单基线（切换事件 / 保存成功 / 刷新状态后）
  useLayoutEffect(function loadReviewForm() {
    if (!selected) return;
    // Acknowledging our own snapshot must not reset the cursor or overwrite newer keystrokes.
    if(draft && ownDraft.current===draft){ownDraft.current=undefined;return}
    setDraftError("");
    setBounds([selected.start, selected.end]);
    setDraftReason(baseReason);cancelExclusion();
    if(scroller.current) scroller.current.scrollTop=0;
    historyRequest.current++;setHistory([]);setRemote(null);
    setDescription(baseDescription);setErrorType(baseError);setDistinct(false);
    setActor(baseActor);
    setCodes([...baseCodes]);
    setNote(baseNote);
    setFormError(null);
    setConflict(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [baseKey]);

  const formDirty = Boolean(selected) && (actor !== baseActor || !sameSet(codes,baseCodes) ||
    draftReason!==baseReason || note !== baseNote || description!==baseDescription || errorType!==baseError);
  const dirty = formDirty || timeDirty;
  const changed = !!selected && (actor!==selected.actor || !sameSet(codes,selected.codes) ||
    description.trim()!==(selected.description||""));
  const assisted = isModel && !hidden;
  const needsReason = !!selected && (selected.revision>0 || (assisted && changed) ||
    (selected.method==="rule" && selected.codes.length>0 && changed));

  const clampSeek = (ms: number) => Math.max(clipStartMs, Math.min(clipEndMs, ms));

  const selectEvidence = (id: string) => {
    const ev = evidenceMap.get(id);
    if (!ev) return;
    setActiveEvidenceId(id);
    seek(clampSeek(ev.t));
  };

  const doSelectEvent = (id: string) => {
    const ev = events.find((e) => e.id === id);
    if (!ev) return;
    setSelectedId(id);
    setActiveEvidenceId(null);
    cancelExclusion();
    setFormError(null);
    setConflict(false);
    writeLastEventId(state.reviewer_id?reviewKey(state):state.id, id);
    seek(clampSeek(ev.start));
    pause();
  };

  const selectEvent = (id: string) => {
    const ev = events.find((e) => e.id === id);
    if (!ev) return false;
    if (savingRef.current || selection) return false;
    setSummaryOpen(false);
    if (showSummary) setReadingResult(true);
    setCompactEdit(true);
    if (id === selectedId) {
      pause();
      seek(clampSeek(ev.start));
      return true;
    }
    if (dirty) {
      setPendingSwitch(id);
      return false;
    }
    doSelectEvent(id);
    return true;
  };

  const refs: EvidenceItem[] = selected
    ? selected.refs
        .map((id) => evidenceMap.get(id))
        .filter((e): e is EvidenceItem => Boolean(e))
        .sort((a, b) => a.t - b.t)
    : [];

  const needsAttribution = refs.some(r=>r.actor==="unknown") && !refs.some(r=>r.actor==="student");

  const focusNote = () => {
    const details = noteRef.current?.closest("details");
    if (details) details.open = true;
    noteRef.current?.focus();
  };

  const save = async (status: EventStatus): Promise<boolean> => {
    if (!selected || timeDirty || savingRef.current || (status==="confirmed" && selected.phase_conflict)) return false;
    setFormError(null);
    setConflict(false);
    const trimmedNote = status==="excluded"
      ? [exclusion,explanation.trim()].filter(Boolean).join(" · ") : note.trim();
    if(status==="excluded" && (!exclusion || (exclusion==="其他" && !explanation.trim()))) return false;
    if(status==="confirmed" && (bookMessage || selected.evidence_conflict)) return false;
    if (status==="confirmed" && overlaps.length>0 && !distinct) {
      document.getElementById("review-distinct")?.focus();
      setFormError("请先核对重叠记录。重复行为请选择不纳入，独立行为请勾选确认。", "distinct");
      return false;
    }
    if (status === "confirmed") {
      if (actor !== "student") {
        setFormError("请核对行为主体，仅学生行为可确认入表。其他行为可保留草稿或选择不纳入。", "actor");
        document.getElementById("review-actor")?.focus();
        return false;
      }
      if (!selected.refs.length) {
        setFormError("该事件没有关联证据，不能确认；请先补录证据或选择不纳入。");
        return false;
      }
      if (codes.length === 0) {
        setFormError("请至少选择一个人工定码后再确认。", "codes");
        document.getElementById("review-code")?.focus();
        return false;
      }
      const badCode = codes.find((c) => !bookIds.has(c));
      if (badCode) {
        setFormError(`编码 ${badCode} 不在当前编码表中，请重新选择。`, "codes");
        return false;
      }
      const untimed = isUntimedEvent(selected);
      if (!untimed && !(selected.start < selected.end)) {
        setFormError("事件时间边界无效（开始时间需早于结束时间）。");
        return false;
      }
      const missingRef = selected.refs.find((r) => !evidenceMap.has(r));
      if (missingRef) {
        setFormError(`关联证据 ${missingRef} 不存在，不能确认。`);
        return false;
      }
      const refs = selected.refs.map((r) => evidenceMap.get(r)!);
      if (refs.every((r) => r.actor === "ai" || r.actor === "researcher")) {
        setFormError("关联证据只有 AI 或研究者的发言，不能确认为学生行为。");
        return false;
      }
      if (!untimed) {
        const outRef = refs.find((r) => {
          const inside = r.t >= selected.start && r.t < selected.end;
          const overlaps = r.dur > 0 && r.t < selected.end && r.t + r.dur > selected.start;
          return !inside && !overlaps;
        });
        if (outRef) {
          setFormError(
            `证据 ${outRef.id} 的时间 ${fmtTime(outRef.t)} 不在起止时间 ${fmtTime(selected.start)}–${fmtTime(selected.end)} 内，请核对边界。`,
          );
          return false;
        }
      }
      if (needsAttribution && !trimmedNote) {
        setFormError("证据未明确学生身份，请在复核备注中说明判断为学生行为的依据。", "note");
        focusNote();
        return false;
      }
    }
    if (status==="confirmed" && needsReason && !trimmedNote) {
      setFormError("请在复核备注中说明修改或重新确认的依据。", "note");
      focusNote();
      return false;
    }

    if(!confirmReplacement())return false;
    savingRef.current = true;
    setSaving(true);
    try {
      const next = await postJson("/api/review?session="+state.id, {
        id: selected.id,
        actor,
        status,
        codes: status === "confirmed" ? codes : [],
        draft_version:draft?.draft_version||0,
        note: trimmedNote, description:description.trim(), error_type:errorType,
        independent:hidden, distinct_from:distinct ? selected.overlaps : [],
        revision: selected.revision,
      });
      applyState(next);
      const following=[...events.slice(idx+1),...events.slice(0,idx)].find(e=>
        reviewStatus(e)==="pending" && next.events.some(x=>x.id===e.id && reviewStatus(x)==="pending"));
      setReadingResult(false);
      if(following) doSelectEvent(following.id);
      else pause();
      cancelExclusion();
      toast(selected.id+" "+statusLabel(status));
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setConflict(true);
        setFormError("已有更新，当前填写已保留。请对照后决定是否重新编辑。");
        try{
          const latest=await getJson<{event:EventItem}>(session+"/events/"+selected.id);
          setRemote(latest.event);
        }catch{setRemote(null)}
      } else {
        setFormError(err instanceof Error ? err.message : "保存失败，请重试。");
      }
      return false;
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };
  const draftRef = useRef<(auto?:boolean)=>Promise<boolean>>(async()=>false);

  // 离开页面守卫
  useEffect(function guardReview() {
    if (!dirty) {
      if(saving){
        setGuard({message:"正在保存复核内容，建议等待保存完成再离开。"});
        return ()=>setGuard(null);
      }
      if(processing){
        setGuard({message:"离开后不再发送后续批次。已经发出的请求无法撤回。",onDiscard:()=>{}});
        return ()=>setGuard(null);
      }
      setGuard(null);
      return;
    }
    setGuard({
      message: timeDirty ? "本条起止时间尚未保存，离开将放弃时间调整。" : "当前复核修改尚未保存，离开将丢失修改。",
      saveLabel: timeDirty ? "保存时间并离开" : "存草稿并离开",
      onSave: async () => draftRef.current(),
      onDiscard: () => {
        resetTime();
        setActor(baseActor);
        setCodes([...baseCodes]);
        setDraftReason(baseReason);setNote(baseNote);setDescription(baseDescription);setErrorType(baseError);
        setFormError(null);
        setConflict(false);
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
  }, [dirty, timeDirty, baseKey, processing, saving]);

  const goRelative = (dir: 1 | -1) => {
    if (events.length === 0) return;
    const idx = events.findIndex((e) => e.id === selectedId);
    const nextIdx = (idx + dir + events.length) % events.length;
    selectEvent(events[nextIdx].id);
  };

  // 全局快捷键：J/K 切换事件，空格播放，左右键 ±1 秒
  useEffect(function reviewShortcuts() {
    const onKey = (e: KeyboardEvent) => {
      if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==="s"&&!e.altKey){
        e.preventDefault();
        if(dirty&&!excluding&&!pendingSwitch&&!addOpen&&!selection&&!document.querySelector(".modal-overlay"))void draftRef.current();
        return;
      }
      const t = e.target as HTMLElement | null;
      if (t) {
        const tag = t.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || t.getAttribute?.("role")==="combobox" || t.isContentEditable) return;
        const role = t.getAttribute("role");
        if (role === "menu" || role === "menuitem" || role === "menuitemcheckbox" || role === "option" || role === "slider" || role === "listbox") return;
      }
      if (document.querySelector(".modal-overlay")) return;
      if (excluding || pendingSwitch || addOpen || selection) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "j" || e.key === "J") {
        e.preventDefault();
        goRelative(1);
      } else if (e.key === "k" || e.key === "K") {
        e.preventDefault();
        goRelative(-1);
      } else if (e.key === " ") {
        if (t && (t.tagName === "BUTTON" || t.tagName === "A" || t.tagName === "SUMMARY")) return;
        e.preventDefault();
        togglePlay();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        seek(clampSeek(cursorMs - 1000));
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        seek(clampSeek(cursorMs + 1000));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [events, selectedId, dirty, cursorMs, excluding, pendingSwitch, addOpen, selection, clipStartMs, clipEndMs]);

  const idx = events.findIndex((e) => e.id === selectedId);
  const status = selected ? reviewStatus(selected) : "pending";
  const untimedOnly =
    !state.demo && !state.media && state.evidence.length > 0 && state.evidence.every((e) => !evidenceHasTime(e));

  const persistDraft=async(auto=false)=>{
    if(!selected||savingRef.current)return false;
    if(timeDirty)return auto ? false : changeEvent("resize");
    if(!formDirty)return true;
    if((auto && protectedDraft)||!confirmReplacement())return false;
    savingRef.current=true;setSaving(true);setAutoSaving(auto);setDraftError("");
    const form={actor,codes,note,description,draft_reason:draftReason,error_type:errorType,independent:hidden};
    try{
      const receipt=await putJsonRaw<Omit<NonNullable<EventItem["draft"]>,"form">>(session+"/events/"+selected.id+"/draft",
        {reviewer_id:state.reviewer_id,base_revision:selected.revision,expected_draft_version:draft?.draft_version||0,form});
      const saved={...receipt,form};
      ownDraft.current=saved;
      acceptDraft(state.id,state.reviewer_id,selected.id,saved);
      if(!auto)toast(reviewStatus(selected)==="pending"?"草稿已保存":"已保存修改草稿，原结论仍有效");
      return true;
    }catch(e){
      const detail=e instanceof Error?e.message:"写入失败";
      setDraftError(e instanceof ApiError && e.status===409
        ? "版本冲突，自动保存已暂停。请先复制当前填写，再刷新核对新版。"
        : "自动保存已暂停，请点“保存草稿”重试。"+detail);
      return false;
    }finally{savingRef.current=false;setSaving(false);setAutoSaving(false)}
  };
  draftRef.current=persistDraft;
  useEffect(function scheduleReviewDraft(){
    if(!formDirty||timeDirty||protectedDraft||state.demo||saving||excluding||pendingSwitch||addOpen||selection||conflict||draftError)return;
    const timer=window.setTimeout(()=>void draftRef.current(true),1000);
    return ()=>window.clearTimeout(timer);
  },[formDirty,timeDirty,protectedDraft,state.demo,saving,excluding,pendingSwitch,addOpen,selection,conflict,draftError,baseKey,
    actor,codes,note,description,draftReason,errorType]);
  const reopen=async()=>{
    if(!selected||saving||dirty)return;
    const reason=window.prompt("退回草稿后原结论保留在历史中，暂不计入统计。请填写原因");
    if(!reason?.trim())return;
    setSaving(true);
    try{
      applyState(await postJson("/api/review?session="+state.id,{id:selected.id,revision:selected.revision,
        actor,status:"pending",codes:[],description,note:reason,draft_version:draft?.draft_version||0}));
      toast("已退回草稿");
    }catch(e){setFormError(e instanceof Error?e.message:"退回失败")}
    finally{setSaving(false);cancelExclusion()}
  };
  const changeEvent=async(op:string)=>{
    if(!selected||formDirty||saving||savingRef.current)return false;
    if(op==="resize" ? !timeDirty||bounds[0]>=bounds[1] : timeDirty)return false;
    cancelExclusion();
    const parents=[selected];
    if(op==="merge"&&events[idx+1])parents.push(events[idx+1]);
    const drafted=parents.find(p=>p.draft);
    if(drafted){
      setFormError("记录 "+drafted.id+" 有草稿，请先核对并提交草稿再调整结构。");return false;
    }
    const point=Math.round(cursorMs);
    if(op==="split"&&!(selected.start<point&&point<selected.end)){
      setFormError("请先把播放光标移到事件内部的拆分位置。");return false;
    }
    const message=op==="recode"?"按当前编码表创建草稿":op==="undo"?"恢复原事件及原复核结论":op==="merge"?"与下一条合并":op==="split"?"在 "+fmtTime(point,true)+" 拆分":"调整为 "+fmtTime(bounds[0],true)+"–"+fmtTime(bounds[1],true);
    const reason=window.prompt(message+"。原记录将保留，新记录需重新复核。请填写修改原因。");
    if(!reason?.trim())return false;
    const child=(start_ms:number,end_ms:number)=>({start_ms,end_ms,evidence_ids:selected.refs,actor});
    savingRef.current=true;setSaving(true);
    try{
      const result=await postJsonRaw<{created:string[]}>(session+"/edits",{op,reason,book_version:state.active_book,
        parent_ids:parents.map(p=>p.id),revisions:Object.fromEntries(parents.map(p=>[p.id,p.revision])),
        draft_versions:Object.fromEntries(parents.map(p=>[p.id,p.draft?.draft_version||0])),
        children:op==="split"?[child(selected.start,point),child(point,selected.end)]:[child(...bounds)]});
      setScope("all");await refresh();setSelectedId(result.created[0]);toast("已更新事件结构");
      return true;
    }catch(e){setFormError(e instanceof Error?e.message :"操作失败");return false}
    finally{savingRef.current=false;setSaving(false)}
  };
  const handleCreated = (nextState: AppState, oldIds: Set<string>, switched:boolean) => {
    const next = nextState;
    selectRange(null);setReadingResult(false);
    setScope("all");
    applyState(next);
    const added = next.events.filter(e=>e.origin==="manual" && !oldIds.has(e.id));
    const created = next.created_event_id ? added.find(e=>e.id===next.created_event_id)
      : added.length===1 ? added[0] : undefined;
    if (created) {
      setSelectedId(created.id);
      writeLastEventId(next.reviewer_id?reviewKey(next):next.id, created.id);
      setActiveEvidenceId(null);
      if (!switched) seek(clampSeek(created.start));
      if (switched) {
        storePreference(storageKey,"all");
        navigate(analysisPath(next,"review",true,method)+"&event="+encodeURIComponent(created.id));
      }
      toast("已补录为草稿"+(switched?" · 已切换到整次录制":"")+(scope!=="all"?" · 已显示全部记录":""));
    } else toast("已补录，请在手工记录中核对新增项。");
    setAddOpen(false);
  };

  const pending = events.filter(e=>reviewStatus(e)==="pending");
  const remaining = inClip.filter(e=>reviewStatus(e)==="pending");
  const unedited = inClip.filter(untouched);

  const excluded = inClip.filter(e=>reviewStatus(e)==="excluded");
  const conflicts = inClip.filter(e=>e.evidence_conflict);
  const phaseIssues = inClip.filter(e=>e.phase_conflict);
  const totals=useMemo(()=>reviewTotals(inClip),[inClip]);
  const canSummarize=inClip.length>0 && !remaining.length && !totals.drafts && scope==="all";
  const showSummary=(summaryOpen || (canSummarize && !readingResult)) && !dirty && !selection;
  useEffect(()=>{
    if(video && !selection && !showSummary && compactEdit){
      const top=editor.current?.getBoundingClientRect().top;
      if(top!==undefined && (top<0 || top>window.innerHeight*0.5))
        editor.current?.scrollIntoView({block:"start"});
      return;
    }
    if(compactEdit && !showSummary && !selection && window.matchMedia?.("(max-width: 900px)").matches)
      editor.current?.scrollIntoView({block:"nearest"});
  },[selectedId,compactEdit,showSummary,selection]);
  const nextEnd=Math.min(clipEndMs+600000,Math.round(state.duration*1000));
  const canContinue=video && clipEndMs<nextEnd;
  const atEnd=clock>=Math.round(state.duration*1000);
  const fromPlayhead:[number,number]=atEnd ? [clipStartMs,clipEndMs] :
    [clock,Math.min(clock+600000,Math.round(state.duration*1000))];
  const back=video?reviewPoint(state,true):null;
  const needsNote = needsReason || needsAttribution;
  const guidance = !selected ? "" : selected.phase_conflict ? "阶段待核对，暂不能通过复核。"
    : selected.evidence_conflict ? "请先核对证据，这条记录暂不计入结果。"
     : status!=="pending" ? "重新提交需说明依据，另存草稿不会改变原结论。"
    : !refs.length ? "缺少关联证据，请先补充证据或选择不纳入。"
    : refs.every(r=>r.actor==="ai" || r.actor==="researcher") ? "仅有 AI 或研究者的证据。请核对证据、保留草稿或选择不纳入。"
    : overlaps.length && !distinct ? "请先核对重叠行为，再决定是否单独计入。"
    : actor!=="student" ? "请核对行为主体。仅学生行为可以确认入表。"
    : !codes.length ? "请至少选择一个编码。"
    : needsNote && !note.trim() ? "请在备注中说明判断依据。"
    : "通过复核后计入正式编码。";
  const exportRange=hasClip?"选段":state.duration?"整次":"全部材料";
  const filterName=scope==="sample"?"抽样":[source && sourceLabel(source),filter && statusLabel(filter as EventStatus)].filter(Boolean).join(" · ") || "筛选";
  const goExport=()=>navigate(analysisPath(state,"export",whole));
  const openRange=async(a:number,b:number,previous?:ReviewPoint)=>{
    if(switchingRange || saving || dirty || processing) return;
    pause();
    setSwitchingRange(true);
    try{
      const next=await postJson("/api/clip/range?session="+state.id,{start:a/1000,end:b/1000,range_only:true});
      const changedRange=a!==clipStartMs || b!==clipEndMs || whole;
      if(previous){
        leaving.current=true;
        savePoint(next,previous);
        storePreference(reviewKey(state)+":back",null);
      }else if(a<clipEndMs && changedRange && !back){
        savePoint(state,beforeSelection.current,true);
      }
      selectRange(null);setReadingResult(false);
      if(!previous){
        setScope("all");
        storePreference(storageKey,"all");
      }
      applyState(next);
      navigate(analysisPath(next,"review",previous?.whole??false,previous?.method??method),{force:true,replace:true});
    }catch(err){toast(err instanceof Error?err.message:"切换时段失败","err")}
    finally{setSwitchingRange(false)}
  };
  const openFull=()=>navigate(analysisPath(state,"review",true,method));
  const showAll=(target?:EventItem)=>{
    if(dirty||saving)return;
    setScope("all");setSummaryOpen(false);
    if(target){
      setCompactEdit(true);
      setReadingResult(true);
      setSelectedId(target.id);
      setActiveEvidenceId(null);
      pause();
      seek(clampSeek(target.start));
    }
  };
  const addLabel=untimedOnly || !state.duration ? "手工补录" : "新增行为";
  const add=()=>{pause();setEntry(null);setAddOpen(true)};
  const noMatches=!events.length && inClip.length>0;
  const empty=!inClip.length;
  const outsideSaved=whole && hasSavedSelection(state) && selected && !isUntimedEvent(selected) && reviewPosition(state,selected)!=="inside";

  const film=video && !selection;
  const mediaGroup=useRef<HTMLDivElement>(null);
  useLayoutEffect(()=>{
    const element=mediaGroup.current;
    if(!film || !element)return;
    // When extra tracks are open, allow the page to reveal the bottom controls before pinning.
    const size=()=>element.style.setProperty("--media-height",element.offsetHeight+"px");
    const resize=new ResizeObserver(size);
    resize.observe(element);
    size();
    return ()=>resize.disconnect();
  },[film]);
  const MediaGroup=film?"div":Fragment;
  const RecordsGroup=film?"section":Fragment;
  const inline=film && view!=="table" && !showSummary && idx>=0;
  const draftDescription=(e:EventItem)=>visibleDraft(e)?.form.description;
  const captionSource=(e:EventItem)=>{
    if(e.id===selectedId && description!==baseDescription)return "编辑中";
    if(draftDescription(e)!=null)return "已存草稿";
    return "";
  };
  const rowText=(e:EventItem)=>{
    if(e.id===selectedId && description!==baseDescription)return description.trim() || "未填写行为描述";
    const saved=draftDescription(e);
    if(saved!=null)return saved.trim() || "未填写行为描述";
    const masked=hidden && e.origin==="auto" && e.method!=="extract";
    return (!masked && (e.final_description || e.description)) || evidenceMap.get(e.refs[0])?.text ||
      (masked?"行为待核对":actorLabel(e.actor)+"行为");
  };
  const eventInfo=selected && <div className="rv-head">
                  {!inline && (!isModel || hidden) && <span className="muted-note">{originLabel(selected,hidden)}</span>}
                  {!inline && <span className="rv-event-id" title={"事件 "+selected.id}>{eventTime(selected)}</span>}
                  {state.media && !state.demo && !isUntimedEvent(selected) &&
                    <button className="btn btn-sm" disabled={!!mediaError}
                      onClick={()=>{
                        if (selected.point) { pause(); seek(selected.start); }
                        else playback.replay(selected.start,selected.end);
                      }}>
                      {selected.point?"定位画面":"回放本条"}
                    </button>}
                  {!inline && <span className={`badge badge-${selected.phase_conflict||selected.evidence_conflict?"amber":STATUS_TONE[selected.status]}`}>{reviewLabel(selected)}</span>}
                </div>;
  const evidencePanel=selected && !showSummary && <>
                {!hidden && (isModel || selected.method==="rule") && <div className="bench-suggestion">
                  <strong>{isModel?"AI 建议":"规则初筛"} · {actorLabel(selected.actor)} · {selected.codes.length?codeText(book,selected.codes):"未推荐编码"}</strong>
                  {selected.description && selected.description!==description && <p>{selected.description}</p>}
                  {selected.reason && <details><summary>判断依据</summary><p>{selected.reason}</p></details>}
                </div>}
                {refs[0]?.text && (!film || refs[0].text!==baseDescription) && <button type="button" className="review-excerpt" onClick={()=>selectEvidence(refs[0].id)}>
                  <strong>{evidenceKindLabel(refs[0])} · {evidenceHasTime(refs[0])?timeLabel(refs[0].t):"原文"}</strong>
                  <span>{refs[0].text || "回看本条画面"}</span>
                </button>}
                <details className="bench-evidence" key={selected.id} open={!refs.length}>
                  <summary>原始材料与编码依据（{refs.length}）</summary>
                  {book.filter(c=>codes.includes(c.id)||(!hidden&&selected.codes.includes(c.id))).map(c=><p className="rv-desc" key={c.id}><strong>{c.label}</strong>　{c.definition}</p>)}
                <div className="ev-list">
                  {refs.length === 0 ? (
                    <p className="muted-note">该事件没有关联证据，无法确认入表。</p>
                  ) : (
                    refs.map((ev) => {
                      const active = activeEvidenceId === ev.id;
                      return (
                        <button
                          key={ev.id}
                          type="button"
                          className={`ev-card${active ? " is-active" : ""}`}
                          onClick={() => selectEvidence(ev.id)}
                          aria-pressed={active}
                        >
                          <span className="ev-top">
                            <span className={`ev-time ${evidenceHasTime(ev) ? `ev-${ev.kind}` : "ev-notime"}`}>
                              {evidenceHasTime(ev) ? fmtTime(ev.t) : "无时间"}
                            </span>
                            <span className="ev-kind">
                              {evidenceKindLabel(ev)}
                              <span className="ev-actor"> · {evidenceActorLabel(ev.actor)}</span>
                              {ev.source ? <span className="ev-source"> · {ev.source}</span> : null}
                            </span>
                            <span className="ev-locate">
                              定位 <IconArrowUpRight size={13} />
                            </span>
                          </span>
                          <span className="ev-text">
                            {ev.text ? (active ? <mark>“{ev.text}”</mark> : `“${ev.text}”`) : "查看录屏"}
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>

                </details>
            </>;
  const draftControls=<>
                  <button className="btn btn-sm" title="保存草稿（⌘ / Ctrl + S）" disabled={!formDirty||timeDirty||saving||excluding} onClick={()=>void persistDraft()}>保存草稿</button>
                  {draftError?<small className="inline-error" role="alert">草稿保存失败 · {draftError}</small>
                    :<small role="status">{timeDirty?"时间未保存":autoSaving?"保存中…":dirty?"修改未保存":formDraft?"草稿已保存":""}</small>}
                </>;
  const addButton=!empty && <button className="btn btn-sm" disabled={dirty||saving} onClick={add}>
                <IconPlus size={15}/>{addLabel}
              </button>;
  const startLimit=Math.min(clipStartMs,selected?.start??clipStartMs);
  const endLimit=Math.max(clipEndMs,selected?.end??clipEndMs);
  const left=Math.max(startLimit,Math.min((selected?.start??0)-15000,bounds[0]));
  const right=Math.min(endLimit,Math.max((selected?.end??0)+15000,bounds[1]));
  const timeLocked=saving||formDirty||!!selected?.draft||excluding;
  const timeSliders=selected && !isUntimedEvent(selected)&&<section className="card x-panel">
              <div className="x-options"><strong>起止时间</strong><span>{fmtTime(bounds[0],true)} – {fmtTime(bounds[1],true)}</span>
                <button className="btn btn-sm" disabled={timeLocked||!timeDirty||bounds[0]>=bounds[1]}
                  onClick={()=>changeEvent("resize")}>保存时间</button>
                <button className="btn btn-sm" disabled={saving||!timeDirty} onClick={resetTime}>恢复原时间</button></div>
              {(film||timeLocked) && <p className="muted-note">{selected.draft||formDirty?"请先处理复核草稿，再调整时间。":excluding?"请先取消不纳入操作。": "拖动两端调整起止时间，拖动中间平移。选择“保存时间”后生效。"}</p>}
              {film && right>left && bounds[1]>bounds[0] &&
                <ClipRange offset={left} total={right-left} start={bounds[0]-left} end={bounds[1]-left}
                  disabled={timeLocked} cursor={cursorMs-left} onChange={(a,b,part)=>{
                    setBounds([a+left,b+left]);pause();seek(clampSeek((part==="end"?b:a)+left));
                  }}/>}
              {bounds.map((val,i)=><label key={i} className="x-slider">{i?"结束":"开始"}
                <input type="range" disabled={timeLocked} aria-label={i?"拖动结束":"拖动开始"} min={startLimit}
                  max={endLimit} step={1} value={val}
                  onChange={e=>{const v=+e.target.value;setBounds(i?[bounds[0],v]:[v,bounds[1]]);pause();seek(clampSeek(v))}}/>
              </label>)}
            </section>;
  const timeTools=selected && !showSummary && timeSliders &&
    <details key={selected.id} className="film-timing">
      <summary className="btn btn-sm">调整本条时间</summary>
      {timeSliders}
      {bounds[0]>=bounds[1] && <span className="inline-error">结束时间须晚于开始时间。</span>}
    </details>;
  const editTools=!selection && <div className="x-options bench-edit">
              {!film && addButton}
              {selected && !showSummary && <details className="edit-fold"><summary>{film?"拆分与合并":"调整时间或拆分合并"}</summary>
                <button className="btn btn-sm" disabled={timeDirty||saving||note.includes("跨段待续")} onClick={()=>{setNote(n=>n+" 跨段待续");focusNote()}}>标记跨段待续</button>
                <div className="x-options">
                <button className="btn btn-sm" disabled={dirty||saving||isUntimedEvent(selected)} onClick={()=>changeEvent("split")}>按播放位置拆分</button>
                <button className="btn btn-sm" disabled={dirty||saving||!events[idx+1]} onClick={()=>changeEvent("merge")}>与下一条合并</button>
                <button className="btn btn-sm" disabled={dirty||saving||!(Number(selected.generation)>1)} onClick={()=>changeEvent("undo")}>撤销结构调整</button>
                </div>
                {!film && timeSliders}
              </details>}
            </div>;
  const table= <div className="table-wrap x-scroll"><table className="table">
          <thead><tr><th>录制时间</th><th>来源</th><th>阶段</th><th>主体</th><th>证据</th><th>编码</th><th>状态</th></tr></thead>
          <tbody>{events.map(e=><tr className={selectedId===e.id?"x-picked":""} key={e.id} onClick={()=>{
            selectEvent(e.id);
            if(film && !dirty && !saving)editor.current?.scrollIntoView({block:"start"});
          }}>
            <td><button className="link-btn">{eventTime(e)}</button></td>
            <td>{originLabel(e,hidden)}</td><td>{e.phase==="interview"?"访谈":"任务"}</td><td>{actorLabel(e.final_actor||(hidden && e.origin==="auto" && e.method!=="extract"?"unknown":e.actor))}</td>
            <td>{evidenceMap.get(e.refs[0])?.text||"画面"}</td><td>{lacksSuggestion(e,hidden)?"未推荐编码":(e.status==="confirmed"?e.final_codes:hidden?[]:e.codes).join("、")}</td>
            <td>{reviewLabel(e)}</td></tr>)}</tbody></table></div>;
  const rows=(items:EventItem[])=>
            <div className="behavior-scroll">
              {items.map(e=>{
                const masked=hidden && e.origin==="auto" && e.method!=="extract";
                const text=rowText(e);
                return <button type="button" key={e.id} ref={selectedId===e.id?activeRow:null}
                  aria-current={!showSummary && selectedId===e.id?"true":undefined} disabled={saving} onClick={()=>selectEvent(e.id)}>
                  {film ? <>
                    <time>{eventTime(e)}</time>
                    <span className="film-caption" title={[text,originLabel(e,hidden),visibleDraft(e)?.form.draft_reason,(!masked && e.note)||""].filter(Boolean).join(" · ")}>{text}
                      {lacksSuggestion(e,hidden) && <small>未推荐编码</small>}
                    </span>
                    <small className={"badge badge-"+(e.evidence_conflict||e.phase_conflict?"amber":STATUS_TONE[e.status])}>{reviewLabel(e)}</small>
                  </> : <><span><time>{eventTime(e)}</time>
                    <small>{originLabel(e,hidden)}{lacksSuggestion(e,hidden) && " · 未推荐编码"}</small>
                    <small className={"badge badge-"+(e.evidence_conflict||e.phase_conflict?"amber":STATUS_TONE[e.status])}>{reviewLabel(e)}</small></span>
                  <span className="behavior-text">{text}</span>
                  <small>{[e.status==="confirmed"?e.final_codes.join("、"):masked?"":e.codes.join("、"),
                    visibleDraft(e)?.form.draft_reason||((e.status==="deferred"||e.status==="excluded"||e.status==="pending")&&e.note)].filter(Boolean).join(" · ")}</small></>}
                </button>;
              })}
            </div>;

  const records=view==="table"?table:!inline && rows(events);
  return (
    <div className={"page review-page"+(film?" video-review":"")}>
      <header className="page-head review-head">
        <div>
          <h1 className="page-title">编码工作台 · {studentLabel}{state.take_no?" · 第 "+state.take_no+" 次录制":""}</h1>
          <div className="bench-counts">
            {!film && <strong>{rangeName}</strong>}
            {state.end>state.start && (hasClip || hasSavedSelection(state)) &&
              <button className="btn btn-sm" disabled={saving||!!selection||switchingRange} onClick={()=>navigate(analysisPath(state,"review",!whole,method))}>
                {whole?"回到选段":"查看整次录制"}
              </button>}
            <span>{manual?"完全人工":hidden?"独立判断":"对照复核"}</span>
          </div>
        </div>
        <div className="review-progress" aria-live="polite">
          <div className="bench-meter">
            <span>{totals.confirmed+totals.excluded} / {inClip.length} 条已定稿</span>
            <progress aria-label="通过复核或不纳入的行为" max={inClip.length||1} value={totals.confirmed+totals.excluded}/>
          </div>
          {!film && <><strong>草稿 {remaining.length}</strong><span>不纳入 {totals.excluded}</span><span>通过复核 {totals.confirmed}</span></>}
          {!selection && inClip.length>0 && <button className="btn btn-sm" disabled={dirty||saving}
            onClick={()=>{setReadingResult(showSummary);setSummaryOpen(!showSummary);setCompactEdit(true)}}>
            {showSummary?"返回编辑":"查看小结"}</button>}
          {scope!=="all" && <span>{filterName} {events.length} / {inClip.length} 条</span>}
          {(scope!=="all" || manual) && <span>导出不受当前列表限制</span>}
        </div>
      </header>
      <section className="bench-toolbar" aria-label="复核视图与工具">
        {!video && <div className="xj-switch" role="group" aria-label="工作台视图">
          {(["single","table","timeline"] as const).map((id,i)=><button key={id} type="button"
            aria-pressed={view===id} onClick={()=>setView(id)}>{["逐条","表格","时间轴"][i]}</button>)}
        </div>}
        {!selection && video && <>
          {back && <button className="btn btn-sm" disabled={dirty||saving||switchingRange}
            onClick={()=>void openRange(back.start,back.end,back)}>回到 {timeLabel(back.cursor)}</button>}
          <button className="btn btn-sm" disabled={dirty||saving||switchingRange}
            onClick={()=>pickRange(...fromPlayhead)}
            title={atEnd?"核对当前时段":"以播放位置为起点，调整范围后再确认"}>
            <IconClip size={15}/>{atEnd?"选择时段":manual?"选择复核范围":"从播放位置选段"}
          </button>
        </>}
        {!selection && <details className="bench-options"><summary>编码检查工具</summary>
          <div className="x-options">
          <label>复核范围 <Choice className="input" disabled={dirty||saving} value={scope} onChange={nextValue=>setScope(nextValue)}>
            <option value="all">全部</option><option value="sample">抽样</option><option value="custom">自定义</option>
          </Choice></label>
          {scope==="sample"&&<>
            <label>抽取 <input type="number" className="input" min="1" max={inClip.length||1} value={sample}
              disabled={dirty||saving} onChange={e=>setSample(Math.max(1,Math.trunc(+e.target.value)))}/> 条</label>
            <button className="btn" disabled={dirty||saving} onClick={()=>reshuffle(x=>x+1)}>重新抽取</button></>}
          {scope==="custom"&&<>
            <Choice className="input" aria-label="证据来源" disabled={dirty||saving} value={source} onChange={nextValue=>setSource(nextValue)}>
              <option value="">全部来源</option>{Array.from(new Set(state.evidence.map(e=>e.origin))).map(k=>
                <option key={k} value={k}>{sourceLabel(k)}</option>)}
            </Choice>
            <Choice className="input" aria-label="复核状态" disabled={dirty||saving} value={filter} onChange={nextValue=>setFilter(nextValue)}>
              <option value="">全部状态</option>{["pending","excluded","confirmed"].map(k=><option key={k} value={k}>{statusLabel(k as EventStatus)}</option>)}
            </Choice></>}
          <span className="muted-note">当前范围 {events.length} / {inClip.length} 条</span>
          </div>
          <div className="x-options">
          {manual ? <button className="link-btn" onClick={()=>navigate(analysisPath(state,"review",whole,"assist"))}>查看全部来源</button> :
            <label><input type="checkbox" checked={hidden} disabled={dirty||saving} onChange={e=>{
              setHidden(e.target.checked);
              storePreference(storageKey+":hidden",e.target.checked?"1":"0");
            }}/>隐藏 AI 建议</label>}
          {!state.active_book&&<button className="link-btn" onClick={()=>navigate("codebook")}>选择编码表</button>}
          <BatchAction key={state.id} title="批量标记草稿原因" disabled={saving || dirty} reason
            hint="仅标记尚未编辑的候选，保留建议，不提交复核结论。"
            items={events.filter(untouched).map(e=>({
              id:e.id,label:(isUntimedEvent(e)?"未标注时间":fmtTime(e.start,true)+" – "+fmtTime(e.end,true))+" · "+e.id,
              detail:e.refs.map(ref=>evidenceMap.get(ref)?.text).filter(Boolean).join(" ").slice(0,110),event:e
            }))}
            run={({event:e},note)=>putJsonRaw(session+"/events/"+e.id+"/draft",{
              base_revision:e.revision,expected_draft_version:0,form:{draft_reason:note}
            })} refresh={refresh}/>
          <BatchAction key={"draft-"+state.id} title="删除复核草稿" disabled={saving || dirty}
            hint="可选一条或多条。只删除当前范围中勾选的个人草稿，无法撤销。保留行为、正式编码和复核历史。"
            items={events.flatMap(e=>e.draft ? [{
              id:e.id,label:(isUntimedEvent(e)?"未标注时间":fmtTime(e.start,true)+" – "+fmtTime(e.end,true))+" · "+e.id,
              detail:e.refs.map(ref=>evidenceMap.get(ref)?.text).filter(Boolean).join(" ").slice(0,110),draft:e.draft
            }] : [])}
            run={({id,draft})=>postJsonRaw(session+"/events/"+id+"/draft/delete",{
              expected_draft_version:draft.draft_version,updated_at:draft.updated_at
            })} refresh={refresh}/>
          </div>
          <div className="workflow-links">
            <button className="btn btn-sm" onClick={goExport}>导出{exportRange}结果</button>
            {state.evidence.length>0 && <button className="link-btn" onClick={()=>navigate(whole?"transcript?all=1":"transcript")}>文字校对</button>}
            <span className="muted-note">J / K 换条 · 空格播放或暂停 · 方向键移动 1 秒{video?" · 播放器内 I / O 标记起止":""}</span>
          </div>
          <div className="bench-counts" aria-label="整个复核时段">
            <strong>{manual?"时段内人工记录":"整个时段"}</strong>
            {film && <><span>草稿 {remaining.length}</span><span>不纳入 {totals.excluded}</span><span>通过复核 {totals.confirmed}</span></>}
            {!film && (["pending","excluded","confirmed"] as const).map(key=>
              <span key={key}>{statusLabel(key)} {inClip.filter(e=>reviewStatus(e)===key).length}</span>)}
            {phaseIssues.length>0 && <span>其中阶段待核对 {phaseIssues.length}</span>}
            {conflicts.length>0 && <span>其中证据待核对 {conflicts.length}</span>}
          </div>
          {!hidden && <ReviewStats events={events} demo={state.demo}/>}
        </details>}
      </section>
      {!selection && (other.crossing>0 || other.untimed>0) && <div className="review-notice">
        <span>选段外另有{other.crossing>0?" "+other.crossing+" 条跨界":""}{other.untimed>0?" "+other.untimed+" 条未标注时间":""}，不计入本选段。</span>
        <button className="btn btn-sm" disabled={saving} onClick={openFull}>到整次录制核对</button>
      </div>}
      {!selection && phaseIssues.length>0 && <div className="review-notice" role="status">
        <span>阶段待核对 {phaseIssues.length} 条，暂不计入统计。请核对选段中的阶段标记。</span>
        <button className="btn btn-sm" disabled={dirty||saving} onClick={()=>showAll(phaseIssues[0])}>查看记录</button>
        <button className="btn btn-sm" disabled={dirty||saving} onClick={()=>navigate("clips")}>核对阶段</button>
      </div>}
      {!selection && !empty && scope!=="all" && !pending.length && !phaseIssues.length && <div className="review-notice" role="status">
        <span>{noMatches?"没有符合筛选条件的记录。":"本次列表已处理。"}
          {remaining.length>0?" 时段内还有 "+remaining.length+" 条草稿。":""}
          {conflicts.length>0?" 证据待核对 "+conflicts.length+" 条。":""}</span>
        {noMatches ? <button className="btn btn-sm" disabled={dirty||saving} onClick={()=>showAll(remaining[0])}>清除筛选</button>
          : remaining.length>0 ? <button className="btn btn-sm" disabled={dirty||saving} onClick={()=>showAll(remaining[0])}>查看剩余草稿</button>
          : <button className="btn btn-sm" onClick={()=>showAll()}>返回全部记录</button>}
      </div>}
      {!selection && !remaining.length && !!totals.drafts && <div className="review-notice" role="status">
        <span>本段还有 {totals.drafts} 条修改草稿，原结论仍有效。</span>
        <button className="btn btn-sm" disabled={dirty||saving} onClick={()=>showAll(inClip.find(e=>e.draft))}>查看草稿</button>
      </div>}
      <div className={"review-grid"+(compactEdit?" is-editing":"")+(selection?" choosing":"")}>
          <MediaGroup {...(film?{className:"film-media",ref:mediaGroup}:{})}>
          {(!selection||!inspecting)&&<div className="review-left" onKeyDown={markKey}>
            {film && <div className="film-heading"><h2 className="card-title">实验录屏</h2>
              <span>{rangeName}</span>
            </div>}
            <PlayerCard
              state={state}
              cursorMs={cursorMs}
              clipStartMs={clipStartMs}
              clipEndMs={clipEndMs}
              playing={playing}
              speed={speed}
              onTogglePlay={togglePlay}
              onSeek={ms=>{pause();seek(ms)}}
              onCycleSpeed={cycleSpeed}
              activeEvidence={activeEvidenceId ? evidenceMap.get(activeEvidenceId) || null : null}
              onSelectEvidence={selectEvidence}
              mediaRef={mediaRef}
              onMediaReady={handleMediaReady}
              mediaError={mediaError}
              onMediaError={(msg) => {
                setMediaError(msg);
                pause();
              }}
            />
          </div>}
          {!selection && <div key={film?"video":view} className="review-context card">
            {!film && (view!=="timeline"||untimedOnly) && evidencePanel}
            {untimedOnly ? (
              <section className="card text-order-card" aria-label="原始文字记录">
                <div className="text-order-head">
                  <h2 className="card-title">原始文字记录</h2>
                  <span className="badge badge-gray">未标注时间</span>
                </div>
                <p className="muted-note">
                  点击证据可定位原文。
                </p>
                <div className="text-order-list">
                  {state.evidence.map((ev, i) => (
                    <button
                      key={ev.id}
                      type="button"
                      className={`text-order-item${activeEvidenceId === ev.id ? " is-active" : ""}`}
                      onClick={() => selectEvidence(ev.id)}
                    >
                      <span className="text-order-idx">#{i + 1}</span>
                      <span className={`role-chip role-${ev.actor}`}>{evidenceActorLabel(ev.actor)}</span>
                      <span className="text-order-text">{ev.text}</span>
                      <span className="text-order-id">{ev.id}</span>
                    </button>
                  ))}
                </div>
              </section>
            ) : film||view==="timeline" ? (
              <Timeline key={[state.id,clipStartMs,clipEndMs].join(":")}
                events={hidden?events.map(e=>e.origin==="auto" && e.method!=="extract"
                  ? {...e,draft:visibleDraft(e)??undefined,codes:[],description:"",final_description:"",reason:"",actor:e.final_actor?normFinalActor(e):"unknown" as Actor} : e):events}
                evidence={state.evidence}
                fallbackLabel={film?rowText:undefined}
                captionSource={film?captionSource:undefined}
                timeTools={film && timeTools}
                book={book}
                clipStartMs={Math.round(clipStartMs)}
                clipEndMs={Math.round(clipEndMs)}
                cursorMs={cursorMs}
                spanSec={spanSec}
                selectedEventId={selectedId}
                activeEvidenceId={activeEvidenceId}
                onSeek={ms=>{pause();seek(ms)}}
                onSelectEvent={selectEvent}
                onSelectEvidence={selectEvidence}
                onSpanChange={setSpanSec}
                onChooseRange={!processing && state.media && state.duration>0 ? (start,end)=>{
                  pause();
                  if(video){pickRange(start,end);return}
                  const range = new URLSearchParams({rangeSession:state.id,fromMs:String(start),toMs:String(end)});
                  navigate(analysisPath(state,"choose",false)+"&"+range);
                } : undefined}
              />
            ) : null}
            {!film && editTools}
          </div>}
          </MediaGroup>
          {film && <VideoDivider/>}
          <RecordsGroup {...(film?{className:"card behavior-list film-records","aria-label":"行为记录"}:{})}>
          {film && !!events.length && <>
            <div className="film-records-head">
              <h2 className="card-title">行为记录 <small>{events.length} 条</small></h2>
              <div className="xj-switch" role="group" aria-label="工作台视图">
                <button type="button" aria-pressed={view!=="table"} onClick={()=>setView("single")}>逐条</button>
                <button type="button" aria-pressed={view==="table"} onClick={()=>setView("table")}>表格</button>
              </div>
              {addButton}
            </div>
            {inline ? <>
              {idx>1 && <details className="film-previous" key={selectedId}>
                <summary>查看前 {idx-1} 条记录</summary>{rows(events.slice(0,idx-1))}
              </details>}
              {rows(events.slice(Math.max(0,idx-1),idx+1))}
            </> : records}
          </>}
          {!selection && !film && !!events.length && <details className="card behavior-list" open>
            <summary>行为记录 <span>{events.length} 条</span></summary>
            {records}
          </details>}
          <aside ref={editor} className="card review-panel" aria-label={selection?"选择分析范围":showSummary?"本段小结":"人工定稿面板"}>
            {selection && video ? <RangeDesk inspecting={setInspecting} state={state} point={point} selection={selection} pick={pickRange}
              onClose={cancelRange} locked={dirty||saving||switchingRange} processing={processing} busy={setProcessing}
              onAdd={(a,b)=>{pause();setEntry([a,b]);setAddOpen(true)}} onOpen={openRange}/>
            : showSummary ? <section className="segment-summary">
              <h2 className="card-title">{hasClip?"本段":"当前范围"}小结</h2>
              <p role="status">已定稿 {totals.confirmed+totals.excluded} 条，正式编码 {totals.confirmed} 条，仍需处理 {remaining.length} 条。</p>
              <dl>
                <div><dt>通过复核</dt><dd>{totals.confirmed}</dd></div>
                {!hidden && !!totals.accepted && <div className="breakdown"><dt>采纳 AI 建议</dt><dd>{totals.accepted}</dd></div>}
                {!hidden && !!totals.modified && <div className="breakdown"><dt>人工改判</dt><dd>{totals.modified}</dd></div>}
                {!!totals.manual && <div className="breakdown"><dt>人工补录通过复核</dt><dd>{totals.manual}</dd></div>}
                {!hidden && !!totals.other && <div className="breakdown"><dt>其他确认</dt><dd>{totals.other}</dd></div>}
                <div><dt>不纳入</dt><dd>{totals.excluded}</dd></div>
                <div><dt>草稿</dt><dd>{remaining.length}</dd></div>
                <div className="breakdown"><dt>其中未编辑</dt><dd>{unedited.length}</dd></div>
                <div className="breakdown"><dt>其中已保存</dt><dd>{remaining.filter(e=>e.draft).length}</dd></div>
              </dl>
              {remaining.length>0 && <button className="btn btn-primary" onClick={()=>showAll(remaining[0])}>继续处理草稿</button>}
              {unedited.length>0&&<button className="btn" onClick={()=>showAll(unedited[0])}>查看未编辑</button>}
              {inClip.some(e=>e.draft)&&<button className="btn" onClick={()=>showAll(inClip.find(e=>e.draft))}>查看已存修改</button>}
              {remaining.map(e=>{const reason=visibleDraft(e)?.form.draft_reason||(e.status==="deferred"?e.note||"稍后再看":"");
                return reason&&<p key={e.id}><button className="btn btn-sm" onClick={()=>showAll(e)}>{eventTime(e)} · {reason}</button></p>})}
              {excluded.length>0&&<button className="btn" onClick={()=>showAll(excluded[0])}>查看不纳入记录</button>}
              {!film && !!state.duration && <button className="btn" onClick={()=>setView("timeline")}>回看时间轴，检查遗漏</button>}
              {canContinue && <button className={remaining.length?"btn":"btn btn-primary"}
                disabled={saving||switchingRange} onClick={()=>pickRange(clipEndMs,nextEnd)}>
                继续下一段 · {timeLabel(clipEndMs)} 起<IconArrowRight size={16}/></button>}
              <button className={canContinue||remaining.length?"btn":"btn btn-primary"} onClick={goExport}>导出{exportRange}结果</button>
            </section> : selected ? (

              <>
                <div className="decision-header">
                  <button className="btn btn-sm compact-back" onClick={()=>setCompactEdit(false)}>返回列表</button>
                  <h2 className="card-title">人工复核</h2>
                  {film && eventInfo}
                  {film && view==="table" && <button className="btn btn-sm" onClick={()=>editor.current?.parentElement?.scrollIntoView({block:"start"})}>返回表格</button>}
                  {!film && draftControls}
                  {canSummarize && <button className="btn btn-sm" disabled={dirty||saving} onClick={()=>setReadingResult(false)}>返回小结</button>}
        {events.length>0 && <div className="review-nav">
          <button type="button" className="btn btn-sm" disabled={events.length<2 || saving} onClick={()=>goRelative(-1)}>‹ 上一条</button>
          <span className="review-count" aria-live="polite">{idx+1} / {events.length}</span>
          <button type="button" className="btn btn-sm" disabled={events.length<2 || saving} onClick={()=>goRelative(1)}>下一条 ›</button>
        </div>}
        {selected && status!=="pending" && pending.length>0 &&
          <button className="btn btn-sm" disabled={saving} onClick={()=>selectEvent(pending[0].id)}>继续处理草稿</button>}
                </div>
                <div className="decision-body" ref={scroller}>
                {!film && eventInfo}
                {outsideSaved && <p className="hint-info">此条不在已选的 {timeLabel(Math.round(state.start*1000))}–{timeLabel(Math.round(state.end*1000))} 内。</p>}
                {selected.method==="extract" && <p className="rv-desc">本条仅含行为证据，请独立定码。</p>}
                {selected.point&&<p className="rv-desc">单帧只标记观察时刻，持续时间未知。请核对录屏并调整起止时间。</p>}

                {!!overlaps.length && <div className="bench-overlap">
                  <strong>与已有记录时间重叠，请核对</strong>
                  {overlaps.map(e=><button key={e.id} className="link-btn" onClick={()=>{pause();seek(clampSeek(e.start))}}>
                    {fmtTime(e.start,true)} – {fmtTime(e.end,true)} · {statusLabel(e.status)}{e.draft?" · 有草稿":""} · {e.id}
                  </button>)}
                  <p>若为同一次行为，请将重复项标为不纳入。</p>
                  <label><input id="review-distinct" type="checkbox" disabled={timeDirty||saving} checked={distinct} onChange={e=>{setDistinct(e.target.checked);if(e.target.checked) clearFieldError("distinct")}}/> 已回看，确认是同时发生的不同事件</label>
                </div>}
                {selected.phase_conflict && <p className="bench-overlap" role="status">
                  原记录属于{selected.phase==="interview"?"访谈":"正式任务"}，与当前阶段不符。原判断已保留，恢复匹配的阶段后重新计入。无关行为可选不纳入。
                </p>}
                {selected.evidence_conflict&&<p className="bench-overlap" role="status">
                  证据待核对 · 全部有效支持证据已标为无关。原确认已保留，暂不计入统计。请到文字校对核对证据或退回重审。
                </p>}
                {formDraft&&!film&&<span className="badge badge-amber">已载入草稿 · 尚未提交</span>}
                {bookMessage&&<div role="status" className="hint-info">{bookMessage}
                  {historical && bookFailure && <button className="btn btn-sm" onClick={()=>retryBook(n=>n+1)}>重试</button>}
                  {!historical&&<button className="btn btn-sm" onClick={()=>navigate("codebook")}>查看编码表</button>}
                </div>}
                {selected.status==="pending"&&selected.note&&<p className="rv-desc">退回原因 · {selected.note}</p>}
                {selected.status === "confirmed" || selected.status === "excluded" ? (
                  <div className="rv-final">
                    {statusLabel(selected.status)} · {actorLabel(normFinalActor(selected))} ·{" "}
                    {selected.final_codes.length ? codeText(book, selected.final_codes) : "无最终码"}
                    {selected.note ? ` · 备注：${selected.note}` : ""}
                    <span className="rv-rev">修订 {selected.revision}</span>
                  </div>
                ) : null}

                {protectedDraft && <p className="hint-info" role="status">
                  原辅助草稿已保留，取消隐藏可查看。请重新判断，手动保存或提交时确认替换。
                </p>}
                {assisted && draft?.form.independent && <p className="hint-info" role="status">
                  已显示建议，本次提交将按辅助复核记录。
                </p>}
                {timeDirty && <div className="hint-info" role="status">
                  时间未保存。请先保存时间或恢复原时间，再编辑和复核。
                  <div className="row-actions">
                    <button className="btn btn-sm" disabled={saving||bounds[0]>=bounds[1]} onClick={()=>void changeEvent("resize")}>保存时间调整</button>
                    <button className="btn btn-sm" disabled={saving} onClick={resetTime}>放弃时间调整</button>
                  </div>
                </div>}
                <label className="field description-field">
                  <span className="field-label">行为描述{inline && <small aria-hidden="true" className="film-source">{originLabel(selected,hidden)}</small>}</span>
                  <textarea className="input rv-note" rows={film?3:2} aria-label="行为描述" value={description} disabled={timeDirty||(saving&&!autoSaving)} maxLength={3000}
                    placeholder="记录观察到的操作或对话" onChange={e=>setDescription(e.target.value)}/>
                </label>
                <div className="rv-form-row">
                  <label className="field">
                    <span className="field-label">行为主体</span>
                    <Choice
                      className="input"
                      value={actor}
                      disabled={timeDirty||saving}
                      onChange={nextValue=>{setActor(nextValue as Actor);if(nextValue==="student") clearFieldError("actor")}}
                      id="review-actor" aria-label="行为主体"
                    >
                      <option value="student">学生</option>
                      <option value="ai">AI</option><option value="researcher">研究者</option>
                      <option value="unknown">未确认身份</option>
                    </Choice>
                  </label>
                  <div className="field">
                    <span className="field-label">人工定码{changed && assisted && <small className="changed-code">已修改</small>}</span>
                    <CodeSelect
                      options={book}
                      multiple={state.policy?.label_mode!=="single"}
                      value={codes}
                      onChange={next=>{
                        setCodes(next);
                        if(next.length && next.every(code=>bookIds.has(code))) clearFieldError("codes");
                      }}
                      disabled={timeDirty||saving||!!bookMessage}
                      id="review-code" ariaLabel="人工定码"
                    />
                  </div>
                </div>

                {film && <div className="film-evidence">
                  {evidencePanel}
                  {editTools}
                </div>}
                {guidance && <p className="review-guide" role="status">{guidance}</p>}
                {assisted && <details className="bench-errors"><summary>错误分类{errorType?" · "+errorType:"（可选）"}</summary><label className="field">
                  <span className="field-label">主要错误类型（修改或选择不纳入时记录）</span>
                  <Choice className="input" value={errorType} disabled={timeDirty||saving} onChange={nextValue=>setErrorType(nextValue)}>
                    <option value="">按修改内容归类，不纳入默认归为其他</option>
                    {["编码指标","行为主体","时间边界","行为描述","无实际行为","重复识别","其他"].map(t=><option key={t}>{t}</option>)}
                  </Choice>
                </label></details>}
                <details className="bench-notes" key={"note-"+selected.id} open={needsNote||!!baseNote}>
                  <summary>复核备注{needsNote?"（确认时必填）":note?"（已填写）":"（可选）"}</summary>
                  <label className="field rv-note-field">
                  <textarea
                    aria-label="复核备注" ref={noteRef}
                    className="input rv-note"
                    rows={2}
                    placeholder="填写复核依据或修改原因"
                    value={note}
                    disabled={timeDirty||(saving&&!autoSaving)}
                    onChange={e=>{setNote(e.target.value);if(e.target.value.trim()) clearFieldError("note")}}
                  />
                </label>

                </details>
                <div className="row-actions decision-history">
                  {film && draftControls}
                  <button className="btn btn-sm" disabled={saving} onClick={async()=>{
                          cancelExclusion();
                          const request=++historyRequest.current;
                          try{const data=await getJson<{history:{revision:number;status:EventStatus;codes:string[];description?:string;note:string}[]}>(session+"/events/"+selected.id);
                            if(request!==historyRequest.current)return;
                            setHistory(data.history.length?data.history.map(h=>"修订 "+h.revision+" · "+[statusLabel(h.status),h.codes?.join("、"),h.description,h.note].filter(Boolean).join(" · ")):["尚无复核历史"]);
                          }catch{toast("无法读取历史","err")}
                        }}>复核历史</button>
                  {(selected.status==="confirmed"||selected.status==="excluded")&&<button className="btn btn-sm" disabled={dirty||saving||!!draft} onClick={reopen}>退回草稿</button>}
                  {historical&&state.active_book&&<button className="btn btn-sm" disabled={dirty||saving||!!draft} onClick={()=>changeEvent("recode")}>按当前指标版重编</button>}
                </div>
                {history.map(line=><p key={line} className="rv-desc">{line}</p>)}
                {formDirty && !formError ? (
                  <p className="hint-info">
                    {needsReason ? "提交时需在备注中填写调整依据。" : "修改尚未保存。"}
                  </p>
                ) : null}
                </div>
                {formError ? (
                  <div className="inline-error" role="alert">
                    <IconAlert size={16} />
                    <span>{formError}</span>
                    {conflict&&remote&&<div>
                      <p>当前填写　{actorLabel(actor)} · {codes.join("、")||"空码"} · {description} · {note}</p>
                      <p>已保存 v{remote.revision}　{actorLabel(remote.final_actor||remote.actor)} · {remote.final_codes.join("、")||"空码"} · {remote.final_description} · {remote.note}</p>
                    </div>}
                    {conflict ? (
                      <button type="button" className="btn btn-sm" onClick={() => void refresh()}>
                        放弃当前填写并载入新版
                      </button>
                    ) : null}
                  </div>
                ) : null}

                <footer className="review-decisions">
                  {excluding ? <div className="exclude-form" onKeyDown={e=>{if(e.key==="Escape"&&!saving)cancelExclusion()}}>
                    <strong>不纳入正式编码</strong>
                    <Choice className="input" aria-label="不纳入原因" value={exclusion} disabled={saving} onChange={setExclusion}>
                      <option value="">请选择原因</option>
                      {exclusionReasons.map(t=><option key={t}>{t}</option>)}
                    </Choice>
                    <input className="input" aria-label="不纳入说明" placeholder={exclusion==="其他"?"请填写原因":"补充说明（可选）"}
                      disabled={saving} maxLength={1900} value={explanation} onChange={e=>setExplanation(e.target.value)}/>
                    {(dirty||draft)&&<small>确认后将清除本条草稿及未提交的编辑，保留原始证据和复核历史。</small>}
                    <div className="row-actions">
                      <button className="btn btn-sm" disabled={saving} onClick={cancelExclusion}>取消</button>
                      <button className="btn btn-sm btn-primary" disabled={saving||!exclusion||(exclusion==="其他"&&!explanation.trim())} onClick={()=>void save("excluded")}>确认不纳入</button>
                    </div>
                  </div> : <>
                    <div className="decision-tools">
                      <Choice className="input" aria-label="草稿原因" value={draftReason} disabled={timeDirty||saving} onChange={setDraftReason}>
                        <option value="">草稿原因（可选）</option>
                        {[...new Set([...draftReasons,...(baseReason?[baseReason]:[])])].map(t=><option key={t}>{t}</option>)}
                      </Choice>

                    </div>
                    <div className="decision-tools">
                      <button className="btn" disabled={timeDirty||saving} onClick={()=>setExcluding(true)}>不纳入</button>
                      <button className="btn btn-primary rv-confirm" disabled={timeDirty||saving||!!bookMessage||!!selected.phase_conflict||!!selected.evidence_conflict}
                        onClick={()=>void save("confirmed")}>{saving?"正在保存…":"通过复核"}</button>
                    </div>
                  </>}
                </footer>
              </>
            ) : noMatches ? <p className="muted-note">清除筛选后可查看当前时段的 {inClip.length} 条行为。</p> : (
              <div className="review-start">
                <h3>当前范围没有可复核的行为</h3>
                <p>{manual?"核对材料后添加行为。":"分析当前选段，或手动添加行为。"}</p>
                {video && !manual && !selection && <button className="btn btn-primary" disabled={processing} onClick={()=>pickRange(clipStartMs,clipEndMs)}>分析本段</button>}
                {!video && !manual && <button className="btn btn-primary" onClick={()=>navigate(analysisPath(state,"runs",whole,method))}>视频分析</button>}
                <button className={manual?"btn btn-primary":"btn"} onClick={add}>{addLabel}</button>
              </div>
            )}
          </aside>
          {inline && idx+1<events.length && rows(events.slice(idx+1))}
          </RecordsGroup>
        </div>

      {pendingSwitch ? (
        <Modal
          title="切换事件？"
          onClose={() => {
            if (switchSaving) return;
            setPendingSwitch(null);
          }}
          busy={switchSaving}
          width={460}
          footer={
            <div className="modal-actions">
              <button type="button" className="btn" disabled={switchSaving} onClick={() => setPendingSwitch(null)}>
                留在当前事件
              </button>
              <div className="modal-actions-right">
                <button
                  type="button"
                  className="btn btn-danger-ghost"
                  disabled={switchSaving}
                  onClick={() => {
                    const target = pendingSwitch;
                    setPendingSwitch(null);
                    doSelectEvent(target);
                  }}
                >
                  放弃并切换
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={switchSaving||(timeDirty&&bounds[0]>=bounds[1])}
                  onClick={() => {
                    const target = pendingSwitch;
                    if (!target) return;
                    setSwitchSaving(true);
                    void draftRef.current().then((ok) => {
                      setSwitchSaving(false);
                      if (ok) {
                        setPendingSwitch(null);
                        doSelectEvent(target);
                      } else {
                        setPendingSwitch(null);
                      }
                    });
                  }}
                >
                  {switchSaving ? "正在保存…" : timeDirty ? "保存时间并切换" : "存草稿并切换"}
                </button>
              </div>
            </div>
          }
        >
          <p className="leave-text">{timeDirty?"本条起止时间尚未保存。保存后将生成新记录，需重新复核。":"当前复核修改尚未保存，切换事件将丢失这些修改。上一条 / 下一条不会隐式保存。"}</p>
        </Modal>
      ) : null}

      {addOpen ? (
        <AddEventModal
          entry={entry} state={state}
          cursorMs={cursorMs}
          clipStartMs={clipStartMs}
          clipEndMs={clipEndMs}
          onClose={() => setAddOpen(false)}
          hasClip={hasClip}
          onCreated={handleCreated}
        />
      ) : null}
    </div>
  );
}

interface AddEventModalProps {
  entry?:[number,number]|null;
  state: AppState;
  cursorMs: number;
  clipStartMs: number;
  clipEndMs: number;
  onClose: () => void;
  hasClip: boolean;
  onCreated: (nextState: AppState, oldIds: Set<string>, switched:boolean) => void;
}

function AddEventModal({ state, entry, cursorMs, clipStartMs, clipEndMs, hasClip, onClose, onCreated }: AddEventModalProps) {
  // Keep the original bounds with the draft. A later range change must fail validation on save.
  const [range] = useState(() => {
    const start = Math.max(clipStartMs, Math.min(cursorMs, clipEndMs - 1000));
    return {
      clip: hasClip, from: clipStartMs, to: clipEndMs,
      timed: hasClip || !!state.duration || state.demo || state.evidence.some(e=>evidenceHasTime(e)),
      defaultStart: timeLabel(entry?.[0]??start), defaultEnd: timeLabel(entry?.[1]??Math.min(start + 5000, clipEndMs)),
    };
  });
  const {defaultStart, defaultEnd, timed} = range;
  const [switched, setSwitched] = useState(false);
  const limited = range.clip && !switched;
  const rangeText = timeLabel(range.from)+"–"+timeLabel(range.to);
  const [startText, setStartText] = useState(defaultStart);
  const [endText, setEndText] = useState(defaultEnd);
  const [text, setText] = useState("");
  const [actor, setActor] = useState<Actor>("student");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const dirty = startText !== defaultStart || endText !== defaultEnd || text.trim() !== "" || actor !== "student";

  const sMs = parseTimeToMs(startText);
  const eMs = parseTimeToMs(endText);
  const outside = limited && (sMs < range.from || eMs > range.to || sMs >= range.to);

  const submit = async () => {
    if (submittingRef.current) return;
    setError(null);
    if (timed && (!Number.isSafeInteger(sMs) || !Number.isSafeInteger(eMs))) {
      setError("时间格式应为 mm:ss 或 hh:mm:ss，例如 06:12。");
      return;
    }
    if (timed && (sMs < 0 || sMs >= eMs)) {
      setError("开始时间必须早于结束时间。");
      return;
    }
    if (timed && eMs - sMs > 600000) {
      setError("单个事件时长不能超过 10 分钟。");
      return;
    }
    if (outside) return;
    if (timed && state.duration && eMs > Math.round(state.duration * 1000)) {
      setError("结束时间超出录制时长 "+timeLabel(Math.round(state.duration * 1000))+"。");
      return;
    }
    if (!text.trim()) {
      setError("请填写补录的事件描述。");
      return;
    }
    submittingRef.current = true;
    setSubmitting(true);
    const oldIds = new Set(state.events.map((e) => e.id));
    try {
      const next = await postJson("/api/add?session="+state.id, {
        start: timed ? sMs / 1000 : null,
        end: timed ? eMs / 1000 : null,
        review_scope: limited ? {kind:"clip",start_ms:range.from,end_ms:range.to} : {kind:"full"},
        text: text.trim(),
        actor,
      });
      // 交给父组件更新状态、选中新事件并关闭弹窗
      onCreated(next, oldIds, switched);
    } catch (err) {
      setError(err instanceof Error ? err.message : "补录失败，请重试。");
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <Modal
      title="新建事件（手工补录）"
      subtitle={limited ? "当前选段 "+rangeText : timed ? "整次录制 · 按录制时间填写" : "全部材料 · 未标注时间"}
      onClose={onClose}
      dirty={dirty}
      dirtyMessage="补录内容尚未提交，关闭将丢失。"
      busy={submitting}
      width={540}
      footer={requestClose =>
        <div className="modal-actions">
          <button type="button" className="btn" onClick={requestClose} disabled={submitting}>
            取消
          </button>
          <button type="button" className="btn btn-primary" onClick={() => void submit()} disabled={submitting}>
            {submitting ? "正在补录…" : "保存补录"}
          </button>
        </div>
      }
    >
      {timed && <div className="form-grid-2">
        <label className="field">
          <span className="field-label">开始时间（录制）</span>
          <input
            className="input"
            value={startText}
            onChange={(e) => {setStartText(e.target.value);setError(null)}}
            placeholder="06:12"
            disabled={submitting}
          />
        </label>
        <label className="field">
          <span className="field-label">结束时间（录制）</span>
          <input
            className="input"
            value={endText}
            onChange={(e) => {setEndText(e.target.value);setError(null)}}
            placeholder="06:17"
            disabled={submitting}
          />
        </label>
      </div>}
      {(outside || switched) && <div className="review-notice" role="status">
        <span>{switched ? "已保留填写。点击「保存补录」后才会转到整次录制。"
          : "补录时间超出当前选段 "+rangeText+"，尚未保存。请调整时间或切换范围。"}</span>
        <button type="button" className="link-btn" disabled={submitting}
          onClick={()=>{setSwitched(!switched);setError(null)}}>
          {switched?"回到选段":"切换到整次录制"}
        </button>
      </div>}
      <label className="field">
        <span className="field-label">行为主体</span>
        <Choice
          className="input"
          value={actor}
          onChange={nextValue=> setActor(nextValue as Actor)}
          disabled={submitting}
        >
          <option value="student">学生</option>
          <option value="ai">AI</option><option value="researcher">研究者</option>
          <option value="unknown">未确认身份</option>
        </Choice>
      </label>
      <label className="field">
        <span className="field-label">事件描述 / 观察记录</span>
        <textarea
          className="input"
          rows={3}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="描述可观察到的行为，并注明所依据的原话或画面。"
          disabled={submitting}
        />
      </label>
      {error ? (
        <div className="inline-error" role="alert">
          <IconAlert size={16} />
          <span>{error}</span>
        </div>
      ) : null}
    </Modal>
  );
}

type DeskProps={
  inspecting:(active:boolean)=>void; state:AppState; point:ReviewPoint; selection:[number,number];
  pick:(a:number,b:number)=>void; onClose:()=>void; locked:boolean;
  processing:boolean; busy:(v:boolean)=>void;
  onAdd:(a:number,b:number)=>void; onOpen:(a:number,b:number,back?:ReviewPoint)=>Promise<void>;
};

function RangeDesk({inspecting,state,point,selection,pick,onClose,locked,processing,busy,onAdd,onOpen}:DeskProps){
  const total=Math.round(state.duration*1000);
  const {start,end,cursor,method}=point;
  const manual=method==="manual";
  const [coverage,setCoverage]=useState<Coverage|null>(null);
  const [zoom,setZoom]=useState<[number,number]|null>(null);
  const plan=useMemo(()=>videoRanges(state),[state]);
  const {covered,missing,remaining}=useMemo(()=>coverageParts(plan,coverage?.spans||[]),[plan,coverage]);
  const firstGap=missing[0];
  const [a,b]=selection;
  const [left,right]=zoom && a>=zoom[0] && b<=zoom[1]?zoom:[0,total];
  const focus=()=>{
    const pad=Math.max(5000,Math.round((b-a)/4));
    setZoom(left>0||right<total ? null : [Math.max(0,a-pad), Math.min(total,b+pad)]);
  };
  const target=useMemo(()=>({...state,start:a/1000,end:b/1000}),[a,b,state]);
  const outside=a<start||b>end;
  const open=()=>{if(!locked && !processing) void onOpen(a,b)};
  const setStart=(t:number)=>pick(t,Math.min(t+600000,total));
  const position=(x:number,y:number)=>({left:x/total*100+"%",width:(y-x)/total*100+"%"});
  const disabled=processing||locked;
  const scopeLabel=timeLabel(a)+"–"+timeLabel(b);
  const drafts=state.events.filter(e=>e.draft && e.start>=start && e.end<=end).length;
  return <section className="range-desk" aria-label="录制进度和选段">
    <h2 className="card-title">{manual?"选择复核范围":"选择分析范围"}</h2>
    <div className="desk-line">
      <strong>整次录制 · {timeLabel(total)}</strong>
      {!manual && coverage && <span>当前配置未分析 {timeLabel(remaining)}</span>}
      {!manual && coverage && coverage.unknown>0 && <span>另有 {coverage.unknown} 次历史范围待核实</span>}
      {!!drafts && <span>本段草稿 {drafts} 条</span>}
      {!manual && coverage && firstGap && <button className="btn btn-sm" disabled={disabled}
        onClick={()=>pick(firstGap.start,firstGap.end)}>定位空档 {timeLabel(firstGap.start)}</button>}
    </div>
    <div className="recording-map" aria-label="全片覆盖情况">
      {covered.map(c=><i key={c.start} style={position(c.start,c.end)} title={"已分析 "+timeLabel(c.start)+"–"+timeLabel(c.end)}/>)}
      {state.workspace.filters.segments?.filter(s=>s[2]==="exclude").map(([x,y])=>
        <i key={"x"+x} className="omitted" style={position(x,y)} title={"已排除 "+timeLabel(x)+"–"+timeLabel(y)}/>)}
      <i className="current-clip" style={position(start,end)} title={"当前复核 "+timeLabel(start)+"–"+timeLabel(end)}/>
      <i className="desk-cursor" style={{left:cursor/total*100+"%"}}/>
    </div>
    <div className="desk-line">
      <strong>选区 · {scopeLabel}</strong><span>时长 {timeLabel(b-a)}</span>
        {b-a<total && <button className="btn btn-sm" disabled={disabled} onClick={focus}>
          {left>0||right<total?"显示全片":"放大选区"}</button>}
        <button className="btn btn-sm" disabled={disabled} onClick={()=>{setZoom(null);onClose()}}>取消选段</button>
    </div>
      <ClipRange offset={left} recordingEnd={total} start={a-left} end={b-left} total={right-left} cursor={cursor-left}
        disabled={disabled} onChange={(x,y)=>{
          const lo=x+left,hi=y+left;
          const width=Math.max(right-left,hi-lo);
          if(lo<left)setZoom([lo,lo+width]);
          else if(hi>right)setZoom([hi-width,hi]);
          pick(lo,hi);
        }}/>
      <div className="desk-fields">
        <TimeInput label="开始" time={a} disabled={disabled} valid={x=>x>=0&&x<b} change={x=>pick(x,b)}/>
        <TimeInput label="结束" time={b} disabled={disabled} valid={x=>x>a&&x<=total} change={x=>pick(a,x)}/>
        <DurationChoice start={a} end={b} total={total} previous={end-start} disabled={disabled} change={hi=>pick(a,hi)}/>
      </div>
      <div className="desk-line">
        <button className="btn btn-sm" disabled={disabled} onClick={()=>pick(start,end)}>当前复核段</button>
        <button className="btn btn-sm" disabled={disabled||end>=total} onClick={()=>setStart(end)}>接本段末尾</button>
        <button className="btn btn-sm" disabled={disabled||cursor>=total} onClick={()=>setStart(cursor)}>以播放位置为起点</button>
        <button className="btn btn-sm" disabled={disabled||outside||b-a>600000} onClick={()=>onAdd(a,b)}>按选区新增行为</button>
        {manual && <button className="btn btn-primary btn-sm" disabled={disabled} onClick={open}>打开选段回看</button>}
      </div>
      {outside && <p className="muted-note">所选时间超出当前复核范围，请切换到对应选段后补录。</p>}
      {b-a>600000 && <p className="muted-note">单条行为最长 10 分钟，可缩短选区后补录。</p>}
      {a>end && <p className="muted-note">跳过时段 {timeLabel(end)}–{timeLabel(a)}。</p>}
      {locked && <p role="status">正在切换时段…</p>}
    {!manual && <FullVideo key={state.active_book} selected state={target}
      extract={method==="extract"} configQuery="" onBusy={busy}
      desk={{inspecting,collapsed:false,blocked:locked,open,coverage:setCoverage}}/>}
  </section>;
}

function TimeInput({label,time,disabled,valid,change}:{
  label:string;time:number;disabled:boolean;valid:(n:number)=>boolean;change:(n:number)=>void
}){
  const {toast}=useApp();
  const [value,setValue]=useState(timeLabel(time));
  useEffect(()=>setValue(timeLabel(time)),[time]);
  const apply=()=>{
    const n=parseTimeToMs(value);
    if(Number.isSafeInteger(n)&&valid(n))change(n);
    else {setValue(timeLabel(time));toast(label+"时间无效，已保留原时间","err")}
  };
  return <label>{label}<input className="input" disabled={disabled} value={value}
    aria-invalid={!valid(parseTimeToMs(value))} onChange={e=>setValue(e.target.value)}
    onKeyDown={e=>{if(e.key==="Enter")e.currentTarget.blur()}} onBlur={apply}/></label>;
}
