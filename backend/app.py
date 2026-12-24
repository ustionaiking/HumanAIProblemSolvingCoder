"""行迹统一工作区：单端口、schema v12、同源 React 与 /api/v1。"""
from __future__ import annotations

import json
import math
import mimetypes
import re
import time
import uuid
from pathlib import Path
from typing import Any

from fastapi import FastAPI, Header, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from starlette.concurrency import run_in_threadpool

from backend.services import interaction_units, roster, project_analysis, analysis_service, books, coding_export, legacy_import, materials, model_service, review_service, settings_service, transcript_service
from backend.integrations import recognize
from backend.storage.db import (BUILD_ID, DATA_DIR, DB_PATH, PROJECT_ROOT, SCHEMA_VERSION, audit,
                 canonical, digest, init_db, new_id, now, one, reading, remember_request,
                 replay_request, require_one, rows, transaction, workspace_id)
from backend.errors import ApiError
from backend.services.export_service import create_backup, create_export, export_file, inspect_restore, restore_copy
from backend.storage.repository import (add_students, change_project, book_items, catalog, create_demo, create_project, create_session,
                         current_pointer, default_session, empty_state, event_item, evidence_item,
                         latest_review, list_projects, list_sessions, public_book, save_workspace, session_context,
                         set_pointer, state_payload, workspace)

DIST = PROJECT_ROOT / "frontend" / "dist"
app = FastAPI(title="行迹统一工作区", version="1.3", docs_url=None, redoc_url=None, openapi_url=None)
init_db()
model_service.ensure_default_prompt()


@app.exception_handler(ApiError)
async def api_error(request: Request, exc: ApiError) -> JSONResponse:
    request_id = request.headers.get("X-Request-Id") or ""
    return JSONResponse({"error": exc.message, "code": exc.code, "field": exc.field,
                         "request_id": request_id, **exc.details}, status_code=exc.status)


@app.exception_handler(RequestValidationError)
async def validation_error(request: Request, _exc: RequestValidationError) -> JSONResponse:
    return JSONResponse({"error": "请求参数无效", "code": "VALIDATION_ERROR", "field": None,
                         "request_id": request.headers.get("X-Request-Id") or ""}, status_code=422)


@app.exception_handler(Exception)
async def internal_error(request: Request, exc: Exception) -> JSONResponse:
    return JSONResponse({"error": f"服务器内部错误：{type(exc).__name__}", "code": "INTERNAL_ERROR",
                         "field": None, "request_id": request.headers.get("X-Request-Id") or ""}, status_code=500)


async def body_json(request: Request) -> dict[str, Any]:
    try:
        raw = await request.body()
        value = json.loads(raw.decode("utf-8")) if raw else {}
    except Exception as exc:
        raise ApiError(400, "请求体不是有效的 JSON", "INVALID_JSON") from exc
    if not isinstance(value, dict):
        raise ApiError(400, "请求体必须是 JSON 对象", "INVALID_JSON")
    return value


def write_guard(request: Request, *, legacy: bool = False) -> str:
    if request.headers.get("X-Xingji") != "1":
        raise ApiError(400, "缺少 X-Xingji 请求头", "WRITE_HEADER_REQUIRED")
    request_id = request.headers.get("X-Request-Id")
    if not request_id:
        if legacy:
            request_id = f"legacy-{uuid.uuid4().hex}"
        else:
            raise ApiError(400, "写请求必须携带 X-Request-Id", "REQUEST_ID_REQUIRED")
    if len(request_id) > 160:
        raise ApiError(400, "请求编号过长", "REQUEST_ID_REQUIRED")
    return request_id


def reviewer_for(request: Request, session_id: str, body: dict[str, Any] | None = None) -> str:
    body = body or {}
    explicit = body.get("reviewer_id") or request.query_params.get("reviewer_id") or request.headers.get("X-Reviewer-Id")
    with reading() as conn:
        if explicit:
            session_context(conn, session_id, str(explicit))
            return str(explicit)
        pointer = current_pointer()
        if pointer.get("session_id") == session_id and pointer.get("reviewer_id"):
            candidate = pointer["reviewer_id"]
            if one(conn, "SELECT reviewer_id FROM session_reviewers WHERE session_id=? AND reviewer_id=?", (session_id, candidate)):
                return candidate
        member = one(conn, """SELECT reviewer_id FROM session_reviewers WHERE session_id=?
                              ORDER BY CASE lane WHEN 'single' THEN 0 WHEN 'consensus' THEN 1 ELSE 2 END LIMIT 1""", (session_id,))
        if not member:
            raise ApiError(403, "会话尚未分配复核者", "FORBIDDEN")
        return member["reviewer_id"]


def current(request: Request) -> tuple[str, str]:
    sid = request.query_params.get("session") or request.query_params.get("session_id")
    with reading() as conn:
        if sid:
            rid = reviewer_for(request, sid)
            return sid, rid
        selected = default_session(conn)
        if not selected:
            raise ApiError(404, "尚未创建研究会话", "EMPTY_WORKSPACE")
        return selected


def state_for(session_id: str, reviewer_id: str) -> dict[str, Any]:
    with reading() as conn:
        return state_payload(conn, session_id, reviewer_id)


@app.get("/api/health")
def health() -> dict[str, Any]:
    return {"ok": True, "app_id": "xingji", "build_id": BUILD_ID, "workspace_id": workspace_id(),
            "schema_version": SCHEMA_VERSION, "database": str(DB_PATH), "time": time.time()}


# ---------------------------------------------------------------------------
# V1 projects, sessions and workspace
# ---------------------------------------------------------------------------


@app.get("/api/v1/sessions")
def session_index() -> dict[str, Any]:
    with reading() as conn:
        return {"items":list_sessions(conn, demo=False)}


@app.get("/api/v1/projects")
def projects(archived: bool | None = Query(default=False)) -> dict[str, Any]:
    with reading() as conn:
        items = list_projects(conn, archived)
        for item in items:
            if not item["archived_at"]:
                item["pending"] = project_analysis.pending_count(conn, item["project_id"])
        return {"items": items}


@app.post("/api/v1/projects", status_code=201)
async def project_create(request: Request) -> dict[str, Any]:
    body = await body_json(request)
    rid = write_guard(request)
    return create_project(body.get("name"), body.get("lead_alias") or body.get("reviewer_id") or "L", rid)


@app.post("/api/v1/projects/{project_id}/archive")
async def archive_project(project_id: str, request: Request):
    return change_project(project_id, "archive", write_guard(request))


@app.post("/api/v1/projects/{project_id}/restore")
async def restore_project(project_id: str, request: Request):
    return change_project(project_id, "restore", write_guard(request))


