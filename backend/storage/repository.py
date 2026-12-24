"""Normalized repository for the unified workspace.

All queries that touch events, evidence or reviews are session-scoped.  This module
also provides the small V3-shaped projection used by the existing React components;
it is a view over the new tables, not a second data store.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

from backend.storage.db import (DATA_DIR, audit, canonical, digest, new_id, now, one, reading,
                 remember_request, replay_request, require_one, rows, transaction)
from backend.errors import ApiError
from backend.services.settings_service import _settings_from_conn

ACTORS = {"student", "ai", "researcher", "unknown"}
STATUSES = {"pending", "confirmed", "excluded", "deferred"}


def clean_text(value: Any, field: str, maximum: int = 160, *, required: bool = True) -> str:
    text = str(value or "").strip()
    if required and not text:
        raise ApiError(422, f"请填写{field}", "FIELD_REQUIRED", field)
    if len(text) > maximum:
        raise ApiError(422, f"{field}过长", "FIELD_TOO_LONG", field)
    return text


def session_context(conn, session_id: str, reviewer_id: str | None = None) -> dict[str, Any]:
    ctx = require_one(conn, """
        SELECT s.*,p.name AS project,st.alias AS student,st.group_name,t.name AS task
        FROM sessions s JOIN projects p USING(project_id)
        JOIN students st ON st.project_id=s.project_id AND st.student_id=s.student_id
        JOIN tasks t ON t.project_id=s.project_id AND t.task_id=s.task_id
        WHERE s.session_id=? AND p.archived_at IS NULL""", (session_id,), "会话不存在或项目已移入回收站")
    if reviewer_id:
        membership = one(conn, "SELECT * FROM session_reviewers WHERE session_id=? AND reviewer_id=?",
                         (session_id, reviewer_id))
        if not membership:
            raise ApiError(403, "当前复核者不属于该会话", "FORBIDDEN")
        ctx["lane"] = membership["lane"]
        ctx["reviewer_id"] = reviewer_id
    return ctx


def create_project(name: Any, lead_alias: Any = "L", request_id: str = "") -> dict[str, Any]:
    name = clean_text(name, "项目名称", 80)
    lead_alias = clean_text(lead_alias or "L", "负责人代号", 40)
    with transaction() as conn:
        body = {"name": name, "lead_alias": lead_alias}
        scope = f"reviewer:{lead_alias}:POST:/api/v1/projects"
        if request_id:
            old = replay_request(conn, request_id, scope, body)
            if old is not None:
                return old
        project_id = new_id("P")
        reviewer_id = new_id("R")
        ts = now()
        conn.execute("INSERT INTO projects VALUES(?,?,?,NULL)", (project_id, name, ts))
        conn.execute("INSERT INTO reviewers VALUES(?,?,?,?)", (reviewer_id, project_id, lead_alias, "lead"))
        result = {"project_id": project_id, "reviewer_id": reviewer_id, "name": name}
        if request_id:
            remember_request(conn, request_id, scope, body, result)
            audit(conn, request_id, "project.created", project_id, project_id=project_id,
                  reviewer_id=None, delta={"name": name})
        return result


def ensure_reviewer(conn, project_id: str, session_id: str | None, reviewer: Any,
                    *, role: str = "coder", lane: str = "single") -> str:
    alias = clean_text(reviewer or "R", "复核人代号", 40)
    row = one(conn, "SELECT * FROM reviewers WHERE project_id=? AND (reviewer_id=? OR alias=?)",
              (project_id, alias, alias))
    reviewer_id = row["reviewer_id"] if row else new_id("R")
    if not row:
        conn.execute("INSERT INTO reviewers VALUES(?,?,?,?)", (reviewer_id, project_id, alias, role))
    if session_id:
        membership = one(conn, "SELECT * FROM session_reviewers WHERE session_id=? AND reviewer_id=?",
                         (session_id, reviewer_id))
        if membership:
            return reviewer_id
        occupied = one(conn, "SELECT reviewer_id FROM session_reviewers WHERE session_id=? AND lane=?",
                       (session_id, lane))
        if occupied and occupied["reviewer_id"] != reviewer_id:
            raise ApiError(409, f"会话的 {lane} 身份已分配给其他复核者", "LANE_CONFLICT")
        conn.execute("INSERT INTO session_reviewers VALUES(?,?,?,?)",
                     (session_id, project_id, reviewer_id, lane))
    return reviewer_id


def change_project(project_id: str, action: str, request_id: str, student_id: str = "") -> dict[str, bool]:
    scope = f"project:{project_id}:{action}:{student_id}"
    with transaction() as conn:
        replay = replay_request(conn, request_id, scope, {})
        if replay is not None:
            return replay
        project = require_one(conn, "SELECT archived_at FROM projects WHERE project_id=?", (project_id,), "项目不存在")
        if project["archived_at"] and action != "restore":
            raise ApiError(409, "项目已在回收站中", "PROJECT_ARCHIVED")
        if action == "delete-student":
            ids = (project_id, student_id)
            require_one(conn, "SELECT 1 FROM students WHERE project_id=? AND student_id=?", ids, "学生不存在")
            if one(conn, "SELECT 1 FROM sessions WHERE project_id=? AND student_id=?", ids):
                raise ApiError(409, "该学生已有录制会话，不能删除。", "STUDENT_IN_USE")
            conn.execute("DELETE FROM student_identities WHERE project_id=? AND student_id=?", ids)
            conn.execute("DELETE FROM students WHERE project_id=? AND student_id=?", ids)
        elif action in ("archive", "restore"):
            if action == "archive" and one(conn, """SELECT 1 FROM runs WHERE project_id=?
                    AND state IN ('queued','running','paused')""", (project_id,)):
                raise ApiError(409, "请先结束项目中的分析任务。", "PROJECT_BUSY")
            conn.execute("UPDATE projects SET archived_at=? WHERE project_id=?",
                         (now() if action == "archive" else None, project_id))
        else:
            raise ApiError(422, "未知操作", "INVALID_ACTION")
        result = {"ok": True}
        remember_request(conn, request_id, scope, {}, result)
        return result


def add_students(project_id: str, entries: Any, request_id: str) -> dict[str, int]:
    if not isinstance(entries, list) or not entries:
        raise ApiError(422, "请粘贴学生名单", "EMPTY_ROSTER")
    scope = f"POST:/api/v1/projects/{project_id}/students"
    with transaction() as conn:
        old = replay_request(conn, request_id, scope, {"items": entries})
        if old is not None:
            return old
        require_one(conn, "SELECT 1 FROM projects WHERE project_id=? AND archived_at IS NULL",
                    (project_id,), "项目不存在或已归档")
        for i, entry in enumerate(entries, 1):
            if not isinstance(entry, dict):
                raise ApiError(422, f"第 {i} 行格式不正确", "INVALID_STUDENT")
            alias = clean_text(entry.get("alias"), f"第 {i} 行的匿名编号", 40)
            group = clean_text(entry.get("group_name"), f"第 {i} 行的分组", 40, required=False)
            if one(conn, "SELECT 1 FROM students WHERE project_id=? AND alias=?", (project_id, alias)):
                raise ApiError(409, f"第 {i} 行编号重复，本次名单未导入", "DUPLICATE_STUDENT")
            conn.execute("INSERT INTO students(student_id,project_id,alias,group_name) VALUES(?,?,?,?)",
                         (new_id("U"), project_id, alias, group or None))
        result = {"added": len(entries)}
        remember_request(conn, request_id, scope, {"items": entries}, result)
        audit(conn, request_id, "students.added", project_id, project_id=project_id, delta=result)
        return result


def create_session(project_id: str, body: dict[str, Any], request_id: str = "") -> dict[str, Any]:
    require = clean_text
    reviewer_alias = require(body.get("reviewer_id") or body.get("reviewer_alias") or "R", "复核人", 40)
    take_no = body.get("take_no", 1)
    if isinstance(take_no, bool) or not isinstance(take_no, int) or take_no < 1:
        raise ApiError(422, "录制次数必须是正整数", "INVALID_TAKE", "take_no")
    with transaction() as conn:
        scope = f"reviewer:{reviewer_alias}:POST:/api/v1/projects/{project_id}/sessions"
        if request_id:
            old = replay_request(conn, request_id, scope, body)
            if old is not None:
                return old
        require_one(conn, "SELECT * FROM projects WHERE project_id=? AND archived_at IS NULL", (project_id,), "项目不存在或已移入回收站")
        student_ref = body.get("student_id") or body.get("alias") or body.get("student")
        student_alias = clean_text(student_ref, "学生代号", 40)
        if body.get("student_id"):
            student = require_one(conn, "SELECT * FROM students WHERE project_id=? AND student_id=?",
                                  (project_id, student_alias), "学生不属于当前项目")
        else:
            student = one(conn, "SELECT * FROM students WHERE project_id=? AND alias=?",
                          (project_id, student_alias))
        student_id = student["student_id"] if student else new_id("U")
        group_name = str(body.get("group_name") or "").strip() or None
        if student and group_name and group_name != student["group_name"]:
            raise ApiError(409, "学生已存在，分组与原记录不一致", "GROUP_CONFLICT")
        if not student:
            conn.execute("INSERT INTO students(student_id,project_id,alias,group_name) VALUES(?,?,?,?)",
                         (student_id, project_id, student_alias, group_name))
        task_ref = body.get("task_id") or body.get("task_name") or body.get("task") or "主体任务"
        task_name = clean_text(task_ref, "任务", 100)
        task = one(conn, "SELECT * FROM tasks WHERE project_id=? AND (task_id=? OR name=?)",
                   (project_id, task_name, task_name))
        task_id = task["task_id"] if task else new_id("T")
        if not task:
            conn.execute("INSERT INTO tasks(task_id,project_id,name) VALUES(?,?,?)", (task_id, project_id, task_name))
        duplicate = one(conn, "SELECT session_id FROM sessions WHERE student_id=? AND task_id=? AND take_no=?",
                        (student_id, task_id, take_no))
        if duplicate:
            raise ApiError(409, "相同学生、任务和录制次数已存在，可继续原会话或新建下次录制",
                           "TAKE_EXISTS", session_id=duplicate["session_id"])
        book = body.get("book_version") or None
        if book:
            require_available_book(conn, project_id, book)
        session_id = new_id("S")
        conn.execute("INSERT INTO sessions(session_id,project_id,student_id,task_id,take_no,active_book,demo,created_at) VALUES(?,?,?,?,?,?,0,?)",
                     (session_id, project_id, student_id, task_id, take_no, book, now()))
        reviewer_id = ensure_reviewer(conn, project_id, session_id, reviewer_alias)
        result = {"session_id": session_id, "project_id": project_id, "student_id": student_id,
                  "task_id": task_id, "reviewer_id": reviewer_id}
        if request_id:
            remember_request(conn, request_id, scope, body, result)
            audit(conn, request_id, "session.created", session_id, project_id=project_id,
                  session_id=session_id, reviewer_id=reviewer_id, delta={"take_no": take_no})
        return result


def list_projects(conn, archived: bool | None = False) -> list[dict[str, Any]]:
    sql = """SELECT p.*,
        (SELECT count(*) FROM students st WHERE st.project_id=p.project_id AND
           (NOT EXISTS (SELECT 1 FROM sessions s WHERE s.student_id=st.student_id) OR
            EXISTS (SELECT 1 FROM sessions s WHERE s.student_id=st.student_id AND s.demo=0))) AS student_count,
        (SELECT count(*) FROM sessions s WHERE s.project_id=p.project_id AND s.demo=0) AS session_count,
        EXISTS(SELECT 1 FROM sessions s WHERE s.project_id=p.project_id AND s.demo=1) AS has_demo
        FROM projects p"""
    params: tuple[Any, ...] = ()
    if archived is False:
        sql += " WHERE archived_at IS NULL"
    elif archived is True:
        sql += " WHERE archived_at IS NOT NULL"
    return rows(conn, sql + " ORDER BY created_at,project_id", params)


def template_info(conn, project_id: str, version: str) -> dict[str, Any]:
    return require_one(conn, """SELECT b.version_no, json_extract(b.mapping_json,'$.name') AS name,
        COALESCE(json_extract(b.mapping_json,'$.template_id'), b.book_version) AS template_id
        FROM book_versions b JOIN projects p ON p.project_id=b.project_id
        WHERE b.project_id=? AND b.book_version=? AND p.archived_at IS NULL
        AND EXISTS(SELECT 1 FROM codes c WHERE c.book_version=b.book_version)""",
        (project_id, version), "当前项目没有此模板")


def require_available_book(conn, project_id: str, version: str) -> dict[str, Any]:
    info = template_info(conn, project_id, version)
    if one(conn, "SELECT 1 FROM book_trash WHERE book_version=?", (info["template_id"],)):
        raise ApiError(409, "该模板已删除，请在编码体系中恢复后再使用", "BOOK_DELETED")
    return info


def check_latest(conn, project_id: str, info: dict[str, Any]) -> None:
    if one(conn, """SELECT 1 FROM book_versions WHERE project_id=? AND version_no>?
            AND json_extract(mapping_json,'$.template_id')=?""",
            (project_id, info["version_no"], info["template_id"])):
        raise ApiError(409, "模板已有更新，请刷新并切换到最新版本", "BOOK_CONFLICT")


def catalog(conn, project_id: str) -> dict[str, Any]:
    require_one(conn, "SELECT * FROM projects WHERE project_id=? AND archived_at IS NULL", (project_id,), "项目不存在或已移入回收站")
    versions = rows(conn, """SELECT b.book_version,b.version_no,json_extract(b.mapping_json,'$.name') AS name,
            root.book_version AS template_id, d.deleted_at FROM book_versions b
            JOIN book_versions root ON root.book_version=COALESCE(json_extract(b.mapping_json,'$.template_id'), b.book_version)
            LEFT JOIN book_trash d ON d.book_version=root.book_version
            WHERE b.project_id=? AND EXISTS(SELECT 1 FROM codes WHERE codes.book_version=b.book_version)
            ORDER BY root.version_no DESC,b.version_no DESC""", (project_id,))
    templates = {}
    for version in versions:
        template = version["template_id"]
        if template in templates:
            templates[template]["history"].append(version)
        else:
            templates[template] = {**version, "history":[]}
    return {
        "books": [b for b in templates.values() if not b["deleted_at"]],
        "deleted_books": [b for b in templates.values() if b["deleted_at"]],
        "students": rows(conn, "SELECT * FROM students WHERE project_id=? ORDER BY alias", (project_id,)),
        "tasks": rows(conn, "SELECT * FROM tasks WHERE project_id=? ORDER BY name", (project_id,)),
        "reviewers": rows(conn, "SELECT reviewer_id,project_id,alias,role FROM reviewers WHERE project_id=? ORDER BY alias", (project_id,)),
        "sessions": rows(conn, """SELECT s.session_id,s.take_no,s.demo,s.active_book,st.alias AS student,t.name AS task,
                                  (s.demo=0 AND s.active_book IS NULL AND
                                   NOT EXISTS(SELECT 1 FROM events e WHERE e.session_id=s.session_id) AND
                                   NOT EXISTS(SELECT 1 FROM runs r WHERE r.session_id=s.session_id
                                              AND r.state IN ('queued','running','paused'))) AS can_apply_book
                                  FROM sessions s JOIN students st USING(student_id) JOIN tasks t USING(task_id)
                                  WHERE s.project_id=? ORDER BY s.created_at""", (project_id,)),
    }


def list_sessions(conn, demo: bool | None = None, project_id: str | None = None) -> list[dict[str, Any]]:
    sql = """SELECT s.session_id AS id,s.project_id,s.session_id,p.name AS project,
                         st.student_id,st.alias AS student,t.name AS task,s.take_no,s.demo
                         FROM sessions s JOIN projects p USING(project_id)
                         JOIN students st ON st.project_id=s.project_id AND st.student_id=s.student_id
                         JOIN tasks t ON t.project_id=s.project_id AND t.task_id=s.task_id WHERE p.archived_at IS NULL"""
    params: tuple[Any, ...] = ()
    if demo is not None:
        sql += " AND s.demo=?"
        params = (1 if demo else 0,)
    if project_id is not None:
        sql += " AND s.project_id=?"
        params += (project_id,)
    return rows(conn, sql + " ORDER BY s.created_at,s.session_id", params)


def current_pointer() -> dict[str, str]:
    path = DATA_DIR / "ui-state.json"
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
        return {k: str(v) for k, v in value.items() if isinstance(v, str)}
    except Exception:
        return {}


def set_pointer(session_id: str, reviewer_id: str) -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    tmp = DATA_DIR / ".ui-state.tmp"
    tmp.write_text(canonical({"session_id": session_id, "reviewer_id": reviewer_id}), encoding="utf-8")
    tmp.replace(DATA_DIR / "ui-state.json")


def default_session(conn) -> tuple[str, str] | None:
    pointer = current_pointer()
    sid = pointer.get("session_id", "")
    rid = pointer.get("reviewer_id", "")
    if sid:
        try:
            ctx = session_context(conn, sid, rid or None)
            return sid, rid or ctx.get("reviewer_id", "R")
        except ApiError:
            pass
    items = list_sessions(conn)
    if not items:
        return None
    sid = items[-1]["session_id"]
    member = one(conn, "SELECT reviewer_id FROM session_reviewers WHERE session_id=? ORDER BY lane", (sid,))
    return sid, (member["reviewer_id"] if member else "R")


def workspace(conn, session_id: str, reviewer_id: str) -> dict[str, Any]:
    row = one(conn, "SELECT * FROM workspace WHERE session_id=? AND reviewer_id=?", (session_id, reviewer_id))
    if not row:
        return {"route": "home", "event_id": None, "evidence_id": None, "media_id": None, "cursor_ms": None, "filters": {}}
    return {**row, "filters": json.loads(row.pop("filters_json") or "{}")}


def phase_for(filters, start, end, *, expected=None):
    if start is None:
        return "task"
    segments = [(max(start,a),min(end,b),label) for a,b,label in filters.get("segments",[]) if a<end and start<b]
    # Workspace segments are ordered and disjoint. Unmarked gaps belong to task.
    spans = []
    cursor = start
    for a, b, label in segments:
        if cursor < a:
            spans.append((cursor, a, "task"))
        spans.append((a, b, label))
        cursor = b
    if cursor < end:
        spans.append((cursor, end, "task"))
    labels = {label for _, _, label in spans}
    if "exclude" in labels or len(labels) > 1 or (expected and expected not in labels):
        conflicts = [span for span in spans if span[2] != expected]
        names = {"exclude": "排除", "task": "正式任务", "interview": "访谈"}
        detail = "、".join(f"{names[label]} {a}–{b} ms" for a, b, label in conflicts)
        raise ApiError(422, f"阶段冲突（{detail}），请按阶段分别处理", "PHASE_CONFLICT",
                       intersections=conflicts)
    return next(iter(labels), "task")


def phase_conflict(event, filters):
    if event["start_ms"] is None:
        return False
    try:
        phase_for(filters, event["start_ms"], event["end_ms"], expected=event["phase"])
    except ApiError as exc:
        if exc.code != "PHASE_CONFLICT":
            raise
        return True
    return False


def phase_conflict_ids(conn, session_id, reviewer_id):
    filters = workspace(conn, session_id, reviewer_id)["filters"]
    events = rows(conn, """SELECT event_id, phase, start_ms, end_ms FROM events
        WHERE session_id=? AND lifecycle='active' AND start_ms IS NOT NULL""", (session_id,))
    return {e["event_id"] for e in events if phase_conflict(e, filters)}


def save_workspace(session_id: str, reviewer_id: str, body: dict[str, Any], request_id: str = "", *, range_only=False) -> dict[str, Any]:
    with transaction() as conn:
        session_context(conn, session_id, reviewer_id)
        old = workspace(conn, session_id, reviewer_id)
        filters = body.get("filters", old["filters"])
        if isinstance(filters, dict):
            filters = {**old["filters"], **filters}
        if not isinstance(filters, dict):
            raise ApiError(422, "filters 必须是对象", "INVALID_FILTERS", "filters")
        segments = filters.get("segments", [])
        if not isinstance(segments,list) or any(not isinstance(v,list) or len(v)!=3 or type(v[0]) is not int
                or type(v[1]) is not int or v[0]<0 or v[1]<=v[0] or v[2] not in ("task","interview","exclude")
                for v in segments) or any(a[1]>b[0] for a,b in zip(segments,segments[1:])):
            raise ApiError(422,"阶段必须是互不重叠的有效区间","INVALID_PHASE")
        if range_only:
            a, b = filters["start_ms"], filters["end_ms"]
            try:
                filters["phase"] = phase_for(filters, a, b)
            except ApiError as exc:
                if exc.code != "PHASE_CONFLICT":
                    raise
                filters["phase"] = "exclude" if any(x <= a and b <= y and label == "exclude"
                                                    for x, y, label in segments) else "mixed"
        route = clean_text(body.get("route", old["route"]), "路由", 40)
        cursor = body.get("cursor_ms", old["cursor_ms"])
        if cursor is not None and (isinstance(cursor, bool) or not isinstance(cursor, int) or cursor < 0):
            raise ApiError(422, "cursor_ms 必须是非负整数", "INVALID_TIME", "cursor_ms")
        event_id = body.get("event_id", old["event_id"])
        evidence_id = body.get("evidence_id", old.get("evidence_id"))
        media_id = body.get("media_id", old["media_id"])
        if evidence_id:
            require_one(conn, "SELECT evidence_id FROM active_evidence WHERE session_id=? AND evidence_id=?", (session_id, evidence_id), "证据不属于当前会话")
        if event_id:
            require_one(conn, "SELECT event_id FROM events WHERE session_id=? AND event_id=?", (session_id, event_id), "事件不属于当前会话")
        if media_id:
            require_one(conn, "SELECT media_id FROM media WHERE session_id=? AND media_id=? AND state!='archived'", (session_id, media_id), "材料不属于当前会话")
        ts = now()
        conn.execute("""INSERT INTO workspace(session_id,reviewer_id,route,event_id,media_id,cursor_ms,filters_json,updated_at,evidence_id)
                        VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(session_id,reviewer_id) DO UPDATE SET
                        route=excluded.route,event_id=excluded.event_id,media_id=excluded.media_id,
                        cursor_ms=excluded.cursor_ms,filters_json=excluded.filters_json,updated_at=excluded.updated_at,
                        evidence_id=excluded.evidence_id""",
                     (session_id, reviewer_id, route, event_id, media_id, cursor, canonical(filters), ts, evidence_id))
        if request_id:
            scope = f"reviewer:{reviewer_id}:PUT:/api/v1/sessions/{session_id}/workspace"
            if not replay_request(conn, request_id, scope, body):
                remember_request(conn, request_id, scope, body, {"ok": True})
                audit(conn, request_id, "workspace.saved", session_id, project_id=None,
                      session_id=None, reviewer_id=None)
        return {"ok": True, "updated_at": ts}


def book_items(conn, book_version: str | None) -> list[dict[str, Any]]:
    if not book_version:
        return []
    return rows(conn, "SELECT * FROM codes WHERE book_version=? ORDER BY code_id", (book_version,))


def public_book(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [{"id": x["code_id"], "label": x["label"], "definition": x["definition"],
             "inclusion_guidance": x["inclusion"] or "", "exclusion_guidance": x["exclusion"] or "",
             "examples": x["examples"] or "", "counterexamples": x["counterexamples"] or "",
             "parent_id": x["parent_id"] or "", "keywords": json.loads(x["keywords_json"]),
             "exclude": json.loads(x["exclude_json"]), "priority": x["priority"], "mode": x["match_mode"]}
            for x in items]


def evidence_item(row: dict[str, Any]) -> dict[str, Any]:
    kind = {"whisper": "audio", "ocr": "screen", "frame": "screen", "srt": "audio"}.get(row["source_type"], "chat")
    start = row["start_ms"]
    end = row["end_ms"]
    anchor = json.loads(row["anchor_json"] or "{}")
    if anchor.get("operation"):
        kind = "screen"
    return {"id": row["evidence_id"], "kind": kind, "actor": row["actor"],
            "t": start if start is not None else 0, "dur": (end - start) if start is not None else 0,
            "text": row["raw_text"], "source": row["source_ref"], "origin": "log" if anchor.get("operation") else row["source_type"],
            "start_ms": start, "end_ms": end, "media_id": row["media_id"], "run_id": row["run_id"],
            "ordinal": row["ordinal"], "anchor": anchor, "has_time": start is not None}


def latest_review(conn, session_id: str, event_id: str, reviewer_id: str) -> dict[str, Any] | None:
    row = one(conn, """SELECT r.*, d.description,d.decision,d.error_type FROM latest_reviews r
              LEFT JOIN review_details d USING(session_id,event_id,reviewer_id,revision)
              WHERE session_id=? AND event_id=? AND reviewer_id=?""",
              (session_id, event_id, reviewer_id))
    if row:
        row["codes"] = [r["code_id"] for r in rows(conn, """SELECT code_id FROM review_codes
            WHERE session_id=? AND event_id=? AND reviewer_id=? AND revision=? ORDER BY code_id""",
            (session_id, event_id, reviewer_id, row["revision"]))]
    return row


def overlap_ids(conn, session_id, event, reviewer_id):
    """Review shifted boundaries at >=60% intersection over union, never auto-merge."""
    a, b = event["start_ms"], event["end_ms"]
    if a is None or b is None or event["origin"] != "auto":
        return []
    return [r["event_id"] for r in rows(conn, """
        SELECT e.event_id FROM events e
        WHERE e.session_id=? AND e.lifecycle='active' AND e.event_id!=? AND e.phase=?
          AND e.start_ms<? AND e.end_ms>?
          AND 5*(MIN(e.end_ms,?)-MAX(e.start_ms,?)) >= 3*(MAX(e.end_ms,?)-MIN(e.start_ms,?))
          AND (e.origin!='auto' OR EXISTS(SELECT 1 FROM reviews r WHERE r.session_id=e.session_id
               AND r.event_id=e.event_id AND r.reviewer_id=?) OR EXISTS(SELECT 1 FROM drafts d
               WHERE d.session_id=e.session_id AND d.event_id=e.event_id AND d.reviewer_id=?))
        ORDER BY e.start_ms,e.event_id""",
        (session_id,event["event_id"],event["phase"],b,a,b,a,b,a,reviewer_id,reviewer_id))]


def event_item(conn, session_id: str, event: dict[str, Any], reviewer_id: str, *, blind: bool = False, filters=None) -> dict[str, Any]:
    refs = rows(conn, "SELECT evidence_id,relation FROM event_evidence WHERE session_id=? AND event_id=? ORDER BY evidence_id",
                (session_id, event["event_id"]))
    review = latest_review(conn, session_id, event["event_id"], reviewer_id)
    proposals = [] if blind else rows(conn, "SELECT * FROM proposals WHERE session_id=? AND event_id=? ORDER BY created_at,proposal_id",
                                      (session_id, event["event_id"]))
    codes: list[str] = []
    reason = description = ""
    point = False
    payload = {}
    for p in proposals:
        payload = json.loads(p["payload_json"] or "{}")
        for code in payload.get("codes", []):
            if code not in codes:
                codes.append(code)
        if not reason:
            reason = p["reason"]
            description = payload.get("description", "")
            point = bool(payload.get("point"))
    result = {"id": event["event_id"], "actor": event["actor"], "start": event["start_ms"] or 0,
              "end": event["end_ms"] or 0, "codes": codes, "refs": [r["evidence_id"] for r in refs],
              "status": review["status"] if review else "pending", "final_codes": review["codes"] if review else [],
              "note": review["note"] if review else "", "revision": review["revision"] if review else 0,
              "final_actor": review["actor"] if review else "", "reason": reason,
              "description": description, "point": point,
              "final_description": (review or {}).get("description"),
              "decision": (review or {}).get("decision") or "",
              "error_type": (review or {}).get("error_type") or "",
              "overlaps": overlap_ids(conn,session_id,event,reviewer_id)
                  if payload.get("video") and (not review or review["status"] in ("pending","deferred")) else [],
              "start_ms": event["start_ms"], "end_ms": event["end_ms"], "ordinal": event["ordinal"],
              "generation": event["generation"], "lifecycle": event["lifecycle"], "origin": event["origin"],
              "book_version": event["book_version"], "run_id": event["run_id"],
              "links": refs, "draft": None, "method": "extract" if payload.get("extract_only") else proposals[0]["method"] if proposals else "",
              "phase": event["phase"]}
    if result["status"] != "excluded":
        if filters is None:
            filters = workspace(conn, session_id, reviewer_id)["filters"]
        result["phase_conflict"] = phase_conflict(event, filters)
    if result["status"] == "confirmed":
        result["evidence_conflict"] = bool(one(conn, """SELECT 1 FROM coding_reviews
            WHERE session_id=? AND event_id=? AND reviewer_id=? AND evidence_conflict""",
            (session_id, event["event_id"], reviewer_id)))
    draft = one(conn, "SELECT * FROM drafts WHERE session_id=? AND event_id=? AND reviewer_id=?",
                (session_id, event["event_id"], reviewer_id))
    if draft:
        result["draft"] = {"base_revision": draft["base_revision"], "draft_version": draft["draft_version"],
                           "form": json.loads(draft["form_json"]), "updated_at": draft["updated_at"]}
    return result


def manual_materials(conn, session_id: str, media_id: str | None = None) -> dict[str, dict[str, Any]]:
    """Share the same checks between the materials list and the write transaction."""
    result = {}
    for item in rows(conn, """
        SELECT m.media_id, e.event_id, x.start_ms,
          CASE
            WHEN count(*)<>1 OR e.event_id IS NULL OR x.source_type!='manual' OR e.origin!='manual'
              OR e.lifecycle<>CASE WHEN m.state='archived' THEN 'retired' ELSE 'active' END
              THEN '已关联其他行为或记录已变更'
            WHEN EXISTS(SELECT 1 FROM lineage l WHERE l.session_id=m.session_id
                         AND (l.parent_id=e.event_id OR l.child_id=e.event_id)) THEN '已拆分或合并'
            WHEN EXISTS(SELECT 1 FROM reviews r WHERE r.session_id=m.session_id AND r.event_id=e.event_id)
              THEN '已有复核记录'
            WHEN EXISTS(SELECT 1 FROM evidence_corrections c WHERE c.session_id=m.session_id AND c.evidence_id=x.evidence_id)
              THEN '已有校订记录'
            WHEN EXISTS(SELECT 1 FROM drafts d WHERE d.session_id=m.session_id AND d.event_id=e.event_id)
              THEN '有复核草稿'
            WHEN EXISTS(SELECT 1 FROM evidence_drafts d WHERE d.session_id=m.session_id AND d.evidence_id=x.evidence_id)
              THEN '有校对草稿'
            WHEN EXISTS(SELECT 1 FROM audit_log a, json_each(a.delta_json,'$.event_ids') ids
                        WHERE a.session_id=m.session_id AND a.action='round.opened' AND ids.value=e.event_id)
              THEN '已纳入盲编'
            ELSE '' END AS delete_reason
        FROM media m LEFT JOIN evidence x USING(session_id,media_id)
        LEFT JOIN event_evidence j USING(session_id,evidence_id)
        LEFT JOIN events e ON e.session_id=m.session_id AND e.event_id=j.event_id
        WHERE m.session_id=? AND m.kind='manual' AND (? IS NULL OR m.media_id=?)
        GROUP BY m.media_id""", (session_id, media_id, media_id)):
        result[item["media_id"]] = item
    return result


def clip_bounds(filters, duration_ms, demo, settings, *, audio_only=False):
    """Use the same millisecond bounds for the player and manual-entry validation."""
    start_ms = filters.get("start_ms", 300000 if demo else 0)
    length = settings["clip_default_minutes"] * 60000
    default_end = min(duration_ms, min(length, 600000) if audio_only else length)
    end_ms = filters.get("end_ms", 600000 if demo else default_end)
    if duration_ms and not end_ms:
        end_ms = default_end
    return start_ms, end_ms


def audio_aligned(conn, sid, audio, video):
    if not audio or not video or audio["state"] != "ready":
        return False
    row = one(conn, """SELECT delta_json FROM audit_log WHERE session_id=? AND entity_key=?
                       AND action='media.aligned' ORDER BY audit_id DESC LIMIT 1""", (sid,audio["media_id"]))
    alignment = json.loads(row["delta_json"]) if row else {}
    return (alignment.get("video_id") == video["media_id"] and alignment.get("state") == "ready"
            and alignment.get("offset_ms") == audio["offset_ms"])


def state_payload(conn, session_id: str, reviewer_id: str) -> dict[str, Any]:
    ctx = session_context(conn, session_id, reviewer_id)
    work = workspace(conn, session_id, reviewer_id)
    media = rows(conn, "SELECT * FROM media WHERE session_id=? ORDER BY kind,media_id", (session_id,))
    manual = manual_materials(conn, session_id) if any(m["kind"] == "manual" for m in media) else {}
    trash = [{"manual_start_ms":manual.get(m["media_id"], {}).get("start_ms"), "name":m["filename"], "media_id":m["media_id"], "kind":m["kind"],
              "archive_revision":m["archive_revision"], "external":m["storage_mode"]=="external"}
             for m in media if m["state"]=="archived" and m["previous_state"]]
    media = [m for m in media if m["state"]!="archived"]
    evidence = rows(conn, "SELECT * FROM active_evidence WHERE session_id=? ORDER BY ordinal,evidence_id", (session_id,))
    events = rows(conn, "SELECT * FROM events WHERE session_id=? AND lifecycle='active' ORDER BY ordinal,event_id", (session_id,))
    book = public_book(book_items(conn, ctx["active_book"]))
    linked_media = {row[0] for row in conn.execute("""SELECT DISTINCT e.media_id
        FROM event_evidence j JOIN evidence e USING(session_id,evidence_id)
        WHERE j.session_id=?""", (session_id,))}
    files = [{"manual_start_ms":manual.get(m["media_id"], {}).get("start_ms"),
              "delete_reason":manual.get(m["media_id"], {}).get("delete_reason", ""),
              "linked_to_event": m["media_id"] in linked_media, "name": m["filename"], "kind": {"subtitle": "subtitle", "chat": "text"}.get(m["kind"], m["kind"]),
              "size": _media_size(m), "media_id": m["media_id"], "archive_revision":m["archive_revision"], "state": m["state"], "sha256": m["sha256"],
              "duration_ms": m["duration_ms"], "offset_ms": m["offset_ms"],
              "storage_mode": m.get("storage_mode") or "project",
              "external": bool(m.get("storage_mode") == "external")} for m in media]
    video = next((m for m in media if m["kind"] == "video" and m["state"] != "archived"), None)
    audio = next((m for m in media if m["kind"] == "audio" and m["state"] != "archived"), None)
    if audio:
        for file in files:
            if file["media_id"] == audio["media_id"]:
                file["aligned"] = audio_aligned(conn, session_id, audio, video)
    duration_ms = (video or audio or {}).get("duration_ms") or 0
    settings = _settings_from_conn(conn)
    start_ms, end_ms = clip_bounds(work["filters"], duration_ms, ctx["demo"], settings, audio_only=not video)
    counts = {"confirmed": 0, "pending": 0, "deferred": 0, "excluded": 0}
    event_items = []
    for event in events:
        item = event_item(conn, session_id, event, reviewer_id, filters=work["filters"])
        status = "pending" if item["status"] == "deferred" or item.get("phase_conflict") or item.get("evidence_conflict") else item["status"]
        counts[status] = counts.get(status, 0) + 1
        event_items.append(item)
    return {"id": session_id, "session_id": session_id, "project_id": ctx["project_id"],
            "project": ctx["project"], "student_id": ctx["student_id"], "student": ctx["student"],
            "task_id": ctx["task_id"], "task": ctx["task"], "take_no": ctx["take_no"],
            "reviewer_id": reviewer_id, "reviewer_alias": reviewer_id, "demo": bool(ctx["demo"]),
            "media": bool(video or audio), "duration": duration_ms / 1000, "duration_ms": duration_ms,
            "start": (start_ms or 0) / 1000, "end": (end_ms or 0) / 1000,
            "start_ms": start_ms, "end_ms": end_ms, "files": files, "deleted_files": trash, "book": book,
            "policy": json.loads(one(conn, "SELECT mapping_json FROM book_versions WHERE book_version=?",
                                     (ctx["active_book"],))["mapping_json"]) if ctx["active_book"] else {},
            "book_version": ctx["active_book"] or "", "active_book": ctx["active_book"],
            "events": event_items, "evidence": [evidence_item(e) for e in evidence],
            "review_default_scope": settings["review_default_scope"], "model": "offline-rule", "ready": bool(book and (media or evidence)),
            "sessions": list_sessions(conn, demo=bool(ctx["demo"]), project_id=ctx["project_id"]), "workspace": work, "counts": counts,
            "auth_mode": "simulation", "empty": False}


def empty_state(conn) -> dict[str, Any]:
    settings = _settings_from_conn(conn)
    return {"id": "", "session_id": "", "project": "", "student": "", "demo": False,
            "media": False, "duration": 0, "start": 0, "end": 0, "files": [], "book": [],
            "events": [], "evidence": [], "review_default_scope": settings["review_default_scope"], "model": "offline-rule", "ready": False,
            "sessions": [], "projects": list_projects(conn), "empty": True,
            "counts": {"confirmed": 0, "pending": 0, "deferred": 0, "excluded": 0}}


def _media_size(media: dict[str, Any]) -> int:
    try:
        if media.get("storage_mode") == "external" and media.get("external_path"):
            path = Path(media["external_path"]).expanduser().resolve()
            return path.stat().st_size if path.is_file() else 0
        if not media.get("rel_path"):
            return 0
        path = (DATA_DIR / media["rel_path"]).resolve()
        path.relative_to(DATA_DIR)
        return path.stat().st_size if path.is_file() else 0
    except Exception:
        return 0


def create_demo() -> str:
    """Explicitly seed the fictional Fixture; never called automatically on an empty DB."""
    from pathlib import Path
    fixture = json.loads((Path(__file__).resolve().parents[1] / "fixtures" / "Fixture.json").read_text(encoding="utf-8"))
    with transaction() as conn:
        existing = one(conn, "SELECT session_id FROM sessions WHERE demo=1 ORDER BY created_at DESC LIMIT 1")
        if existing:
            set_pointer(existing["session_id"], "R")
            return existing["session_id"]
        ts = now()
        conn.execute("INSERT INTO projects VALUES('P1','期末学习管家',?,NULL)", (ts,))
        conn.execute("INSERT INTO students VALUES('U1','P1','S01','虚构组')")
        conn.execute("INSERT INTO tasks VALUES('T1','P1','主体任务')")
        for rid, role in (("R", "coder"), ("L", "lead"), ("A", "coder"), ("B", "coder")):
            conn.execute("INSERT INTO reviewers VALUES(?,?,?,?)", (rid, "P1", rid, role))
        codes = {
            "C01": ("需求规划", "明确目标并安排操作次序"),
            "C02": ("方案比较", "学生围绕需求比较两种方案并说明选择依据"),
            "C03": ("冲突核查", "核对两门考试的时间冲突"),
            "C04": ("总结反思", "回顾并总结操作结果"),
        }
        conn.execute("INSERT INTO book_versions VALUES('B1','P1',1,?,?,?)", (digest(fixture["allowed"]), "{}", ts))
        for cid in fixture["allowed"]:
            label, definition = codes[cid]
            conn.execute("INSERT INTO codes(book_version,code_id,label,definition,keywords_json) VALUES('B1',?,?,?,?)",
                         (cid, label, definition, "[]"))
        conn.execute("INSERT INTO sessions(session_id,project_id,student_id,task_id,take_no,active_book,demo,created_at) VALUES('S01','P1','U1','T1',1,'B1',1,?)", (ts,))
        for rid, lane in (("R", "single"), ("A", "a"), ("B", "b"), ("L", "consensus")):
            conn.execute("INSERT INTO session_reviewers VALUES('S01','P1',?,?)", (rid, lane))
        media_rows = (("M_V", "video", "S01_screen.mp4", "demo-video", 1800000),
                      ("M_A", "audio", "S01_voice.m4a", "demo-audio", 1800000),
                      ("M_D", "chat", "S01_chat.txt", "demo-chat", None),
                      ("M_F", "frame", "S01_screen.mp4", "demo-frame", None))
        for mid, kind, name, sha, duration in media_rows:
            conn.execute("""INSERT INTO media(session_id,media_id,kind,filename,rel_path,sha256,duration_ms,offset_ms,state)
                            VALUES('S01',?,?,?,NULL,?,?,0,'ready')""", (mid, kind, name, sha, duration))
        for i, ev in enumerate(fixture["evidence"]):
            source = {"chat": "txt", "audio": "srt", "screen": "frame"}[ev["kind"]]
            media_id = {"chat": "M_D", "audio": "M_A", "screen": "M_F"}[ev["kind"]]
            conn.execute("""INSERT INTO evidence(session_id,evidence_id,media_id,run_id,source_type,source_ref,source_key,actor,
                            start_ms,end_ms,ordinal,raw_text,anchor_json,created_at) VALUES('S01',?,?,NULL,?,?,?,?,?,?,?,?,?,?)""",
                         (ev["id"], media_id, source, "虚构示例", f"demo:{ev['id']}", ev["actor"], ev["t"], ev["t"] + 1,
                          i, ev["text"], "{}", ts))
        conn.execute("INSERT INTO runs VALUES('S01','J_DEMO','P1','B1',?,'{}','done',?,?)", (digest(fixture), ts, ts))
        for i, event in enumerate(fixture["events"]):
            conn.execute("""INSERT INTO events(session_id,event_id,project_id,book_version,run_id,origin,actor,start_ms,end_ms,
                            ordinal,lifecycle,generation,candidate_key,created_at) VALUES('S01',?,'P1','B1','J_DEMO','auto',?,?,?,?,'active',1,NULL,?)""",
                         (event["id"], event["actor"], event["start"], event["end"], i, ts))
            for ref in event["refs"]:
                conn.execute("INSERT INTO event_evidence VALUES('S01',?,?,'support')", (event["id"], ref))
            conn.execute("INSERT INTO proposals VALUES('S01',?,?,'B1','J_DEMO','rule',?,?,?)",
                         (f"PR_{event['id']}", event["id"], "虚构规则初筛", canonical({"codes": event["codes"]}), ts))
        save = """INSERT INTO workspace(session_id,reviewer_id,route,event_id,media_id,cursor_ms,filters_json,updated_at)
                  VALUES('S01','R','review','E02','M_V',372000,?,?)"""
        conn.execute(save, (canonical({"start_ms": 300000, "end_ms": 600000}), ts))
        set_pointer("S01", "R")
        return "S01"


def export_tables(conn, session_id: str, reviewer_id: str, *, include_history: bool = False) -> dict[str, list[list[Any]]]:
    ctx = session_context(conn, session_id, reviewer_id)
    reviewer = one(conn, "SELECT alias FROM reviewers WHERE project_id=? AND reviewer_id=?",
                   (ctx["project_id"], reviewer_id))
    eligible = rows(conn, """SELECT e.*,r.revision,r.actor AS final_actor,r.note,r.reviewer_id,
                             st.alias AS student_alias FROM assessed_reviews r
                             JOIN events e USING(session_id,event_id) JOIN sessions s USING(session_id)
                             JOIN students st ON st.project_id=s.project_id AND st.student_id=s.student_id
                             WHERE r.session_id=? AND r.reviewer_id=? AND NOT r.evidence_conflict ORDER BY e.start_ms,e.event_id""",
                    (session_id, reviewer_id))
    main = [["event_id", "student_alias", "session_id", "start_ms", "end_ms", "message_id", "actor", "final_codes",
             "evidence_count", "book_version", "run_id", "reviewer_alias", "revision"]]
    details = [["event_id", "session_id", "book_version", "code_id", "revision"]]
    refs = [["event_id", "evidence_id", "source_type", "source_ref", "start_ms", "end_ms", "message_id", "relation"]]
    history = [["event_id", "reviewer_id", "revision", "status", "actor", "codes", "note", "created_at"]]
    filters = workspace(conn, session_id, reviewer_id)["filters"]
    for event in eligible:
        if phase_conflict(event, filters):
            continue
        eid = event["event_id"]
        codes = rows(conn, """SELECT code_id FROM review_codes WHERE session_id=? AND event_id=? AND reviewer_id=? AND revision=?
                              ORDER BY code_id""", (session_id, eid, reviewer_id, event["revision"]))
        links = rows(conn, """SELECT j.relation,x.* FROM event_evidence j JOIN evidence x USING(session_id,evidence_id)
                              WHERE j.session_id=? AND j.event_id=? ORDER BY x.ordinal,x.evidence_id""", (session_id, eid))
        message_ids = []
        for ev in links:
            anchor = json.loads(ev["anchor_json"] or "{}")
            mid = anchor.get("message_id")
            if mid is not None and str(mid) not in message_ids:
                message_ids.append(str(mid))
        main.append([eid, event["student_alias"], session_id, event["start_ms"], event["end_ms"],
                     "|".join(message_ids) or None, event["final_actor"], "|".join(c["code_id"] for c in codes),
                     sum(1 for x in links if x["relation"] == "support"), event["book_version"], event["run_id"],
                     reviewer["alias"] if reviewer else reviewer_id, event["revision"]])
        for code in codes:
            details.append([eid, session_id, event["book_version"], code["code_id"], event["revision"]])
        for ev in links:
            anchor = json.loads(ev["anchor_json"] or "{}")
            refs.append([eid, ev["evidence_id"], ev["source_type"], ev["source_ref"], ev["start_ms"], ev["end_ms"],
                         anchor.get("message_id"), ev["relation"]])
        if include_history:
            for rev in rows(conn, "SELECT * FROM reviews WHERE session_id=? AND event_id=? ORDER BY reviewer_id,revision", (session_id, eid)):
                rev_codes = rows(conn, """SELECT code_id FROM review_codes WHERE session_id=? AND event_id=? AND reviewer_id=? AND revision=?""",
                                 (session_id, eid, rev["reviewer_id"], rev["revision"]))
                history.append([eid, rev["reviewer_id"], rev["revision"], rev["status"], rev["actor"],
                                "|".join(x["code_id"] for x in rev_codes), rev["note"], rev["created_at"]])
    result = {"Events": main, "Codes": details, "Evidence": refs}
    if include_history:
        result["History"] = history
    return result
