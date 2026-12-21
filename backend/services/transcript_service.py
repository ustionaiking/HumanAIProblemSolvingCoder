"""V3 evidence-level correction and independent transcript export.

No event, behavior code or codebook is required for any operation in this module.
"""
from __future__ import annotations

import json
from typing import Any

from backend.services import books
from backend.storage.db import (audit, canonical, digest, new_id, now, one, reading,
                 remember_request, replay_request, require_one, rows, transaction)
from backend.errors import ApiError
from backend.services.export_service import export_bounds, export_content, publish_snapshot
from backend.storage.repository import ACTORS, evidence_item, session_context

CORRECTION_STATUSES = {"pending", "corrected", "doubt", "excluded"}


def latest_correction(conn, session_id: str, evidence_id: str, reviewer_id: str) -> dict[str, Any] | None:
    return one(conn, """SELECT c.* FROM evidence_corrections c WHERE c.session_id=? AND c.evidence_id=? AND c.reviewer_id=?
        AND NOT EXISTS(SELECT 1 FROM evidence_corrections n WHERE n.session_id=c.session_id
        AND n.evidence_id=c.evidence_id AND n.reviewer_id=c.reviewer_id AND n.revision>c.revision)""",
        (session_id, evidence_id, reviewer_id))


def _draft(conn, session_id: str, evidence_id: str, reviewer_id: str) -> dict[str, Any] | None:
    row = one(conn, "SELECT * FROM evidence_drafts WHERE session_id=? AND evidence_id=? AND reviewer_id=?",
              (session_id, evidence_id, reviewer_id))
    if row:
        row["form"] = json.loads(row.pop("form_json"))
    return row


def _projection(conn, session_id: str, evidence: dict[str, Any], reviewer_id: str) -> dict[str, Any]:
    correction = latest_correction(conn, session_id, evidence["evidence_id"], reviewer_id)
    item = evidence_item(evidence)
    item.update({"original_actor": evidence["actor"], "actor": correction["actor"] if correction else evidence["actor"],
                 "corrected_text": correction["corrected_text"] if correction else "",
                 "status": correction["status"] if correction else "pending",
                 "note": correction["note"] if correction else "",
                 "revision": correction["revision"] if correction else 0,
                 "saved_at": correction["saved_at"] if correction else None,
                 "reviewer_id": correction["reviewer_id"] if correction else None,
                 "correction": correction, "draft": _draft(conn, session_id, evidence["evidence_id"], reviewer_id)})
    return item


def list_evidence(session_id: str, reviewer_id: str, *, start_ms: int | None = None,
                  end_ms: int | None = None, actor: str | None = None, status: str | None = None,
                  q: str = "", source: str | None = None) -> dict[str, Any]:
    with reading() as conn:
        session_context(conn, session_id, reviewer_id)
        evidence = rows(conn, "SELECT * FROM active_evidence WHERE session_id=? ORDER BY ordinal,evidence_id", (session_id,))
        timed, untimed = [], []
        for row in evidence:
            item = _projection(conn, session_id, row, reviewer_id)
            if actor and item["actor"] != actor:
                continue
            if status and item["status"] != status:
                continue
            if source and row["source_type"] != source:
                continue
            if q and q.lower() not in (row["raw_text"] + "\n" + item["corrected_text"]).lower():
                continue
            if row["start_ms"] is None:
                untimed.append(item)
                continue
            if start_ms is not None or end_ms is not None:
                if start_ms is not None and row["end_ms"] <= start_ms:
                    continue
                if end_ms is not None and row["start_ms"] >= end_ms:
                    continue
            timed.append(item)
        return {"items": timed, "untimed": untimed, "total": len(timed) + len(untimed),
                "session_id": session_id, "reviewer_id": reviewer_id}


def save_draft(session_id: str, evidence_id: str, reviewer_id: str, body: dict[str, Any], request_id: str) -> dict[str, Any]:
    base = body.get("base_revision", 0)
    expected = body.get("expected_draft_version", 0)
    form = body.get("form")
    if any(isinstance(v, bool) or not isinstance(v, int) or v < 0 for v in (base, expected)):
        raise ApiError(422, "草稿版本必须是非负整数", "INVALID_REVISION")
    if not isinstance(form, dict):
        raise ApiError(422, "草稿表单必须是对象", "INVALID_DRAFT", "form")
    with transaction() as conn:
        session_context(conn, session_id, reviewer_id)
        require_one(conn, "SELECT * FROM active_evidence WHERE session_id=? AND evidence_id=?",
                    (session_id, evidence_id), "证据不存在或不属于当前会话")
        scope = f"reviewer:{reviewer_id}:PUT:/api/v1/sessions/{session_id}/evidence/{evidence_id}/draft"
        replay = replay_request(conn, request_id, scope, body)
        if replay is not None:
            return replay
        current = latest_correction(conn, session_id, evidence_id, reviewer_id)
        revision = current["revision"] if current else 0
        if base != revision:
            raise ApiError(409, "校订已更新，请比较草稿与服务器最新值", "REVISION_CONFLICT", current_revision=revision)
        old = _draft(conn, session_id, evidence_id, reviewer_id)
        current_draft = old["draft_version"] if old else 0
        if expected != current_draft:
            raise ApiError(409, "另一窗口已保存较新的草稿，未覆盖", "DRAFT_CONFLICT", current_draft_version=current_draft)
        version = current_draft + 1
        ts = now()
        conn.execute("""INSERT INTO evidence_drafts(session_id,evidence_id,reviewer_id,base_revision,draft_version,form_json,updated_at)
            VALUES(?,?,?,?,?,?,?) ON CONFLICT(session_id,evidence_id,reviewer_id) DO UPDATE SET
            base_revision=excluded.base_revision,draft_version=excluded.draft_version,
            form_json=excluded.form_json,updated_at=excluded.updated_at""",
            (session_id, evidence_id, reviewer_id, base, version, canonical(form), ts))
        result = {"evidence_id": evidence_id, "base_revision": base, "draft_version": version, "updated_at": ts}
        remember_request(conn, request_id, scope, body, result)
        return result


