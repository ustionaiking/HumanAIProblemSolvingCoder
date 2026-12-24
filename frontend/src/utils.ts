import type { AppState, CodeItem, EventItem, EventStatus, EvidenceItem, FileItem } from "./types";

export const pad2 = (n: number): string => String(Math.floor(n)).padStart(2, "0");

/** 毫秒 → mm:ss（超过 1 小时显示 hh:mm:ss） */
export function fmtTime(ms: number, withMs = false): string {
  const total = Math.max(0, Math.round(ms));
  const msPart = total % 1000;
  const secTotal = Math.floor(total / 1000);
  const s = secTotal % 60;
  const m = Math.floor(secTotal / 60) % 60;
  const h = Math.floor(secTotal / 3600);
  const base = h > 0 ? `${pad2(h)}:${pad2(m)}:${pad2(s)}` : `${pad2(m)}:${pad2(s)}`;
  return withMs ? `${base}.${String(msPart).padStart(3, "0")}` : base;
}

/** 毫秒 → HH:MM:SS，用于时间输入框 */
export function fmtHms(ms: number): string {
  const secTotal = Math.max(0, Math.floor(ms / 1000));
  const s = secTotal % 60;
  const m = Math.floor(secTotal / 60) % 60;
  const h = Math.floor(secTotal / 3600);
  return `${pad2(h)}:${pad2(m)}:${pad2(s)}`;
}

/** 解析 "HH:MM:SS" / "MM:SS" / 纯秒数为毫秒；非法返回 NaN */
export function parseTimeToMs(input: string): number {
  const raw = input.trim();
  if (!raw) return NaN;
  if (/^\d+(\.\d+)?$/.test(raw)) return Math.round(Number(raw) * 1000);
  const parts = raw.split(":");
  if (parts.length < 2 || parts.length > 3) return NaN;
  let sec = 0;
  for (const p of parts) {
    if (!/^\d+(\.\d+)?$/.test(p)) return NaN;
    sec = sec * 60 + Number(p);
  }
  return Math.round(sec * 1000);
}

export function audioStartLabel(offsetMs = 0): string {
  if (!offsetMs) return "与录屏同时开始";
  return "比录屏" + (offsetMs > 0 ? "晚" : "早") + "开始 " + Math.abs(offsetMs) / 1000 + " 秒";
}

export function fmtRange(startSec: number, endSec: number): string {
  return `${fmtTime(startSec * 1000)} – ${fmtTime(endSec * 1000)}`;
}

export function fmtDuration(sec: number): string {
  const total = Math.max(0, Math.round(sec));
  if (total < 60) return `${total} 秒`;
  const m = Math.floor(total / 60);
  const s = total % 60;
  return s === 0 ? `${m} 分钟` : `${m} 分 ${s} 秒`;
}

export function parseClockMs(value:string, signed=false){
  const raw=value.trim();
  const neg=signed&&raw.startsWith("-");
  const part=neg?raw.slice(1):raw;
  if(!/^(?:\d+:){0,2}\d+(?:\.\d{1,3})?$/.test(part)||part.split(":").slice(1).some(n=>Number(n)>=60))return NaN;
  const ms=parseTimeToMs(part);
  return Number.isSafeInteger(ms)?(neg?-ms:ms):NaN;
}

export function extOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i >= 0 ? name.slice(i + 1).toLowerCase() : "";
}

export type FileType = "video" | "audio" | "text" | "subtitle" | "other";

export function fileType(name: string): FileType {
  const e = extOf(name);
  if (["mp4", "mov", "webm", "m4v"].includes(e)) return "video";
  if (["m4a", "wav", "mp3", "aac", "ogg"].includes(e)) return "audio";
  if (e === "txt"||e === "md"||e === "csv") return "text";
  if (e === "srt") return "subtitle";
  return "other";
}

export function fileTypeLabel(name: string): string {
  if (extOf(name)==="csv") return "操作记录";
  switch (fileType(name)) {
    case "video":
      return "录屏";
    case "audio":
      return "录音";
    case "text":
      return "对话";
    case "subtitle":
      return "字幕";
    default:
      return "其他";
  }
}