@app.post("/api/v1/projects/{project_id}/students/{student_id}/delete")
async def remove_student(project_id: str, student_id: str, request: Request):
    return change_project(project_id, "delete-student", write_guard(request), student_id)


@app.get("/api/v1/projects/{project_id}/catalog")
def project_catalog(project_id: str) -> dict[str, Any]:
    with reading() as conn:
        return catalog(conn, project_id)


@app.post("/api/v1/projects/{project_id}/students", status_code=201)
async def project_students(project_id: str, request: Request) -> dict[str, int]:
    rid = write_guard(request)
    body = await body_json(request)
    return add_students(project_id, body.get("items"), rid)


@app.post("/api/v1/projects/{project_id}/students/excel")
async def student_excel(project_id: str, request: Request) -> Response:
    rid = write_guard(request)
    content = bytearray()
    async for chunk in request.stream():
        if len(content) + len(chunk) > roster.LIMIT:
            raise ApiError(413, "名单文件不能超过 5 MB", "FILE_TOO_LARGE")
        content.extend(chunk)
    result = await run_in_threadpool(roster.process, project_id, bytes(content), rid,
                                     request.headers.get("X-Roster-Preview"))
    return JSONResponse(result, headers={"Cache-Control":"no-store"})


@app.post("/api/v1/projects/{project_id}/students/identities")
def roster_details(project_id: str, request: Request) -> Response:
    write_guard(request)
    with reading() as conn:
        return JSONResponse(roster.roster(conn, project_id), headers={"Cache-Control":"no-store"})


@app.get("/api/v1/projects/{project_id}/analysis")
def analyze_project(project_id: str) -> dict[str, Any]:
    return project_analysis.analyze(project_id)


@app.get("/api/v1/projects/{project_id}/analysis.xlsx")
def download_project(project_id: str, revision: str) -> Response:
    content, mime, _ = project_analysis.analyze(project_id, revision=revision)
    return Response(content, media_type=mime, headers={"Cache-Control": "no-store",
                    "Content-Disposition": 'attachment; filename="project.xlsx"'})


@app.post("/api/v1/projects/{project_id}/sessions", status_code=201)
async def session_create(project_id: str, request: Request) -> dict[str, Any]:
    body = await body_json(request)
    rid = write_guard(request)
    result = create_session(project_id, body, rid)
    if body.get("keep_current") is not True:
        set_pointer(result["session_id"], result["reviewer_id"])
    return result


@app.get("/api/v1/sessions/{session_id}/state")
def session_state(session_id: str, request: Request) -> dict[str, Any]:
    reviewer_id = reviewer_for(request, session_id)
    return state_for(session_id, reviewer_id)


@app.put("/api/v1/sessions/{session_id}/workspace")
async def workspace_save(session_id: str, request: Request) -> dict[str, Any]:
    body = await body_json(request)
    rid = write_guard(request)
    reviewer_id = reviewer_for(request, session_id, body)
    return save_workspace(session_id, reviewer_id, body, rid)


# ---------------------------------------------------------------------------
# V1 materials and codebooks
# ---------------------------------------------------------------------------


@app.post("/api/v1/sessions/{session_id}/media", status_code=201)
async def media_upload(session_id: str, request: Request, name: str = Query(default="")) -> dict[str, Any]:
    write_guard(request)
    reviewer_id = reviewer_for(request, session_id)
    return await materials.save_upload(session_id, reviewer_id, request, name)


@app.post("/api/v1/sessions/{session_id}/media/reference", status_code=201)
async def media_reference(session_id: str, request: Request) -> dict[str, Any]:
    body = await body_json(request)
    rid = write_guard(request)
    reviewer_id = reviewer_for(request, session_id, body)
    return materials.register_reference(session_id, reviewer_id, body, rid)


@app.post("/api/v1/sessions/{session_id}/media/{media_id}/relink")
async def media_relink(session_id: str, media_id: str, request: Request) -> dict[str, Any]:
    body = await body_json(request)
    rid = write_guard(request)
    reviewer_id = reviewer_for(request, session_id, body)
    return materials.relink_media(session_id, media_id, reviewer_id, body, rid)


@app.post("/api/v1/sessions/{session_id}/media/{media_id}/{action}")
async def change_material(session_id: str, media_id: str, action: str, request: Request):
    if action not in ("delete", "restore"):
        raise ApiError(404, "未知材料操作", "NOT_FOUND")
    body = await body_json(request)
    rid = write_guard(request)
    return materials.change_media(session_id, media_id, reviewer_for(request, session_id, body), action, body, rid)


@app.get("/api/v1/file-picker")
def native_file_picker() -> dict[str, Any]:
    return materials.file_picker()


@app.get("/api/v1/settings")
def settings_read() -> dict[str, Any]:
    return settings_service.get_settings()


@app.put("/api/v1/settings")
async def settings_update(request: Request) -> dict[str, Any]:
    body = await body_json(request)
    rid = write_guard(request)
    return settings_service.update_settings(body, rid)


# ---------------------------------------------------------------------------
# A06/A07 模型配置与提示词版本
# ---------------------------------------------------------------------------


@app.get("/api/v1/models")
def models_list() -> dict[str, Any]:
    return model_service.list_models()


@app.post("/api/v1/models", status_code=201)
async def models_save(request: Request) -> dict[str, Any]:
    body = await body_json(request)
    rid = write_guard(request)
    return model_service.save_model(body, rid)


def check_local_model_request(request: Request) -> str:
    rid = write_guard(request)
    if request.url.hostname not in ("127.0.0.1", "localhost", "::1") or (
        request.headers.get("origin") and request.headers["origin"] != str(request.base_url).rstrip("/")
    ):
        raise ApiError(403, "请从本机行迹页面配置模型", "LOCAL_ONLY")
    return rid


@app.post("/api/v1/models/connect")
async def model_connect(request: Request) -> dict[str, Any]:
    rid = check_local_model_request(request)
    body = await body_json(request)
    return await run_in_threadpool(model_service.connect_model, body, rid)


@app.post("/api/v1/models/qwen/connect")
async def qwen_connect(request: Request) -> dict[str, Any]:
    rid = check_local_model_request(request)
    body = await body_json(request)
    if set(body) != {"api_key", "save"}:
        raise ApiError(422, "千问快速接入仅接受 API Key 和保存选项", "INVALID_QWEN_INPUT")
    return await run_in_threadpool(model_service.connect_qwen, body["api_key"], body["save"], rid)


