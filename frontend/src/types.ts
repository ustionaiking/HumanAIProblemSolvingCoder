export type Actor = "student" | "ai" | "researcher" | "unknown";
export type EventStatus = "pending" | "confirmed" | "excluded" | "deferred";

export interface FileItem {
  sha256?: string;
  archive_revision?: number;
  linked_to_event?: boolean;
  delete_reason?: string;
  manual_start_ms?: number;
  name: string;
  kind: string;
  size: number;
  media_id?: string;
  state?: string;
  duration_ms?:number;
  offset_ms?: number;
  aligned?: boolean;
  storage_mode?: string;
  external?: boolean;
}

export interface WorkspaceSettings {
  media_save_mode: "reference" | "copy";
  clip_default_minutes: number;
  review_default_scope: "all" | "sample" | "custom";
  missed_check_enabled: boolean;
  backup_include_media: boolean;
  ui_density: "comfortable" | "compact";
}

export interface CodeItem {
  id: string;
  label: string;
  definition: string;
  inclusion_guidance: string;
  exclusion_guidance: string;
  examples: string;
  counterexamples: string;
  parent_id?: string;
}

export interface EventItem {
  id: string;
  actor: Actor;
  start: number;
  end: number;
  codes: string[];
  refs: string[];
  status: EventStatus;
  final_codes: string[];
  note: string;
  revision: number;
  final_actor: string;
  reason: string;
  description?: string;
  final_description?: string;
  decision?: string;
  error_type?: string;
  evidence_conflict?: boolean;
  phase_conflict?: boolean;
  overlaps?: string[];
  ordinal?: number;
  generation?: number;
  point?: boolean;
  phase: string;
  method: string;
  draft?: {draft_version:number; updated_at:string; base_revision:number; form:{draft_reason?:string;actor?:Actor; codes?:string[]; note?:string; description?:string; error_type?:string; independent?:boolean}};
  book_version: string;
  origin: string;
}

export interface EvidenceItem {
  id: string;
  kind: "screen" | "audio" | "chat";
  actor: string;
  t: number;
  text: string;
  /** 证据自身时长（毫秒）；>0 表示带时间定位，0 可能是无时间文本或未知时长 */
  dur: number;
  media_id?:string;
  /** 来源说明：上传文件名 / 本机 Whisper 转写 / 屏幕 OCR / 手工补录 */
  source: string;
  /** 来源类别：srt / txt / whisper / ocr / manual */
  origin: string;
}

export type RecognizeKind = "transcribe" | "ocr";

export interface RecognizeStatus {
  running: boolean;
  session: string;
  stage: string;
  detail: string;
  error: string;
  added: number;
  finished: number;
  /** 每类识别各自的结果；失败一类不影响其他类别（旧版后端没有该字段时为空对象）。 */
  results: Partial<Record<RecognizeKind, { ok: boolean; added: number; reason: string }>>;
  available: Record<RecognizeKind, { ok: boolean; reason: string }>;
  run_id?: string;
  state?: string;
  failed_chunks?: { chunk_no: number; branch: string; error: string }[];
}

export interface SessionBrief {
  task?:string;
  take_no?:number;
  id: string;
  project: string;
  student: string;
}

export interface WorkspaceState {
  route: string;
  evidence_id: string | null;
  cursor_ms: number | null;
  filters: { phase?:string; segments?:[number, number, string][]; start_ms?: number; end_ms?: number; actor?: string; source?: string; query?: string };
}

export interface AppState {
  reviewer_id?: string;
  take_no?: number;
  created_event_id?: string;
  project: string;
  project_id?: string;
  student_id?: string;
  active_book?:string;
  policy?:{name?:string;label_mode?:string;exclusive_groups?:string[][]};
  review_default_scope?: string;
  task?:string;
  student: string;
  demo: boolean;
  media: boolean;
  duration: number;
  start: number;
  end: number;
  files: FileItem[];
  deleted_files: FileItem[];
  book: CodeItem[];
  events: EventItem[];
  evidence: EvidenceItem[];
  model: string;
  ready: boolean;
  sessions: SessionBrief[];
  id: string;
  workspace: WorkspaceState;
  /** 空库时为 true；由用户主动新建项目或载入演示。 */
  empty?: boolean;
}

const str = (v: unknown, d = ""): string => (typeof v === "string" ? v : v == null ? d : String(v));
const num = (v: unknown, d = 0): number => {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : d;
};
const strArr = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];

function normActor(v: unknown): Actor {
  return v === "student" || v === "ai" || v === "researcher" ? v : "unknown";
}

function normStatus(v: unknown): EventStatus {
  return v === "confirmed" || v === "excluded" || v === "deferred" ? v : "pending";
}

