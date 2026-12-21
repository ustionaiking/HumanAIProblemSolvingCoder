"""行迹 V3 本地服务入口：同源提供 /api 与构建后的前端静态文件。"""
from __future__ import annotations

import csv
import io
import json
import mimetypes
import re
import threading
import time
import uuid
import zipfile
from pathlib import Path
from typing import Any, AsyncIterator
from urllib.parse import quote

from fastapi import FastAPI, Header, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles

from backend.services import books as books_mod
from backend.services import engine
from backend.integrations import local_media, recognize
from backend.errors import ApiError
from backend.storage.store import (
    LOCK,
    PROJECT_ROOT,
    delete_session,
    get_meta,
    init_db,
    list_sessions,
    load_session,
    save_session,
    session_dir,
    set_meta,
)

DIST_DIR = PROJECT_ROOT / "frontend" / "dist"
MAX_UPLOAD = 3 * 1024 * 1024 * 1024  # 3 GB
ALLOWED_UPLOAD = {"mp4": "video", "wav": "audio", "m4a": "audio", "txt": "text", "srt": "subtitle"}
MIME_BY_EXT = {"mp4": "video/mp4", "wav": "audio/wav", "m4a": "audio/mp4"}

app = FastAPI(title="行迹 V3 本地工作台", docs_url=None, redoc_url=None, openapi_url=None)


# ---------------------------------------------------------------------------
# 错误处理：统一返回 {"error": "..."}
# ---------------------------------------------------------------------------


@app.exception_handler(ApiError)
async def _api_error_handler(_request: Request, exc: ApiError) -> JSONResponse:
    return JSONResponse({"error": exc.message}, status_code=exc.status)


@app.exception_handler(RequestValidationError)
async def _validation_handler(_request: Request, _exc: RequestValidationError) -> JSONResponse:
    return JSONResponse({"error": "请求参数无效"}, status_code=422)


@app.exception_handler(Exception)
async def _unhandled_handler(_request: Request, exc: Exception) -> JSONResponse:
    return JSONResponse({"error": f"服务器内部错误：{type(exc).__name__}"}, status_code=500)


# ---------------------------------------------------------------------------
# 基础工具
# ---------------------------------------------------------------------------


def _ensure_ready() -> None:
    init_db()
    sessions = list_sessions()
    if not sessions:
        demo = engine.make_demo_session()
        save_session(demo)
        set_meta("current_session", demo["id"])
        return
    current = get_meta("current_session")
    if not current or not any(s["id"] == current for s in sessions):
        set_meta("current_session", sessions[0]["id"])


_ensure_ready()


def _current_session() -> dict[str, Any]:
    sid = get_meta("current_session")
    sess = load_session(sid) if sid else None
    if sess:
        return sess
    sessions = list_sessions()
    if not sessions:
        demo = engine.make_demo_session()
        save_session(demo)
        set_meta("current_session", demo["id"])
        return demo
    sess = load_session(sessions[0]["id"])
    if not sess:
        raise ApiError(500, "无法读取当前会话")
    set_meta("current_session", sessions[0]["id"])
    return sess


def _state_payload(sess: dict[str, Any]) -> dict[str, Any]:
    return engine.public_state(sess, list_sessions())


def _check_write(x_xingji: str | None) -> None:
    if x_xingji != "1":
        raise ApiError(400, "缺少 X-Xingji 请求头")


async def _json_body(request: Request) -> dict[str, Any]:
    try:
        raw = await request.body()
        if not raw:
            return {}
        data = json.loads(raw.decode("utf-8"))
    except Exception:
        raise ApiError(400, "请求体不是有效的 JSON")
    if not isinstance(data, dict):
        raise ApiError(400, "请求体必须是 JSON 对象")
    return data