def correct(session_id: str, evidence_id: str, reviewer_id: str, body: dict[str, Any], request_id: str) -> dict[str, Any]:
    expected = body.get("expected_revision", 0)
    corrected_text = body.get("corrected_text")
    actor = body.get("actor")
    status = body.get("status", "corrected")
    note = str(body.get("note") or "").strip()
    if isinstance(expected, bool) or not isinstance(expected, int) or expected < 0:
        raise ApiError(422, "expected_revision 必须是非负整数", "INVALID_REVISION")
    if not isinstance(corrected_text, str) or actor not in ACTORS or status not in CORRECTION_STATUSES:
        raise ApiError(422, "校订文本、发言者或状态无效", "INVALID_CORRECTION")
    if status == "corrected" and not corrected_text.strip():
        raise ApiError(422, "完成校订时请填写校订文本", "CORRECTED_TEXT_REQUIRED", "corrected_text")
    if status in ("doubt", "excluded") and not note:
        raise ApiError(422, "标为存疑或无关时请填写原因", "NOTE_REQUIRED", "note")
    with transaction() as conn:
        scope = f"reviewer:{reviewer_id}:POST:/api/v1/sessions/{session_id}/evidence/{evidence_id}/corrections"
        replay = replay_request(conn, request_id, scope, body)
        if replay is not None:
            return replay
        ctx = session_context(conn, session_id, reviewer_id)
        evidence = require_one(conn, "SELECT * FROM active_evidence WHERE session_id=? AND evidence_id=?",
                               (session_id, evidence_id), "证据不存在或不属于当前会话")
        current = latest_correction(conn, session_id, evidence_id, reviewer_id)
        revision = current["revision"] if current else 0
        if expected != revision:
            raise ApiError(409, "已有较新的校订，未覆盖先保存的内容", "REVISION_CONFLICT",
                           current_revision=revision, current=current)
        if body.get("batch") and _draft(conn, session_id, evidence_id, reviewer_id):
            raise ApiError(409, "该记录已有草稿，请单独核对", "DRAFT_CONFLICT")
        next_revision = revision + 1
        ts = now()
        conn.execute("INSERT INTO evidence_corrections VALUES(?,?,?,?,?,?,?,?,?)",
                     (session_id, evidence_id, reviewer_id, next_revision, corrected_text, actor, status, note, ts))
        draft_version = body.get("draft_version", 0)
        if draft_version:
            conn.execute("DELETE FROM evidence_drafts WHERE session_id=? AND evidence_id=? AND reviewer_id=? AND draft_version=?",
                         (session_id, evidence_id, reviewer_id, draft_version))
        result = {"evidence_id": evidence_id, "reviewer_id": reviewer_id, "revision": next_revision,
                  "corrected_text": corrected_text, "actor": actor, "status": status, "note": note, "saved_at": ts}
        result["affected_events"] = [r[0] for r in conn.execute("""
            SELECT r.event_id FROM assessed_reviews r JOIN event_evidence j USING(session_id,event_id)
            WHERE r.session_id=? AND r.reviewer_id=? AND r.evidence_conflict
              AND j.evidence_id=? AND j.relation='support' ORDER BY r.event_id""",
            (session_id, reviewer_id, evidence_id))]
        remember_request(conn, request_id, scope, body, result)
        audit(conn, request_id, "evidence.corrected", evidence_id, project_id=ctx["project_id"],
              session_id=session_id, reviewer_id=reviewer_id,
              delta={"from": revision, "to": next_revision, "actor": actor, "status": status,
                     "source_actor": evidence["actor"]})
        return result


def _actor_label(actor: str, student_alias: str) -> str:
    return {"student": student_alias, "ai": "AI", "researcher": "研究者", "unknown": "未知"}.get(actor, "未知")


def _source_label(source: str) -> str:
    return {"srt": "字幕", "txt": "对话", "whisper": "本机转写", "ocr": "画面文字",
            "frame": "画面", "manual": "手工补录", "legacy": "旧存档"}.get(source, source)