@app.post("/api/v1/models/{config_id}/test")
async def models_test(config_id: str, request: Request) -> dict[str, Any]:
    rid = write_guard(request)
    return model_service.test_model(config_id, rid)


@app.post("/api/v1/models/{config_id}/activate")
async def models_activate(config_id: str, request: Request) -> dict[str, Any]:
    rid = write_guard(request)
    return model_service.activate_model(config_id, rid)


@app.post("/api/v1/models/{config_id}/delete")
async def remove_model(config_id: str, request: Request):
    return await run_in_threadpool(model_service.delete_model, config_id, write_guard(request))


@app.post("/api/v1/models/offline")
async def models_offline(request: Request) -> dict[str, Any]:
    rid = write_guard(request)
    return model_service.use_offline(rid)


@app.post("/api/v1/prompts", status_code=201)
async def prompts_save(request: Request) -> dict[str, Any]:
    body = await body_json(request)
    rid = write_guard(request)
    return model_service.save_prompt(body, rid)


@app.post("/api/v1/prompts/{prompt_id}/activate")
async def prompts_activate(prompt_id: str, request: Request) -> dict[str, Any]:
    rid = write_guard(request)
    return model_service.activate_prompt(prompt_id, rid)


@app.post("/api/v1/sessions/{session_id}/coding-exports", status_code=201)
async def coding_export_create(session_id: str, request: Request) -> dict[str, Any]:
    body = await body_json(request)
    rid = write_guard(request)
    reviewer_id = reviewer_for(request, session_id, body)
    return coding_export.create_coding_export(session_id, reviewer_id, body, rid)


@app.get("/api/v1/sessions/{session_id}/coding-exports/{snapshot_id}")
def coding_export_download(session_id: str, snapshot_id: str, request: Request) -> Response:
    reviewer_id = reviewer_for(request, session_id)
    content, mime, filename = coding_export.coding_export_file(session_id, snapshot_id, reviewer_id)
    return Response(content, media_type=mime,
                    headers={"Content-Disposition": f'attachment; filename="{filename}"'})


def media_path(session_id: str, media_id: str | None = None) -> tuple[Path, str]:
    with reading() as conn:
        if media_id:
            media = one(conn, "SELECT * FROM media WHERE session_id=? AND media_id=? AND state!='archived'", (session_id, media_id))
        else:
            media = one(conn, """SELECT * FROM media WHERE session_id=? AND kind IN ('video','audio') AND state<>'archived'
                                 ORDER BY CASE kind WHEN 'video' THEN 0 ELSE 1 END LIMIT 1""", (session_id,))
        if not media:
            raise ApiError(404, "当前会话没有可播放的材料", "MEDIA_MISSING")
        if media["state"] == "missing":
            raise ApiError(404, "材料已标记缺失，请重新核对原件", "MEDIA_MISSING")
        if media.get("storage_mode") == "external" and media.get("external_path"):
            # A03 引用模式：直接从原位置读取，不复制、不移动。
            path = Path(media["external_path"]).expanduser().resolve()
            if not path.is_file():
                raise ApiError(404, "引用的原文件不在记录的位置，请在研究材料页重新关联", "MEDIA_MISSING")
            return path, mimetypes.guess_type(str(path))[0] or "application/octet-stream"
        if not media.get("rel_path"):
            raise ApiError(404, "当前会话没有可播放的材料", "MEDIA_MISSING")
        path = (DATA_DIR / media["rel_path"]).resolve()
        path.relative_to(DATA_DIR)
        if not path.is_file():
            raise ApiError(404, "材料文件不存在", "MEDIA_MISSING")
        return path, mimetypes.guess_type(str(path))[0] or "application/octet-stream"


def ranged_response(request: Request, path: Path, mime: str) -> Response:
    size = path.stat().st_size
    start, end = 0, size - 1
    partial = False
    value = request.headers.get("range", "")
    if value:
        match = re.fullmatch(r"bytes=(\d*)-(\d*)", value.strip())
        if not match or not any(match.groups()):
            return Response(status_code=416, headers={"Content-Range": f"bytes */{size}"})
        first, last = match.groups()
        if first:
            start = int(first)
            end = min(int(last), size - 1) if last else size - 1
        else:
            start = max(0, size - int(last))
        partial = True
        if start > end or start >= size:
            return Response(status_code=416, headers={"Content-Range": f"bytes */{size}"})
    def stream():
        with path.open("rb") as fh:
            fh.seek(start)
            remaining = end - start + 1
            while remaining:
                chunk = fh.read(min(256 * 1024, remaining))
                if not chunk:
                    break
                remaining -= len(chunk)
                yield chunk
    headers = {"Accept-Ranges": "bytes", "Content-Length": str(end - start + 1), "Cache-Control": "no-store"}
    if partial:
        headers["Content-Range"] = f"bytes {start}-{end}/{size}"
    return StreamingResponse(stream(), status_code=206 if partial else 200, media_type=mime, headers=headers)


@app.get("/api/v1/sessions/{session_id}/media/{media_id}")
def media_stream(session_id: str, media_id: str, request: Request) -> Response:
    reviewer_for(request, session_id)
    path, mime = media_path(session_id, media_id)
    return ranged_response(request, path, mime)


@app.patch("/api/v1/sessions/{session_id}/media/{media_id}/alignment")
async def media_align(session_id: str, media_id: str, request: Request) -> dict[str, Any]:
    body = await body_json(request)
    rid = write_guard(request)
    reviewer_id = reviewer_for(request, session_id, body)
    return materials.align_media(session_id, media_id, reviewer_id, body, rid)


@app.post("/api/v1/projects/{project_id}/books/preview")
async def book_preview(project_id: str, request: Request, name: str = Query(default="")) -> dict[str, Any]:
    write_guard(request)
    try:
        mapping = json.loads(request.query_params.get("mapping","null"))
    except ValueError:
        raise ApiError(422,"列映射格式无效","INVALID_MAPPING") from None
    return materials.preview_book(project_id, await request.body(), name, mapping)


@app.post("/api/v1/projects/{project_id}/books", status_code=201)
async def book_publish(project_id: str, request: Request) -> dict[str, Any]:
    body = await body_json(request)
    rid = write_guard(request)
    return materials.publish_book(project_id, body, rid)


@app.post("/api/v1/projects/{project_id}/books/save", status_code=201)
async def book_save(project_id: str, request: Request) -> dict[str, Any]:
    body = await body_json(request)
    rid = write_guard(request)
    sid = str(body.get("session_id") or "")
    return materials.save_template(project_id, sid, reviewer_for(request, sid, body), body, rid)


