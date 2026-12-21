"""Transactional review, draft, event-edit and simulated blind-coding services."""
from __future__ import annotations

import json
from typing import Any

from backend.storage.db import (audit, canonical, digest, new_id, now, one, remember_request,
                 replay_request, require_one, rows, transaction)
from backend.errors import ApiError
from backend.services.analysis_service import phase_for
from backend.services.settings_service import _settings_from_conn
from backend.storage.repository import (ACTORS, STATUSES, clip_bounds, event_item, latest_review, overlap_ids, session_context,
                         workspace)


def manual_phase(conn, ctx, sid, reviewer, start, end, body):
    """Validate before creating any material. Older clients submit session-level events."""
    scope = body.get("review_scope", {"kind": "full"})
    if not isinstance(scope, dict) or scope.get("kind") not in ("clip", "full"):
        raise ApiError(422, "请选择当前选段或整次录制", "INVALID_SCOPE")
    if start is None and end is None:
        if scope["kind"] == "clip":
            raise ApiError(422, "选段补录需要原片起止时间", "INVALID_TIME")
        return "task"
    if type(start) is not int or type(end) is not int or start < 0 or start >= end:
        raise ApiError(422, "补录时间区间无效", "INVALID_TIME")
    media = one(conn, """SELECT duration_ms,kind FROM media WHERE session_id=? AND state!='archived'
        AND kind IN ('video','audio') ORDER BY kind='video' DESC, media_id LIMIT 1""", (sid,))
    duration = (media or {}).get("duration_ms") or 0
    filters = workspace(conn, sid, reviewer)["filters"]
    if scope["kind"] == "clip":
        lo, hi = clip_bounds(filters, duration, ctx["demo"], _settings_from_conn(conn),
                             audio_only=(media or {}).get("kind")=="audio")
        if (type(scope.get("start_ms")) is not int or type(scope.get("end_ms")) is not int
                or (lo, hi) != (scope["start_ms"], scope["end_ms"]) or lo is None or not hi or lo >= hi):
            raise ApiError(409, "当前选段已变化，请重新核对范围后再补录。", "STALE_CLIP")
        if start < lo or end > hi:
            raise ApiError(422, "补录超出当前选段，请调整起止或切换到整次录制。", "OUTSIDE_CLIP")
    if duration and end > duration:
        raise ApiError(422, "补录时间超出原片时长。", "INVALID_TIME")
    if "review_scope" in body and end - start > 600000:
        raise ApiError(422, "单个补录行为不能超过 10 分钟。", "INVALID_TIME")
    return phase_for(filters, start, end)


def _revision(conn, session_id: str, event_id: str, reviewer_id: str) -> int:
    return int(conn.execute("""SELECT COALESCE(MAX(revision),0) FROM reviews
        WHERE session_id=? AND event_id=? AND reviewer_id=?""",
        (session_id, event_id, reviewer_id)).fetchone()[0])


def _counts(conn, session_id: str, reviewer_id: str) -> dict[str, int]:
    result = {"pending": 0, "confirmed": 0, "excluded": 0, "deferred": 0}
    for row in conn.execute("""SELECT e.event_id,r.status FROM events e
        LEFT JOIN latest_reviews r ON r.session_id=e.session_id AND r.event_id=e.event_id AND r.reviewer_id=?
        WHERE e.session_id=? AND e.lifecycle='active'""", (reviewer_id, session_id)):
        result["pending" if row["status"]=="deferred" else row["status"] or "pending"] += 1
    return result