export function hasVideoFile(files: FileItem[]): boolean {
  return files.some((f) => fileType(f.name) === "video");
}

export function hasAudioFile(files: FileItem[]): boolean {
  return files.some((f) => fileType(f.name) === "audio");
}

export function isAudioOnlyFiles(files: FileItem[]): boolean {
  return files.some((f) => fileType(f.name) === "audio") && !hasVideoFile(files);
}

export function materialSummary(files: FileItem[]): string {
  const set: string[] = [];
  if (hasVideoFile(files)) set.push("录屏");
  if (hasAudioFile(files)) set.push("录音");
  if (files.some(f => fileTypeLabel(f.name) === "对话")) set.push("对话");
  if (files.some(f => extOf(f.name) === "csv")) set.push("操作记录");
  if (files.some((f) => fileType(f.name) === "subtitle")) set.push("字幕");
  return set.length ? set.join(" · ") : "—";
}

export const ALLOWED_UPLOAD_EXT = ["mp4", "wav", "m4a", "md", "txt", "srt", "csv"];

export function actorLabel(actor: string): string {
  return evidenceActorLabel(actor);
}

export function evidenceActorLabel(actor: string): string {
  if (actor === "student") return "学生";
  if (actor === "ai") return "AI";
  if (actor === "researcher") return "研究者";
  return "未确认身份";
}

export function statusLabel(status: EventStatus): string {
  switch (status) {
    case "confirmed":
      return "通过复核";
    case "excluded":
      return "不纳入";
    case "deferred":
      return "草稿";
    default:
      return "草稿";
  }
}

export function evidenceKindLabel(ev: EvidenceItem): string {
  if (ev.kind === "audio") return "口述转写";
  if (ev.kind === "screen") return "录屏操作";
  if (ev.actor === "student") return "学生消息";
  if (ev.actor === "ai") return "AI 回复";
  return "对话消息";
}

/** 机器识别（本机转写 / 屏幕 OCR）的证据：主体未知，须人工回看后附理由核定 */
export function isMachineEvidence(ev: EvidenceItem): boolean {
  return ev.origin === "whisper" || ev.origin === "ocr";
}

/** 证据是否带时间定位：零秒是有效定位，不能只用 t > 0 判断。 */
export function evidenceHasTime(ev: EvidenceItem, duration = 0): boolean {
  return ev.t > 0 || ev.dur > 0 || duration > 0;
}

export function codeLabel(book: CodeItem[], id: string): string {
  const c = book.find((b) => b.id === id);
  return c ? `${c.id} ${c.label}` : id;
}

export function codeText(book: CodeItem[], ids: string[]): string {
  return ids.map((id) => codeLabel(book, id)).join(" + ");
}

export function eventTitle(ev: EventItem, book: CodeItem[]): string {
  const ids = ev.status === "pending" ? ev.codes : ev.final_codes;
  const useIds = ids.length ? ids : ev.codes;
  const labels = useIds.map((id) => book.find((b) => b.id === id)?.label || id);
  return labels.length ? labels.join(" + ") : "未定码事件";
}

export function sameSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((x, i) => x === sb[i]);
}

export function clipNumber(startSec: number): number {
  return Math.floor(Math.max(0, startSec) / 300) + 1;
}

export function clipLabel(state: AppState): string {
  if (!(state.end > state.start)) return "未选段";
  return `片段 ${pad2(clipNumber(state.start))}`;
}

/** 只导出已确认的学生事件；按原片开始时刻与事件 ID 排序 */
export function reviewStatus(e: EventItem): Exclude<EventStatus,'deferred'> {
  return e.phase_conflict || e.evidence_conflict || e.status==="deferred" ? "pending" : e.status;
}

export function confirmedStudentEvents(state: AppState): EventItem[] {
  return state.events
    .filter((e) => reviewStatus(e) === "confirmed" && (e.final_actor || e.actor) === "student")
    .sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));
}

