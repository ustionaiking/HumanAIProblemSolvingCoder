"""A11: Five-table coding result export (REQUIREMENTS round 8, Q46–Q49).

Default Excel with five sheets; CSV (zip) and JSON also supported.
Sheet 01 uses one row per final code (multi-label never shares a cell);
Sheet 02 keeps evidence rows individually without cartesian products;
Sheet 05 never contains keys, absolute paths or video originals.
"""
from __future__ import annotations

import json
from typing import Any

from backend.storage.db import digest, new_id, now, one, reading, replay_request, rows
from backend.errors import ApiError
from backend.services.export_service import coding_revision, export_bounds, export_content, export_file, publish_snapshot
from backend.storage.repository import book_items, phase_conflict_ids, session_context

ACTOR_LABEL = {"student": "学生", "ai": "AI", "researcher": "研究者", "unknown": "未知"}
SOURCE_LABEL = {"srt": "字幕", "txt": "对话", "whisper": "口述转写", "ocr": "屏幕文字",
                "log":"操作日志", "frame": "画面", "video": "原片音视频", "manual": "手工补录", "legacy": "旧存档"}
KIND_LABEL = {"audio": "口述转写", "chat": "人机对话", "screen": "录屏操作"}
CORRECTION_LABEL = {"pending": "待校对", "corrected": "已校对", "doubt": "存疑", "excluded": "无关"}


def _actor_of(event: dict[str, Any]) -> str:
    return ACTOR_LABEL.get(event.get("final_actor") or event.get("actor"), "未知")


def _source_type(ev: dict[str, Any]) -> str:
    anchor = json.loads(ev["anchor_json"] or "{}")
    if anchor.get("operation"):
        return "log"
    return "video" if anchor.get("video") else ev["source_type"]


def _sources_of(evidence: list[dict[str, Any]]) -> str:
    kinds = []
    for ev in evidence:
        source = _source_type(ev)
        kind = KIND_LABEL.get(ev.get("kind"), SOURCE_LABEL.get(source, source))
        if kind and kind not in kinds:
            kinds.append(kind)
    return "、".join(kinds) or "—"


def _ms(value: Any) -> Any:
    return value