def delete_draft(session_id: str, kind: str, item_id: str, reviewer_id: str,
                 body: dict[str, Any], request_id: str) -> dict[str, Any]:
    version = body.get("expected_draft_version")
    timestamp = body.get("updated_at")
    if kind not in ("events", "evidence") or type(version) is not int or version < 1 or not isinstance(timestamp, str) or not timestamp:
        raise ApiError(422, "请刷新后重新选择草稿", "INVALID_DRAFT")
    scope = f"reviewer:{reviewer_id}:POST:/api/v1/sessions/{session_id}/{kind}/{item_id}/draft/delete"
    with transaction() as conn:
        ctx = session_context(conn, session_id, reviewer_id)
        replay = replay_request(conn, request_id, scope, body)
        if replay is not None:
            return replay
        keys = (session_id, item_id)
        if kind == "events":
            require_one(conn, "SELECT 1 FROM events WHERE session_id=? AND event_id=? AND lifecycle='active'",
                        keys, "行为已变更，请刷新")
            sql = """DELETE FROM drafts WHERE session_id=? AND event_id=? AND reviewer_id=?
                     AND draft_version=? AND updated_at=?"""
        else:
            require_one(conn, "SELECT 1 FROM active_evidence WHERE session_id=? AND evidence_id=?",
                        keys, "材料已变更，请刷新")
            sql = """DELETE FROM evidence_drafts WHERE session_id=? AND evidence_id=? AND reviewer_id=?
                     AND draft_version=? AND updated_at=?"""
        if conn.execute(sql, (*keys, reviewer_id, version, timestamp)).rowcount != 1:
            raise ApiError(409, "草稿已更新或不存在，请刷新后核对", "DRAFT_CONFLICT")
        result = {"deleted": True, "id": item_id}
        remember_request(conn, request_id, scope, body, result)
        audit(conn, request_id, kind + ".draft.deleted", item_id, project_id=ctx["project_id"],
              session_id=session_id, reviewer_id=reviewer_id, delta={"draft_version": version})
        return result


def save_draft(session_id: str, event_id: str, reviewer_id: str, body: dict[str, Any], request_id: str = "") -> dict[str, Any]:
    base = body.get("base_revision", 0)
    expected = body.get("expected_draft_version", 0)
    form = body.get("form")
    if any(isinstance(v, bool) or not isinstance(v, int) or v < 0 for v in (base, expected)):
        raise ApiError(422, "草稿版本必须是非负整数", "INVALID_REVISION")
    if isinstance(form, dict) and (not isinstance(form.get("draft_reason", ""), str)
                                  or len(form.get("draft_reason", "")) > 2000):
        raise ApiError(422, "草稿原因最多 2000 字", "INVALID_DRAFT", "draft_reason")
    if not isinstance(form, dict):
        raise ApiError(422, "form 必须是对象", "INVALID_DRAFT", "form")
    with transaction() as conn:
        session_context(conn, session_id, reviewer_id)
        scope = f"reviewer:{reviewer_id}:PUT:/api/v1/sessions/{session_id}/events/{event_id}/draft"
        if request_id:
            replay = replay_request(conn, request_id, scope, body)
            if replay is not None:
                return replay
        require_one(conn, "SELECT * FROM events WHERE session_id=? AND event_id=? AND lifecycle='active'",
                    (session_id, event_id), "事件不存在或已被替代")
        current_revision = _revision(conn, session_id, event_id, reviewer_id)
        if base != current_revision:
            raise ApiError(409, "正式判断已更新，请核对差异后保存", "REVISION_CONFLICT",
                           current_revision=current_revision)
        old = one(conn, "SELECT * FROM drafts WHERE session_id=? AND event_id=? AND reviewer_id=?",
                  (session_id, event_id, reviewer_id))
        current_draft = old["draft_version"] if old else 0
        if expected != current_draft:
            raise ApiError(409, "草稿已在其他窗口更新，未自动覆盖", "DRAFT_CONFLICT",
                           current_draft_version=current_draft)
        version = current_draft + 1
        ts = now()
        conn.execute("""INSERT INTO drafts(session_id,event_id,reviewer_id,base_revision,draft_version,form_json,updated_at)
            VALUES(?,?,?,?,?,?,?) ON CONFLICT(session_id,event_id,reviewer_id) DO UPDATE SET
            base_revision=excluded.base_revision,draft_version=excluded.draft_version,
            form_json=excluded.form_json,updated_at=excluded.updated_at""",
            (session_id, event_id, reviewer_id, base, version, canonical(form), ts))
        result = {"draft_version": version, "base_revision": base, "updated_at": ts}
        if request_id:
            remember_request(conn, request_id, scope, body, result)
        return result


