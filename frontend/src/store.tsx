import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { getState, postJsonRaw } from "./api/client";
import { normalizeState, type AppState, type EventItem } from "./types";
import { Modal } from "./components/Modal";

export type RoutePath =
  | "home"
  | "sources"
  | "transcript"
  | "clips"
  | "codebook"
  | "models"
  | "settings"
  | "student"
  | "runs"
  | "prepare"
  | "units"
  | "agreement"
  | "review"
  | "export";

const ROUTES: RoutePath[] = ["home", "sources", "transcript", "clips", "codebook", "models", "settings", "student", "runs", "prepare", "units", "agreement", "review", "export"];

export interface RouteInfo {
  path: RoutePath;
  params: URLSearchParams;
}

export interface DirtyGuard {
  message: string;
  saveLabel?: string;
  onSave?: () => Promise<boolean>;
  onDiscard?: () => void;
}

interface ToastItem {
  id: number;
  message: string;
  tone: "ok" | "err" | "info";
}

interface AppContextValue {
  studentLabel: string;
  hidden: boolean;
  setHidden: (hidden: boolean) => void;
  state: AppState | null;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  applyState: (raw: unknown) => void;
  acceptDraft: (session:string, reviewer:string|undefined, id:string, draft:NonNullable<EventItem["draft"]>)=>void;
  toast: (message: string, tone?: ToastItem["tone"]) => void;
  route: RouteInfo;
  navigate: (to: string, opts?: { replace?: boolean; force?: boolean }) => void;
  setGuard: (g: DirtyGuard | null) => void;
}

const AppContext = createContext<AppContextValue | null>(null);