@app.post("/api/v1/projects/{project_id}/books/{version}/{action}")
async def book_change(project_id: str, version: str, action: str, request: Request) -> dict[str, Any]:
    return materials.change_template(project_id, version, action, write_guard(request))


@app.put("/api/v1/sessions/{session_id}/book")
async def book_activate(session_id: str, request: Request) -> dict[str, Any]:
    body = await body_json(request)
    rid = write_guard(request)
    reviewer_id = reviewer_for(request, session_id, body)
    return materials.activate_book(session_id, reviewer_id, body, rid)


# ---------------------------------------------------------------------------
# V1 analysis
# ---------------------------------------------------------------------------


@app.post("/api/v1/sessions/{session_id}/model-coding/{action}")
def coding_action(session_id: str, action: str, request: Request, body: dict[str, Any]) -> dict[str, Any]:
    from backend.services import model_coding
    write_guard(request)
    if action == "cancel":
        return model_coding.cancel(session_id,reviewer_for(request,session_id,body),body)
    if action == "coverage":
        return model_coding.coverage(session_id, reviewer_for(request,session_id,body), body)
    if action == "schedule":
        return model_coding.schedule(session_id, reviewer_for(request,session_id,body),body)
    if action not in ("preview", "confirm"):
        raise ApiError(404, "无此模型操作", "INVALID_ACTION")
    handler = model_coding.preview if action == "preview" else model_coding.confirm
    return handler(session_id, reviewer_for(request, session_id, body), body)


@app.post("/api/v1/sessions/{session_id}/runs", status_code=202)
async def runs_create(session_id: str, request: Request) -> dict[str, Any]:
    body = await body_json(request)
    rid = write_guard(request)
    reviewer_id = reviewer_for(request, session_id, body)
    return analysis_service.create_run(session_id, reviewer_id, body, rid)


@app.get("/api/v1/sessions/{session_id}/runs/{run_id}")
def runs_status(session_id: str, run_id: str, request: Request) -> dict[str, Any]:
    reviewer_id = reviewer_for(request, session_id)
    return analysis_service.run_status(session_id, run_id, reviewer_id)


@app.post("/api/v1/sessions/{session_id}/runs/{run_id}/actions")
async def runs_action(session_id: str, run_id: str, request: Request) -> dict[str, Any]:
    body = await body_json(request)
    rid = write_guard(request)
    reviewer_id = reviewer_for(request, session_id, body)
    return analysis_service.run_action(session_id, run_id, reviewer_id, body, rid)


@app.post("/api/v1/sessions/{session_id}/missed-check")
async def missed_check_create(session_id: str, request: Request) -> dict[str, Any]:
    body = await body_json(request)
    rid = write_guard(request)
    reviewer_id = reviewer_for(request, session_id, body)
    return analysis_service.missed_check(session_id, reviewer_id, body, rid)


# ---------------------------------------------------------------------------
# V1 events, drafts, reviews, blind comparison
# ---------------------------------------------------------------------------


@app.get("/api/v1/sessions/{session_id}/events")
def events_list(session_id: str, request: Request, start_ms: int | None = None, end_ms: int | None = None,
                status: str | None = None, actor: str | None = None, q: str = "", cursor: int = 0,
                limit: int = Query(default=50, le=200, ge=1)) -> dict[str, Any]:
    reviewer_id = reviewer_for(request, session_id)
    with reading() as conn:
        session_context(conn, session_id, reviewer_id)
        active = review_service._active_round(conn, session_id)
        blind = bool(active and reviewer_id in (active["a"], active["b"]))
        evidence = rows(conn, "SELECT * FROM active_evidence WHERE session_id=? ORDER BY ordinal", (session_id,))
        events = rows(conn, """SELECT * FROM events WHERE session_id=? AND lifecycle='active'
                               ORDER BY CASE WHEN start_ms IS NULL THEN 1 ELSE 0 END,start_ms,ordinal,event_id""", (session_id,))
        items = []
        for event in events:
            if start_ms is not None and (event["start_ms"] is None or event["start_ms"] < start_ms):
                continue
            if end_ms is not None and (event["start_ms"] is None or event["start_ms"] >= end_ms):
                continue
            if actor and event["actor"] != actor:
                continue
            item = event_item(conn, session_id, event, reviewer_id, blind=blind)
            if status and item["status"] != status:
                continue
            if q:
                linked = {x["evidence_id"] for x in item["refs"]}
                if not any(x["evidence_id"] in linked and q.lower() in x["raw_text"].lower() for x in evidence):
                    continue
            items.append(item)
        page = items[cursor:cursor + limit]
        return {"items": page, "next_cursor": cursor + limit if cursor + limit < len(items) else None,
                "total": len(items), "mode": "blind" if blind else "normal"}


@app.get("/api/v1/sessions/{session_id}/events/{event_id}")
def event_detail(session_id: str, event_id: str, request: Request) -> dict[str, Any]:
    reviewer_id = reviewer_for(request, session_id)
    with reading() as conn:
        session_context(conn, session_id, reviewer_id)
        event = one(conn, "SELECT * FROM events WHERE session_id=? AND event_id=?", (session_id, event_id))
        if not event:
            raise ApiError(404, "事件不存在", "EVENT_MISSING")
        active = review_service._active_round(conn, session_id)
        blind = bool(active and reviewer_id in (active["a"], active["b"]))
        item = event_item(conn, session_id, event, reviewer_id, blind=blind)
        evidence = [evidence_item(x) for x in rows(conn, """SELECT x.* FROM event_evidence j JOIN evidence x USING(session_id,evidence_id)
            WHERE j.session_id=? AND j.event_id=? ORDER BY x.ordinal,x.evidence_id""", (session_id, event_id))]
        lineage = rows(conn, "SELECT * FROM lineage WHERE session_id=? AND (parent_id=? OR child_id=?)",
                       (session_id, event_id, event_id))
        history = rows(conn, """SELECT revision,status,note,description,decision,error_type,
            (SELECT group_concat(code_id, '、') FROM review_codes c WHERE c.session_id=r.session_id
             AND c.event_id=r.event_id AND c.reviewer_id=r.reviewer_id AND c.revision=r.revision) AS codes
            FROM reviews r LEFT JOIN review_details USING(session_id,event_id,reviewer_id,revision)
            WHERE session_id=? AND event_id=?
            AND reviewer_id=? ORDER BY revision DESC""", (session_id,event_id,reviewer_id))
        return {"event": item, "evidence": evidence, "lineage": lineage, "history": history,
                "book": public_book(book_items(conn, event["book_version"])),
                "mode": "blind" if blind else "normal"}


