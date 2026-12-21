"""Read-only legacy archive previews and cancellable imports.

The browser blind-coding JSON path is implemented end-to-end.  V3 SQLite and the
older projects.sqlite3 are fingerprinted and counted for preview, but are never
opened for writes by this module.
"""
from __future__ import annotations

import json
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any

from backend.storage.db import (audit, canonical, digest, new_id, now, one, remember_request,
                 replay_request, require_one, rows, transaction)
from backend.errors import ApiError
from backend.storage.repository import session_context

PREVIEWS: dict[str, dict[str, Any]] = {}
LOCK = threading.Lock()


def preview(project_id: str, source_type: str, data: bytes) -> dict[str, Any]:
    if source_type not in ("lab", "v3", "blind", "backup"):
        raise ApiError(422, "未知存档类型", "IMPORT_TYPE")
    if not data or len(data) > 256 * 1024 * 1024:
        raise ApiError(422, "存档为空或超过 256 MiB 预检上限", "IMPORT_SIZE")
    checksum = digest(data)
    summary: dict[str, Any] = {"bytes": len(data), "checksum": checksum, "source_type": source_type,
                               "records": 0, "sessions": 0, "writable": False}
    if source_type == "blind":
        try:
            value = json.loads(data.decode("utf-8-sig"))
            records = value["records"]
            assert isinstance(records, list)
        except Exception as exc:
            raise ApiError(422, "盲编存档须为包含 records 数组的 JSON", "IMPORT_FORMAT") from exc
        summary.update(records=len(records), title=str(value.get("title") or "旧盲编存档"),
                       version=value.get("version"), writable=True,
                       duplicate_ids=len(records) - len({str(x.get("id")) for x in records}))
    else:
        # SQLite is read from an isolated temporary copy, never from a live source DB.
        import tempfile
        with tempfile.TemporaryDirectory(prefix="xingji-import-probe-") as tmp:
            path = Path(tmp) / "source.sqlite3"
            path.write_bytes(data)
            try:
                conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
                try:
                    if source_type == "lab":
                        count = conn.execute("SELECT count(*) FROM jobs").fetchone()[0]
                        summary.update(records=count, sessions=count)
                    elif source_type == "v3":
                        count = conn.execute("SELECT count(*) FROM sessions").fetchone()[0]
                        summary.update(sessions=count)
                    else:
                        summary.update(sessions=conn.execute("SELECT count(*) FROM sessions").fetchone()[0])
                finally:
                    conn.close()
            except sqlite3.DatabaseError as exc:
                raise ApiError(422, "不是可识别的 SQLite 存档", "IMPORT_FORMAT") from exc
    token = new_id("import")
    with LOCK:
        PREVIEWS[token] = {"project_id": project_id, "source_type": source_type, "data": data,
                           "checksum": checksum, "summary": summary, "expires": time.time() + 1800}
    return {"preview_id": token, **summary, "cancel_available": True}


def _get_preview(project_id: str, preview_id: str) -> dict[str, Any]:
    with LOCK:
        value = PREVIEWS.get(preview_id)
        if not value or value["project_id"] != project_id or value["expires"] < time.time():
            raise ApiError(404, "迁移预览已过期，请重新选择副本", "PREVIEW_EXPIRED")
        return value


def cancel(project_id: str, preview_id: str) -> dict[str, Any]:
    value = _get_preview(project_id, preview_id)
    with LOCK:
        PREVIEWS.pop(preview_id, None)
    return {"cancelled": True, "checksum": value["checksum"], "written": 0}