export function exportSignature(state: AppState): string {
  const rows = confirmedStudentEvents(state).map((e) => [
    e.id,
    e.revision,
    e.start,
    e.end,
    (e.final_actor || e.actor),
    e.final_codes.join("|"),
    e.refs.join("|"),
  ]);
  return JSON.stringify({ session: state.id, student: state.student, rows });
}

export function isUntimedEvent(e: { start: number; end: number }): boolean {
  return e.start === 0 && e.end === 0;
}

export function fmtEventTime(ms: number, untimed = false, withMs = false): string {
  return untimed ? "未标注时间" : fmtTime(ms, withMs);
}

export function deriveSessionStatus(state: AppState): { label: string; tone: "green" | "amber" | "gray" | "blue" } {
  if (!(state.end > state.start)) return { label: "待选段", tone: "amber" };
  if (state.events.length === 0) return { label: "待运行", tone: "amber" };
  if (state.events.some((e) => reviewStatus(e) === "pending")) return { label: "有草稿", tone: "amber" };
  return { label: "已复核", tone: "green" };
}

export function lastEventStorageKey(sessionId: string): string {
  return `xingji:last-event:${sessionId || "default"}`;
}

export function readLastEventId(sessionId: string): string | null {
  try {
    return window.localStorage.getItem(lastEventStorageKey(sessionId));
  } catch {
    return null;
  }
}

export function writeLastEventId(sessionId: string, eventId: string): void {
  try {
    window.localStorage.setItem(lastEventStorageKey(sessionId), eventId);
  } catch {
    /* 忽略本地存储不可用 */
  }
}

export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuote = false;
  const src = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (inQuote) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuote = false;
        }
      } else {
        cell += c;
      }
    } else if (c === '"') {
      inQuote = true;
    } else if (c === ",") {
      row.push(cell);
      cell = "";
    } else if (c === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else if (c === "\r") {
      // skip
    } else {
      cell += c;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((x) => x.trim() !== ""));
}

export interface CsvBookPreview {
  rows: CodeItem[];
  errors: string[];
  total: number;
  header: string[];
}

const HEADER_ALIASES: Record<string, string[]> = {
  id: ["id", "编号", "编码", "指标编号", "代码"],
  label: ["label", "名称", "指标", "指标名称", "编码名称"],
  definition: ["definition", "定义", "操作性定义"],
  inclusion_guidance: ["inclusion_guidance", "纳入", "纳入条件", "纳入标准"],
  exclusion_guidance: ["exclusion_guidance", "排除", "排除条件", "排除标准"],
  examples: ["examples", "正例", "示例"],
  counterexamples: ["counterexamples", "反例", "反例说明"],
};