@app.post("/api/v1/sessions/{session_id}/events", status_code=201)
async def event_add(session_id: str, request: Request) -> dict[str, Any]:
    body = await body_json(request)
    rid = write_guard(request)
    reviewer_id = reviewer_for(request, session_id, body)
    text = str(body.get("text") or "").strip()
    actor = body.get("actor", "unknown")
    if not text or actor not in ("student", "ai", "researcher", "unknown"):
        raise ApiError(422, "手工补录需要原文和有效主体", "INVALID_EVENT")
    with transaction() as conn:
        ctx = session_context(conn, session_id, reviewer_id)
        scope = f"reviewer:{reviewer_id}:POST:/api/v1/sessions/{session_id}/events"
        replay = replay_request(conn, rid, scope, body)
        if replay is not None:
            return replay
        book = body.get("book_version") or ctx["active_book"]
        if not book:
            raise ApiError(422, "请先启用编码版本", "BOOK_REQUIRED")
        require_one(conn, "SELECT * FROM book_versions WHERE project_id=? AND book_version=?", (ctx["project_id"], book))
        start, end = body.get("start_ms"), body.get("end_ms")
        phase = review_service.manual_phase(conn, ctx, session_id, reviewer_id, start, end, body)
        media_id = new_id("M")
        evidence_id = new_id("E")
        event_id = new_id("E")
        ts = now()
        conn.execute("INSERT INTO media(session_id,media_id,kind,filename,rel_path,sha256,offset_ms,state) VALUES(?,?,'manual','手工补录',NULL,?,0,'ready')",
                     (session_id, media_id, digest([session_id, text, ts])))
        ordinal = int(conn.execute("SELECT COALESCE(MAX(ordinal),-1)+1 FROM evidence WHERE session_id=?", (session_id,)).fetchone()[0])
        conn.execute("""INSERT INTO evidence(session_id,evidence_id,media_id,run_id,source_type,source_ref,source_key,actor,start_ms,end_ms,
            ordinal,raw_text,anchor_json,created_at) VALUES(?,?,?,NULL,'manual','手工补录',?,?,?,?,?,?,?,?)""",
            (session_id, evidence_id, media_id, digest([text, ts]), actor,
             start, end, ordinal, text, canonical({"message_id": body.get("message_id")}), ts))
        event_ordinal = int(conn.execute("SELECT COALESCE(MAX(ordinal),-1)+1 FROM events WHERE session_id=?", (session_id,)).fetchone()[0])
        conn.execute("""INSERT INTO events(session_id,event_id,project_id,book_version,run_id,origin,actor,start_ms,end_ms,ordinal,
            lifecycle,generation,candidate_key,created_at) VALUES(?,?,?,?,NULL,'manual',?,?,?,?,'active',1,NULL,?)""",
            (session_id, event_id, ctx["project_id"], book, actor, start, end, event_ordinal, ts))
        conn.execute("UPDATE events SET phase=? WHERE session_id=? AND event_id=?", (phase, session_id, event_id))
        conn.execute("INSERT INTO event_evidence VALUES(?,?,?,'support')", (session_id, event_id, evidence_id))
        for extra in body.get("evidence_ids") or []:
            require_one(conn, "SELECT evidence_id FROM active_evidence WHERE session_id=? AND evidence_id=?", (session_id, extra), "证据不属于当前会话")
            conn.execute("INSERT INTO event_evidence VALUES(?,?,?,'support')", (session_id, event_id, extra))
        result = {"event_id": event_id, "evidence_id": evidence_id, "generation": 1}
        remember_request(conn, rid, scope, body, result)
        audit(conn, rid, "event.manual", event_id,
                project_id=ctx["project_id"], session_id=session_id, reviewer_id=reviewer_id)
        return result


@app.post("/api/v1/sessions/{session_id}/edits")
async def event_edit(session_id: str, request: Request) -> dict[str, Any]:
    body = await body_json(request)
    rid = write_guard(request)
    reviewer_id = reviewer_for(request, session_id, body)
    return review_service.edit_events(session_id, reviewer_id, body, rid)


@app.post("/api/v1/sessions/{session_id}/{kind}/{item_id}/draft/delete")
async def delete_draft(session_id: str, kind: str, item_id: str, request: Request) -> dict[str, Any]:
    body = await body_json(request)
    rid = write_guard(request)
    return review_service.delete_draft(session_id, kind, item_id, reviewer_for(request, session_id, body), body, rid)


@app.put("/api/v1/sessions/{session_id}/events/{event_id}/draft")
async def draft_save(session_id: str, event_id: str, request: Request) -> dict[str, Any]:
    body = await body_json(request)
    rid = write_guard(request)
    reviewer_id = reviewer_for(request, session_id, body)
    return review_service.save_draft(session_id, event_id, reviewer_id, body, rid)


@app.post("/api/v1/sessions/{session_id}/events/{event_id}/reviews")
async def review_submit(session_id: str, event_id: str, request: Request) -> dict[str, Any]:
    body = await body_json(request)
    rid = write_guard(request)
    reviewer_id = reviewer_for(request, session_id, body)
    return review_service.submit_review(session_id, event_id, reviewer_id, body, rid)


@app.post("/api/v1/sessions/{session_id}/rounds", status_code=201)
async def round_open(session_id: str, request: Request) -> dict[str, Any]:
    body = await body_json(request)
    rid = write_guard(request)
    lead_id = reviewer_for(request, session_id, body)
    return review_service.open_round(session_id, lead_id, body, rid)


@app.post("/api/v1/sessions/{session_id}/submissions", status_code=201)
async def round_submit(session_id: str, request: Request) -> dict[str, Any]:
    body = await body_json(request)
    rid = write_guard(request)
    reviewer_id = reviewer_for(request, session_id, body)
    return review_service.submit_round(session_id, reviewer_id, body, rid)


@app.get("/api/v1/sessions/{session_id}/comparison")
def round_compare(session_id: str, request: Request, round_no: int = 1) -> dict[str, Any]:
    lead_id = reviewer_for(request, session_id)
    return review_service.comparison(session_id, lead_id, round_no)


# ---------------------------------------------------------------------------
# V3 evidence correction and independent transcript export (no codebook needed)
# ---------------------------------------------------------------------------


@app.get("/api/v1/sessions/{session_id}/student-analysis")
def student_analysis(session_id: str, request: Request):
    return interaction_units.student_analysis(session_id, reviewer_for(request, session_id))


@app.get("/api/v1/sessions/{session_id}/units")
def read_units(session_id: str, request: Request, set_id: str = ""):
    return interaction_units.load(session_id, reviewer_for(request, session_id), set_id)