function parseLocation(): RouteInfo {
  let raw = window.location.hash.replace(/^#\/?/, "");
  if (!raw) {
    const pathname = window.location.pathname.replace(/^\/+/, "");
    raw = pathname;
  }
  const [p, q] = raw.split("?");
  const path = (ROUTES.includes(p as RoutePath) ? p : "home") as RoutePath;
  return { path, params: new URLSearchParams(q || "") };
}

function routeToHash(route: RouteInfo): string {
  const q = route.params.toString();
  return `#/${route.path}${q ? `?${q}` : ""}`;
}

function splitTarget(to: string): { path: RoutePath; hash: string } {
  const clean = to.replace(/^#?\/?/, "");
  const [p, q] = clean.split("?");
  const path = (ROUTES.includes(p as RoutePath) ? p : "home") as RoutePath;
  return { path, hash: `#/${path}${q ? `?${q}` : ""}` };
}

export function AppProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AppState | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [route, setRoute] = useState<RouteInfo>(() => parseLocation());
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  const [hidden,setHidden] = useState(false);
  const [display,setDisplay] = useState<{key:string; name:string}>();
  const project = state?.project_id;
  const student = state?.student_id;
  const alias = state?.student || "未编号";
  const selected = route.path==="home" && route.params.get("project");
  const showName = !hidden && !state?.demo && state?.id && (!selected || selected===project)
    && route.path!=="export" && !(route.path==="home" && route.params.get("tab")==="analysis");
  const key = showName && project && (student || state?.student)
    ? JSON.stringify([project,student,alias]) : "";
  useEffect(() => {
    setDisplay(undefined);
    if (!key || !project) return;
    let active = true;
    postJsonRaw<{student_id:string; alias:string; name:string|null}[]>(
      "/api/v1/projects/"+encodeURIComponent(project)+"/students/identities", {}
    ).then(rows => {
      const name = rows.find(row => student ? row.student_id===student : row.alias===alias)?.name;
      if (active && name) setDisplay({key,name});
    }).catch(() => { /* 名单不可用时仍可按原编号处理材料。 */ });
    return () => { active=false };
  }, [key,project,student,alias]);
  const studentLabel = key && display?.key===key ? `${display.name}（${alias}）` : alias;
  const routeRef = useRef(route);
  routeRef.current = route;
  const guardRef = useRef<DirtyGuard | null>(null);
  const pendingRef = useRef<{ hash: string; replace?: boolean } | null>(null);
  const [leaveOpen, setLeaveOpen] = useState(false);
  const [leaveSaving, setLeaveSaving] = useState(false);
  const toastSeq = useRef(0);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const next = await getState();
      setState(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : "读取工作区状态失败");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const applyState = useCallback((raw: unknown) => {
    setState(normalizeState(raw));
  }, []);

  const acceptDraft = useCallback<AppContextValue["acceptDraft"]>((session,reviewer,id,draft)=>{
    setState(prev=>{
      if(!prev||prev.id!==session||prev.reviewer_id!==reviewer)return prev;
      return {...prev,events:prev.events.map(event=>
        event.id===id && event.revision===draft.base_revision &&
        (event.draft?.draft_version||0)===draft.draft_version-1 ? {...event,draft} : event)};
    });
  },[]);

  const toast = useCallback((message: string, tone: ToastItem["tone"] = "ok") => {
    const id = ++toastSeq.current;
    setToasts((prev) => [...prev.slice(-3), { id, message, tone }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 3600);
  }, []);

  const go = useCallback((to: string, replace?: boolean) => {
    const { hash } = splitTarget(to);
    try {
      if (replace) window.history.replaceState(null, "", hash);
      else window.history.pushState(null, "", hash);
    } catch {
      window.location.hash = hash;
    }
    setRoute(parseLocation());
  }, []);

  const navigate = useCallback(
    (to: string, opts?: { replace?: boolean; force?: boolean }) => {
      if (guardRef.current && !opts?.force) {
        pendingRef.current = { hash: splitTarget(to).hash, replace: opts?.replace };
        setLeaveOpen(true);
        return;
      }
      go(to, opts?.replace);
    },
    [go],
  );

  const setGuard = useCallback((g: DirtyGuard | null) => {
    guardRef.current = g;
  }, []);

  // 浏览器前进/后退
  useEffect(() => {
    const onPop = () => {
      const next = parseLocation();
      if (guardRef.current) {
        const currentHash = routeToHash(routeRef.current);
        try {
          window.history.pushState(null, "", currentHash);
        } catch {
          /* ignore */
        }
        pendingRef.current = { hash: routeToHash(next) };
        setLeaveOpen(true);
        return;
      }
      setRoute(next);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  // 刷新/关闭标签页提示
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (guardRef.current) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, []);

  const finishLeave = () => {
    const pending = pendingRef.current;
    pendingRef.current = null;
    guardRef.current = null;
    setLeaveOpen(false);
    setLeaveSaving(false);
    if (pending) go(pending.hash, pending.replace);
  };

  const handleLeaveSave = async () => {
    const guard = guardRef.current;
    if (!guard?.onSave) return;
    setLeaveSaving(true);
    let ok = false;
    try {
      ok = await guard.onSave();
    } catch {
      ok = false;
    }
    setLeaveSaving(false);
    if (ok) {
      finishLeave();
    } else {
      // 保存失败：关闭弹窗，留在原页并保留现场
      pendingRef.current = null;
      setLeaveOpen(false);
    }
  };

  const handleLeaveDiscard = () => {
    const guard = guardRef.current;
    try {
      guard?.onDiscard?.();
    } catch {
      /* ignore */
    }
    finishLeave();
  };

  const value = useMemo<AppContextValue>(
    () => ({ state, studentLabel, hidden, setHidden, loading, error, refresh, applyState, acceptDraft, toast, route, navigate, setGuard }),
    [state, studentLabel, hidden, setHidden, loading, error, refresh, applyState, acceptDraft, toast, route, navigate, setGuard],
  );

  return (
    <AppContext.Provider value={value}>
      {children}

      <div className="toast-stack" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast toast-${t.tone}`} role="status">
            {t.message}
          </div>
        ))}
      </div>

      {leaveOpen ? (
        <Modal
          title="离开当前页面？"
          onClose={() => {
            if (leaveSaving) return;
            pendingRef.current = null;
            setLeaveOpen(false);
          }}
          busy={leaveSaving}
          width={460}
          footer={
            <div className="modal-actions">
              <button
                type="button"
                className="btn"
                disabled={leaveSaving}
                onClick={() => {
                  pendingRef.current = null;
                  setLeaveOpen(false);
                }}
              >
                留在原页
              </button>
              <div className="modal-actions-right">
                <button type="button" className="btn btn-danger-ghost" disabled={leaveSaving} onClick={handleLeaveDiscard}>
                  放弃修改并离开
                </button>
                {guardRef.current?.onSave ? (
                  <button type="button" className="btn btn-primary" disabled={leaveSaving} onClick={() => void handleLeaveSave()}>
                    {leaveSaving ? "正在保存…" : guardRef.current.saveLabel || "保存并离开"}
                  </button>
                ) : null}
              </div>
            </div>
          }
        >
          <p className="leave-text">{guardRef.current?.message || "当前页面的修改尚未保存，离开将丢失修改。"}</p>
        </Modal>
      ) : null}
    </AppContext.Provider>
  );
}

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error("useApp 必须在 AppProvider 内使用");
  return ctx;
}
