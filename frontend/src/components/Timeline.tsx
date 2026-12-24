import { Choice, ChoiceMenu } from "./Choice";
import { useState, useRef, useLayoutEffect, type CSSProperties, type ReactNode, type KeyboardEvent as RangeKey, type PointerEvent as ReactPointerEvent } from "react";
import type { CodeItem, EventItem, EvidenceItem } from "../types";
import { isUntimedEvent, reviewStatus, parseTimeToMs, eventTitle, evidenceKindLabel, fmtHms, fmtTime, fmtTime as fmt, shortText } from "../utils";
import { IconMinus, IconPlus } from "./Icons";


export type Part = "start" | "end" | "move" | "draw";
type Drag = {part:Part; start:number; end:number; anchor:number; id:number};
const limit = (n:number, lo:number, hi:number) => Math.min(hi, Math.max(lo,n));
export const rangeClock = (ms:number) => fmtHms(ms)+(ms%1000 ? "."+String(ms%1000).padStart(3,"0") : "");

// All pointer movement is relative to the original grab, even after crossing the track edge.
export function rangeAt({part,start,end,anchor}:Drag,at:number,total:number):[number,number] {
  const delta=at-anchor;
  const minimum=Math.min(1000,total,end-start);
  if(part==="start") return [limit(start+delta,0,end-minimum),end];
  if(part==="end") return [start,limit(end+delta,start+minimum,total)];
  if(part==="draw" && Math.abs(delta)>=minimum) return [Math.min(anchor,at),Math.max(anchor,at)];
  const next=limit(part==="draw"?anchor-Math.round((end-start)/2):start+delta,0,total-(end-start));
  return [next,next+(end-start)];
}