def submit_review(session_id: str, event_id: str, reviewer_id: str, body: dict[str, Any], request_id: str) -> dict[str, Any]:
    expected = body.get("expected_revision", 0)
    generation = body.get("generation")
    status = body.get("status")
    actor = body.get("actor")
    codes = body.get("codes", [])
    note = str(body.get("note") or "").strip()
    book_version = body.get("book_version")
    if any(isinstance(v, bool) or not isinstance(v, int) or v < 0 for v in (expected, generation)):
        raise ApiError(422, "修订号和 generation 必须是非负整数", "INVALID_REVISION")
    if status not in STATUSES or actor not in ACTORS:
        raise ApiError(422, "状态或主体无效", "INVALID_REVIEW")
    if not isinstance(codes, list) or len(set(codes)) != len(codes) or any(not isinstance(c, str) or not c for c in codes):
        raise ApiError(422, "编码必须是去重后的编号数组", "INVALID_CODES", "codes")
    with transaction() as conn:
        scope = f"reviewer:{reviewer_id}:POST:/api/v1/sessions/{session_id}/events/{event_id}/reviews"
        replay = replay_request(conn, request_id, scope, body)
        if replay is not None:
            return replay
        ctx = session_context(conn, session_id, reviewer_id)
        event = require_one(conn, "SELECT * FROM events WHERE session_id=? AND event_id=?", (session_id, event_id), "事件不存在")
        if event["lifecycle"] != "active":
            raise ApiError(409, "事件已被合并、拆分或退出候选，请定位后代事件", "INACTIVE_EVENT")
        if generation != event["generation"]:
            raise ApiError(409, "事件结构已变化，请刷新后重试", "GENERATION_CONFLICT",
                           current_generation=event["generation"])
        if book_version != event["book_version"]:
            raise ApiError(422, "编码版本与事件不一致", "BOOK_MISMATCH", "book_version")
        current = _revision(conn, session_id, event_id, reviewer_id)
        if expected != current:
            raise ApiError(409, "已有更新的人工判断，请核对差异", "REVISION_CONFLICT",
                           current_revision=current)
        current_draft = one(conn, "SELECT draft_version FROM drafts WHERE session_id=? AND event_id=? AND reviewer_id=?",
                            (session_id,event_id,reviewer_id))
        if body.get("draft_version",0) != (current_draft or {}).get("draft_version",0):
            raise ApiError(409,"其他窗口已更新草稿，请核对后再提交","DRAFT_CONFLICT")
        previous = latest_review(conn, session_id, event_id, reviewer_id)
        proposed = set()
        payload = {}
        model = False
        for proposal in rows(conn, "SELECT method,payload_json FROM proposals WHERE session_id=? AND event_id=?",
                             (session_id, event_id)):
            payload = json.loads(proposal["payload_json"] or "{}")
            proposed.update(payload.get("codes", []))
            model = proposal["method"] == "model" and not payload.get("extract_only")
        description = body.get("description")
        if type(body.get("independent", False)) is not bool:
            raise ApiError(422, "独立判断标记无效", "INVALID_MODE")
        if description is None and previous:
            description = previous["description"]
        if description is not None:
            if not isinstance(description, str) or len(description)>3000:
                raise ApiError(422, "行为描述最多 3000 字", "INVALID_DESCRIPTION")
            description = description.strip()
        error_type = body.get("error_type", "")
        if error_type not in ("", "编码指标", "行为主体", "时间边界", "行为描述", "无实际行为", "重复识别", "其他"):
            raise ApiError(422, "错误类型无效", "INVALID_ERROR_TYPE")
        if status == "confirmed":
            phase_for(workspace(conn, session_id, reviewer_id)["filters"],
                      event["start_ms"], event["end_ms"], expected=event["phase"])
        distinct = []
        if status == "confirmed" and payload.get("video") and (not previous or previous["status"] != "confirmed"):
            distinct = overlap_ids(conn,session_id,event,reviewer_id)
            if distinct and body.get("distinct_from") != distinct:
                raise ApiError(422, "与已有人工记录重叠，请刷新核对后确认是否为独立行为", "OVERLAP_REVIEW")
        if status == "confirmed":
            if actor != "student":
                raise ApiError(422, "只有学生行为可以进入正式统计；其他主体可选择不纳入或保留草稿", "ACTOR_NOT_STUDENT", "actor")
            if not codes:
                raise ApiError(422, "确认时至少选择一个同版有效码", "CODE_REQUIRED", "codes")
            support = rows(conn, """SELECT x.* FROM event_evidence j JOIN evidence x USING(session_id,evidence_id)
                WHERE j.session_id=? AND j.event_id=? AND j.relation='support'""", (session_id, event_id))
            usable = [x for x in support if x["actor"] in ("student", "unknown") and
                      ((event["start_ms"] is None and x["start_ms"] is None) or
                       (event["start_ms"] is not None and x["start_ms"] is not None and
                        event["start_ms"] < x["end_ms"] and event["end_ms"] > x["start_ms"]))]
            if not usable:
                raise ApiError(422, "请补充学生比较或选择的证据；AI 发言或画面文字不能单独证明学生行为",
                               "NO_STUDENT_SUPPORT", "evidence")
            if all(x["actor"] == "unknown" for x in usable) and not note:
                raise ApiError(422, "依据未知主体证据确认时，请填写人工回看和判断依据", "UNKNOWN_SUPPORT_REASON", "note")
        if status == "excluded" and not note:
            raise ApiError(422, "不纳入必须填写原因", "REASON_REQUIRED", "note")
        if status == "pending" and not note:
            raise ApiError(422, "撤销定码需要填写重审原因", "REASON_REQUIRED", "note")
        changed = (actor != event["actor"] or set(codes) != proposed or
                   (description is not None and description != payload.get("description", "")))
        if status == "confirmed" and (previous or (changed and model and not body.get("independent"))
                                      or (proposed and not model and changed)) and not note:
            raise ApiError(422, "改变主体、改变建议或已有定码时需填写理由", "CHANGE_REASON_REQUIRED", "note")
        if codes:
            if status != "confirmed":
                raise ApiError(422, "只有确认状态可以写正式编码，其他状态请将临时选码留在草稿", "CODES_NOT_ALLOWED", "codes")
            valid = {r["code_id"] for r in rows(conn, "SELECT code_id FROM codes WHERE book_version=?", (book_version,))}
            policy = json.loads(require_one(conn,"SELECT mapping_json FROM book_versions WHERE book_version=?",
                                              (book_version,),"编码表不存在")["mapping_json"])
            if (policy.get("label_mode")=="single" and len(codes)>1) or any(
                    len(set(group).intersection(codes))>1 for group in policy.get("exclusive_groups",[])):
                raise ApiError(422,"所选代号违反当前版本的单选或互斥规则","EXCLUSIVE_CODES")
            invalid = [c for c in codes if c not in valid]
            if invalid:
                raise ApiError(422, f"编码不属于当前版本：{', '.join(invalid)}", "INVALID_CODES", "codes")
        revision = current + 1
        ts = now()
        conn.execute("INSERT INTO reviews VALUES(?,?,?,?,?,?,?,?,?)",
                     (session_id, event_id, reviewer_id, revision, book_version, status, actor, note, ts))
        decision = status
        if status in ("confirmed","excluded"):
            if model and not body.get("independent"):
                decision = "excluded" if status == "excluded" else ("modified" if changed else "accepted")
            else:
                decision = "manual" if event["origin"] == "manual" and event["generation"] == 1 else "independent"
        if decision not in ("modified","excluded"):
            error_type = ""
        elif not error_type:
            error_type = ("其他" if status == "excluded" else "行为主体" if actor != event["actor"]
                          else "编码指标" if set(codes) != proposed else "行为描述")
        conn.execute("""INSERT INTO review_details
            (session_id,event_id,reviewer_id,revision,description,decision,error_type,distinct_json)
            VALUES(?,?,?,?,?,?,?,?)""", (session_id,event_id,reviewer_id,revision,description,decision,error_type,canonical(distinct)))
        for code in codes:
            conn.execute("INSERT INTO review_codes VALUES(?,?,?,?,?,?)",
                         (session_id, event_id, reviewer_id, revision, book_version, code))
        draft_version = body.get("draft_version", 0)
        if draft_version:
            conn.execute("""DELETE FROM drafts WHERE session_id=? AND event_id=? AND reviewer_id=? AND draft_version=?""",
                         (session_id, event_id, reviewer_id, draft_version))
        result = {"event_id": event_id, "reviewer_id": reviewer_id, "revision": revision,
                  "status": status, "actor": actor, "codes": codes, "note": note,
                  "counts": _counts(conn, session_id, reviewer_id)}
        remember_request(conn, request_id, scope, body, result)
        audit(conn, request_id, "review.submitted", event_id, project_id=ctx["project_id"],
              session_id=session_id, reviewer_id=reviewer_id,
              delta={"from": current, "to": revision, "status": status, "codes": codes})
        return result