@app.post("/api/v1/sessions/{session_id}/units")
async def edit_units(session_id: str, request: Request):
    request_id = write_guard(request)
    body = await body_json(request)
    reviewer = reviewer_for(request, session_id)
    return await run_in_threadpool(interaction_units.execute, session_id, reviewer, body, request_id)


@app.get("/api/v1/sessions/{session_id}/evidence")
def transcript_evidence(session_id: str, request: Request, start_ms: int | None = None,
                        end_ms: int | None = None, actor: str | None = None, status: str | None = None,
                        q: str = "", source: str | None = None) -> dict[str, Any]:
    reviewer_id = reviewer_for(request, session_id)
    return transcript_service.list_evidence(session_id, reviewer_id, start_ms=start_ms, end_ms=end_ms,
                                            actor=actor, status=status, q=q, source=source)


@app.put("/api/v1/sessions/{session_id}/evidence/{evidence_id}/draft")
async def transcript_draft(session_id: str, evidence_id: str, request: Request) -> dict[str, Any]:
    body = await body_json(request)
    rid = write_guard(request)
    reviewer_id = reviewer_for(request, session_id, body)
    return transcript_service.save_draft(session_id, evidence_id, reviewer_id, body, rid)


@app.post("/api/v1/sessions/{session_id}/evidence/{evidence_id}/corrections")
async def transcript_correct(session_id: str, evidence_id: str, request: Request) -> dict[str, Any]:
    body = await body_json(request)
    rid = write_guard(request)
    reviewer_id = reviewer_for(request, session_id, body)
    return transcript_service.correct(session_id, evidence_id, reviewer_id, body, rid)


@app.post("/api/v1/sessions/{session_id}/transcript-exports", status_code=201)
async def transcript_export(session_id: str, request: Request) -> dict[str, Any]:
    body = await body_json(request)
    rid = write_guard(request)
    reviewer_id = reviewer_for(request, session_id, body)
    return transcript_service.create_export(session_id, reviewer_id, body, rid)


@app.get("/api/v1/sessions/{session_id}/transcript-exports/{snapshot_id}")
def transcript_download(session_id: str, snapshot_id: str, request: Request) -> Response:
    reviewer_id = reviewer_for(request, session_id)
    content, mime, filename = export_file(session_id, snapshot_id, reviewer_id)
    return Response(content, media_type=mime, headers={"Content-Disposition": f'attachment; filename="{filename}"'})


# ---------------------------------------------------------------------------
# V1 export, backup and restore
# ---------------------------------------------------------------------------


@app.post("/api/v1/sessions/{session_id}/exports", status_code=201)
async def export_create(session_id: str, request: Request) -> dict[str, Any]:
    body = await body_json(request)
    rid = write_guard(request)
    reviewer_id = reviewer_for(request, session_id, body)
    return create_export(session_id, reviewer_id, body, rid)


@app.get("/api/v1/sessions/{session_id}/exports/{snapshot_id}")
def export_download(session_id: str, snapshot_id: str, request: Request) -> Response:
    reviewer_id = reviewer_for(request, session_id)
    content, mime, filename = export_file(session_id, snapshot_id, reviewer_id)
    return Response(content, media_type=mime, headers={"Content-Disposition": f'attachment; filename="{filename}"'})


@app.post("/api/v1/projects/{project_id}/imports/preview")
async def import_preview(project_id: str, request: Request, source_type: str = "blind") -> dict[str, Any]:
    write_guard(request)
    with reading() as conn:
        require_one(conn, "SELECT project_id FROM projects WHERE project_id=?", (project_id,), "项目不存在")
    return legacy_import.preview(project_id, source_type, await request.body())


@app.post("/api/v1/projects/{project_id}/imports", status_code=201)
async def import_confirm(project_id: str, request: Request) -> dict[str, Any]:
    body = await body_json(request)
    rid = write_guard(request)
    return legacy_import.import_blind(project_id, body, rid)


@app.post("/api/v1/projects/{project_id}/backups", status_code=201)
async def backup_create(project_id: str, request: Request) -> dict[str, Any]:
    body = await body_json(request)
    rid = write_guard(request)
    reviewer_id = str(body.get("reviewer_id") or request.query_params.get("reviewer_id") or "L")
    return create_backup(project_id, reviewer_id, body, rid)


@app.post("/api/v1/restore/preview")
async def restore_preview(request: Request) -> dict[str, Any]:
    write_guard(request)
    return inspect_restore(await request.body())


@app.post("/api/v1/restore", status_code=201)
async def restore_confirm(request: Request) -> dict[str, Any]:
    body = await body_json(request)
    write_guard(request)
    return restore_copy(str(body.get("token") or ""))


# ---------------------------------------------------------------------------
# V3-shaped compatibility API, backed by the same v12 tables
# ---------------------------------------------------------------------------


@app.get("/api/state")
def legacy_state(request: Request) -> dict[str, Any]:
    try:
        sid, rid = current(request)
    except ApiError as exc:
        if exc.code == "EMPTY_WORKSPACE":
            with reading() as conn:
                return empty_state(conn)
        raise
    return state_for(sid, rid)


@app.post("/api/new")
async def legacy_new(request: Request) -> dict[str, Any]:
    body = await body_json(request)
    write_guard(request, legacy=True)
    name = str(body.get("project") or "").strip()
    if not name:
        raise ApiError(422, "请填写项目名称", "NAME_REQUIRED")
    project_id = body.get("project_id")
    with reading() as conn:
        if project_id:
            require_one(conn, "SELECT 1 FROM projects WHERE project_id=? AND name=? AND archived_at IS NULL",
                        (project_id, name), "请重新选择项目")
        else:
            matches = [p for p in list_projects(conn) if p["name"] == name and not p["has_demo"]]
            if len(matches) > 1:
                raise ApiError(409, "存在同名项目，请从项目列表进入。", "AMBIGUOUS_PROJECT")
            project_id = matches[0]["project_id"] if matches else None
    if not project_id:
        project_id = create_project(name, "L")["project_id"]
    result = create_session(project_id, {"alias": body.get("student"), "task_name": body.get("task") or "主体任务",
                                         "take_no": body.get("take_no", 1), "group_name": body.get("group_name"),
                                         "book_version": body.get("book_version"),
                                         "reviewer_id": body.get("reviewer_id") or "R"})
    set_pointer(result["session_id"], result["reviewer_id"])
    return state_for(result["session_id"], result["reviewer_id"])