export function ClipRange({offset=0,start,end,total,cursor,disabled,onChange,recordingEnd}:{
  offset?:number; recordingEnd?:number; start:number; end:number; total:number; cursor:number; disabled:boolean;
  onChange:(a:number,b:number,part:Part)=>void;
}) {
  const drag=useRef<(Drag & {origin:number;span:number})|null>(null);
  const point=(e:ReactPointerEvent<HTMLDivElement>)=>{
    const r=e.currentTarget.getBoundingClientRect();
    return Math.round(limit((e.clientX-r.left)/Math.max(1,r.width),0,1)*total);
  };
  const update=(e:ReactPointerEvent<HTMLDivElement>)=>{
    const d=drag.current;
    if(!d||d.id!==e.pointerId||disabled)return;
    if(recordingEnd!==undefined){
      // Keep the drag scale anchored to the initial window as the viewport moves.
      const rect=e.currentTarget.getBoundingClientRect();
      const at=limit(d.origin+Math.round((e.clientX-rect.left)*d.span/Math.max(1,rect.width)),0,recordingEnd);
      if(d.part==="draw" && e.type==="pointermove" && Math.abs(at-d.anchor)<1000)return;
      const [a,b]=rangeAt(d,at,recordingEnd);
      onChange(a-offset,b-offset,d.part);
      return;
    }
    const at=point(e);
    if(d.part==="draw" && e.type==="pointermove" && Math.abs(at-d.anchor)<1000)return;
    onChange(...rangeAt(d,at,total),d.part);
  };
  const down=(e:ReactPointerEvent<HTMLDivElement>)=>{
    if(disabled||e.button!==0||!e.isPrimary||drag.current)return;
    const part=(e.target as HTMLElement).closest<HTMLElement>("[data-part]")?.dataset.part as Part|undefined;
    const origin=recordingEnd===undefined?0:offset;
    drag.current={origin,span:total,start:start+origin,end:end+origin,part:part||"draw",id:e.pointerId,anchor:point(e)+origin};
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const handle=(part:Exclude<Part,"draw">,label:string)=>{
    const val=part==="end"?end:start;
    const min=part==="end"?start+Math.min(1000,end-start):0;
    const max=part==="start"?end-Math.min(1000,end-start):part==="move"?total-(end-start):total;
    const onKeyDown=(e:RangeKey)=>{
      if(disabled)return;
      const unit=e.shiftKey?10000:1000;
      const delta=({ArrowLeft:-unit,ArrowRight:unit,ArrowDown:-unit,ArrowUp:unit,Home:min-val,End:max-val} as Record<string,number>)[e.key];
      if(delta===undefined)return;
      e.preventDefault();e.stopPropagation();
      onChange(...rangeAt({part,start,end,id:0,anchor:val},val+delta,total),part);
    };
    return <div role="slider" tabIndex={disabled?-1:0} data-part={part} className={"trim-"+part}
      aria-disabled={disabled} aria-label={label} title={label+" · 方向键微调 1 秒，Shift 加方向键微调 10 秒"}
      aria-valuemin={offset+min} aria-valuemax={offset+max} aria-valuenow={offset+val}
      aria-valuetext={part==="move"?rangeClock(offset+start)+" 至 "+rangeClock(offset+end):rangeClock(offset+val)} onKeyDown={onKeyDown}/>;
  };
  const divisions=total>=4?4:total>=2?2:1;
  const scale=Array.from({length:divisions+1},(_,i)=>Math.round(offset+total*i/divisions));
  return <div className="trim-editor">
    <div className="trim-scale" aria-hidden="true">{scale.map(ms=><span key={ms}>{displayClock(ms)}</span>)}</div>
    <div className="trim-track" onPointerDown={down} onPointerMove={update}
      onPointerUp={e=>{update(e);if(drag.current?.id===e.pointerId)drag.current=null}}
      onPointerCancel={e=>{const d=drag.current;if(d?.id===e.pointerId){drag.current=null;const base=recordingEnd===undefined?0:offset;onChange(d.start-base,d.end-base,d.part)}}}
      onLostPointerCapture={e=>{if(drag.current?.id===e.pointerId)drag.current=null}}>
      <div className="trim-selection" style={{left:start/total*100+"%",width:(end-start)/total*100+"%"}}>
        {handle("start","调整起点")}{handle("move","平移选区")}{handle("end","调整终点")}
      </div>
      <span className="trim-cursor" style={{left:limit(cursor/total,0,1)*100+"%"}}/>
    </div>
  </div>;
}

const SPANS = [6, 12, 24, 36, 60, 90, 180, 300, 600, 1200, 1800, 3600];

// Spread consecutive records around the hue circle. Vary lightness as well so
// nearby hues don't all have the same surface color in dense overviews.
export function behaviorColors(index:number){
  const hue=(155+index*137.508)%360;
  const level=(index*3)%7;
  return {
    "--behavior-light":`hsl(${hue.toFixed(2)} 78% ${74+level*2}%)`,
    "--behavior-dark":`hsl(${hue.toFixed(2)} 56% ${19+level*1.5}%)`,
  } as CSSProperties;
}

// Legacy data may omit the recording's immutable ordinal. Never use a filtered row index.
export function behaviorTone(event:EventItem){
  if(event.ordinal!=null)return event.ordinal;
  let value=0;
  for(const char of event.id)value=(Math.imul(value,31)+char.charCodeAt(0))>>>0;
  return value%30000;
}

const endOf=(event:EventItem)=>Math.max(event.end,event.start+1);
const timedEvent=(event:EventItem)=>!isUntimedEvent(event)||event.point;
const displayClock=(ms:number)=>fmt(ms,ms%1000!==0);
const displayDuration=(ms:number)=>ms>=120000 && ms%60000===0?ms/60000+" 分钟":ms/1000+" 秒";
const previewSpan=36000;

// Keep the selected behavior in view even when many records intersect at the same instant.
export function placeBehaviors(events:EventItem[],start:number,end:number,selected:string|null){
  const visible=events.filter(e=>timedEvent(e)&&e.start<end&&endOf(e)>start)
    .sort((a,b)=>a.start-b.start || endOf(b)-endOf(a));
  const laneEnds:number[]=[];
  const placed=visible.map(ev=>{
    let lane=laneEnds.findIndex(until=>until<=ev.start);
    if(lane===-1)lane=laneEnds.length;
    laneEnds[lane]=endOf(ev);
    return {ev,lane,tone:behaviorTone(ev)};
  });
  const selectedLane=placed.find(item=>item.ev.id===selected)?.lane??0;
  const rows=Math.max(1,Math.min(3,laneEnds.length));
  const lastLane=Math.max(rows-1,selectedLane);
  // Extra lanes remain accessible through the time-ordered picker.
  return {placed,rows,lastLane};
}

function BehaviorCaption({event,text,tone,source,preview}:{event:EventItem;text:string;tone:number;source?:string;preview:boolean}){
  const paragraph=useRef<HTMLParagraphElement>(null);
  const [expanded,setExpanded]=useState(false);
  const [overflow,setOverflow]=useState(false);
  useLayoutEffect(()=>{
    const node=paragraph.current;
    if(!node || expanded)return;
    const measure=()=>setOverflow(node.scrollHeight>node.clientHeight+1);
    const observer=new ResizeObserver(measure);
    observer.observe(node);
    measure();
    return ()=>observer.disconnect();
  },[text,expanded]);
  return <div className="tl-description" style={behaviorColors(tone)}>
    <div className="tl-caption-head">
      {(preview||source) && <small>{[preview?"预览":"",source].filter(Boolean).join(" · ")}</small>}
      <time>{displayClock(event.start)}{!event.point && event.end>event.start && " – "+displayClock(event.end)}</time>
      {(overflow||expanded) && <button type="button" className="btn btn-sm" aria-expanded={expanded}
        onClick={()=>setExpanded(!expanded)}>{expanded?"收起":"展开全文"}</button>}
    </div>
    <p ref={paragraph} className={expanded?"is-expanded":""}>{text}</p>
  </div>;
}

type Pan={start:number;selected:string|null};
type Gesture={
  id:number;x:number;width:number;start:number;before:Pan|null;
  kind:"seek"|"pan";eventId?:string; moved:boolean;
};

interface TimelineProps {
  events: EventItem[];
  evidence: EvidenceItem[];
  book: CodeItem[];
  clipStartMs: number;
  clipEndMs: number;
  cursorMs: number;
  spanSec: number;
  selectedEventId: string | null;
  activeEvidenceId: string | null;
  onSeek: (ms: number) => void;
  onSelectEvent: (id: string) => boolean | void;
  onSelectEvidence: (id: string) => void;
  onSpanChange: (next: number) => void;
  captionSource?: (event:EventItem)=>string;
  fallbackLabel?: (event:EventItem)=>string;
  timeTools?: ReactNode;
  onChooseRange?: (startMs:number, endMs:number) => void;
}

export function Timeline({
  events,
  evidence,
  book,
  clipStartMs,
  clipEndMs,
  cursorMs,
  spanSec,
  selectedEventId,
  activeEvidenceId,
  onSeek,
  onSelectEvent,
  onSelectEvidence,
  onSpanChange,
  captionSource, fallbackLabel, timeTools, onChooseRange,
}: TimelineProps) {
  const safeStart = Math.min(clipStartMs, clipEndMs);
  const safeEnd = Math.max(safeStart + 1, Math.max(clipStartMs, clipEndMs));
  const [range,setRange] = useState<[number,number] | null>(null);
  const clipDur = safeEnd - safeStart;
  const spanMs = Math.min(Math.round(spanSec * 1000), clipDur);
  const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
  const [pan,setPan]=useState<Pan|null>(null);
  const [pinned,setPinned]=useState<number|null>(null);
  const [preview,setPreview]=useState<{id:string;selected:string|null}|null>(null);
  if(preview && preview.selected!==selectedEventId)setPreview(null);
  const showPreview=(id:string)=>setPreview({id,selected:selectedEventId});
  const previousZoom=useRef<{span:number;pan:Pan|null}|null>(null);
  const drag=useRef<Gesture|null>(null);
  const detached=pan!==null && pan.selected===selectedEventId;
  if(pan && !detached)setPan(null);
  const winStart=Math.round(clamp(pinned ?? (detached?pan.start:cursorMs-spanMs/2),safeStart,safeEnd-spanMs));
  const winEnd=winStart+spanMs;
  const overview=spanMs>=clipDur;
  const pct=(t:number)=>((t-winStart)/spanMs)*100;
  const preciseTicks=spanMs<6000 || spanMs%1000!==0;
  const tickCount=spanMs<6?1:preciseTicks?2:6;
  const ticks=Array.from({length:tickCount+1},(_,i)=>Math.round(winStart+i*spanMs/tickCount));
  const tickLabel=(ms:number)=>preciseTicks?displayClock(ms):fmt(ms);
  function initialRange():[number,number]{
    const length=Math.min(clipDur,previewSpan);
    const start=clamp(Math.round(cursorMs-length/2),safeStart,safeEnd-length);
    return [start,start+length];
  }

  function browse(start:number){
    setPreview(null);
    setPan({start:Math.round(clamp(start,safeStart,safeEnd-spanMs)),selected:selectedEventId});
  }
  function zoom(inward:boolean){
    const next=inward?[...SPANS].reverse().find(n=>n*1000<spanMs):SPANS.find(n=>n*1000>spanMs);
    const span=Math.min((next??clipDur/1000)*1000,clipDur);
    if(span>=clipDur){
      previousZoom.current={span:spanSec,pan};
      setPan(null);
    }else if(detached){
      setPan({start:clamp(winStart+(spanMs-span)/2,safeStart,safeEnd-span),selected:selectedEventId});
    }
    setPreview(null);
    onSpanChange(span/1000);
  }
  function toggleOverview(){
    if(overview){
      const saved=previousZoom.current;
      onSpanChange(saved?.span??SPANS[0]);
      setPan(saved?.pan??null);
    }else{
      previousZoom.current={span:spanSec,pan};
      setPan(null);
      onSpanChange(clipDur/1000);
    }
    setPreview(null);
  }
  function selectBehavior(id:string){
    setPreview(null);
    // A new selection releases pan via pan.selected. A rejected switch keeps its viewport.
    const accepted=onSelectEvent(id);
    if(id===selectedEventId && accepted!==false)setPan(null);
  }
  function seekAt(e:ReactPointerEvent<HTMLDivElement>, start:number){
    const rect=e.currentTarget.getBoundingClientRect();
    const fraction=clamp((e.clientX-rect.left)/Math.max(1,rect.width),0,1);
    onSeek(Math.round(clamp(start+fraction*spanMs,safeStart,safeEnd)));
  }
  function begin(e:ReactPointerEvent<HTMLDivElement>){
    if(e.button!==0||!e.isPrimary||drag.current)return;
    const track=(e.target as HTMLElement|undefined)?.closest(".tl-lane-event");
    const eventId=(e.target as HTMLElement|undefined)?.closest<HTMLElement>("[data-behavior]")?.dataset.behavior;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current={id:e.pointerId,start:winStart,before:pan,x:e.clientX,width:Math.max(1,e.currentTarget.getBoundingClientRect().width),
      kind:track?"pan":"seek",eventId,moved:false};
    if(!track){
      setPinned(winStart);
      setPreview(null);
      setPan(null);
      seekAt(e,winStart);
    }
  }
  function move(e:ReactPointerEvent<HTMLDivElement>){
    const d=drag.current;
    if(d?.id!==e.pointerId)return;
    if(d.kind==="seek"){seekAt(e,d.start);return}
    const delta=e.clientX-d.x;
    if(!d.moved && Math.abs(delta)<5)return;
    d.moved=true;
    if(!overview)browse(d.start-delta*spanMs/d.width);
  }
  function finish(e:ReactPointerEvent<HTMLDivElement>){
    const d=drag.current;
    if(d?.id!==e.pointerId)return;
    if(e.type==="pointerup")move(e);
    drag.current=null;
    setPinned(null);
    if(d.kind!=="pan")return;
    if(e.type!=="pointerup"){setPan(d.before);return}
    if(d.moved)return;
    if(d.eventId)selectBehavior(d.eventId);
    else {setPan(null);seekAt(e,d.start)}
  }

  const timed=evidence.filter(e=>e.dur>0 && e.t<winEnd && e.t+e.dur>winStart);
  const {placed:visible,rows,lastLane}=placeBehaviors(events,winStart,winEnd,selectedEventId);
  const previewId=preview?.selected===selectedEventId?preview?.id:null;
  const caption=visible.find(({ev})=>ev.id===previewId)??visible.find(({ev})=>ev.id===selectedEventId);
  const labelFor=(ev:EventItem)=>!fallbackLabel || ev.codes.length || ev.final_codes?.length
    ? eventTitle(ev,book) : fallbackLabel(ev);
  const showPicker=(visible.length===1 && visible[0].ev.end-visible[0].ev.start<=1000) || rows>1 || visible.length>5 ||
    visible.some(({ev})=>Math.min(winEnd,endOf(ev))-Math.max(winStart,ev.start)<spanMs/8);
  const singleMarker=visible.length===1 && showPicker;
  // Compare only records within the current filter and clip, without changing either.
  let nearest:EventItem|undefined;
  let distance=Infinity;
  if(!visible.length){
    for(const event of events){
      if(!timedEvent(event)||event.start>=safeEnd||endOf(event)<=safeStart)continue;
      const gap=Math.max(event.start-winEnd,winStart-endOf(event));
      if(gap<distance){nearest=event;distance=gap}
    }
  }
  const [showTracks,setShowTracks]=useState(false);
  const available=[
    {key:"audio", label:"语音", items:timed.filter(e=>e.kind==="audio")},
    {key:"student", label:"输入", items:timed.filter(e=>e.kind==="chat"&&e.actor==="student")},
    {key:"ai", label:"AI 回复", items:timed.filter(e=>e.kind==="chat"&&e.actor==="ai")},
    {key:"screen", label:"操作", items:timed.filter(e=>e.kind==="screen")},
  ].filter(t=>t.items.length);
  const tracks=showTracks?available:[];

  const scrub = (
      <div className="xj-scrub"><span>{fmt(safeStart)}</span>
        <input type="range" min={safeStart} max={safeEnd} value={clamp(cursorMs,safeStart,safeEnd)} step={1}
          aria-label="拖动定位整个选段" aria-valuetext={fmt(cursorMs,true)}
          onChange={e=>onSeek(Number(e.currentTarget.value))}/>
        <span>{fmt(safeEnd)}</span></div>
  );
  return (
    <section className="timeline-card" aria-label="行为时间轴" onPointerLeave={()=>setPreview(null)}>
      <div className="timeline-head">
        <div className="tl-title">
          <span className="tl-live-dot" aria-hidden="true" />
          行为时间轴
        </div>
        <div className="tl-now" aria-live="off">
          {fmt(cursorMs, true)}
        </div>
        <div className="tl-zoom">
          {detached && <button className="btn btn-sm" type="button" onClick={()=>setPan(null)}>回到播放处</button>}
          {clipDur>SPANS[0]*1000 && <button className="btn btn-sm" type="button" onClick={toggleOverview}>
            {overview?"恢复局部":"全段"}
          </button>}
          <button type="button" className="tl-zoom-btn" onClick={()=>zoom(false)} disabled={overview}
            aria-label="缩小时间轴" title="缩小，查看更多时间">
            <IconMinus size={14}/>
          </button>
          <span className="tl-zoom-label" title="当前显示的时间跨度">
            {displayDuration(spanMs)}
          </span>
          <button type="button" className="tl-zoom-btn" onClick={()=>zoom(true)} disabled={spanMs<=SPANS[0]*1000}
            aria-label="放大时间轴" title="放大，查看行为细节">
            <IconPlus size={14}/>
          </button>
        </div>
      </div>

      <div className="tl-body" style={{"--lane-count":rows} as CSSProperties}>
        <div className="tl-labels" aria-hidden="true">
          <div className="tl-tick-spacer" />
          <div className="tl-label">行为</div>
          {tracks.map(track=><div className="tl-label" key={track.key}>{track.label}</div>)}
        </div>

        <div className="tl-lanes" onPointerDown={begin} onPointerMove={move}
          onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}>
          <div className="tl-ticks" data-short={tickCount<6} aria-hidden="true">
            {ticks.map((t, i) => (
              <span key={i} className="tl-tick" style={{ left: `${pct(t)}%` }}>
                {tickLabel(t)}
              </span>
            ))}
          </div>

          {/* 事件轨 */}
          <div className="tl-lane tl-lane-event" tabIndex={0} data-overview={overview} role="group"
            aria-label={"行为轨道 "+tickLabel(winStart)+" 至 "+tickLabel(winEnd)+"，左右键平移，回车跟随播放"}
            title={overview?"点击选择行为，放大后可左右拖动":"左右拖动浏览，点击选择行为"}
            onKeyDown={e=>{
              if(e.target!==e.currentTarget || !["ArrowLeft","ArrowRight","Home","End","Enter"].includes(e.key))return;
              e.preventDefault();e.stopPropagation();
              if(e.key==="Enter"){setPan(null);return}
              if(!overview)browse(e.key==="Home"?safeStart:e.key==="End"?safeEnd:winStart+(e.key==="ArrowLeft"?-1:1)*spanMs/3);
            }}>
            {!visible.length && <span className="tl-empty">当前时段无行为记录</span>}
            {visible.map(({ev,tone,lane}) => {
              if(lane>=rows-1 && lane!==lastLane)return null;
              const label=labelFor(ev);
              const s = Math.max(ev.start, winStart);
              const e = Math.min(endOf(ev), winEnd);
              const leftPct = clamp(pct(s), 0, 100);
              const rightPct = clamp(100-pct(e), 0, 100);
              return (
                <button
                  key={ev.id}
                  type="button"
                  className={`tl-block tl-block-event status-${reviewStatus(ev)}${selectedEventId === ev.id ? " is-selected" : ""}`}
                  data-tone={tone} data-behavior={ev.id}
                  data-lane={Math.min(lane,rows-1)}
                  data-single={singleMarker || undefined}
                  style={{...behaviorColors(tone),left:singleMarker ? "min("+leftPct+"%, 100% - 24px)" : leftPct+"%",right:rightPct+"%",
                    "--lane":Math.min(lane,rows-1)} as CSSProperties}
                  onPointerEnter={e=>{if(!drag.current && e.pointerType!=="touch")showPreview(ev.id)}}
                  onFocus={()=>showPreview(ev.id)} onBlur={()=>setPreview(null)}
                  onClick={e=>{if(!e?.detail)selectBehavior(ev.id)}}
                  title={`${fmt(ev.start,true)} – ${fmt(ev.end,true)} · ${label}`}
                  aria-label={`${fmt(ev.start,true)} · ${label}`}
                  aria-pressed={selectedEventId===ev.id}
                >
                  <span>{label}</span>
                </button>
              );
            })}
          </div>

          {tracks.map(track=><div key={track.key} className={`tl-lane tl-lane-${track.key}`}>
            {track.items.map(ev=>{
              const left=clamp(pct(ev.t),0,100);
              const blockKind = ev.kind==="screen" ? "screen" : track.key==="ai" ? "ai" : track.key==="audio" ? "audio" : "chat";
              return <button key={ev.id} type="button"
                className={`tl-block tl-block-${blockKind}${activeEvidenceId===ev.id?" is-active":""}`}
                style={{left:left+"%",width:Math.max(1,Math.min(100,pct(ev.t+ev.dur))-left)+"%"}}
                title={evidenceKindLabel(ev)+" · "+ev.text} onPointerDown={e=>e.stopPropagation()}
                onClick={()=>{setPan(null);onSelectEvidence(ev.id)}}>{shortText(ev.text,12)||"原片"}</button>
            })}
          </div>)}
          {cursorMs>=winStart && cursorMs<=winEnd && <div className="tl-cursor" style={{left:pct(cursorMs)+"%"}} aria-hidden="true">

            <span className="tl-cursor-dot" />
          </div>}
        </div>
      </div>
      {caption && fallbackLabel && <BehaviorCaption key={caption.ev.id} event={caption.ev}
        text={fallbackLabel(caption.ev)} tone={caption.tone} source={captionSource?.(caption.ev)}
        preview={caption.ev.id!==selectedEventId}/>}
      <div className="tl-tools">
        {showPicker && <ChoiceMenu className="btn btn-sm tl-picker" aria-label="按时间选择行为"
          placeholder={"选择行为（"+visible.length+"）"} values={[]} onPick={selectBehavior}
          items={visible.map(({ev},i)=>({value:ev.id,label:displayClock(ev.start)+
            (ev.point?"":"–"+displayClock(ev.end))+" · "+(i+1)+" · "+(fallbackLabel?.(ev)||labelFor(ev)).slice(0,80)}))}/>}
        {timeTools}
        {nearest && <button type="button" className="btn btn-sm" onClick={()=>selectBehavior(nearest.id)}>
          跳到 {fmt(nearest.start)}
        </button>}
        {!!available.length && <button type="button" className="btn btn-sm" aria-expanded={showTracks}
          onClick={()=>setShowTracks(v=>!v)}>{showTracks?"收起证据轨":"展开证据轨"}</button>}
        {onChooseRange && <button type="button" className="btn btn-sm" aria-expanded={!!range}
          onClick={()=>setRange(range ? null : initialRange())}>
          {range ? "取消选段" : "调整分析范围"}
        </button>}
      </div>
      {range && onChooseRange && <div className="timeline-trim">
        {scrub}

        <div className="trim-help">
          <strong>分析范围 {rangeClock(range[0])} – {rangeClock(range[1])} · {displayDuration(range[1]-range[0])}</strong>
          <button type="button" className="btn btn-sm" disabled={range[0]===winStart && range[1]===winEnd}
            onClick={()=>setRange([winStart,winEnd])}>使用可见时段</button>
          <button type="button" className="btn btn-sm" onClick={()=>onChooseRange(...range)}>核对选段</button>
        </div>
        <ClipRange offset={safeStart} total={clipDur} start={range[0]-safeStart} end={range[1]-safeStart}
          cursor={cursorMs-safeStart} disabled={false} onChange={(a,b,part)=>{
            setRange([a+safeStart,b+safeStart]);
            onSeek(safeStart+(part==="end"?b-1:a));
          }}/>
        <div className="trim-help">拖两端调整起止，拖中间平移，在空白处拖出新区间。核对后再保存。</div>
      </div>}
      {!onChooseRange && <details className="tl-position"><summary>整段定位</summary>
        {scrub}
      </details>}
    </section>
  );
}

