"""Project-local roster, adjudicated behavior counts and matching Excel export."""
from collections import Counter, defaultdict

from backend.errors import ApiError
from backend.services.export_service import export_content
from backend.storage.repository import phase_conflict_ids
from backend.storage.db import digest, reading, require_one, rows


def _counts():
    return dict(total=0, confirmed=0, excluded=0, pending=0)


def _summarize(students):
    included = [s for s in students if s["included"]]
    count = len(included)
    confirmed = sum(s["confirmed"] for s in students)
    return dict(students=len(students), included=count, confirmed=confirmed,
                sessions=sum(len(s["sessions"]) for s in students),
                pending=sum(s["pending"] for s in students),
                mean=round(confirmed / count, 2) if count else None)


def _collect(conn, project_id):
    project = require_one(conn, """SELECT project_id, name FROM projects
        WHERE project_id=? AND archived_at IS NULL""", (project_id,), "项目不存在或已归档")
    roster = {}
    sessions = {}
    for row in rows(conn, """
        SELECT st.student_id, st.alias, st.group_name, s.session_id, t.name AS task, s.take_no,
               b.version_no, (SELECT count(*) FROM media m WHERE m.session_id=s.session_id
                 AND m.state<>'archived' AND m.kind<>'manual') AS materials
        FROM students st LEFT JOIN sessions s ON s.student_id=st.student_id AND s.project_id=st.project_id
        LEFT JOIN tasks t ON t.task_id=s.task_id LEFT JOIN book_versions b ON b.book_version=s.active_book
        WHERE st.project_id=? AND COALESCE(s.demo,0)=0
        ORDER BY st.alias, t.name, s.take_no""", (project_id,)):
        uid = row.pop("student_id")
        alias, group = row.pop("alias"), row.pop("group_name")
        student = roster.setdefault(uid, dict(student_id=uid, alias=alias, group=group,
                                                sessions=[], metrics=[], **_counts()))
        if row["session_id"]:
            row.update(_counts())
            student["sessions"].append(row)
            sessions[row["session_id"]] = row

    # Choose one final lane per session. Independent blind reviews are not final results.
    events = conn.execute("""
        WITH scoped AS (
            SELECT s.session_id, s.student_id, COALESCE(
              (SELECT reviewer_id FROM session_reviewers WHERE session_id=s.session_id AND lane='consensus'),
              (SELECT reviewer_id FROM session_reviewers WHERE session_id=s.session_id AND lane='single')
            ) AS reviewer_id FROM sessions s WHERE s.project_id=? AND s.demo=0
        )
        SELECT s.student_id, s.session_id, e.event_id, r.status, b.version_no, c.code_id, c.label, v.evidence_conflict, s.reviewer_id
        FROM scoped s JOIN events e ON e.session_id=s.session_id AND e.lifecycle='active'
        LEFT JOIN latest_reviews r ON r.session_id=e.session_id AND r.event_id=e.event_id
              AND r.reviewer_id=s.reviewer_id
        LEFT JOIN assessed_reviews v ON v.session_id=r.session_id AND v.event_id=r.event_id
              AND v.reviewer_id=r.reviewer_id AND v.revision=r.revision
        LEFT JOIN review_codes rc ON NOT v.evidence_conflict AND rc.session_id=v.session_id AND rc.event_id=v.event_id
              AND rc.reviewer_id=v.reviewer_id AND rc.revision=v.revision
        LEFT JOIN codes c ON c.book_version=rc.book_version AND c.code_id=rc.code_id
        JOIN book_versions b ON b.book_version=e.book_version
        WHERE e.project_id=? ORDER BY e.session_id, e.event_id, c.code_id""", (project_id, project_id))
    previous = None
    metrics = defaultdict(Counter)
    details = []
    conflicts = []
    phase_conflicts = []
    for uid, sid, eid, status, version, code, label, conflict, reviewer in events:
        if previous is None or sid != previous[0]:
            phases = phase_conflict_ids(conn, sid, reviewer) if reviewer else set()
        if eid in phases and status != "excluded":
            code = None
            if previous != (sid, eid):
                phase_conflicts.append(dict(alias=roster[uid]["alias"], session_id=sid, event_id=eid))
        if conflict:
            conflicts.append(dict(alias=roster[uid]["alias"], session_id=sid, event_id=eid))
        if previous != (sid, eid):
            key = "confirmed" if code else "excluded" if status == "excluded" else "pending"
            for item in (sessions[sid], roster[uid]):
                item["total"] += 1
                item[key] += 1
            previous = (sid, eid)
        if code:
            metrics[version, code, label][uid] += 1
            details.append([roster[uid]["alias"], sid, eid, version, code, label])

    for (version, code, label), counts in sorted(metrics.items()):
        for uid, count in counts.items():
            roster[uid]["metrics"].append(dict(version=version, code=code, label=label, count=count))
    groups = defaultdict(list)
    for student in roster.values():
        # A reviewed zero is different from a student without any reviewed data.
        student["included"] = bool(student["confirmed"] or (student["total"] and not student["pending"]))
        groups[student["group"]].append(student)
    students = list(roster.values())
    result = dict(**project, evidence_conflicts=conflicts, phase_conflicts=phase_conflicts, summary=_summarize(students), students=students,
                  groups=[dict(name=name, **_summarize(members)) for name, members in groups.items()],
                  metrics=[dict(version=v, code=code, label=label, count=sum(counts.values()),
                                students=len(counts)) for (v, code, label), counts in sorted(metrics.items())])
    result["revision"] = digest([result, details])
    return result, details