def build_tables(conn, session_id: str, reviewer_id: str, bounds=None, *, issues=None) -> dict[str, list[list[Any]]]:
    ctx = session_context(conn, session_id, reviewer_id)
    reviewer = one(conn, "SELECT alias FROM reviewers WHERE project_id=? AND reviewer_id=?",
                   (ctx["project_id"], reviewer_id))
    reviewer_alias = reviewer["alias"] if reviewer else reviewer_id
    book_version = ctx["active_book"]
    book = book_items(conn, book_version) if book_version else []
    codes = {x["code_id"]: x for x in book}

    # 已确认（人工确认 + 手工新增已确认）的记录才进 01 表。
    confirmed = rows(conn, """SELECT e.*, r.revision, r.actor AS final_actor, r.note, r.status AS review_status, d.description AS human_description
        FROM coding_reviews r JOIN events e USING(session_id,event_id)
        LEFT JOIN review_details d ON d.session_id=r.session_id AND d.event_id=r.event_id
            AND d.reviewer_id=r.reviewer_id AND d.revision=r.revision
        WHERE r.session_id=? AND r.reviewer_id=? AND NOT r.evidence_conflict
        ORDER BY e.start_ms, e.event_id""", (session_id, reviewer_id))

    def in_range(row):
        return bounds is None or (row["start_ms"] is not None and row["end_ms"] is not None
                                  and bounds[0] <= row["start_ms"] < bounds[1] and row["end_ms"] <= bounds[1])

    phases = phase_conflict_ids(conn, session_id, reviewer_id)
    confirmed = [event for event in confirmed if in_range(event) and event["event_id"] not in phases]
    prefix = "【虚构示例】" if ctx["demo"] else ""

    def evidence_of(event_id: str) -> list[dict[str, Any]]:
        # 01 的可用支持与 coding_reviews 一致，02 仍需返回全部关联证据。
        return rows(conn, """SELECT x.*, c.actor AS corrected_actor, c.corrected_text,
                COALESCE(c.status,'pending') AS correction_status,
                (j.relation='support' AND x.actor IN ('student','unknown')
                 AND ((e.start_ms IS NULL AND x.start_ms IS NULL)
                      OR (e.start_ms<x.end_ms AND e.end_ms>x.start_ms))
                 AND COALESCE(c.status,'pending')<>'excluded') AS usable
            FROM event_evidence j JOIN evidence x USING(session_id,evidence_id)
            JOIN events e ON e.session_id=j.session_id AND e.event_id=j.event_id
            LEFT JOIN evidence_corrections c ON c.session_id=j.session_id AND c.evidence_id=j.evidence_id
                AND c.reviewer_id=? AND c.revision=(SELECT MAX(n.revision) FROM evidence_corrections n
                    WHERE n.session_id=j.session_id AND n.evidence_id=j.evidence_id AND n.reviewer_id=c.reviewer_id)
            WHERE j.session_id=? AND j.event_id=? ORDER BY x.ordinal, x.evidence_id""",
            (reviewer_id, session_id, event_id))

    def proposal_of(event_id: str) -> dict[str, Any] | None:
        return one(conn, """SELECT * FROM proposals WHERE session_id=? AND event_id=?
                            ORDER BY created_at DESC LIMIT 1""", (session_id, event_id))

    final_codes = rows(conn, """SELECT c.event_id, c.code_id FROM review_codes c
        JOIN coding_reviews r ON r.session_id=c.session_id AND r.event_id=c.event_id
            AND r.reviewer_id=c.reviewer_id AND r.revision=c.revision
        WHERE c.session_id=? AND c.reviewer_id=? AND NOT r.evidence_conflict
        ORDER BY c.code_id""", (session_id, reviewer_id))
    code_index: dict[str, list[str]] = {}
    for row in final_codes:
        code_index.setdefault(row["event_id"], []).append(row["code_id"])

    sheet1 = [["研究项目", "学生编号", "实验任务", "研究阶段", "记录编号",
               "开始时间(ms)", "结束时间(ms)", "持续时间(秒)", "行为主体", "信息来源", "原始内容", "行为描述",
               "一级指标", "二级指标", "编码代号",
               "AI 判断依据", "AI 推荐编码", "人工最终编码",
               "复核状态", "编码者", "备注"]]
    sheet2 = [["记录编号", "证据编号", "材料编号", "原片起始(ms)", "原片结束(ms)", "消息序号", "主体", "来源", "原文", "校订", "校订状态"]]
    sheet4 = [["记录编号", "状态", "待判原因", "原始定位", "证据摘录"]]
    sheet2_seen: set[str] = set()

    for event in confirmed:
        eid = event["event_id"]
        evidence = evidence_of(eid)
        proposal = proposal_of(eid)
        supports = [ev for ev in evidence if ev["usable"]]
        primary = supports[0]
        raw_text = primary["raw_text"]
        corrected = primary["corrected_text"] or ""
        ai_reason = ""
        ai_codes = ""
        payload = {}
        if proposal:
            payload = json.loads(proposal["payload_json"] or "{}")
            if event["origin"] in ("auto", "legacy"):
                ai_reason = proposal["reason"] or ""
                ai_codes = "、".join(payload.get("codes") or [])
        actor = _actor_of(event)
        sources = _sources_of(supports)
        event_codes = code_index.get(eid, [])
        event_codeset = {c["code_id"]: c for c in book_items(conn, event["book_version"])}
        # 一码一行：多标签记录导出多行，共用同一记录编号（Q49）。
        for code_id in event_codes or [""]:
            code = event_codeset.get(code_id)
            parent_label = ""
            label = ""
            if code:
                label = code["label"]
                if code["parent_id"]:
                    parent = event_codeset.get(code["parent_id"])
                    parent_label = parent["label"] if parent else code["parent_id"]
                else:
                    parent_label = code["label"]
            duration = ""
            if not payload.get("point") and event["start_ms"] is not None and event["end_ms"] is not None:
                duration = round((event["end_ms"] - event["start_ms"]) / 1000, 3)
            sheet1.append([prefix + ctx["project"], ctx["student"], ctx["task"], "访谈" if event["phase"] == "interview" else "正式任务", eid,
                           _ms(event["start_ms"]), None if payload.get("point") else _ms(event["end_ms"]), duration, actor, sources,
                           raw_text, event["human_description"] if event["human_description"] is not None else payload.get("description") or ("" if proposal and proposal["method"] == "model" else corrected or raw_text),
                           parent_label, label, code_id,
                           ai_reason, ai_codes, code_id,
                           "通过复核", reviewer_alias, event["note"] or ""])
        # 02 表：每条证据逐行，不与多标签做笛卡尔积（同一记录只导一次证据行）。
        if eid not in sheet2_seen:
            sheet2_seen.add(eid)
            for ev in evidence:
                anchor = json.loads(ev["anchor_json"] or "{}")
                ordinal = anchor.get("message_id") or (ev["ordinal"] + 1)
                actor_label = ACTOR_LABEL.get(ev["corrected_actor"] or ev["actor"], "未知")
                source = _source_type(ev)
                sheet2.append([eid, ev["evidence_id"], ev["media_id"], _ms(ev["start_ms"]), _ms(ev["end_ms"]),
                               ordinal, actor_label, SOURCE_LABEL.get(source, source), ev["raw_text"],
                               ev["corrected_text"] or "", CORRECTION_LABEL[ev["correction_status"]]])

    # 04 保持历史表名，按草稿状态和原因列示，未修改的候选无需预先写入草稿。
    # 注意 eligible_reviews 视图只含已确认记录，待复核必须查 latest_reviews。
    pending = rows(conn, """SELECT e.*, r.status AS review_status, r.note AS review_note, v.evidence_conflict, d.form_json
        FROM events e
        LEFT JOIN latest_reviews r ON r.session_id=e.session_id AND r.event_id=e.event_id AND r.reviewer_id=?2
        LEFT JOIN drafts d ON d.session_id=e.session_id AND d.event_id=e.event_id AND d.reviewer_id=?2
            AND d.base_revision=COALESCE(r.revision,0)
        LEFT JOIN coding_reviews v ON v.session_id=e.session_id AND v.event_id=e.event_id AND v.reviewer_id=?2
        WHERE e.session_id=?1 AND (COALESCE(r.status,'pending') IN ('pending','deferred') OR v.event_id IS NOT NULL)
          AND e.lifecycle='active'
        ORDER BY e.start_ms, e.event_id""", (session_id, reviewer_id))
    pending = [e for e in pending if in_range(e) and (
        e["review_status"] != "confirmed" or e["evidence_conflict"] or e["event_id"] in phases)]
    if issues is not None:
        issues["phase_conflicts"] = [e["event_id"] for e in pending if e["event_id"] in phases]
        issues["evidence_conflicts"] = [e["event_id"] for e in pending if e["evidence_conflict"]]
    for event in pending:
        eid = event["event_id"]
        evidence = evidence_of(eid)
        locate = ""
        if event["start_ms"] is not None:
            locate = f"原片 {event['start_ms']}–{event['end_ms']} ms"
        elif evidence:
            anchor = json.loads(evidence[0]["anchor_json"] or "{}")
            locate = f"无时间 · 消息序号 {anchor.get('message_id') or evidence[0]['ordinal'] + 1}"
        quote = evidence[0]["raw_text"] if evidence else ""
        draft = json.loads(event["form_json"] or "{}")
        reasons = []
        if eid in phases:
            reasons.append("阶段待核对")
        if event["evidence_conflict"]:
            reasons.append("证据待核对")
        if event["form_json"]:
            reasons.append(draft.get("draft_reason") or "已保存")
        elif event["review_status"] == "deferred":
            reasons.append("稍后再看")
        elif event["review_status"] == "pending":
            reasons.append("退回重审")
        elif not reasons:
            reasons.append("手工补录" if event["origin"] == "manual" else "未编辑")
        if event["review_status"] in ("pending", "deferred") and event["review_note"]:
            reasons.append(event["review_note"])
        sheet4.append([eid, "草稿", " · ".join(map(str,reasons)), locate, quote])

    # 03 编码体系：保留选中版本的定义。
    sheet3 = [["版本", "代号", "父级代号", "一级指标", "二级指标", "定义", "纳入规则", "排除规则", "正例", "反例"]]
    versions = list(dict.fromkeys([book_version] + [event["book_version"] for event in confirmed + pending]))
    for code in [c for version in versions for c in book_items(conn, version)]:
        book_version = code["book_version"]
        parent = one(conn, "SELECT label FROM codes WHERE book_version=? AND code_id=?", (book_version,code["parent_id"])) if code["parent_id"] else None
        if code["parent_id"]:
            sheet3.append([book_version, code["code_id"], code["parent_id"],
                           parent["label"] if parent else "", code["label"],
                           code["definition"], code["inclusion"] or "", code["exclusion"] or "",
                           code["examples"] or "", code["counterexamples"] or ""])
        else:
            sheet3.append([book_version, code["code_id"], "", code["label"], "",
                           code["definition"], code["inclusion"] or "", code["exclusion"] or "",
                           code["examples"] or "", code["counterexamples"] or ""])

    # 05 项目信息：无密钥、绝对路径或视频原件。
    media_rows = rows(conn, "SELECT media_id FROM media WHERE session_id=? AND state<>'archived'", (session_id,))
    sheet5 = [["项目标识", "实验任务", "会话", "材料代号", "处理范围(ms)", "模型", "提示词版本", "实际筛选条件", "导出时间", "批次"]]
    exported_at = now()
    for run_id in dict.fromkeys([e["run_id"] for e in confirmed+pending] or [None]):
        run = one(conn, "SELECT config_json FROM runs WHERE session_id=? AND run_id=?", (session_id,run_id))
        config = json.loads(run["config_json"]) if run else {}
        model = config.get("model", {})
        sheet5.append([prefix + ctx["project_id"], ctx["task"], session_id, "、".join(m["media_id"] for m in media_rows),
                       f"{config.get('start_ms','')}–{config.get('end_ms','')}",
                       model.get("model_id") or model.get("model") or ("本地查漏" if run else "手工"),
                       f"v{model['prompt_version']}" if model.get("prompt_version") else "",
                       (f"事件完整位于 [{bounds[0]}, {bounds[1]}) ms" if bounds else "整个会话 · 主表仅含通过复核的学生行为"), exported_at, run_id])
    return {"01 编码结果": sheet1, "02 原始证据": sheet2, "03 编码体系": sheet3,
            "04 待复核记录": sheet4, "05 项目信息": sheet5}