def _active_round(conn, session_id: str) -> dict[str, Any] | None:
    entries = rows(conn, """SELECT * FROM audit_log WHERE session_id=? AND action IN ('round.opened','round.invalidated')
                            ORDER BY audit_id DESC LIMIT 1""", (session_id,))
    if entries and entries[0]["action"] == "round.opened":
        return json.loads(entries[0]["delta_json"])
    return None


def edit_events(session_id: str, reviewer_id: str, body: dict[str, Any], request_id: str) -> dict[str, Any]:
    op = body.get("op")
    reason = str(body.get("reason") or "").strip()
    if op not in ("merge", "split", "keep", "recode", "resize", "undo"):
        raise ApiError(422, "不支持的事件编辑操作", "INVALID_OPERATION")
    if op != "keep" and not reason:
        raise ApiError(422, "合并、拆分或重编必须填写理由", "REASON_REQUIRED", "reason")
    with transaction() as conn:
        scope = f"reviewer:{reviewer_id}:POST:/api/v1/sessions/{session_id}/edits"
        replay = replay_request(conn, request_id, scope, body)
        if replay is not None:
            return replay
        ctx = session_context(conn, session_id, reviewer_id)
        if _active_round(conn, session_id) and op != "keep":
            raise ApiError(409, "盲编轮次已冻结事件结构，请先取消轮次", "ROUND_FROZEN")
        parent_ids = body.get("parent_ids") or ([body.get("parent_id")] if body.get("parent_id") else [])
        parents = [require_one(conn, "SELECT * FROM events WHERE session_id=? AND event_id=? AND lifecycle='active'",
                               (session_id, pid), "父事件不存在或已停用") for pid in parent_ids]
        if len(set(parent_ids)) != len(parent_ids) or len({p["phase"] for p in parents}) > 1:
            raise ApiError(422, "请选择同一研究阶段的不同事件", "INVALID_PARENTS")
        revisions = body.get("revisions", {})
        draft_versions = body.get("draft_versions", {})
        if not isinstance(revisions, dict) or not isinstance(draft_versions, dict):
            raise ApiError(422, "请按记录编号提供版本", "INVALID_REVISION")
        for parent in parents:
            pid = parent["event_id"]
            expected = revisions.get(pid)
            if expected is not None and expected != _revision(conn, session_id, parent["event_id"], reviewer_id):
                raise ApiError(409, "复核已改变，请刷新", "REVISION_CONFLICT")
            if op not in ("keep", "undo"):
                drafts = rows(conn, "SELECT reviewer_id,draft_version FROM drafts WHERE session_id=? AND event_id=?",
                              (session_id, pid))
                version = next((d["draft_version"] for d in drafts if d["reviewer_id"] == reviewer_id), 0)
                supplied = draft_versions.get(pid, 0)
                if type(supplied) is not int or supplied != version:
                    raise ApiError(409, f"记录 {pid} 的草稿已变化，请刷新核对", "DRAFT_CONFLICT",
                                   event_id=pid, current_draft_version=version)
                if drafts:
                    raise ApiError(409, f"记录 {pid} 有未提交草稿，请先处理草稿再调整结构", "DRAFT_PENDING",
                                   event_id=pid)
        if op == "undo":
            if len(parents) != 1:
                raise ApiError(422, "请选择一个派生事件", "INVALID_UNDO")
            previous = rows(conn, """SELECT e.* FROM lineage l JOIN events e ON l.session_id=e.session_id
                AND l.parent_id=e.event_id WHERE l.session_id=? AND l.child_id=?""", (session_id,parent_ids[0]))
            if not previous or any(p["lifecycle"] != "superseded" for p in previous):
                raise ApiError(409, "没有可恢复的原事件", "INVALID_UNDO")
            restored = [p["event_id"] for p in previous]
            siblings = rows(conn, """SELECT e.* FROM lineage l JOIN events e ON l.session_id=e.session_id
                AND l.child_id=e.event_id WHERE l.session_id=? AND l.parent_id=? AND e.lifecycle!='retired'""",
                (session_id, restored[0]))
            if any(e["lifecycle"] != "active" or one(conn, """SELECT 1 FROM reviews WHERE session_id=? AND event_id=?
                UNION SELECT 1 FROM drafts WHERE session_id=? AND event_id=?""", (session_id,e["event_id"])*2) for e in siblings):
                raise ApiError(409, "子事件已被处理，请先核对人工结果", "UNDO_BLOCKED")
            conn.executemany("UPDATE events SET lifecycle='retired' WHERE session_id=? AND event_id=?",
                             [(session_id,e["event_id"]) for e in siblings])
            conn.executemany("UPDATE events SET lifecycle='active' WHERE session_id=? AND event_id=?",
                             [(session_id,eid) for eid in restored])
            result = {"created": restored, "affected": len(restored)+len(siblings)}
        elif op == "keep":
            if len(parents) != 2:
                raise ApiError(422, "保留独立需要两个事件", "PARENTS_REQUIRED")
            result = {"kept": parent_ids, "affected": 0}
        else:
            if not parents or any(p["book_version"] != parents[0]["book_version"] for p in parents):
                raise ApiError(422, "只能编辑同会话同版本的活动事件", "BOOK_MISMATCH")
            if op in ("merge","split","resize") and any(p["start_ms"] is None for p in parents):
                raise ApiError(422, "无时间事件无法调整区间", "UNTIMED_EVENT")
            if op == "merge" and len(parents) < 2:
                raise ApiError(422, "合并至少需要两个活动事件", "PARENTS_REQUIRED")
            if op in ("split", "recode", "resize") and len(parents) != 1:
                raise ApiError(422, "拆分或重编需要一个父事件", "PARENTS_REQUIRED")
            if any(_revision(conn, session_id, p["event_id"], reviewer_id) > 0 for p in parents) and not reason:
                raise ApiError(422, "已有定码的事件编辑必须说明影响", "REASON_REQUIRED")
            if op == "keep":
                raise AssertionError
            children: list[dict[str, Any]] = []
            if op == "merge":
                links = rows(conn, f"""SELECT DISTINCT evidence_id FROM event_evidence
                    WHERE session_id=? AND event_id IN ({','.join('?' * len(parent_ids))})""", tuple([session_id] + parent_ids))
                children = [{"actor": parents[0]["actor"], "start_ms": min(p["start_ms"] for p in parents),
                             "end_ms": max(p["end_ms"] for p in parents), "evidence_ids": [x["evidence_id"] for x in links],
                             "book_version": parents[0]["book_version"]}]
            elif op == "recode":
                target_book = body.get("book_version")
                require_one(conn, "SELECT * FROM book_versions WHERE project_id=? AND book_version=?",
                            (ctx["project_id"], target_book), "目标编码版本不存在")
                links = rows(conn, "SELECT evidence_id FROM event_evidence WHERE session_id=? AND event_id=?",
                             (session_id, parent_ids[0]))
                children = [{**{k: parents[0][k] for k in ("actor", "start_ms", "end_ms")},
                             "evidence_ids": [x["evidence_id"] for x in links], "book_version": target_book}]
            else:
                children = body.get("children") or []
                parent = parents[0]
                refs = {r["evidence_id"] for r in rows(conn, "SELECT evidence_id FROM event_evidence WHERE session_id=? AND event_id=?", (session_id,parent_ids[0]))}
                if (not isinstance(children,list) or len(children) != (1 if op == "resize" else 2)
                        or any(not isinstance(c,dict) or c.get("book_version",parent["book_version"]) != parent["book_version"]
                               or not isinstance(c.get("evidence_ids"),list) for c in children)
                        or {ref for c in children for ref in c["evidence_ids"]} != refs):
                    raise ApiError(422, "必须保留原事件的所有证据和指标版本", "INVALID_CHILDREN")
                if op == "split" and (children[0].get("start_ms") != parent["start_ms"] or
                        children[0].get("end_ms") != children[1].get("start_ms") or children[1].get("end_ms") != parent["end_ms"]):
                    raise ApiError(422, "拆分必须连续且覆盖原区间", "INVALID_SPLIT")
            if not children:
                raise ApiError(422, "没有可创建的子事件", "CHILDREN_REQUIRED")
            filters = workspace(conn, session_id, reviewer_id)["filters"]
            created = []
            generation = max(p["generation"] for p in parents) + 1
            ts = now()
            for child in children:
                evidence_ids = child.get("evidence_ids") or []
                if not evidence_ids:
                    raise ApiError(422, "每个子事件至少分配一条支持证据，不能无说明丢弃证据", "EVIDENCE_REQUIRED")
                start = child.get("start_ms")
                end = child.get("end_ms")
                if (start is None) != (end is None) or (start is not None and
                    (isinstance(start, bool) or isinstance(end, bool) or not isinstance(start, int) or
                     not isinstance(end, int) or start < 0 or end <= start)):
                    raise ApiError(422, "子事件时间区间无效", "INVALID_TIME")
                duration = one(conn, "SELECT duration_ms FROM media WHERE session_id=? AND kind='video' AND state='ready'", (session_id,))
                if op == "resize" and (start is None or (duration and end > duration["duration_ms"]) or
                        start >= parents[0]["end_ms"] or end <= parents[0]["start_ms"]):
                    raise ApiError(422, "调整范围必须与原事件重叠且不越过原片", "INVALID_RESIZE")
                if start is not None:
                    phase_for(filters, start, end, expected=parents[0]["phase"])
                ordinal = int(conn.execute("SELECT COALESCE(MAX(ordinal),-1)+1 FROM events WHERE session_id=?", (session_id,)).fetchone()[0])
                child_id = new_id("E")
                book = child.get("book_version") or parents[0]["book_version"]
                actor = child.get("actor") or parents[0]["actor"]
                if actor not in ACTORS:
                    raise ApiError(422, "子事件主体无效", "INVALID_ACTOR")
                conn.execute("""INSERT INTO events(session_id,event_id,project_id,book_version,run_id,origin,actor,start_ms,end_ms,
                    ordinal,lifecycle,generation,candidate_key,created_at) VALUES(?,?,?,?,NULL,?,?,?,?,?,'active',?,NULL,?)""",
                    (session_id, child_id, ctx["project_id"], book, "manual" if op in ("resize","recode") else op, actor, start, end, ordinal, generation, ts))
                conn.execute("UPDATE events SET phase=? WHERE session_id=? AND event_id=?", (parents[0]["phase"],session_id,child_id))
                for evidence_id in evidence_ids:
                    require_one(conn, "SELECT evidence_id FROM active_evidence WHERE session_id=? AND evidence_id=?",
                                (session_id, evidence_id), "证据不属于当前会话")
                    conn.execute("INSERT INTO event_evidence VALUES(?,?,?,'support')", (session_id, child_id, evidence_id))
                for parent in parents:
                    conn.execute("INSERT INTO lineage VALUES(?,?,?,?,?)", (session_id, parent["event_id"], child_id, "recode" if op == "resize" else op, reason))
                created.append(child_id)
            for parent in parents:
                conn.execute("UPDATE events SET lifecycle='superseded' WHERE session_id=? AND event_id=?",
                             (session_id, parent["event_id"]))
            result = {"created": created, "superseded": parent_ids, "affected": len(created) + len(parent_ids)}
        remember_request(conn, request_id, scope, body, result)
        audit(conn, request_id, f"event.{op}", ",".join(parent_ids), project_id=ctx["project_id"],
              session_id=session_id, reviewer_id=reviewer_id, delta=result | {"reason": reason})
        return result