def _num(value: Any, field: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ApiError(400, f"{field} 必须是数字")
    val = float(value)
    if val != val or val in (float("inf"), float("-inf")):
        raise ApiError(400, f"{field} 不是有效数字")
    return val


def _probe_duration(path: Path) -> float:
    try:
        result = local_media._run(
            [
                local_media.FFPROBE,
                "-v",
                "error",
                "-show_entries",
                "format=duration",
                "-of",
                "default=nw=1:nk=1",
                str(path),
            ],
            timeout=30,
        )
        if result.returncode == 0:
            value = float((result.stdout or "").strip().splitlines()[0])
            if value > 0:
                return value
    except Exception:
        pass
    return 0.0


def _safe_upload_name(name: str) -> tuple[str, str]:
    base = Path((name or "").replace("\\", "/")).name.strip()
    base = re.sub(r"[\x00-\x1f]", "", base)
    if not base or base in (".", ".."):
        raise ApiError(400, "缺少有效的文件名")
    if len(base) > 180:
        raise ApiError(400, "文件名过长（最多 180 字符）")
    ext = base.rsplit(".", 1)[-1].lower() if "." in base else ""
    if ext not in ALLOWED_UPLOAD:
        raise ApiError(400, "仅支持 MP4 / M4A / WAV / TXT / SRT 文件")
    return base, ext


# ---------------------------------------------------------------------------
# 状态 / 会话
# ---------------------------------------------------------------------------


@app.get("/api/health")
def health() -> dict[str, Any]:
    return {"ok": True, "time": time.time()}


@app.get("/api/state")
def get_state() -> dict[str, Any]:
    with LOCK:
        return _state_payload(_current_session())


@app.post("/api/new")
async def new_session(request: Request, x_xingji: str | None = Header(default=None, alias="X-Xingji")) -> dict[str, Any]:
    _check_write(x_xingji)
    body = await _json_body(request)
    project = body.get("project")
    student = body.get("student")
    if not isinstance(project, str) or not project.strip():
        raise ApiError(400, "请填写项目名称")
    if not isinstance(student, str) or not student.strip():
        raise ApiError(400, "请填写匿名学生编号")
    project = project.strip()
    student = student.strip()
    if len(project) > 80 or len(student) > 40:
        raise ApiError(400, "项目名称或学生编号过长")
    with LOCK:
        sessions = list_sessions()
        if any(s["project"] == project and s["student"] == student for s in sessions):
            raise ApiError(400, "该项目中已存在相同学生编号的会话，请直接切换或使用新的匿名编号")
        sess = engine.make_real_session(project, student)
        save_session(sess)
        set_meta("current_session", sess["id"])
        return _state_payload(sess)


@app.post("/api/switch")
async def switch_session(request: Request, x_xingji: str | None = Header(default=None, alias="X-Xingji")) -> dict[str, Any]:
    _check_write(x_xingji)
    body = await _json_body(request)
    sid = body.get("id")
    if not isinstance(sid, str) or not sid:
        raise ApiError(400, "缺少会话 id")
    with LOCK:
        sess = load_session(sid)
        if not sess:
            raise ApiError(404, "会话不存在")
        set_meta("current_session", sid)
        return _state_payload(sess)


@app.post("/api/demo")
async def load_demo(request: Request, x_xingji: str | None = Header(default=None, alias="X-Xingji")) -> dict[str, Any]:
    _check_write(x_xingji)
    await _json_body(request)
    with LOCK:
        sess = engine.make_demo_session()
        save_session(sess)
        set_meta("current_session", sess["id"])
        return _state_payload(sess)


# ---------------------------------------------------------------------------
# 选段 / 运行
# ---------------------------------------------------------------------------


@app.post("/api/clip")
async def set_clip(request: Request, x_xingji: str | None = Header(default=None, alias="X-Xingji")) -> dict[str, Any]:
    _check_write(x_xingji)
    body = await _json_body(request)
    start = _num(body.get("start"), "start")
    end = _num(body.get("end"), "end")
    with LOCK:
        sess = _current_session()
        duration = float(sess.get("duration") or 0)
        if duration <= 0:
            raise ApiError(400, "当前会话没有可用的原片时长，无法选段；纯文字材料可直接运行或人工补录")
        if start < 0 or end > duration + 0.001:
            raise ApiError(400, "选段超出原片范围")
        if start >= end:
            raise ApiError(400, "开始时间必须早于结束时间")
        if end - start > 600 + 0.001:
            raise ApiError(400, "单次选段不能超过 10 分钟")
        old_start = float(sess.get("start") or 0)
        old_end = float(sess.get("end") or 0)
        changed = abs(start - old_start) > 1e-6 or abs(end - old_end) > 1e-6
        new_start = round(start, 3)
        new_end = round(end, 3)
        if sess.get("demo"):
            if abs(new_start - engine.DEMO_CLIP_START) < 1e-6 and abs(new_end - engine.DEMO_CLIP_END) < 1e-6:
                engine.apply_demo_fixture(sess)
            else:
                sess["start"] = new_start
                sess["end"] = new_end
                if changed:
                    sess["events"] = []
                engine.refresh_ready(sess)
        else:
            sess["start"] = new_start
            sess["end"] = new_end
            if changed:
                sess["events"] = []
            engine.refresh_ready(sess)
        save_session(sess)
        return _state_payload(sess)


def _prepare_clip(sess: dict[str, Any]) -> str:
    """为当前选段生成一个本机裁片（可选步骤，失败不影响文字规则初筛）。"""
    start = float(sess.get("start") or 0)
    end = float(sess.get("end") or 0)
    duration = float(sess.get("duration") or 0)
    if duration <= 0 or not (end > start):
        return ""
    src_entry = None
    for f in sess.get("files") or []:
        if f.get("kind") == "video" and f.get("path"):
            src_entry = f
            break
    if src_entry is None:
        for f in sess.get("files") or []:
            if f.get("kind") == "audio" and f.get("path"):
                src_entry = f
                break
    if src_entry is None:
        return ""
    sid = sess["id"]
    base = session_dir(sid)
    src = (base / src_entry["path"]).resolve()
    try:
        src.relative_to(base.resolve())
    except Exception:
        return ""
    if not src.is_file():
        return ""
    ext = "mp4" if src_entry.get("kind") == "video" else ("wav" if src_entry.get("name", "").lower().endswith(".wav") else "m4a")
    clips_dir = base / "clips"
    clips_dir.mkdir(parents=True, exist_ok=True)
    out = clips_dir / f"clip_{int(round(start * 1000))}_{int(round(end * 1000))}.{ext}"
    if out.is_file() and out.stat().st_size > 0:
        return str(out.relative_to(base))
    tmp = clips_dir / f".{uuid.uuid4().hex}.{ext}"
    if ext == "mp4":
        cmd = [
            local_media.FFMPEG,
            "-nostdin",
            "-v",
            "error",
            "-y",
            "-ss",
            f"{start:.3f}",
            "-to",
            f"{end:.3f}",
            "-i",
            str(src),
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-crf",
            "28",
            "-c:a",
            "aac",
            "-b:a",
            "96k",
            "-movflags",
            "+faststart",
            str(tmp),
        ]
    elif ext == "wav":
        cmd = [
            local_media.FFMPEG,
            "-nostdin",
            "-v",
            "error",
            "-y",
            "-ss",
            f"{start:.3f}",
            "-to",
            f"{end:.3f}",
            "-i",
            str(src),
            "-vn",
            "-c:a",
            "pcm_s16le",
            str(tmp),
        ]
    else:
        cmd = [
            local_media.FFMPEG,
            "-nostdin",
            "-v",
            "error",
            "-y",
            "-ss",
            f"{start:.3f}",
            "-to",
            f"{end:.3f}",
            "-i",
            str(src),
            "-vn",
            "-c:a",
            "aac",
            "-b:a",
            "128k",
            str(tmp),
        ]
    try:
        result = local_media._run(cmd, timeout=300)
        if result.returncode == 0 and tmp.is_file() and tmp.stat().st_size > 0:
            tmp.replace(out)
            return str(out.relative_to(base))
    except Exception:
        pass
    try:
        if tmp.exists():
            tmp.unlink()
    except Exception:
        pass
    return ""


@app.post("/api/run")
async def run(request: Request, x_xingji: str | None = Header(default=None, alias="X-Xingji")) -> dict[str, Any]:
    _check_write(x_xingji)
    await _json_body(request)
    with LOCK:
        sess = _current_session()
        if sess.get("demo"):
            start = float(sess.get("start") or 0)
            end = float(sess.get("end") or 0)
            if abs(start - engine.DEMO_CLIP_START) > 1e-6 or abs(end - engine.DEMO_CLIP_END) > 1e-6:
                raise ApiError(400, "演示候选固定对应 05:00–10:00 选段，请先在「片段选择」确认第 02 段（05:00–10:00）后再运行演示")
            if not sess.get("events"):
                engine.apply_demo_fixture(sess)
            sess["model"] = "fixture"
            sess["ready"] = True
            save_session(sess)
            return _state_payload(sess)

        if not sess.get("book"):
            raise ApiError(400, "尚未导入并应用编码表，请先到「编码体系」导入编码表")
        duration = float(sess.get("duration") or 0)
        start = float(sess.get("start") or 0)
        end = float(sess.get("end") or 0)
        if duration > 0:
            if not (end > start and end <= duration + 0.01 and (end - start) <= 600 + 0.01):
                raise ApiError(400, "请先在「片段选择」确认有效选段（正区间且不超过 10 分钟）")
        elif not (sess.get("evidence") or []):
            raise ApiError(400, "当前会话没有可用于初筛的材料，请先到「研究材料」导入")

        clip_rel = _prepare_clip(sess)
        created = engine.prescreen(sess)
        sess["last_run"] = {
            "at": time.time(),
            "created": len(created),
            "clip": [start, end],
            "clip_file": clip_rel,
        }
        engine.refresh_ready(sess)
        save_session(sess)
        return _state_payload(sess)


# ---------------------------------------------------------------------------
# 本机识别（按需）：只处理当前选段裁片的 Whisper 转写 / 屏幕 OCR
# ---------------------------------------------------------------------------

RECOG_KINDS = ("transcribe", "ocr")
RECOG_LOCK = threading.Lock()
RECOG: dict[str, Any] = {
    "running": False, "session": "", "stage": "", "detail": "", "error": "", "added": 0, "finished": 0.0,
    # 每类识别各自的结果：{ok, added, reason}；失败一类不影响其他类别已识别的结果
    "results": {},
}
RECOG_LABEL = {"transcribe": "口述转写", "ocr": "屏幕文字识别"}
RECOG_ORIGIN = {"transcribe": "whisper", "ocr": "ocr"}




def _recog_status() -> dict[str, Any]:
    whisper_ok, whisper_why = recognize.whisper_status()
    ocr_ok, ocr_why = recognize.ocr_status()
    with RECOG_LOCK:
        snap = dict(RECOG)
    return {
        "running": bool(snap["running"]),
        "session": snap["session"],
        "stage": snap["stage"],
        "detail": snap["detail"],
        "error": snap["error"],
        "added": int(snap["added"]),
        "finished": float(snap["finished"]),
        "results": {k: dict(v) for k, v in (snap.get("results") or {}).items()},
        "available": {
            "transcribe": {"ok": whisper_ok, "reason": whisper_why},
            "ocr": {"ok": ocr_ok, "reason": ocr_why},
        },
    }


def _recog_update(**fields: Any) -> None:
    with RECOG_LOCK:
        RECOG.update(fields)


def _recog_replace_origin(sess: dict[str, Any], origins: set[str]) -> None:
    """同一来源重复识别时，替换上一轮尚未复核的机器候选与未被引用的机器证据；已复核记录保留。"""
    old_ids = {e.get("id") for e in sess.get("evidence") or [] if e.get("origin") in origins}
    if not old_ids:
        return
    events = [
        ev
        for ev in sess.get("events") or []
        if not (ev.get("auto") and ev.get("status") == "pending" and int(ev.get("revision") or 0) == 0 and set(ev.get("refs") or []) <= old_ids)
    ]
    referenced = {r for ev in events for r in (ev.get("refs") or [])}
    sess["events"] = events
    sess["evidence"] = [e for e in sess.get("evidence") or [] if e.get("id") not in old_ids or e.get("id") in referenced]


def _recog_error(results: dict[str, dict[str, Any]]) -> str:
    """把失败类别拼成带来源名称的说明，例如「屏幕文字识别失败：…」。"""
    parts = [f"{RECOG_LABEL[k]}失败：{results[k]['reason'] or '未知原因'}" for k in RECOG_KINDS if k in results and not results[k]["ok"]]
    return "；".join(parts)


def _recog_worker(
    sid: str,
    clip_rel: str,
    clip_start: float,
    clip_end: float,
    kinds: list[str],
    skipped: dict[str, str] | None = None,
) -> None:
    """逐类识别并分别记结果：某一类失败不影响其他类别，失败类别的既有证据保持不动。"""
    offset_ms = int(round(clip_start * 1000))
    clip_sec = max(0.1, clip_end - clip_start)
    clip = session_dir(sid) / clip_rel
    # 只记录本次请求的类别；未请求的类别不出现在结果里
    results: dict[str, dict[str, Any]] = {}
    for kind, reason in (skipped or {}).items():
        results[kind] = {"ok": False, "added": 0, "reason": reason}

    def stage(msg: str) -> None:
        _recog_update(stage=msg)

    items: list[dict[str, Any]] = []
    origins: set[str] = set()
    try:
        for kind in kinds:
            try:
                if kind == "transcribe":
                    part = recognize.transcribe(clip, offset_ms, stage)
                elif kind == "ocr":
                    part = recognize.ocr_frames(clip, clip_sec, offset_ms, stage)
                else:
                    continue
            except Exception as exc:
                # 只记录这一类的失败原因，继续处理其余类别
                results[kind] = {"ok": False, "added": 0, "reason": str(exc) or "未知原因"}
                continue
            items.extend(part)
            origins.add(RECOG_ORIGIN[kind])
            results[kind] = {"ok": True, "added": len(part), "reason": "" if part else "未识别到内容（画面或声音中没有可用的文字）"}

        failed = [k for k in results if not results[k]["ok"]]
        if not items:
            # 没有任何新结果：不改动会话，只报告每类的原因
            _recog_update(
                results=results, added=0, detail="",
                error=_recog_error(results) or "、".join(f"{RECOG_LABEL[k]}{results[k]['reason']}" for k in results),
                stage="本机识别未完成" if failed else "本机识别完成",
            )
            return

        with LOCK:
            sess = load_session(sid)
            if not sess:
                raise RuntimeError("会话已不存在，识别结果未写入")
            if abs(float(sess.get("start") or 0) - clip_start) > 1e-6 or abs(float(sess.get("end") or 0) - clip_end) > 1e-6:
                raise RuntimeError("识别期间选段已变更，本轮结果未写入；请在当前选段重新执行")
            # 只替换「本次识别成功类别」的上一轮未复核候选；失败类别的既有证据原样保留
            _recog_replace_origin(sess, origins)
            added = engine.add_evidence(sess, items)
            for kind, origin in RECOG_ORIGIN.items():
                if kind in results and results[kind]["ok"]:
                    results[kind]["added"] = sum(1 for e in added if e.get("origin") == origin)
            if sess.get("book"):
                engine.prescreen(sess)
            engine.refresh_ready(sess)
            sess["last_recognize"] = {
                "at": time.time(), "kinds": [k for k in results if results[k]["ok"]], "failed": failed,
                "added": len(added), "clip": [clip_start, clip_end],
            }
            save_session(sess)
        _recog_update(
            results=results, added=len(added), detail="",
            error=_recog_error(results),
            stage="本机识别部分完成" if failed else "本机识别完成",
        )
    except Exception as exc:
        _recog_update(results=results, error=str(exc) or "本机识别失败", stage="本机识别未完成")
    finally:
        _recog_update(running=False, finished=time.time())


@app.get("/api/recognize")
def get_recognize() -> dict[str, Any]:
    return _recog_status()


@app.post("/api/recognize")
async def start_recognize(request: Request, x_xingji: str | None = Header(default=None, alias="X-Xingji")) -> dict[str, Any]:
    _check_write(x_xingji)
    body = await _json_body(request)
    raw = body.get("kinds", ["transcribe"])
    kinds = [k for k in (raw if isinstance(raw, list) else [raw]) if k in RECOG_KINDS]
    with LOCK:
        sess = _current_session()
        if sess.get("demo"):
            raise ApiError(400, "虚构演示会话没有真实素材，无法本机识别；请新建真实会话并导入材料")
        duration = float(sess.get("duration") or 0)
        start = float(sess.get("start") or 0)
        end = float(sess.get("end") or 0)
        if duration <= 0 or not (end > start):
            raise ApiError(400, "请先到「片段选择」确认选段；本机识别只处理当前选段，不处理全片")
        if not kinds:
            raise ApiError(400, "请选择要执行的识别类型（transcribe / ocr）")
        clip_rel = _prepare_clip(sess)
        if not clip_rel:
            raise ApiError(400, "无法生成选段裁片，请确认音视频文件可正常解码")
        has_video = any(f.get("kind") == "video" for f in sess.get("files") or [])
        # 不可用的类别单独记为失败并说明原因；只要还有一类可用就继续执行，不整体拒绝
        skipped: dict[str, str] = {}
        if "ocr" in kinds and not has_video:
            skipped["ocr"] = "当前会话只有录音、没有画面，无法做屏幕文字识别；可执行口述转写或手工补录"
        if "transcribe" in kinds and "transcribe" not in skipped:
            ok, why = recognize.whisper_status()
            if not ok:
                skipped["transcribe"] = why
        if "ocr" in kinds and "ocr" not in skipped:
            ok, why = recognize.ocr_status()
            if not ok:
                skipped["ocr"] = why
        runnable = [k for k in kinds if k not in skipped]
        if not runnable:
            raise ApiError(400, "；".join(skipped.values()))
        with RECOG_LOCK:
            if RECOG["running"]:
                raise ApiError(409, "已有一项本机识别正在进行，请等待完成后再试")
            RECOG.update(
                running=True, session=sess["id"], stage="准备中", detail="", error="", added=0, finished=0.0,
                results={},
            )
        threading.Thread(
            target=_recog_worker,
            args=(sess["id"], clip_rel, float(sess.get("start") or 0), float(sess.get("end") or 0), runnable, skipped),
            daemon=True,
            name="xingji-recognize",
        ).start()
        return _recog_status()


# ---------------------------------------------------------------------------
# 人工复核 / 手工补录
# ---------------------------------------------------------------------------


@app.post("/api/review")
async def review(request: Request, x_xingji: str | None = Header(default=None, alias="X-Xingji")) -> dict[str, Any]:
    _check_write(x_xingji)
    body = await _json_body(request)
    with LOCK:
        sess = _current_session()
        engine.validate_and_apply_review(
            sess,
            body.get("id"),
            body.get("actor"),
            body.get("status"),
            body.get("codes"),
            body.get("note", ""),
            body.get("revision"),
        )
        save_session(sess)
        return _state_payload(sess)


@app.post("/api/add")
async def add_event(request: Request, x_xingji: str | None = Header(default=None, alias="X-Xingji")) -> dict[str, Any]:
    _check_write(x_xingji)
    body = await _json_body(request)
    with LOCK:
        sess = _current_session()
        engine.add_manual(sess, body.get("start"), body.get("end"), body.get("text"), body.get("actor"))
        save_session(sess)
        return _state_payload(sess)


# ---------------------------------------------------------------------------
# 上传材料 / 导入编码表
# ---------------------------------------------------------------------------


@app.post("/api/upload")
async def upload(
    request: Request,
    name: str = Query(default=""),
    x_xingji: str | None = Header(default=None, alias="X-Xingji"),
) -> dict[str, Any]:
    _check_write(x_xingji)
    safe_name, ext = _safe_upload_name(name)
    kind = ALLOWED_UPLOAD[ext]
    sid = get_meta("current_session") or ""
    snapshot = load_session(sid) if sid else None
    if not snapshot:
        raise ApiError(404, "当前没有可用的会话")
    if snapshot.get("demo"):
        raise ApiError(400, "当前为虚构演示会话，不允许写入真实素材；请先新建会话")

    base = session_dir(sid)
    media_dir = base / "media"
    media_dir.mkdir(parents=True, exist_ok=True)
    tmp = media_dir / f".{uuid.uuid4().hex}.part"
    size = 0
    try:
        with tmp.open("wb") as fh:
            async for chunk in request.stream():
                if not chunk:
                    continue
                size += len(chunk)
                if size > MAX_UPLOAD:
                    raise ApiError(413, "文件过大，单个文件不能超过 3 GB")
                fh.write(chunk)
        if size == 0:
            raise ApiError(400, "文件内容为空，无法导入")
    except ApiError:
        tmp.unlink(missing_ok=True)
        raise
    except Exception:
        tmp.unlink(missing_ok=True)
        raise ApiError(400, "上传中断，请重试")

    with LOCK:
        sess = load_session(sid)
        if not sess:
            tmp.unlink(missing_ok=True)
            raise ApiError(404, "当前会话已不存在")
        if sess.get("demo"):
            tmp.unlink(missing_ok=True)
            raise ApiError(400, "当前为虚构演示会话，不允许写入真实素材；请先新建会话")
        files: list[dict[str, Any]] = sess.setdefault("files", [])
        if any(f.get("name") == safe_name for f in files):
            tmp.unlink(missing_ok=True)
            raise ApiError(400, "当前会话中已存在同名材料")
        if kind == "video" and any(f.get("kind") == "video" for f in files):
            tmp.unlink(missing_ok=True)
            raise ApiError(400, "同一会话只能有一个录屏主文件；如需更换请新建会话")
        if kind == "audio" and any(f.get("kind") == "audio" for f in files):
            tmp.unlink(missing_ok=True)
            raise ApiError(400, "同一会话只能有一个独立录音文件；如需更换请新建会话")

        final_name = f"{uuid.uuid4().hex[:12]}.{ext}"
        final_path = media_dir / final_name
        rel = f"media/{final_name}"
        tmp.replace(final_path)

        try:
            if kind in ("video", "audio"):
                duration = _probe_duration(final_path)
                if duration <= 0:
                    raise ApiError(400, "无法读取音视频时长，请确认文件可正常解码")
                has_video = any(f.get("kind") == "video" for f in files)
                if kind == "video" or not has_video:
                    sess["duration"] = round(duration, 3)
                    sess["media"] = True
                files.append(
                    {
                        "name": safe_name,
                        "kind": kind,
                        "size": size,
                        "path": rel,
                        "ext": ext,
                        "mime": MIME_BY_EXT.get(ext, "application/octet-stream"),
                    }
                )
            else:
                raw = final_path.read_bytes()
                try:
                    text = raw.decode("utf-8-sig")
                except UnicodeDecodeError:
                    try:
                        text = raw.decode("gb18030")
                    except Exception:
                        raise ApiError(400, "文本文件编码无法识别，请使用 UTF-8")
                items = engine.parse_chat_txt(text) if ext == "txt" else engine.parse_srt_text(text)
                if not items:
                    raise ApiError(400, "未能从文件中解析出有效内容，请检查格式后重试")
                for it in items:
                    it["source"] = safe_name
                    it["origin"] = "srt" if ext == "srt" else "txt"
                engine.add_evidence(sess, items)
                files.append(
                    {
                        "name": safe_name,
                        "kind": kind,
                        "size": size,
                        "path": rel,
                        "ext": ext,
                        "mime": "text/plain; charset=utf-8",
                    }
                )
            engine.refresh_ready(sess)
            save_session(sess)
        except ApiError:
            try:
                if final_path.exists():
                    final_path.unlink()
            except Exception:
                pass
            raise
        return _state_payload(sess)


@app.post("/api/book")
async def upload_book(
    request: Request,
    name: str = Query(default=""),
    x_xingji: str | None = Header(default=None, alias="X-Xingji"),
) -> dict[str, Any]:
    _check_write(x_xingji)
    base_name = Path((name or "").replace("\\", "/")).name.strip()
    if not base_name or not base_name.lower().endswith((".csv", ".xlsx")):
        raise ApiError(400, "请选择 CSV 或 XLSX 格式的编码表")
    data = await request.body()
    if not data:
        raise ApiError(400, "编码表文件为空")
    with LOCK:
        sess = _current_session()
        if sess.get("demo"):
            raise ApiError(400, "虚构演示会话不允许替换编码表；请先新建真实会话再导入")
        try:
            parsed = books_mod.read_book(data, base_name)
        except ValueError as exc:
            msg = str(exc)
            if "唯一编号" in msg:
                msg = msg.replace(
                    "须有唯一编号、指标名称及定义，编号不含 |。",
                    "的编号重复，或缺少编号、指标名称、定义（编号不含 |）。",
                )
            raise ApiError(400, msg)
        except Exception:
            raise ApiError(400, "无法解析编码表，请检查文件格式")
        version_num = 1
        cur_version = str(sess.get("book_version") or "")
        m = re.fullmatch(r"v(\d+)", cur_version)
        if m:
            version_num = int(m.group(1)) + 1
        book = [{k: str(item.get(k) or "") for k in engine.BOOK_FIELDS} for item in parsed]
        sess["book"] = book
        sess["book_rules"] = engine.derive_rules(parsed)
        sess["book_version"] = f"v{version_num}"
        try:
            audit_dir = session_dir(sess["id"]) / "books"
            audit_dir.mkdir(parents=True, exist_ok=True)
            (audit_dir / f"v{version_num}.json").write_text(
                json.dumps(
                    {"name": base_name, "version": f"v{version_num}", "imported_at": time.time(), "book": parsed},
                    ensure_ascii=False,
                    indent=2,
                ),
                encoding="utf-8",
            )
        except Exception:
            pass
        engine.refresh_ready(sess)
        save_session(sess)
        return _state_payload(sess)


# ---------------------------------------------------------------------------
# 媒体（支持 Range）
# ---------------------------------------------------------------------------


def _range_iterator(path: Path, start: int, end: int, chunk_size: int = 256 * 1024) -> AsyncIterator[bytes]:
    async def gen() -> AsyncIterator[bytes]:
        with path.open("rb") as fh:
            fh.seek(start)
            remaining = end - start + 1
            while remaining > 0:
                data = fh.read(min(chunk_size, remaining))
                if not data:
                    break
                remaining -= len(data)
                yield data

    return gen()


@app.get("/api/media")
def get_media(request: Request, session: str | None = None) -> Response:
    with LOCK:
        if session:
            sess = load_session(session)
            if not sess:
                raise ApiError(404, "会话不存在")
        else:
            sess = _current_session()
        sid = sess["id"]
        if sess.get("demo"):
            raise ApiError(404, "虚构演示会话没有真实媒体文件，请查看虚构画面或文字证据")
        entry = None
        for f in sess.get("files") or []:
            if f.get("kind") == "video" and f.get("path"):
                entry = f
                break
        if entry is None:
            for f in sess.get("files") or []:
                if f.get("kind") == "audio" and f.get("path"):
                    entry = f
                    break
        if entry is None:
            raise ApiError(404, "当前会话没有可播放的媒体文件")
        base = session_dir(sid).resolve()
        path = (base / entry["path"]).resolve()
        try:
            path.relative_to(base)
        except Exception:
            raise ApiError(404, "媒体文件路径无效")
        if not path.is_file():
            raise ApiError(404, "媒体文件不存在或已失效，请重新导入材料")
        ext = entry.get("ext") or path.suffix.lstrip(".")
        mime = entry.get("mime") or MIME_BY_EXT.get(str(ext).lower()) or mimetypes.guess_type(str(path))[0] or "application/octet-stream"
        size = path.stat().st_size

    range_header = request.headers.get("range") or request.headers.get("Range")
    if range_header:
        m = re.match(r"bytes=(\d*)-(\d*)$", range_header.strip())
        if not m or (not m.group(1) and not m.group(2)):
            return Response(status_code=416, headers={"Content-Range": f"bytes */{size}"})
        if m.group(1):
            start = int(m.group(1))
            end = int(m.group(2)) if m.group(2) else size - 1
        else:
            suffix = int(m.group(2))
            start = max(0, size - suffix)
            end = size - 1
        end = min(end, size - 1)
        if start > end or start >= size:
            return Response(status_code=416, headers={"Content-Range": f"bytes */{size}"})
        headers = {
            "Content-Range": f"bytes {start}-{end}/{size}",
            "Accept-Ranges": "bytes",
            "Content-Length": str(end - start + 1),
            "Cache-Control": "no-store",
        }
        return StreamingResponse(_range_iterator(path, start, end), status_code=206, media_type=mime, headers=headers)

    headers = {"Accept-Ranges": "bytes", "Content-Length": str(size), "Cache-Control": "no-store"}
    return StreamingResponse(_range_iterator(path, 0, size - 1), status_code=200, media_type=mime, headers=headers)


# ---------------------------------------------------------------------------
# 模板 / 导出
# ---------------------------------------------------------------------------


def _attachment_headers(ascii_name: str, utf8_name: str) -> dict[str, str]:
    return {
        "Content-Disposition": f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(utf8_name)}",
        "Cache-Control": "no-store",
    }