def pending_count(conn, project_id):
    result, _ = _collect(conn, project_id)
    return result["summary"]["pending"]


def analyze(project_id, *, revision=None):
    with reading() as conn:
        result, details = _collect(conn, project_id)
    if revision is None:
        return result
    if revision != result["revision"]:
        raise ApiError(409, "项目数据已更新，请刷新分析后再导出。", "PROJECT_CHANGED")
    summary = result["summary"]
    tables = {
        "项目概览": [["研究项目", "项目编号", "名单人数", "录制次数", "纳入人数", "通过复核的行为", "草稿", "人均通过复核的行为"],
                 [result["name"], project_id, summary["students"], summary["sessions"], summary["included"],
                  summary["confirmed"], summary["pending"], summary["mean"]]],
        "学生明细": [["学生编号", "分组", "录制次数", "纳入分析", "通过复核的行为", "不纳入", "草稿"]] +
                    [[s["alias"], s["group"], len(s["sessions"]), "是" if s["included"] else "否",
                      s["confirmed"] if s["included"] else None, s["excluded"], s["pending"]] for s in result["students"]],
        "分组统计": [["分组", "名单人数", "纳入人数", "通过复核的行为", "人均通过复核的行为", "草稿"]] +
                    [[g["name"] or "未分组", g["students"], g["included"], g["confirmed"], g["mean"], g["pending"]]
                     for g in result["groups"]],
        "指标统计": [["编码体系版本", "编码代号", "指标名称", "出现次数", "涉及人数"]] +
                    [[m["version"], m["code"], m["label"], m["count"], m["students"]] for m in result["metrics"]],
        "学生指标": [["学生编号", "分组", "编码体系版本", "编码代号", "指标名称", "出现次数"]] +
                    [[s["alias"], s["group"], m["version"], m["code"], m["label"], m["count"]]
                     for s in result["students"] for m in s["metrics"]],
        "编码明细": [["学生编号", "会话编号", "记录编号", "编码体系版本", "编码代号", "指标名称"]] + details,
    }
    if result["phase_conflicts"]:
        tables["阶段待核对"] = [["学生编号", "会话编号", "记录编号", "暂不计入原因"]] + [
            [c["alias"], c["session_id"], c["event_id"], "行为与当前阶段标记不符"]
            for c in result["phase_conflicts"]]
    if result["evidence_conflicts"]:
        tables["证据待核对"] = [["学生编号", "会话编号", "记录编号", "暂不计入原因"]] + [
            [c["alias"], c["session_id"], c["event_id"], "全部有效支持证据已标为无关"]
            for c in result["evidence_conflicts"]]
    return export_content(tables, "xlsx")