def open_round(session_id: str, lead_id: str, body: dict[str, Any], request_id: str) -> dict[str, Any]:
    a, b = body.get("a"), body.get("b")
    if not a or not b or a == b:
        raise ApiError(422, "A、B 必须是两位不同复核者", "INVALID_ASSIGNMENT")
    with transaction() as conn:
        ctx = session_context(conn, session_id, lead_id)
        member = require_one(conn, "SELECT * FROM session_reviewers WHERE session_id=? AND reviewer_id=?",
                             (session_id, lead_id), "负责人不属于会话")
        if member["lane"] not in ("consensus", "single"):
            raise ApiError(403, "只有负责人可以开启盲编轮次", "FORBIDDEN")
        if _active_round(conn, session_id):
            raise ApiError(409, "已有活动轮次", "ROUND_ACTIVE")
        from backend.storage.repository import ensure_reviewer
        ensure_reviewer(conn, ctx["project_id"], session_id, a, lane="a")
        ensure_reviewer(conn, ctx["project_id"], session_id, b, lane="b")
        round_no = int(conn.execute("SELECT COALESCE(MAX(round_no),0)+1 FROM submissions WHERE session_id=?", (session_id,)).fetchone()[0])
        event_ids = [r["event_id"] for r in rows(conn, "SELECT event_id FROM events WHERE session_id=? AND lifecycle='active' ORDER BY event_id", (session_id,))]
        if not event_ids:
            raise ApiError(422, "没有可盲编的活动事件", "EMPTY_ROUND")
        event_hash = digest(event_ids)
        result = {"round_no": round_no, "event_hash": event_hash, "event_ids": event_ids, "a": a, "b": b,
                  "lead": lead_id, "mode": "simulation"}
        remember_request(conn, request_id, f"reviewer:{lead_id}:POST:/api/v1/sessions/{session_id}/rounds", body, result)
        audit(conn, request_id, "round.opened", str(round_no), project_id=ctx["project_id"],
              session_id=session_id, reviewer_id=lead_id, delta=result)
        return result