@app.get("/api/template")
def download_template() -> Response:
    data = books_mod.template()
    return Response(
        content=data,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers=_attachment_headers("xingji-codebook-template.xlsx", "行迹_编码表模板.xlsx"),
    )


def _csv_bytes(rows: list[list[Any]]) -> bytes:
    out = io.StringIO()
    writer = csv.writer(out)
    for row in rows:
        writer.writerow([books_mod.safe(c) if c is not None else "" for c in row])
    return out.getvalue().encode("utf-8-sig")


@app.get("/api/export")
def export_data(format: str = Query(default="xlsx")) -> Response:
    fmt = (format or "xlsx").lower()
    if fmt not in ("csv", "xlsx"):
        raise ApiError(400, "format 仅支持 csv 或 xlsx")
    with LOCK:
        sess = _current_session()
        tables = engine.export_rows(sess)
        if len(tables["main"]) <= 1:
            raise ApiError(400, "还没有已确认的学生行为，请先到「人工复核」确认后再导出")
        student = re.sub(r"[^A-Za-z0-9_-]", "_", str(sess.get("student") or "session")) or "session"
        if fmt == "xlsx":
            content = books_mod.sheetfile(
                {
                    "学生事件表": tables["main"],
                    "编码明细": tables["details"],
                    "证据索引": tables["refs"],
                }
            )
            ascii_name = f"xingji-{student}.xlsx"
            utf8_name = f"行迹_{sess.get('student') or 'S'}_学生事件表.xlsx"
            return Response(
                content=content,
                media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                headers=_attachment_headers(ascii_name, utf8_name),
            )
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
            zf.writestr("学生事件表.csv", _csv_bytes(tables["main"]))
            zf.writestr("编码明细.csv", _csv_bytes(tables["details"]))
            zf.writestr("证据索引.csv", _csv_bytes(tables["refs"]))
        ascii_name = f"xingji-{student}-csv.zip"
        utf8_name = f"行迹_{sess.get('student') or 'S'}_导出包.zip"
        return Response(
            content=buf.getvalue(),
            media_type="application/zip",
            headers=_attachment_headers(ascii_name, utf8_name),
        )


# ---------------------------------------------------------------------------
# 前端静态资源（同源）
# ---------------------------------------------------------------------------

if (DIST_DIR / "assets").is_dir():
    app.mount("/assets", StaticFiles(directory=str(DIST_DIR / "assets")), name="assets")


@app.get("/{full_path:path}")
def spa_fallback(full_path: str) -> Response:
    if full_path.startswith("api/") or full_path == "api":
        raise ApiError(404, "接口不存在")
    if full_path:
        candidate = (DIST_DIR / full_path).resolve()
        try:
            candidate.relative_to(DIST_DIR.resolve())
            if candidate.is_file():
                return FileResponse(candidate)
        except Exception:
            pass
    index = DIST_DIR / "index.html"
    if index.is_file():
        return FileResponse(index, media_type="text/html; charset=utf-8", headers={"Cache-Control": "no-cache"})
    raise ApiError(404, "前端尚未构建，请先在 frontend 目录执行 npm run build")