def create_export(session_id: str, reviewer_id: str, body: dict[str, Any], request_id: str) -> dict[str, Any]:
    fmt = str(body.get("format") or "xlsx").lower()
    include_untimed = body.get("include_untimed", True)
    status = body.get("status", "all")
    request_scope = f"reviewer:{reviewer_id}:POST:/api/v1/sessions/{session_id}/transcript-exports"
    with reading() as conn:
        ctx = session_context(conn, session_id, reviewer_id)
        replay = replay_request(conn, request_id, request_scope, body)
        if replay is not None:
            return replay
        bounds = export_bounds(conn, session_id, body)
        if status not in ("all", "corrected"):
            raise ApiError(422, "请选择全部记录或仅已校对记录", "INVALID_STATUS", "status")
        if not isinstance(include_untimed, bool):
            raise ApiError(422, "未定位消息开关必须为布尔值", "INVALID_INCLUDE_UNTIMED", "include_untimed")
        evidence = rows(conn, "SELECT * FROM active_evidence WHERE session_id=? ORDER BY ordinal,evidence_id", (session_id,))
        projected = [_projection(conn, session_id, row, reviewer_id) for row in evidence]
        revisions = [{"evidence_id": x["id"], "revision": x["revision"]} for x in projected]
    scope = "selection" if bounds else "session"
    start_ms, end_ms = bounds or (None, None)
    timed, untimed = [], []
    for item in projected:
        if item["status"] == "excluded":
            continue
        if status == "corrected" and item["status"] != "corrected":
            continue
        is_untimed = item["start_ms"] is None
        if bounds and not is_untimed and (item["end_ms"] <= start_ms or item["start_ms"] >= end_ms):
            continue
        (untimed if is_untimed else timed).append(item)
    if not include_untimed:
        untimed = []
    header = ["项目", "学生编号", "任务", "录制次序", "会话 ID", "证据 ID", "材料编号", "来源", "原文序号",
              "原片起始毫秒", "原片结束毫秒", "原发言者", "校订发言者", "原文", "校订文本", "状态", "备注",
              "校对者", "修订号", "保存时间"]
    def table(items: list[dict[str, Any]]) -> list[list[Any]]:
        result = [header]
        for item in items:
            result.append([ctx["project"], ctx["student"], ctx["task"], ctx["take_no"], session_id, item["id"],
                           item["media_id"], _source_label(item["origin"]), item.get("anchor", {}).get("message_id") or item["ordinal"] + 1,
                           item["start_ms"], item["end_ms"], _actor_label(item["original_actor"], ctx["student"]),
                           _actor_label(item["actor"], ctx["student"]), item["text"], item["corrected_text"],
                           item["status"], item["note"], item["reviewer_id"] or "", item["revision"] or "", item["saved_at"] or ""])
        return result
    tables = {"会话记录": table(timed), "未定位文字": table(untimed),
              "导出范围": [["会话 ID", "范围", "起始毫秒", "结束毫秒", "主表行数", "未定位行数", "证据修订清单"],
                           [session_id, scope, start_ms, end_ms, len(timed), len(untimed), canonical(revisions)]]}
    content, mime, ext = export_content(tables, fmt)
    snapshot_id = new_id("TX")
    manifest = {"format": fmt, "mime": mime, "kind": "transcript",
                "revisions": revisions, "rows": len(timed), "untimed_rows": len(untimed)}
    # 预览必须与下载文件逐字段一致：Excel 空字符串回读为 None，因此未校订/无备注在预览中也用 null。
    preview = [{"evidence_id": x["id"], "start_ms": x["start_ms"], "end_ms": x["end_ms"],
                "source": _source_label(x["origin"]), "actor": _actor_label(x["actor"], ctx["student"]),
                "original_actor": _actor_label(x["original_actor"], ctx["student"]),
                "raw_text": x["text"], "corrected_text": x["corrected_text"] or None, "status": x["status"],
                "revision": x["revision"]} for x in timed]
    untimed_preview = [{"evidence_id": x["id"], "start_ms": None, "end_ms": None,
                        "source": _source_label(x["origin"]), "actor": _actor_label(x["actor"], ctx["student"]),
                        "original_actor": _actor_label(x["original_actor"], ctx["student"]),
                        "raw_text": x["text"], "corrected_text": x["corrected_text"] or None, "status": x["status"],
                        "revision": x["revision"]} for x in untimed]
    result = {"snapshot_id": snapshot_id, "rows": len(timed), "untimed_rows": len(untimed),
              "sha256": digest(content), "preview": preview, "untimed_preview": untimed_preview,
              "download": f"/api/v1/sessions/{session_id}/transcript-exports/{snapshot_id}"}
    return publish_snapshot(session_id, reviewer_id, body, request_id, request_scope, content=content, ext=ext,
                            manifest=manifest, result=result, action="transcript.exported",
                            delta={"format": fmt, "rows": len(timed), "untimed": len(untimed)})