def submit_round(session_id: str, reviewer_id: str, body: dict[str, Any], request_id: str) -> dict[str, Any]:
    round_no = body.get("round_no")
    with transaction() as conn:
        ctx = session_context(conn, session_id, reviewer_id)
        active = _active_round(conn, session_id)
        if not active or active["round_no"] != round_no or reviewer_id not in (active["a"], active["b"]):
            raise ApiError(403, "当前复核者不属于该盲编轮次", "FORBIDDEN")
        if body.get("event_hash") != active["event_hash"]:
            raise ApiError(409, "事件清单摘要已变化，原轮次失效", "ROUND_HASH_CONFLICT")
        decisions = body.get("decisions")
        if not isinstance(decisions, dict):
            raise ApiError(422, "decisions 必须固定各事件的决定与修订号", "INVALID_DECISIONS")
        for eid in active["event_ids"]:
            revision = decisions.get(eid, {}).get("revision") if isinstance(decisions.get(eid), dict) else None
            if revision != _revision(conn, session_id, eid, reviewer_id):
                raise ApiError(409, f"事件 {eid} 的决定版本已变化，请重新提交", "REVISION_CONFLICT")
        result = {"round_no": round_no, "reviewer_id": reviewer_id, "event_hash": active["event_hash"], "locked": True}
        remember_request(conn, request_id, f"reviewer:{reviewer_id}:POST:/api/v1/sessions/{session_id}/submissions", body, result)
        conn.execute("INSERT INTO submissions VALUES(?,?,?,?,?,?)",
                     (session_id, reviewer_id, round_no, active["event_hash"], canonical(decisions), now()))
        audit(conn, request_id, "round.submitted", str(round_no), project_id=ctx["project_id"],
              session_id=session_id, reviewer_id=reviewer_id, delta={"event_hash": active["event_hash"]})
        return result


