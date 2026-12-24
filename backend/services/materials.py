"""Material ingestion, immutable codebook previews and version activation."""
from __future__ import annotations

from contextlib import nullcontext
import csv
import io
import hashlib
import json
import re
import threading
import time
import uuid
from pathlib import Path
from typing import Any

from backend.services import books as books_mod
from backend.services import engine
from backend.storage.db import (DATA_DIR, audit, canonical, digest, new_id, now, one, remember_request,
                 replay_request, require_one, rows, transaction)
from backend.errors import ApiError
from backend.storage.repository import book_items, manual_materials, public_book, require_available_book, session_context, template_info, check_latest

MAX_UPLOAD = 3 * 1024 * 1024 * 1024
ALLOWED = {"mp4": "video", "wav": "audio", "m4a": "audio", "srt": "subtitle", "txt": "chat", "md": "chat", "csv": "chat"}
PREVIEWS: dict[str, dict[str, Any]] = {}
PREVIEW_LOCK = threading.Lock()


def parse_text(text, ext):
    if ext == "srt":
        return engine.parse_srt_text(text)
    if ext == "md":
        from backend.services.interaction_units import parse_records, clock_reference
        if not re.search(r"^## [👤🤖]", text, re.M):
            raise ApiError(422, "请选择 WorkBuddy 单会话 Markdown", "INVALID_CHAT")
        records = parse_records(text, 0)
        anchor, _ = clock_reference(records, 0)
        # Preserve the original clock. Its position in the video is decided at preview.
        return [dict(actor=r["actor"], text=r["text"], workbuddy=dict(
            anchor_clock=anchor, **{k:r[k] for k in ("clock","original_ms","order","reversed","uncertain") if k in r}))
            for r in records]
    if ext != "csv":
        return engine.parse_chat_txt(text)
    reader = csv.DictReader(io.StringIO(text))
    if not {"start_ms","action"} <= set(reader.fieldnames or []):
        raise ApiError(422,"操作日志 CSV 至少包括 start_ms 和 action 列","INVALID_LOG")
    items = []
    for line,row in enumerate(reader,2):
        try:
            start = int(row["start_ms"])
            end = int(row.get("end_ms") or start+1)
            actor = row.get("actor") or "unknown"
            if not 0<=start<end<2**63 or not (row["action"] or "").strip() or actor not in ("student","ai","unknown","researcher"):
                raise ValueError
        except (TypeError,ValueError):
            raise ApiError(422,f"操作日志第 {line} 行时间、主体或行为无效","INVALID_LOG") from None
        items.append({"t":start,"dur":end-start,"text":row["action"],"actor":actor,"operation":True})
    return items


def safe_name(name: str, allowed: set[str] | None = None) -> tuple[str, str]:
    base = Path((name or "").replace("\\", "/")).name.strip()
    base = re.sub(r"[\x00-\x1f]", "", base)
    ext = base.rsplit(".", 1)[-1].lower() if "." in base else ""
    if not base or base in (".", "..") or len(base) > 180:
        raise ApiError(422, "文件名无效或过长", "INVALID_FILENAME", "name")
    if ext not in (allowed or set(ALLOWED)):
        raise ApiError(422, "文件格式不支持，请选择 MP4、WAV、M4A、SRT、MD、TXT 或 CSV", "INVALID_MEDIA_TYPE", "name")
    return base, ext


def preview_book(project_id: str, data: bytes, name: str, mapping=None) -> dict[str, Any]:
    info = {}
    safe_name(name, {"csv", "xlsx", "json"})
    if not data:
        raise ApiError(422, "编码表文件为空", "EMPTY_BOOK")
    with transaction(immediate=False) as conn:
        require_one(conn, "SELECT project_id FROM projects WHERE project_id=?", (project_id,), "项目不存在")
    try:
        if name.lower().endswith(".json"):
            value = json.loads(data.decode("utf-8-sig"))
            if not isinstance(value, list):
                raise ValueError("JSON 编码表必须是规则数组")
            parsed = value
        else:
            parsed = books_mod.read_book(data, name, mapping, info)
    except ValueError as exc:
        raise ApiError(422, str(exc), "BOOK_VALIDATION", **info) from exc
    except Exception as exc:
        raise ApiError(422, "无法解析编码表，请检查格式", "BOOK_PARSE") from exc
    token = new_id("preview")
    with PREVIEW_LOCK:
        for key, item in list(PREVIEWS.items()):
            if item["expires"] < time.time():
                del PREVIEWS[key]
        PREVIEWS[token] = {"mapping":info.get("mapping",{}), "project_id": project_id, "name": Path(name).name, "parsed": parsed,
                           "checksum": digest(data), "expires": time.time() + 1800}
    return {**info,"preview_id": token, "name": Path(name).name, "sheets": [{"name": "首张工作表", "header_row": 1}],
            "rows": parsed[:10], "count": len(parsed), "errors": [], "expires_in": 1800}