@app.post("/api/switch")
async def legacy_switch(request: Request) -> dict[str, Any]:
    body = await body_json(request)
    write_guard(request, legacy=True)
    sid = str(body.get("id") or "")
    if "project_id" in body:
        with reading() as conn:
            require_one(conn, "SELECT 1 FROM sessions WHERE project_id=? AND session_id=? AND demo=0",
                        (body["project_id"], sid), "会话不属于当前项目")
    rid = reviewer_for(request, sid, body)
    set_pointer(sid, rid)
    return state_for(sid, rid)


@app.post("/api/demo")
async def legacy_demo(request: Request) -> dict[str, Any]:
    write_guard(request, legacy=True)
    sid = create_demo()
    return state_for(sid, "R")


@app.post("/api/clip/delete")
async def remove_phase(request: Request) -> dict[str, Any]:
    body = await body_json(request)
    write_guard(request, legacy=True)
    sid, rid = current(request)
    with transaction() as conn:
        session_context(conn, sid, rid)
        filters = workspace(conn, sid, rid)["filters"]
        segments = filters.get("segments", [])
        target = body.get("segment")
        if target not in segments:
            raise ApiError(409, "该标记已变更，请刷新后重试。", "STALE_PHASE")
        segments.remove(target)
        if target[:2] == [filters.get("start_ms"), filters.get("end_ms")]:
            filters["phase"] = "task"
        conn.execute("UPDATE workspace SET filters_json=?,updated_at=? WHERE session_id=? AND reviewer_id=?",
                     (canonical(filters), now(), sid, rid))
    return state_for(sid, rid)


@app.post("/api/clip/range")
@app.post("/api/clip")
async def legacy_clip(request: Request) -> dict[str, Any]:
    body = await body_json(request)
    write_guard(request, legacy=True)
    sid, rid = current(request)
    state = state_for(sid, rid)
    start, end = body.get("start"), body.get("end")
    if any(isinstance(v, bool) or not isinstance(v, (int, float)) for v in (start, end)):
        raise ApiError(422, "选段必须是数字秒", "INVALID_TIME")
    start_ms, end_ms = int(round(start * 1000)), int(round(end * 1000))
    if start_ms < 0 or end_ms <= start_ms or (state["duration_ms"] and end_ms > state["duration_ms"]):
        raise ApiError(422, "选段超出原片或区间无效", "INVALID_RANGE")
    if request.url.path.endswith("/range") or body.get("range_only") is True:
        # Merge inside the workspace transaction, never replay stale phase labels.
        save_workspace(sid, rid, {"filters":{"start_ms":start_ms,"end_ms":end_ms},
                                  "cursor_ms":start_ms, "event_id":None, "evidence_id":None},
                       range_only=True)
        return state_for(sid, rid)
    work = state["workspace"]
    phase = body.get("phase", "task")
    if phase not in ("task", "interview", "exclude"):
        raise ApiError(422, "请选择正式任务、访谈或排除区间", "INVALID_PHASE")
    if body.get("phase") is None:
        phase = analysis_service.phase_for(work["filters"], start_ms, end_ms)
    filters = dict(work["filters"]) | {"start_ms": start_ms, "end_ms": end_ms, "phase": phase}
    # Keep disjoint ranges. Reclassifying a subrange preserves the surrounding labels.
    segments = []
    for a, b, label in work["filters"].get("segments", []):
        if a < start_ms:
            segments.append([a, min(b, start_ms), label])
        if b > end_ms:
            segments.append([max(a, end_ms), b, label])
    filters["segments"] = sorted(segments + [[start_ms, end_ms, phase]])
    save_workspace(sid, rid, {"route": work["route"], "event_id": work["event_id"], "evidence_id": work.get("evidence_id"),
                              "media_id": work["media_id"], "cursor_ms": work["cursor_ms"], "filters": filters})
    return state_for(sid, rid)


@app.post("/api/run")
async def legacy_run(request: Request) -> dict[str, Any]:
    write_guard(request, legacy=True)
    sid, rid = current(request)
    state = state_for(sid, rid)
    analysis_service.create_run(sid, rid, {"start_ms": state["start_ms"], "end_ms": state["end_ms"], "refresh": True,
                                           "branches": ["text", "rules"], "book_version": state["active_book"]})
    return state_for(sid, rid)


@app.get("/api/recognize")
def legacy_recognize_status(request: Request) -> dict[str, Any]:
    available = {"transcribe": dict(zip(("ok", "reason"), recognize.whisper_status())),
                 "ocr": dict(zip(("ok", "reason"), recognize.ocr_status()))}
    try:
        sid, rid = current(request)
    except ApiError:
        return {"running": False, "session": "", "stage": "", "detail": "", "error": "", "added": 0,
                "finished": 0, "results": {}, "available": available}
    with reading() as conn:
        run = one(conn, "SELECT r.run_id FROM runs r WHERE r.session_id=? AND EXISTS (SELECT 1 FROM chunks c WHERE c.session_id=r.session_id AND c.run_id=r.run_id AND c.branch IN ('asr','ocr')) ORDER BY r.created_at DESC LIMIT 1", (sid,))
    if not run:
        return {"running": False, "session": sid, "stage": "", "detail": "", "error": "", "added": 0,
                "finished": 0, "results": {}, "available": available}
    status = analysis_service.run_status(sid, run["run_id"], rid)
    results = status["results"]
    for key, result in results.items():
        if result["ok"] and result["added"] == 0 and not result["reason"]:
            result["reason"] = "未识别到内容"
    running = status["state"] in ("queued", "running")
    finished_token = int(digest([run["run_id"], status.get("finished_at")])[:12], 16) if status.get("finished_at") else 0
    stage_label = {"queued": "准备中", "running": "识别中", "partial": "本机识别部分完成",
                   "failed": "本机识别未完成", "done": "本机识别完成", "cancelled": "已取消"}.get(status["state"], status["state"])
    return {"running": running, "session": sid,
            "stage": stage_label, "detail": f"已完成 {status['done_branches']}/{status['total_branches']} 个分支",
            "error": "；".join(f"{x['branch']}: {x['error']}" for x in status["errors"]),
            "added": sum(x["added"] for x in results.values()), "finished": finished_token,
            "results": results, "available": available, "run_id": run["run_id"], "state": status["state"],
            "failed_chunks": status["errors"]}


@app.post("/api/recognize")
async def legacy_recognize(request: Request) -> dict[str, Any]:
    body = await body_json(request)
    write_guard(request, legacy=True)
    sid, rid = current(request)
    state = state_for(sid, rid)
    if state["demo"]:
        raise ApiError(403, "虚构演示没有真实素材，不能本机识别", "DEMO_READ_ONLY")
    branches = body.get("kinds") or ["transcribe"]
    analysis_service.create_run(sid, rid, {"start_ms": state["start_ms"], "end_ms": state["end_ms"], "audio_id": body.get("audio_id"),
                                           "branches": branches, "book_version": state["active_book"]})
    return legacy_recognize_status(request)