def comparison(session_id: str, lead_id: str, round_no: int) -> dict[str, Any]:
    with transaction(immediate=False) as conn:
        session_context(conn, session_id, lead_id)
        active = _active_round(conn, session_id)
        if not active or active["round_no"] != round_no or active["lead"] != lead_id:
            raise ApiError(403, "只有本轮负责人可以查看对照", "FORBIDDEN")
        submissions = rows(conn, "SELECT * FROM submissions WHERE session_id=? AND round_no=?", (session_id, round_no))
        by_reviewer = {x["reviewer_id"]: x for x in submissions}
        if active["a"] not in by_reviewer or active["b"] not in by_reviewer:
            raise ApiError(409, "两位复核者尚未全部提交，不能查看对方判断或导出", "ROUND_NOT_COMPLETE")
        if any(x["event_hash"] != active["event_hash"] for x in submissions):
            raise ApiError(409, "提交的事件清单摘要不一致", "ROUND_HASH_CONFLICT")
        items = []
        for eid in active["event_ids"]:
            a = latest_review(conn, session_id, eid, active["a"])
            b = latest_review(conn, session_id, eid, active["b"])
            ac = set(a["codes"] if a else [])
            bc = set(b["codes"] if b else [])
            items.append({"event_id": eid, "a": a, "b": b,
                          "agree": bool(a and b and a["status"] == b["status"] and a["actor"] == b["actor"] and ac == bc)})
        return {"round_no": round_no, "event_hash": active["event_hash"], "items": items, "mode": "simulation"}