def create_coding_export(session_id: str, reviewer_id: str, body: dict[str, Any], request_id: str = "") -> dict[str, Any]:
    fmt = str(body.get("format") or "xlsx").lower()
    scope = f"reviewer:{reviewer_id}:POST:/api/v1/sessions/{session_id}/coding-exports"
    with reading() as conn:
        demo = bool(session_context(conn, session_id, reviewer_id)["demo"])
        if request_id:
            replay = replay_request(conn, request_id, scope, body)
            if replay is not None:
                return replay
        bounds = export_bounds(conn, session_id, body)
        issues = {}
        tables = build_tables(conn, session_id, reviewer_id, bounds, issues=issues)
        selected = body.get("sheets", list(tables))
        if not isinstance(selected, list) or not selected or any(not isinstance(k,str) or k not in tables for k in selected):
            raise ApiError(422, "请选择有效的工作表", "INVALID_SHEETS")
        revision = coding_revision(conn, session_id, reviewer_id, include_drafts="04 待复核记录" in selected)
    main = tables["01 编码结果"]
    events = len({row[4] for row in main[1:]})
    phases, conflicts = issues["phase_conflicts"], issues["evidence_conflicts"]
    if "01 编码结果" in selected and not events and not ((phases or conflicts) and "04 待复核记录" in selected):
        if phases:
            raise ApiError(400, "阶段标记与行为不符，请先核对阶段或导出草稿清单",
                           "EMPTY_EXPORT", phase_conflicts=phases, evidence_conflicts=conflicts)
        if conflicts:
            raise ApiError(400, "有效支持证据已标为无关，请先导出草稿清单或完整研究数据",
                           "EMPTY_EXPORT", evidence_conflicts=conflicts)
        raise ApiError(400, "还没有已确认的学生行为编码，请先完成复核", "EMPTY_EXPORT")
    include_main = "01 编码结果" in selected
    fields = body.get("fields", main[0])
    if not isinstance(fields, list) or (include_main and not fields) or any(k not in main[0] for k in fields):
        raise ApiError(422, "请选择有效字段，编码结果至少保留一列", "INVALID_FIELDS")
    if include_main:
        indices = [i for i, name in enumerate(main[0]) if name in fields]
        tables["01 编码结果"] = [[row[i] for i in indices] for row in main]
    tables = {k:v for k,v in tables.items() if k in selected}
    content, mime, ext = export_content(tables, fmt)
    checksum = digest(content)
    snapshot_id = new_id("CX")
    manifest = {"format": fmt, "mime": mime, "kind": "coding", "demo": demo, "revision": revision,
                "rows": {name: max(0, len(rows_) - 1) for name, rows_ in tables.items()},
                "sha256": checksum}
    first = next(iter(tables.values()))
    result = {"snapshot_id": snapshot_id, "sha256": checksum, "kind": "coding",
              "sheets": list(tables.keys()), "rows": manifest["rows"],
              "preview": first[1:11], "headers": first[0], "events": events, "format": fmt,
              "evidence_conflicts": conflicts, "phase_conflicts": phases, "demo": demo,
              "download": f"/api/v1/sessions/{session_id}/coding-exports/{snapshot_id}"}
    return publish_snapshot(session_id, reviewer_id, body, request_id, scope, content=content, ext=ext,
                            manifest=manifest, result=result, action="coding.exported",
                            delta={"format": fmt, "rows": manifest["rows"]})


def coding_export_file(session_id: str, snapshot_id: str, reviewer_id: str) -> tuple[bytes, str, str]:
    return export_file(session_id, snapshot_id, reviewer_id)