@app.post("/api/review")
async def legacy_review(request: Request) -> dict[str, Any]:
    body = await body_json(request)
    rid = write_guard(request, legacy=True)
    sid, reviewer_id = current(request)
    event_id = str(body.get("id") or "")
    with reading() as conn:
        event = one(conn, "SELECT * FROM events WHERE session_id=? AND event_id=?", (sid, event_id))
        if not event:
            raise ApiError(404, "事件不存在", "EVENT_MISSING")
    review_service.submit_review(sid, event_id, reviewer_id, {
        "expected_revision": body.get("revision", 0), "generation": event["generation"],
        "book_version": event["book_version"], "actor": body.get("actor"), "status": body.get("status"),
        "codes": body.get("codes") or [], "note": body.get("note") or "",
        "description": body.get("description"), "error_type": body.get("error_type", ""),
        "independent": body.get("independent", False), "distinct_from": body.get("distinct_from", []),
        "draft_version": body.get("draft_version", 0)}, rid)
    return state_for(sid, reviewer_id)


@app.post("/api/add")
async def legacy_add(request: Request) -> dict[str, Any]:
    body = await body_json(request)
    write_guard(request, legacy=True)
    sid, rid = current(request)
    text = str(body.get("text") or "").strip()
    if not text:
        raise ApiError(422, "请填写补录原文", "TEXT_REQUIRED")

    def milliseconds(seconds):
        if seconds is None:
            return None
        if type(seconds) not in (int, float) or not 0 <= seconds < 2**53 / 1000 or not math.isfinite(seconds):
            raise ApiError(422, "补录时间区间无效", "INVALID_TIME")
        return round(seconds * 1000)

    start_ms, end_ms = milliseconds(body.get("start")), milliseconds(body.get("end"))
    with transaction() as conn:
        ctx = session_context(conn, sid, rid)
        phase = review_service.manual_phase(conn, ctx, sid, rid, start_ms, end_ms, body)
        book = ctx["active_book"] or analysis_service._empty_book(conn, ctx["project_id"])
        event_id, evidence_id, media_id = new_id("E"), new_id("E"), new_id("M")
        ts = now()
        conn.execute("INSERT INTO media(session_id,media_id,kind,filename,rel_path,sha256,offset_ms,state) VALUES(?,?,'manual','手工补录',NULL,?,0,'ready')",
                     (sid, media_id, digest([sid, text, ts])))
        conn.execute("""INSERT INTO evidence(session_id,evidence_id,media_id,run_id,source_type,source_ref,source_key,actor,start_ms,end_ms,
            ordinal,raw_text,anchor_json,created_at) SELECT ?,?, ?,NULL,'manual','手工补录',?,?,?,?,
            COALESCE(MAX(ordinal),-1)+1,?,?,? FROM evidence WHERE session_id=?""",
            (sid, evidence_id, media_id, digest([text, ts]), body.get("actor") or "unknown", start_ms, end_ms,
             text, "{}", ts, sid))
        ordinal = int(conn.execute("SELECT COALESCE(MAX(ordinal),-1)+1 FROM events WHERE session_id=?", (sid,)).fetchone()[0])
        conn.execute("""INSERT INTO events(session_id,event_id,project_id,book_version,run_id,origin,actor,start_ms,end_ms,ordinal,
            lifecycle,generation,candidate_key,created_at) VALUES(?,?,?,?,NULL,'manual',?,?,?,?,'active',1,NULL,?)""",
            (sid, event_id, ctx["project_id"], book, body.get("actor") or "unknown", start_ms, end_ms, ordinal, ts))
        conn.execute("UPDATE events SET phase=? WHERE session_id=? AND event_id=?", (phase,sid,event_id))
        conn.execute("INSERT INTO event_evidence VALUES(?,?,?,'support')", (sid, event_id, evidence_id))
    return {**state_for(sid, rid), "created_event_id": event_id}


@app.post("/api/upload")
async def legacy_upload(request: Request, name: str = Query(default="")) -> dict[str, Any]:
    write_guard(request, legacy=True)
    sid, rid = current(request)
    await materials.save_upload(sid, rid, request, name)
    return state_for(sid, rid)


@app.post("/api/book")
async def legacy_book(request: Request, name: str = Query(default="")) -> dict[str, Any]:
    write_guard(request, legacy=True)
    sid, rid = current(request)
    state = state_for(sid, rid)
    if state["demo"]:
        raise ApiError(403, "虚构演示不允许替换编码表", "DEMO_READ_ONLY")
    preview = materials.preview_book(state["project_id"], await request.body(), name)
    published = materials.publish_book(state["project_id"], {"preview_id": preview["preview_id"]})
    materials.activate_book(sid, rid, {"book_version": published["book_version"],
                                       "expected_active_book": state["active_book"]})
    return state_for(sid, rid)


@app.get("/api/media")
def legacy_media(request: Request) -> Response:
    sid, _rid = current(request)
    path, mime = media_path(sid)
    return ranged_response(request, path, mime)


@app.get("/api/template")
def template() -> Response:
    return Response(books.template(), media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                    headers={"Content-Disposition": 'attachment; filename="xingji-codebook-template.xlsx"'})


@app.get("/api/export")
def legacy_export(request: Request, format: str = "xlsx") -> Response:
    sid, rid = current(request)
    result = create_export(sid, rid, {"format": format})
    content, mime, filename = export_file(sid, result["snapshot_id"], rid)
    if result["rows"].get("Events") == 0:
        raise ApiError(400, "还没有已确认的学生行为，请先复核", "EMPTY_EXPORT")
    return Response(content, media_type=mime, headers={"Content-Disposition": f'attachment; filename="{filename}"'})


if (DIST / "assets").is_dir():
    app.mount("/assets", StaticFiles(directory=str(DIST / "assets")), name="assets")


@app.get("/{full_path:path}")
def spa(full_path: str) -> Response:
    if full_path.startswith("api/") or full_path == "api":
        raise ApiError(404, "接口不存在", "API_MISSING")
    if full_path:
        candidate = (DIST / full_path).resolve()
        try:
            candidate.relative_to(DIST)
            if candidate.is_file():
                return FileResponse(candidate)
        except Exception:
            pass
    index = DIST / "index.html"
    if index.is_file():
        return FileResponse(index, headers={"Cache-Control": "no-cache"})
    raise ApiError(404, "前端尚未构建，请先执行 npm run build", "FRONTEND_MISSING")