/** 把后端返回的 state 归一化，避免缺字段导致界面崩溃。 */
export function normalizeState(raw: unknown): AppState {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const normalizeFiles = (value: unknown): FileItem[] => Array.isArray(value)
    ? value.map((f) => {
        const x = (f && typeof f === "object" ? f : {}) as Record<string, unknown>;
        return {
          name: str(x.name),
          kind: str(x.kind),
          size: num(x.size),
          sha256: str(x.sha256),
          media_id: str(x.media_id) || undefined,
          archive_revision: num(x.archive_revision),
          linked_to_event: x.linked_to_event === true,
          delete_reason: str(x.delete_reason),
          manual_start_ms: typeof x.manual_start_ms==="number" ? x.manual_start_ms : undefined,
          state: str(x.state) || undefined,
          duration_ms:num(x.duration_ms),offset_ms: num(x.offset_ms),aligned:x.aligned===true,
          storage_mode: str(x.storage_mode) || "project",
          external: x.external === true,
        };
      })
    : [];
  const book: CodeItem[] = Array.isArray(r.book)
    ? r.book.map((b) => {
        const x = (b && typeof b === "object" ? b : {}) as Record<string, unknown>;
        return {
          id: str(x.id),
          label: str(x.label),
          definition: str(x.definition),
          inclusion_guidance: str(x.inclusion_guidance),
          exclusion_guidance: str(x.exclusion_guidance),
          examples: str(x.examples),
          ...x, parent_id:str(x.parent_id),
          counterexamples: str(x.counterexamples),
        };
      })
    : [];
  const events: EventItem[] = Array.isArray(r.events)
    ? r.events.map((e) => {
        const x = (e && typeof e === "object" ? e : {}) as Record<string, unknown>;
        return {
          id: str(x.id),
          actor: normActor(x.actor),
          start: num(x.start),
          end: num(x.end),
          codes: strArr(x.codes),
          refs: strArr(x.refs),
          status: normStatus(x.status),
          final_codes: strArr(x.final_codes),
          note: str(x.note),
          revision: num(x.revision),
          final_actor: str(x.final_actor),
          final_description:typeof x.final_description==="string"?x.final_description:undefined,
          ordinal:typeof x.ordinal==="number" && Number.isSafeInteger(x.ordinal) && x.ordinal>=0 ? x.ordinal : undefined,
          decision:str(x.decision), error_type:str(x.error_type), overlaps:strArr(x.overlaps), generation:num(x.generation),
          description:str(x.description), point:!!x.point, reason:str(x.reason), method:str(x.method), phase:str(x.phase,"task"),
          evidence_conflict:x.evidence_conflict === true, phase_conflict:x.phase_conflict === true,
          origin:str(x.origin), book_version:str(x.book_version), draft:x.draft as EventItem["draft"],
        };
      })
    : [];
  const evidence: EvidenceItem[] = Array.isArray(r.evidence)
    ? r.evidence.map((e) => {
        const x = (e && typeof e === "object" ? e : {}) as Record<string, unknown>;
        const k = x.kind === "screen" || x.kind === "audio" || x.kind === "chat" ? x.kind : "chat";
        return {
          id: str(x.id),
          kind: k,
          actor: str(x.actor, "unknown"),
          t: num(x.t),
          text: str(x.text),
          dur: num(x.dur),
          source: str(x.source),
          origin: str(x.origin),media_id:str(x.media_id),
        };
      })
    : [];
  const sessions: SessionBrief[] = Array.isArray(r.sessions)
    ? r.sessions.map((s) => {
        const x = (s && typeof s === "object" ? s : {}) as Record<string, unknown>;
        return { id: str(x.id), project: str(x.project), student: str(x.student), task:str(x.task), take_no:num(x.take_no,1) };
      })
    : [];
  const w = (r.workspace && typeof r.workspace === "object" ? r.workspace : {}) as Record<string, unknown>;
  const wf = (w.filters && typeof w.filters === "object" ? w.filters : {}) as Record<string, unknown>;
  const workspace: WorkspaceState = {
    route: str(w.route, "home"),
    evidence_id: typeof w.evidence_id === "string" && w.evidence_id ? w.evidence_id : null,
    cursor_ms: typeof w.cursor_ms === "number" && Number.isFinite(w.cursor_ms) ? w.cursor_ms : null,
    filters: {
      phase:str(wf.phase,"task"), segments:Array.isArray(wf.segments)?wf.segments:[],
      start_ms: typeof wf.start_ms === "number" ? wf.start_ms : undefined,
      end_ms: typeof wf.end_ms === "number" ? wf.end_ms : undefined,
      actor: str(wf.actor), source: str(wf.source), query: str(wf.query),
    },
  };
  return {
    reviewer_id:str(r.reviewer_id),take_no:num(r.take_no),
    project: str(r.project),
    policy:r.policy as AppState["policy"], active_book:str(r.active_book), task:str(r.task), review_default_scope:str(r.review_default_scope,"all"),
    student_id: str(r.student_id) || undefined,
    project_id: str(r.project_id) || undefined,
    student: str(r.student),
    demo: Boolean(r.demo),
    media: Boolean(r.media),
    duration: num(r.duration),
    start: num(r.start),
    end: num(r.end),
    files: normalizeFiles(r.files),
    deleted_files: normalizeFiles(r.deleted_files),
    book,
    events,
    evidence,
    model: str(r.model),
    ready: Boolean(r.ready),
    sessions,
    id: str(r.id),
    created_event_id: str(r.created_event_id) || undefined,
    workspace,
    empty: Boolean(r.empty),
  };
}