export function previewBookCsv(text: string): CsvBookPreview {
  const raw = parseCsv(text);
  const errors: string[] = [];
  if (raw.length === 0) return { rows: [], errors: ["文件为空，未找到表头"], total: 0, header: [] };
  const header = raw[0].map((h) => h.trim().toLowerCase());
  const idx: Record<string, number> = {};
  for (const [key, aliases] of Object.entries(HEADER_ALIASES)) {
    const found = header.findIndex((h) => aliases.includes(h));
    if (found >= 0) idx[key] = found;
  }
  const missing = (["id", "label", "definition"] as const).filter((k) => idx[k] === undefined);
  if (missing.length) {
    const names: Record<string, string> = { id: "编号", label: "名称", definition: "定义" };
    errors.push(`缺少必需列：${missing.map((k) => names[k]).join("、")}（第 1 行表头）`);
  }
  const rows: CodeItem[] = [];
  const seen = new Map<string, number>();
  for (let i = 1; i < raw.length; i++) {
    const r = raw[i];
    const line = i + 1;
    const get = (key: string): string => (idx[key] === undefined ? "" : (r[idx[key]] ?? "").trim());
    const id = get("id");
    const label = get("label");
    const definition = get("definition");
    if (missing.length === 0) {
      if (!id) errors.push(`第 ${line} 行：缺少编号`);
      if (!label) errors.push(`第 ${line} 行：缺少名称`);
      if (!definition) errors.push(`第 ${line} 行：缺少定义`);
      if (id) {
        if (seen.has(id)) errors.push(`第 ${line} 行：编号 ${id} 与第 ${seen.get(id)} 行重复`);
        else seen.set(id, line);
      }
    }
    rows.push({
      id,
      label,
      definition,
      inclusion_guidance: get("inclusion_guidance"),
      exclusion_guidance: get("exclusion_guidance"),
      examples: get("examples"),
      counterexamples: get("counterexamples"),
    });
  }
  if (raw.length === 1) errors.push("只有表头，没有编码行");
  return { rows, errors, total: rows.length, header: raw[0].map((h) => h.trim()) };
}

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export function shortText(text: string, max = 10): string {
  const t = text.replace(/\s+/g, "");
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

// Follow the same phase boundaries as analysis_service.phase_for. Times are milliseconds.
export function videoRanges(state: AppState, selected = false) {
  const duration = Math.round(state.duration * 1000);
  const ranges: {start:number; end:number; phase:string}[] = [];
  const add = (start:number,end:number,phase:string) => {
    if (phase === "exclude") return;
    for (let a=start; a<end; a+=600000) {
      ranges.push({start:a,end:Math.min(a+600000,end),phase});
    }
  };
  const lo=selected?Math.round(state.start*1000):0;
  const hi=selected?Math.min(duration,Math.round(state.end*1000)):duration;
  let cursor=lo;
  for (const [a,b,label] of state.workspace.filters.segments || []) {
    if(b<=lo)continue;
    if(a>=hi)break;
    const left=Math.max(a,lo);
    add(cursor,left,"task");
    cursor=Math.min(b,hi);
    add(left,cursor,label);
  }
  add(cursor,hi,"task");
  return ranges;
}

export function analysisReturn(session:string, params:URLSearchParams) {
  if(!session || params.get("fromAnalysis")!==session) return "";
  const back = new URLSearchParams();
  if(params.get("full")===session) back.set("full",session);
  if(params.get("extract")==="1") back.set("extract","1");
  return back.size ? "runs?"+back : "runs";
}

// Keep per-recording navigation in this tab only. No student names or evidence.
export type AnalysisMode = "assist" | "extract" | "manual";
export function reviewPosition(state: AppState, event: EventItem) {
  if (isUntimedEvent(event)) return "untimed";
  const start = Math.round(state.start * 1000), end = Math.round(state.end * 1000);
  if (event.start >= start && event.start < end && event.end <= end) return "inside";
  return event.start < end && event.end > start ? "crossing" : "outside";
}

export function reviewRecords(state: AppState, whole:boolean, manual=false) {
  return state.events.filter(e=>(!manual || e.origin!=="auto") &&
    (whole || state.end<=state.start || reviewPosition(state,e)==="inside"));
}

// A new recording has a suggested duration even before anyone saves a selection.
export function hasSavedSelection(state: AppState) {
  const {start_ms,end_ms}=state.workspace.filters;
  return state.end>state.start && (state.demo || (start_ms===Math.round(state.start*1000) &&
    end_ms===Math.round(state.end*1000)));
}

export function reviewWhole(state: AppState, params:URLSearchParams) {
  if (params.has("all")) return params.get("all")==="1";
  return new URLSearchParams(analysisPath(state,"review").split("?")[1]).get("all")==="1";
}

export function rememberAnalysis(id:string, whole:boolean, mode:AnalysisMode) {
  if (!id) return;
  try { sessionStorage.setItem("analysis:"+id, (whole?"full":"clip")+":"+mode) } catch {}
}
export function studentPath(task:string,ref?:{set_id:string;unit:string}) {
  return "student?"+new URLSearchParams({task,...(ref?{ref:ref.set_id+"."+ref.unit}:{})});
}

export function analysisPath(state:AppState, page:"runs"|"review"|"export"|"choose", full?:boolean, mode?:AnalysisMode) {
  let stored = "";
  try { stored = sessionStorage.getItem("analysis:"+state.id) || "" } catch {}
  const [scope,previous]=stored.split(":");
  const useReview = page==="review" || page==="export";
  const defaultFull = scope==="full" || (scope!=="clip" && (!useReview || !hasSavedSelection(state)));
  const whole=full ?? (defaultFull || state.end<=state.start);
  const method=mode ?? previous;
  const id=encodeURIComponent(state.id);
  if(page==="export") return whole?"export":"export?clip="+id;
  const review=page==="review";
  const query=new URLSearchParams();
  if(review) query.set("all",whole?"1":"0");
  else if(page==="choose") query.set("analysis","1");
  else if(whole) query.set("full",state.id);
  if(method==="manual") query.set("manual","1");
  if(method==="extract") query.set(review?"independent":"extract","1");
  return (review?"review":"runs")+(query.size?"?"+query:"");
}

export type VideoSpan = {start:number;end:number;phase:string};
export type Coverage = {spans:[number,number,string][]; unknown:number; other:number; coverage_key:string};

// Repartition at the end of each gap, not at obsolete batch boundaries.
export function coverageParts(parts:VideoSpan[], spans:Coverage["spans"]) {
  const covered:VideoSpan[]=[], gaps:VideoSpan[]=[];
  function push(list:VideoSpan[],start:number,end:number,phase:string) {
    const prev=list[list.length-1];
    if(prev?.end===start && prev.phase===phase) prev.end=end;
    else list.push({start,end,phase});
  }
  const ordered=[...spans].sort((a,b)=>a[0]-b[0]);
  for(const {start,end,phase} of parts){
    let t=start;
    for(const [a,b,p] of ordered){
      if(a>=end) break;
      if(b<=t || p!==phase) continue;
      if(a>t)push(gaps,t,a,phase);
      push(covered,Math.max(t,a),Math.min(b,end),phase);
      t=Math.min(end,b);
      if(t===end)break;
    }
    if(t<end)push(gaps,t,end,phase);
  }
  const missing:VideoSpan[]=[];
  for(const {start,end,phase} of gaps){
    for(let a=start;a<end;a+=600000)missing.push({start:a,end:Math.min(a+600000,end),phase});
  }
  const length=(items:VideoSpan[])=>items.reduce((sum,p)=>sum+p.end-p.start,0);
  return {covered,missing,used:length(covered),remaining:length(gaps)};
}

export type ReviewPoint={start:number;end:number;whole:boolean;cursor:number;event:string|null;method:AnalysisMode};
export function reviewKey(state:AppState) {
  return ["bench",state.project_id,state.student_id,state.id,state.reviewer_id].join(":");
}
export function recordingVersion(state:AppState){
  const file=state.files.find(f=>f.kind==="video" && f.state==="ready");
  return file ? [file.media_id,file.sha256,file.archive_revision,state.duration].join(":") : "";
}
export function reviewPoint(state:AppState,back=false):ReviewPoint|null {
  try {
    const saved=JSON.parse(localStorage.getItem(reviewKey(state)+(back?":back":""))||"null");
    const limit=Math.round(state.duration*1000);
    if(!saved || !saved.version || saved.version!==recordingVersion(state) ||
      ![saved.cursor,saved.start,saved.end].every(Number.isSafeInteger) ||
      saved.start<0 || saved.end>limit || saved.start>=saved.end || saved.cursor<saved.start || saved.cursor>saved.end ||
      !["assist","manual","extract"].includes(saved.method))return null;
    if(!back&&!saved.whole&&(saved.start!==Math.round(state.start*1000)||saved.end!==Math.round(state.end*1000)))return null;
    return saved;
  } catch {return null}
}
export function savePoint(state:AppState,point:ReviewPoint,back=false) {
  const version=recordingVersion(state);
  if(!version||state.demo)return;
  try { localStorage.setItem(reviewKey(state)+(back?":back":""),JSON.stringify({...point,version})) } catch {}
}
export function resumePath(state:AppState) {
  const point=reviewPoint(state);
  if(point)return analysisPath(state,"review",point.whole,point.method);
  if(state.events.length)return analysisPath(state,"review");
  return recordingVersion(state)?analysisPath(state,"runs"):state.evidence.length?"transcript":"sources";
}