def _preview(preview_id: str, project_id: str) -> dict[str, Any]:
    with PREVIEW_LOCK:
        value = PREVIEWS.get(preview_id)
        if not value or value["expires"] < time.time() or value["project_id"] != project_id:
            raise ApiError(404, "预览已过期或不属于当前项目，请重新上传", "PREVIEW_EXPIRED")
        return value


def save_template(project_id: str, session_id: str, reviewer_id: str, body: dict[str, Any], request_id: str) -> dict[str, Any]:
    """Publish and bind together. A lost response can be replayed without a second revision."""
    scope = f"reviewer:{reviewer_id}:POST:/projects/{project_id}/books/save"
    with transaction() as conn:
        ctx = session_context(conn, session_id, reviewer_id)
        if ctx["project_id"] != project_id or ctx["demo"]:
            raise ApiError(403, "仅可在当前研究项目保存模板", "FORBIDDEN")
        previous = replay_request(conn, request_id, scope, body)
        if previous is not None:
            return previous
        expected = body.get("expected_active_book")
        if "expected_active_book" not in body or ctx["active_book"] != expected or (
                body.get("edit_version") and body["edit_version"] != expected):
            raise ApiError(409, "录制的编码体系已变化，未保存，请刷新后核对", "BOOK_CONFLICT")
        published = publish_book(project_id, body, connection=conn)
        target = published["book_version"]
        result = activate_book(session_id, reviewer_id,
                               {"book_version":target, "expected_active_book":expected}, connection=conn)
        result.update(book_version=target, version_no=published["version_no"], reused=published["reused"])
        remember_request(conn, request_id, scope, body, result)
        audit(conn, request_id, "book.saved", target, project_id=project_id, session_id=session_id,
              reviewer_id=reviewer_id, delta={"from":expected, "to":target,"reused":published["reused"]})
        return result


