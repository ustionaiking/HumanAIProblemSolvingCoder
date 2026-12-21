import { normalizeState, type AppState } from "../types";

export class ApiError extends Error {
  status: number;
  details: Record<string, unknown>;
  constructor(message: string, status = 0, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.details = details;
  }
}

async function readError(res: Response): Promise<{ message: string; details: Record<string, unknown> }> {
  try {
    const text = await res.text();
    if (!text) return { message: `请求失败（HTTP ${res.status}）`, details: {} };
    try {
      const data = JSON.parse(text) as { error?: unknown; detail?: unknown; message?: unknown };
      const msg = data.error ?? data.message ?? data.detail;
      if (typeof msg === "string" && msg.trim()) return { message: msg, details: data as Record<string, unknown> };
    } catch {
      /* 非 JSON */
    }
    return { message: text.length > 240 ? `${text.slice(0, 240)}…` : text, details: {} };
  } catch {
    return { message: `请求失败（HTTP ${res.status}）`, details: {} };
  }
}

async function request(url: string, init?: RequestInit): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(url, init);
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    throw new ApiError(`无法连接本机服务，请确认后端已启动后重试。${msg ? `（${msg}）` : ""}`, 0);
  }
  if (!res.ok) {
    if (res.status === 405) {
      const operation = url.endsWith("/delete") ? "删除" : url.endsWith("/restore") ? "恢复" : "操作";
      throw new ApiError(`${operation}未执行。当前服务不支持此请求。请保存工作，等任务结束后停止原行迹服务，重新启动并刷新页面。`, 405);
    }
    const failure = await readError(res);
    throw new ApiError(failure.message, res.status, failure.details);
  }
  return res;
}

async function parseState(res: Response): Promise<AppState> {
  let data: unknown;
  try {
    data = await res.json();
  } catch {
    throw new ApiError("服务返回的不是有效 JSON。", res.status);
  }
  return normalizeState(data);
}

export async function getState(): Promise<AppState> {
  const res = await request("/api/state", { headers: { Accept: "application/json" }, cache: "no-store" });
  return parseState(res);
}

/** 读取非 state 的 JSON 接口（如本机识别状态）。 */
export async function getJson<T>(path: string): Promise<T> {
  const res = await request(path, { headers: { Accept: "application/json" }, cache: "no-store" });
  return (await res.json()) as T;
}

/** 带 X-Xingji 头的 POST，返回非 state 的 JSON。 */
export async function postJsonRaw<T>(path: string, body: unknown): Promise<T> {
  const res = await request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json", "X-Xingji": "1", "X-Request-Id": crypto.randomUUID() },
    body: JSON.stringify(body ?? {}),
  });
  return (await res.json()) as T;
}

/** V1 写接口：自动携带防重放请求编号。 */
export async function putJsonRaw<T>(path: string, body: unknown): Promise<T> {
  const init:RequestInit={
    method: "PUT",
    headers: { "Content-Type": "application/json", Accept: "application/json", "X-Xingji": "1", "X-Request-Id": crypto.randomUUID() },
    body: JSON.stringify(body ?? {}),
  };
  if(!/^\/api\/v1\/sessions\/[^/]+\/(events|evidence)\/[^/]+\/draft$/.test(path)){
    return (await (await request(path,init)).json()) as T;
  }
  // Only local personal drafts support this replay. Preserve the exact body and request ID.
  for(let attempt=0;attempt<2;attempt++){
    const controller=new AbortController();
    const timer=setTimeout(()=>controller.abort(),12000);
    try {
      const response=await request(path,{...init,signal:controller.signal});
      return await response.json() as T;
    } catch(err) {
      if(!controller.signal.aborted && !(err instanceof ApiError && [0,503].includes(err.status)))throw err;
    } finally {
      clearTimeout(timer);
    }
  }
  throw new ApiError("尚未收到草稿保存确认。请保留此页，检查本机服务后重试。",0);
}

export async function postJson(path: string, body: unknown): Promise<AppState> {
  const res = await request(path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-Xingji": "1",
    },
    body: JSON.stringify(body ?? {}),
  });
  return parseState(res);
}

/** 上传原始字节（单个文件）。文件名通过查询参数传入。 */
export async function uploadPreview<T>(path: string, file: File): Promise<T> {
  const response = await request(path, {method:"POST", body:file,
    headers:{"X-Xingji":"1","X-Request-Id":crypto.randomUUID(),"Content-Type":"application/octet-stream"}});
  return response.json();
}

export async function postRaw(path: string, file: Blob, filename?: string): Promise<AppState> {
  const sep = path.includes("?") ? "&" : "?";
  const url = filename ? `${path}${sep}name=${encodeURIComponent(filename)}` : path;
  const res = await request(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/octet-stream",
      Accept: "application/json",
      "X-Xingji": "1",
    },
    body: file,
  });
  return parseState(res);
}

export function mediaUrl(sessionId: string): string {
  return `/api/media?session=${encodeURIComponent(sessionId)}`;
}

export interface DownloadedFile {
  blob: Blob;
  filename: string;
}

function filenameFromDisposition(header: string | null): string | null {
  if (!header) return null;
  const star = /filename\*\s*=\s*(?:UTF-8'')?([^;]+)/i.exec(header);
  if (star?.[1]) {
    try {
      return decodeURIComponent(star[1].trim().replace(/^"|"$/g, ""));
    } catch {
      return star[1].trim().replace(/^"|"$/g, "");
    }
  }
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(header);
  return plain?.[1] ? plain[1].trim() : null;
}

export async function downloadFile(path: string, fallbackName: string): Promise<DownloadedFile> {
  const res = await request(path, { headers: { Accept: "*/*" }, cache: "no-store" });
  const blob = await res.blob();
  const filename = filenameFromDisposition(res.headers.get("Content-Disposition")) || fallbackName;
  return { blob, filename };
}

export async function uploadRoster<T>(path:string,file:File,token?:string):Promise<T> {
  const res=await request(path,{method:"POST",body:file,cache:"no-store",headers:{
    "X-Xingji":"1","X-Request-Id":crypto.randomUUID(),
    ...(token?{"X-Roster-Preview":token}:{})
  }});
  return res.json() as Promise<T>;
}