def import_blind(project_id: str, body: dict[str, Any], request_id: str) -> dict[str, Any]:
    preview = _get_preview(project_id, str(body.get("preview_id") or ""))
    if not body.get("confirm", True):
        return cancel(project_id, str(body.get("preview_id") or ""))
    if preview["source_type"] != "blind":
        raise ApiError(422, "该格式目前只支持只读预检，写入转换尚未开放", "IMPORT_WRITE_UNSUPPORTED")
    session_id = str(body.get("session_id") or "")
    reviewer_id = str(body.get("reviewer_id") or "")
    if not session_id or not reviewer_id:
        raise ApiError(422, "导入前必须明确目标会话和复核者映射", "IMPORT_MAPPING_REQUIRED")
    source = json.loads(preview["data"].decode("utf-8-sig"))
    records = source["records"]
    with transaction() as conn:
        scope = f"reviewer:{reviewer_id}:POST:/api/v1/projects/{project_id}/imports"
        replay = replay_request(conn, request_id, scope, body)
        if replay is not None:
            return replay
        ctx = session_context(conn, session_id, reviewer_id)
        if ctx["project_id"] != project_id:
            raise ApiError(403, "目标会话不属于当前项目", "FORBIDDEN")
        existing_batch = one(conn, "SELECT * FROM import_batches WHERE project_id=? AND source_type='blind' AND checksum=?",
                             (project_id, preview["checksum"]))
        if existing_batch:
            result = {"batch_id": existing_batch["batch_id"], "created": 0,
                      "matched": len(records), "conflicts": 0, "skipped": 0, "duplicate": True}
            return result
        batch_id = new_id("I")
        conn.execute("INSERT INTO import_batches(batch_id,project_id,source_type,checksum,namespace,summary_json,created_at) VALUES(?,?,?,?,?,?,?)",
                     (batch_id, project_id, "blind", preview["checksum"], str(body.get("namespace") or "browser-v1"),
                      canonical(preview["summary"]), now()))
        media_id = new_id("M")
        title = str(source.get("title") or "旧盲编存档")
        conn.execute("INSERT INTO media(session_id,media_id,kind,filename,rel_path,sha256,offset_ms,state) VALUES(?,?,'legacy',?,NULL,?,0,'ready')",
                     (session_id, media_id, title, preview["checksum"]))
        created = 0
        for index, record in enumerate(records):
            source_id = str(record.get("id") or f"row-{index+1}")
            text = str(record.get("text") or "")
            if not text:
                conn.execute("INSERT INTO import_map VALUES(?,?,?,?,?,?,?)",
                             (batch_id, "record", source_id, session_id, None, "skipped", canonical({"reason": "empty text"})))
                continue
            role = str(record.get("role") or record.get("speakerName") or "")
            actor = "student" if role == "学生" else "ai" if role.upper() == "AI" else "researcher" if role in ("研究者", "老师", "教师") else "unknown"
            start, end = record.get("start"), record.get("end")
            if not isinstance(start, int) or not isinstance(end, int) or start < 0 or end <= start:
                start = end = None
            evidence_id = new_id("E")
            original = {k: record.get(k) for k in ("id", "speakerId", "speakerName", "suggestion", "humanCode", "status", "note")}
            conn.execute("""INSERT INTO evidence(session_id,evidence_id,media_id,run_id,source_type,source_ref,source_key,actor,
                start_ms,end_ms,ordinal,raw_text,anchor_json,created_at) VALUES(?,?,?,NULL,'legacy',?,?,?,?,?,?,?,?,?)""",
                (session_id, evidence_id, media_id, title, digest([preview["checksum"], source_id]), actor, start, end,
                 int(conn.execute("SELECT COALESCE(MAX(ordinal),-1)+1 FROM evidence WHERE session_id=?", (session_id,)).fetchone()[0]),
                 text, canonical(original), now()))
            conn.execute("INSERT INTO import_map VALUES(?,?,?,?,?,?,?)",
                         (batch_id, "record", source_id, session_id, evidence_id, "created", canonical({"source_actor": role})))
            created += 1
        result = {"batch_id": batch_id, "created": created, "matched": 0,
                  "conflicts": 0, "skipped": len(records) - created, "duplicate": False,
                  "source_checksum": preview["checksum"]}
        remember_request(conn, request_id, scope, body, result)
        audit(conn, request_id, "import.completed", batch_id, project_id=project_id,
              session_id=session_id, reviewer_id=reviewer_id, delta=result)
        return result