def publish_book(project_id: str, body: dict[str, Any], request_id: str = "", *, connection=None) -> dict[str, Any]:
    preview = _preview(str(body.get("preview_id") or ""), project_id)
    parsed = preview["parsed"]
    # Confirmed IDs are revalidated even if a caller bypassed the normal preview.
    if not isinstance(parsed, list) or not parsed:
        raise ApiError(422, "没有可发布的编码指标", "EMPTY_BOOK")
    normalized = []
    seen = set()
    for index, item in enumerate(parsed, 1):
        if not isinstance(item, dict):
            raise ApiError(422, f"第 {index} 条指标不是对象", "BOOK_VALIDATION")
        code = str(item.get("id") or item.get("code_id") or "").strip()
        label = str(item.get("label") or "").strip()
        definition = str(item.get("definition") or "").strip()
        if not code or len(code) > 80 or "|" in code or code in seen or not label or not definition:
            raise ApiError(422, f"第 {index} 条指标缺号、重号或缺定义", "BOOK_VALIDATION")
        seen.add(code)
        normalized.append(item)
    # JSON editing must enforce the same hierarchy as CSV/XLSX import.
    parents = {str(item.get("id") or item.get("code_id")).strip(): str(item.get("parent_id") or "").strip()
               for item in normalized}
    checked = set()
    for code in parents:
        branch = set()
        while code and code not in checked:
            if code in branch or code not in parents:
                raise ApiError(422, "父指标缺失或层级循环，请核对 "+code, "BOOK_VALIDATION")
            branch.add(code)
            code = parents[code]
        checked.update(branch)
    mode = body.get("label_mode", "multiple")
    groups = body.get("exclusive_groups", [])
    if mode not in ("single","multiple") or not isinstance(groups,list) or any(
            not isinstance(g,list) or not all(isinstance(code,str) for code in g) or
            len(set(g)) < 2 or not set(g) <= seen for g in groups):
        raise ApiError(422, "互斥组须包含至少两个不同的本版代号", "INVALID_GROUP")
    identity = {"source": preview["checksum"], "codes": normalized}
    if mode != "multiple" or groups:
        identity.update(label_mode=mode, exclusive_groups=groups)
    edit = body.get("edit_version")
    if edit:
        identity["edit_version"] = edit
    elif body.get("manual_create"):
        identity["template_name"] = str(body.get("version_name") or "").strip()[:80]
    checksum = digest(identity)
    with (transaction() if connection is None else nullcontext(connection)) as conn:
        scope = f"project:{project_id}:POST:/api/v1/projects/{project_id}/books"
        if request_id:
            old = replay_request(conn, request_id, scope, body)
            if old is not None:
                return old
        source = require_available_book(conn, project_id, edit) if edit else None
        if source:
            check_latest(conn, project_id, source)
        existing = one(conn, "SELECT * FROM book_versions WHERE project_id=? AND checksum=?", (project_id, checksum))
        if existing:
            require_available_book(conn, project_id, existing["book_version"])
            return {"book_version": existing["book_version"], "version_no": existing["version_no"], "reused": True,
                    "codes": public_book(book_items(conn, existing["book_version"]))}
        version_no = int(conn.execute("SELECT COALESCE(MAX(version_no),0)+1 FROM book_versions WHERE project_id=?", (project_id,)).fetchone()[0])
        version = new_id("B")
        mapping = {"label_mode":mode, "exclusive_groups":groups,
                   "name":str(body.get("version_name") or preview["name"]).strip()[:80], "source_sha256": preview["checksum"],
                   "mapping": preview.get("mapping") or body.get("mapping") or {}, "sheet": body.get("sheet") or "首张工作表",
                   "header_row": body.get("header_row", 1)}
        if source:
            mapping.update(template_id=source["template_id"], name=source["name"] or "编码体系")
        conn.execute("INSERT INTO book_versions(book_version,project_id,version_no,checksum,mapping_json,created_at) VALUES(?,?,?,?,?,?)",
                     (version, project_id, version_no, checksum, canonical(mapping), now()))
        for item in normalized:
            keywords = item.get("keywords") or []
            exclude = item.get("exclude") or []
            if isinstance(keywords, str):
                keywords = books_mod.split(keywords) if hasattr(books_mod, "split") else re.split(r"[；;\n|]+", keywords)
            if isinstance(exclude, str):
                exclude = books_mod.split(exclude) if hasattr(books_mod, "split") else re.split(r"[；;\n|]+", exclude)
            conn.execute("""INSERT INTO codes(book_version,code_id,parent_id,label,definition,inclusion,exclusion,examples,
                counterexamples,keywords_json,exclude_json,match_mode,priority) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                (version, str(item.get("id") or item.get("code_id")).strip(), str(item.get("parent_id") or "").strip() or None,
                 str(item.get("label")), str(item.get("definition")), str(item.get("inclusion_guidance") or item.get("inclusion") or ""),
                 str(item.get("exclusion_guidance") or item.get("exclusion") or ""), str(item.get("examples") or ""),
                 str(item.get("counterexamples") or ""), canonical(keywords), canonical(exclude),
                 "all" if str(item.get("mode") or item.get("match_mode") or "") in ("all", "全部", "所有") else "any",
                 int(item.get("priority") or 0)))
        result = {"book_version": version, "version_no": version_no, "reused": False,
                  "codes": public_book(book_items(conn, version))}
        if request_id:
            remember_request(conn, request_id, scope, body, result)
            audit(conn, request_id, "book.published", version, project_id=project_id,
                  delta={"version_no": version_no, "count": len(normalized)})
        return result


def change_template(project_id: str, version: str, action: str, request_id: str) -> dict[str, Any]:
    if action not in ("trash", "restore"):
        raise ApiError(404, "未知模板操作", "NOT_FOUND")
    scope = f"project:{project_id}:POST:/books/{version}/{action}"
    with transaction() as conn:
        old = replay_request(conn, request_id, scope, {})
        if old is not None:
            return old
        info = template_info(conn, project_id, version)
        check_latest(conn, project_id, info)
        root = info["template_id"]
        if action == "trash":
            changed = conn.execute("INSERT OR IGNORE INTO book_trash VALUES(?,?)", (root, now()))
        else:
            changed = conn.execute("DELETE FROM book_trash WHERE book_version=?", (root,))
        if not changed.rowcount:
            raise ApiError(409, "模板状态已变化，请刷新列表", "BOOK_CONFLICT")
        result = {"book_version":version, "deleted":action=="trash"}
        remember_request(conn, request_id, scope, {}, result)
        audit(conn, request_id, "book."+action, version, project_id=project_id)
        return result


def activate_book(session_id: str, reviewer_id: str, body: dict[str, Any], request_id: str = "", *, connection=None) -> dict[str, Any]:
    target = body.get("book_version")
    expected = body.get("expected_active_book")
    with (transaction() if connection is None else nullcontext(connection)) as conn:
        ctx = session_context(conn, session_id, reviewer_id)
        if ctx["active_book"] != expected:
            raise ApiError(409, "当前启用版本已变化，请刷新后重试", "BOOK_CONFLICT",
                           current_active_book=ctx["active_book"])
        require_available_book(conn, ctx["project_id"], target)
        if body.get("batch"):
            source = session_context(conn, str(body.get("source_session_id") or ""))
            if (source["project_id"] != ctx["project_id"] or source["demo"] or source["active_book"] != target
                    or ctx["demo"] or ctx["active_book"] or one(conn, "SELECT 1 FROM events WHERE session_id=?", (session_id,))
                    or one(conn, "SELECT 1 FROM runs WHERE session_id=? AND state IN ('queued','running','paused')", (session_id,))):
                raise ApiError(409, "来源版本已变更或该录制已使用，请刷新后核对", "BOOK_CONFLICT")
            codes = book_items(conn, target)
            if not codes or any("示例，使用前请替换" in code["definition"] for code in codes):
                raise ApiError(409, "请先替换编码表示例，再批量应用", "BOOK_TEMPLATE")
        affected = int(conn.execute("SELECT count(*) FROM events WHERE session_id=? AND lifecycle='active'", (session_id,)).fetchone()[0])
        conn.execute("UPDATE sessions SET active_book=? WHERE session_id=?", (target, session_id))
        result = {"session_id": session_id, "active_book": target, "affected_events": affected}
        if request_id:
            scope = f"reviewer:{reviewer_id}:PUT:/api/v1/sessions/{session_id}/book"
            if not replay_request(conn, request_id, scope, body):
                remember_request(conn, request_id, scope, body, result)
                audit(conn, request_id, "book.activated", target, project_id=ctx["project_id"],
                      session_id=session_id, reviewer_id=reviewer_id, delta={"from": expected, "to": target})
        return result


def _check_slot(conn, session_id: str, kind: str) -> None:
    if kind in ("video", "audio") and one(conn,
            "SELECT 1 FROM media WHERE session_id=? AND kind=? AND state!='archived'", (session_id, kind)):
        raise ApiError(409, "已有同类音视频，请先移除当前文件或添加另一次录制。", "MEDIA_OCCUPIED")


def change_media(session_id: str, media_id: str, reviewer_id: str, action: str, body: dict, request_id: str):
    """Move one material to or from this recording's trash, retaining immutable evidence."""
    version = body.get("archive_revision")
    if action not in ("delete", "restore") or type(version) is not int or version < 0:
        raise ApiError(422, "材料操作或版本无效，请刷新后重试", "INVALID_MEDIA_ACTION")
    scope = f"reviewer:{reviewer_id}:POST:/api/v1/sessions/{session_id}/media/{media_id}/{action}"
    with transaction() as conn:
        ctx = session_context(conn, session_id, reviewer_id)
        replay = replay_request(conn, request_id, scope, body)
        if replay is not None:
            return replay
        keys = (session_id, media_id)
        media = require_one(conn, "SELECT * FROM media WHERE session_id=? AND media_id=?", keys, "找不到本次录制的材料")
        manual = media["kind"] == "manual"
        regular = media["kind"] in ALLOWED.values() and (media["external_path"] or media["rel_path"])
        if ctx["demo"] or not (manual or regular):
            raise ApiError(409, "只能移除上传或引用的研究材料", "PROTECTED_MEDIA")
        restoring = action == "restore"
        if version != media["archive_revision"] or restoring != (media["state"] == "archived"):
            raise ApiError(409, "该材料已变更，请刷新页面后核对", "STALE_MEDIA")
        if one(conn, "SELECT 1 FROM runs WHERE session_id=? AND state IN ('queued','running','paused')", (session_id,)):
            raise ApiError(409, "分析尚未结束，请先完成或取消任务", "MEDIA_BUSY")
        if manual:
            record = manual_materials(conn, session_id, media_id)[media_id]
            if record["delete_reason"]:
                raise ApiError(409, "手工补录" + record["delete_reason"] + "，请先核对原记录。", "PROTECTED_MEDIA")
            event_id = record["event_id"]
            conn.execute("""UPDATE events SET lifecycle=?,generation=generation+1
                         WHERE session_id=? AND event_id=?""",
                         ("active" if restoring else "retired",session_id,event_id))
            if not restoring:
                conn.execute("""UPDATE workspace SET event_id=NULL,cursor_ms=NULL
                             WHERE session_id=? AND event_id=?""", (session_id,event_id))
        if restoring:
            _check_slot(conn, session_id, media["kind"])
            state = media["previous_state"]
            if state not in ("ready", "unaligned", "missing"):
                raise ApiError(409, "无法恢复此历史材料", "PROTECTED_MEDIA")
        else:
            if not manual and one(conn, """SELECT 1 FROM event_evidence j JOIN evidence e USING(session_id,evidence_id)
                    WHERE e.session_id=? AND e.media_id=? LIMIT 1""", keys):
                raise ApiError(409, "该材料已关联行为记录。为保留编码依据，请添加另一次录制。", "MEDIA_IN_USE")
            state = "archived"
            conn.execute("""UPDATE workspace SET media_id=NULL,cursor_ms=NULL WHERE session_id=? AND media_id=?""", keys)
            conn.execute("""UPDATE workspace SET evidence_id=NULL WHERE session_id=? AND evidence_id IN
                (SELECT evidence_id FROM evidence WHERE session_id=? AND media_id=?)""", (session_id, *keys))
        conn.execute("""UPDATE media SET state=?, previous_state=?, archive_revision=archive_revision+1
            WHERE session_id=? AND media_id=?""", (state, None if restoring else media["state"], *keys))
        result = {"media_id":media_id, "state":state, "archive_revision":version+1}
        if manual:
            result["event_id"] = event_id
        remember_request(conn, request_id, scope, body, result)
        audit(conn, request_id, "media."+action, media_id, project_id=ctx["project_id"],
              session_id=session_id, reviewer_id=reviewer_id, delta=result)
        return result


def align_media(session_id: str, media_id: str, reviewer_id: str, body: dict[str, Any], request_id: str = "") -> dict[str, Any]:
    offset = body.get("offset_ms")
    reason = str(body.get("reason") or "").strip()
    anchors = body.get("anchors") or []
    if isinstance(offset, bool) or not isinstance(offset, int):
        raise ApiError(422, "offset_ms 必须是整数毫秒", "INVALID_TIME", "offset_ms")
    if not reason or not isinstance(anchors, list) or len(anchors) < 2:
        raise ApiError(422, "请提供两对校时点及确认理由", "ALIGNMENT_REQUIRED")
    with transaction() as conn:
        ctx = session_context(conn, session_id, reviewer_id)
        scope = f"reviewer:{reviewer_id}:PATCH:/api/v1/sessions/{session_id}/media/{media_id}/alignment"
        if request_id:
            replay = replay_request(conn, request_id, scope, body)
            if replay is not None:
                return replay
        media = require_one(conn, "SELECT * FROM media WHERE session_id=? AND media_id=? AND state!='archived'", (session_id, media_id), "材料不存在")
        video = one(conn, "SELECT media_id,duration_ms FROM media WHERE session_id=? AND kind='video' AND state='ready'", (session_id,))
        if not video or media["kind"] != "audio" or media["state"] == "missing":
            raise ApiError(422, "请先关联本次录制的录屏与独立录音", "INVALID_ALIGNMENT")
        if abs(offset) > max(video["duration_ms"] or 0, media["duration_ms"] or 0):
            raise ApiError(422, "偏移超出材料范围", "INVALID_ALIGNMENT")
        differences = []
        for index, pair in enumerate(anchors):
            if not isinstance(pair, dict) or any(type(pair.get(k)) is not int for k in ("video_ms","audio_ms")):
                raise ApiError(422, "校时点必须包含整数 video_ms 与 audio_ms", "INVALID_ALIGNMENT")
            if any(not length or not 0 <= pair[k] <= length
                   for k,length in (("audio_ms",media["duration_ms"]), ("video_ms",video["duration_ms"]))):
                raise ApiError(422, "校时点超出材料范围", "INVALID_ALIGNMENT")
            if index and any(pair[k] <= anchors[index-1][k] for k in ("video_ms","audio_ms")):
                raise ApiError(422, "录屏与录音中的校时点都须按时间递增", "INVALID_ALIGNMENT")
            differences.append(pair["video_ms"] - pair["audio_ms"])
        unaligned = max(differences) - min(differences) > 500 or any(abs(d-offset)>500 for d in differences)
        state = "unaligned" if unaligned else "ready"
        conn.execute("UPDATE media SET offset_ms=?,state=? WHERE session_id=? AND media_id=?", (offset, state, session_id, media_id))
        affected = int(conn.execute("SELECT count(*) FROM evidence WHERE session_id=? AND media_id=?", (session_id, media_id)).fetchone()[0])
        result = {"media_id": media_id, "offset_ms": offset, "state": state, "affected_evidence": affected,
                  "message": "校时差超过 500 毫秒，已标记未对齐，禁止自动合并" if unaligned else "校时完成"}
        if request_id:
            remember_request(conn, request_id, scope, body, result)
            audit(conn, request_id, "media.aligned", media_id, project_id=ctx["project_id"],
                  session_id=session_id, reviewer_id=reviewer_id, delta={"offset_ms": offset, "state": state,
                  "reason": reason, "video_id": video["media_id"], "anchors": anchors})
        return result


async def save_upload(session_id: str, reviewer_id: str, request, name: str) -> dict[str, Any]:
    """Stream one upload to a same-volume temporary file, then atomically rename it."""
    safe, ext = safe_name(name)
    kind = ALLOWED[ext]
    with transaction(immediate=False) as conn:
        ctx = session_context(conn, session_id, reviewer_id)
        if ctx["demo"]:
            raise ApiError(403, "虚构演示会话不允许写入真实材料，请新建研究会话", "DEMO_READ_ONLY")
    directory = DATA_DIR / "files" / session_id
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    tmp = directory / f".{uuid.uuid4().hex}.part"
    sha = hashlib.sha256()
    size = 0
    final = None
    try:
        with tmp.open("wb") as fh:
            async for chunk in request.stream():
                if not chunk:
                    continue
                size += len(chunk)
                if size > MAX_UPLOAD:
                    raise ApiError(413, "单个文件不能超过 3 GiB", "FILE_TOO_LARGE")
                sha.update(chunk)
                fh.write(chunk)
        if not size:
            raise ApiError(400, "文件内容为空", "EMPTY_FILE")
        checksum = sha.hexdigest()
        final = directory / f"{uuid.uuid4().hex}.{ext}"
        rel = final.relative_to(DATA_DIR)
        duration = None
        if kind in ("video", "audio"):
            from backend.integrations import local_media
            result = local_media._run([local_media.FFPROBE, "-v", "error", "-show_entries", "format=duration",
                                       "-of", "default=nw=1:nk=1", str(tmp)], timeout=30)
            try:
                seconds = float((result.stdout or "").strip().splitlines()[0]) if result.returncode == 0 else 0
            except (ValueError, IndexError):
                seconds = 0
            if seconds <= 0:
                raise ApiError(422, "无法读取音视频时长，请确认文件可正常解码", "MEDIA_DECODE")
            duration = int(round(seconds * 1000))
        parsed = []
        if kind in ("subtitle", "chat"):
            raw = tmp.read_bytes()
            try:
                text = raw.decode("utf-8-sig")
            except UnicodeDecodeError:
                try:
                    text = raw.decode("gb18030")
                except Exception as exc:
                    raise ApiError(422, "文本编码无法识别，请使用 UTF-8", "TEXT_ENCODING") from exc
            parsed = parse_text(text,ext)
            if not parsed:
                raise ApiError(422, "未能解析出有效文本", "EMPTY_TEXT")
        with transaction() as conn:
            session_context(conn, session_id, reviewer_id)
            duplicate = one(conn, "SELECT * FROM media WHERE session_id=? AND kind=? AND sha256=?", (session_id, kind, checksum))
            if duplicate:
                tmp.unlink(missing_ok=True)
                if duplicate["state"] == "archived":
                    raise ApiError(409, "此文件已在已删除材料中，请直接恢复。", "MEDIA_ARCHIVED")
                return {"media_id": duplicate["media_id"], "sha256": checksum, "duplicate": True, "added_evidence": 0}
            _check_slot(conn, session_id, kind)
            tmp.replace(final)
            media_id = new_id("M")
            added = _insert_media_rows(conn,session_id,media_id,kind,safe,checksum,duration,parsed,
                                       storage_mode="project",rel_path=str(rel),external_path=None)
            return {"media_id": media_id, "sha256": checksum, "duration_ms": duration, "duplicate": False,
                    "added_evidence": added, "state": "ready"}
    except Exception:
        tmp.unlink(missing_ok=True)
        if final is not None:
            final.unlink(missing_ok=True)
        raise


def _probe_duration(path: Path) -> int:
    from backend.integrations import local_media
    result = local_media._run([local_media.FFPROBE, "-v", "error", "-show_entries", "format=duration",
                               "-of", "default=nw=1:nk=1", str(path)], timeout=30)
    try:
        seconds = float((result.stdout or "").strip().splitlines()[0]) if result.returncode == 0 else 0
    except (ValueError, IndexError):
        seconds = 0
    if seconds <= 0:
        raise ApiError(422, "无法读取音视频时长，请确认文件可正常解码", "MEDIA_DECODE")
    return int(round(seconds * 1000))


def _parse_text(path: Path, ext: str) -> list[dict[str, Any]]:
    raw = path.read_bytes()
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        try:
            text = raw.decode("gb18030")
        except Exception as exc:
            raise ApiError(422, "文本编码无法识别，请使用 UTF-8", "TEXT_ENCODING") from exc
    parsed = parse_text(text,ext)
    if not parsed:
        raise ApiError(422, "未能解析出有效文本", "EMPTY_TEXT")
    return parsed


def _insert_media_rows(conn, session_id: str, media_id: str, kind: str, safe: str, checksum: str,
                       duration: int | None, parsed: list[dict[str, Any]], *,
                       storage_mode: str, rel_path: str | None, external_path: str | None) -> int:
    conn.execute("""INSERT INTO media(session_id,media_id,kind,filename,rel_path,sha256,duration_ms,offset_ms,state,storage_mode,external_path)
                    VALUES(?,?,?,?,?,?,?,0,'ready',?,?)""",
                 (session_id, media_id, kind, safe, rel_path, checksum, duration, storage_mode, external_path))
    added = 0
    for item in parsed:
        evidence_id = new_id("E")
        start = int(item.get("t") or 0) if int(item.get("dur") or 0) > 0 or int(item.get("t") or 0) > 0 else None
        end = start + max(1, int(item.get("dur") or 0)) if start is not None else None
        source_type = "srt" if kind == "subtitle" else "txt"
        source_key = digest([checksum, added, source_type, item.get("text")])
        anchor = {"operation": bool(item.get("operation")), "line": added + 1, "char_start": 0, "char_end": len(str(item.get("text") or ""))}
        if kind == "chat":
            anchor["message_id"] = added + 1
            if "workbuddy" in item:
                anchor["workbuddy"] = item["workbuddy"]
        conn.execute("""INSERT INTO evidence(session_id,evidence_id,media_id,run_id,source_type,source_ref,source_key,actor,
            start_ms,end_ms,ordinal,raw_text,anchor_json,created_at) VALUES(?,?,?,NULL,?,?,?,?,?,?,?,?,?,?)""",
            (session_id, evidence_id, media_id, source_type, safe, source_key, item.get("actor") or "unknown",
             start, end, added, str(item.get("text") or ""), canonical(anchor), now()))
        added += 1
    return added


def register_reference(session_id: str, reviewer_id: str, body: dict[str, Any], request_id: str = "") -> dict[str, Any]:
    """A03：引用模式注册。文件保留在原位置，不复制进项目；移动后可通过 relink 重新关联。"""
    raw_path = str(body.get("path") or "").strip()
    if not raw_path:
        raise ApiError(422, "请提供本地文件的绝对路径", "PATH_REQUIRED", "path")
    path = Path(raw_path).expanduser()
    if not path.is_absolute():
        raise ApiError(422, "请使用绝对路径（从「选择本地文件」对话框获取）", "PATH_NOT_ABSOLUTE", "path")
    if not path.is_file():
        raise ApiError(422, "文件不存在或不可读取", "PATH_NOT_FILE", "path")
    safe, ext = safe_name(body.get("name") or path.name)
    kind = ALLOWED[ext]
    sha = hashlib.sha256()
    size = 0
    with path.open("rb") as fh:
        while True:
            chunk = fh.read(1024 * 1024)
            if not chunk:
                break
            size += len(chunk)
            sha.update(chunk)
    if not size:
        raise ApiError(400, "文件内容为空", "EMPTY_FILE")
    checksum = sha.hexdigest()
    duration = _probe_duration(path) if kind in ("video", "audio") else None
    parsed = _parse_text(path, ext) if kind in ("subtitle", "chat") else []
    with transaction() as conn:
        ctx = session_context(conn, session_id, reviewer_id)
        if ctx["demo"]:
            raise ApiError(403, "虚构演示会话不允许写入真实材料，请新建研究会话", "DEMO_READ_ONLY")
        scope = f"reviewer:{reviewer_id}:POST:/api/v1/sessions/{session_id}/media/reference"
        if request_id:
            replay = replay_request(conn, request_id, scope, body)
            if replay is not None:
                return replay
        duplicate = one(conn, "SELECT * FROM media WHERE session_id=? AND kind=? AND sha256=?", (session_id, kind, checksum))
        if duplicate:
            if duplicate["state"] == "archived":
                raise ApiError(409, "此文件已在已删除材料中，请直接恢复。", "MEDIA_ARCHIVED")
            result = {"media_id": duplicate["media_id"], "sha256": checksum, "duplicate": True, "added_evidence": 0}
            if request_id:
                remember_request(conn, request_id, scope, body, result)
            return result
        _check_slot(conn, session_id, kind)
        media_id = new_id("M")
        added = _insert_media_rows(conn, session_id, media_id, kind, safe, checksum, duration, parsed,
                                   storage_mode="external", rel_path=None, external_path=str(path.resolve()))
        result = {"media_id": media_id, "sha256": checksum, "duration_ms": duration, "duplicate": False,
                  "added_evidence": added, "state": "ready", "storage_mode": "external",
                  "external_path": str(path.resolve())}
        if request_id:
            remember_request(conn, request_id, scope, body, result)
        audit(conn, request_id, "media.referenced", media_id, project_id=ctx["project_id"],
              session_id=session_id, reviewer_id=reviewer_id,
              delta={"kind": kind, "sha256": checksum, "external": True})
        return result


def relink_media(session_id: str, media_id: str, reviewer_id: str, body: dict[str, Any], request_id: str = "") -> dict[str, Any]:
    """A03：原文件移动后重新关联。校验摘要一致才更新路径；证据与编码不变。"""
    raw_path = str(body.get("path") or "").strip()
    if not raw_path:
        raise ApiError(422, "请提供文件的新位置", "PATH_REQUIRED", "path")
    path = Path(raw_path).expanduser()
    if not path.is_file():
        raise ApiError(422, "文件不存在或不可读取", "PATH_NOT_FILE", "path")
    sha = hashlib.sha256()
    with path.open("rb") as fh:
        while True:
            chunk = fh.read(1024 * 1024)
            if not chunk:
                break
            sha.update(chunk)
    checksum = sha.hexdigest()
    with transaction() as conn:
        ctx = session_context(conn, session_id, reviewer_id)
        media = require_one(conn, "SELECT * FROM media WHERE session_id=? AND media_id=? AND state!='archived'",
                            (session_id, media_id), "材料不存在或不属于当前会话")
        if media["sha256"] != checksum:
            raise ApiError(409, "新位置的文件摘要与原片不一致，未重新关联", "RELINK_CHECKSUM")
        scope = f"reviewer:{reviewer_id}:POST:/api/v1/sessions/{session_id}/media/{media_id}/relink"
        if request_id:
            replay = replay_request(conn, request_id, scope, body)
            if replay is not None:
                return replay
        new_storage = "external"
        new_rel = None
        new_external = str(path.resolve())
        conn.execute("""UPDATE media SET storage_mode=?, rel_path=?, external_path=?, state='ready'
                        WHERE session_id=? AND media_id=?""",
                     (new_storage, new_rel, new_external, session_id, media_id))
        result = {"media_id": media_id, "sha256": checksum, "storage_mode": new_storage,
                  "external_path": new_external, "state": "ready",
                  "note": "已重新关联；证据与编码保持不变"}
        if request_id:
            remember_request(conn, request_id, scope, body, result)
        audit(conn, request_id, "media.relinked", media_id, project_id=ctx["project_id"],
              session_id=session_id, reviewer_id=reviewer_id, delta={"sha256": checksum})
        return result


def file_picker() -> dict[str, Any]:
    """macOS 原生文件选择对话框，返回所选文件的绝对路径；取消时 cancelled=true。"""
    import subprocess
    import sys as _sys
    if _sys.platform != "darwin":
        return {"supported": False, "cancelled": True, "reason": "当前系统不支持原生文件选择，请直接输入路径"}
    try:
        script = """set picked to choose file with prompt "选择研究材料（可多选，引用原位置）" with multiple selections allowed
set resultPaths to {}
repeat with f in picked
    set end of resultPaths to POSIX path of f
end repeat
set AppleScript's text item delimiters to ASCII character 30
return resultPaths as text"""
        proc = subprocess.run(["osascript", "-e", script],
                              capture_output=True, text=True, timeout=300)
    except FileNotFoundError:
        return {"supported": False, "cancelled": True, "reason": "未找到 osascript，请直接输入路径"}
    if proc.returncode != 0:
        return {"supported": True, "cancelled": True}
    chosen = proc.stdout.rstrip("\r\n")
    if not chosen:
        return {"supported": True, "cancelled": True}
    paths = chosen.split(chr(30))
    return {"supported": True, "cancelled": False, "path": paths[0], "paths": paths}