// 原片上的绝对起点不参与取整。所有时长统一用毫秒。
export function durationEnd(start:number,length:number,total:number){
  return Math.min(total,start+length);
}

export function DurationChoice({start,end,total,previous,disabled,audio=false,bounded=false,change}:{
  start:number;end:number;total:number;previous:number;disabled:boolean;audio?:boolean;bounded?:boolean;change:(end:number)=>void
}){
  const [custom,setCustom]=useState(false);
  const [value,setValue]=useState("");
  const lengths=[1,5,10,15,20,30,60].filter(n=>(!audio||n<=10)&&(!bounded||n*60000<=total-start));
  const length=end-start;
  const ms=parseTimeToMs(value);
  const valid=Number.isSafeInteger(ms)&&ms>0&&(!audio||ms<=600000)&&(!bounded||ms<=total-start);
  const apply=(duration:number)=>{change(durationEnd(start,duration,total));setCustom(false)};
  return <div className="duration-choice">
    <Choice className="input" disabled={disabled||start<0||start>=total||!Number.isSafeInteger(start)} aria-label="从起点取时长"
      value={custom?"custom":lengths.includes(length/60000)?String(length/60000):end===total?"end":"exact"}
      onChange={v=>{
        if(v==="custom"){setCustom(true);setValue(rangeClock(length));return}
        apply(v==="same"?previous:v==="end"?total:Number(v)*60000);
      }}>
      {lengths.map(n=><option key={n} value={n}>{n} 分钟</option>)}
      {previous>0&&(!audio||previous<=600000)&&<option value="same">与上段等长</option>}
      {(!audio||total-start<=600000)&&<option value="end">直到片尾</option>}
      {!lengths.includes(length/60000)&&end!==total&&<option value="exact" disabled>{rangeClock(length)}</option>}
      <option value="custom">自定义时长</option>
    </Choice>
    {custom&&<div className="row-actions">
      <input className="input" aria-label="自定义时长" placeholder="分:秒.毫秒" disabled={disabled} value={value}
        aria-invalid={!valid} onChange={e=>setValue(e.target.value)} onKeyDown={e=>{if(e.key==="Enter"&&valid)apply(ms)}}/>
      <button className="btn btn-sm" disabled={disabled||!valid} onClick={()=>apply(ms)}>应用时长</button>
      {bounded&&!valid&&<span role="alert">请输入有效时长，最长 {rangeClock(total-start)}。</span>}
    </div>}
  </div>
}
