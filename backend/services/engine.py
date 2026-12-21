"""行迹 V3 的核心业务逻辑：虚构演示、证据解析、文字规则初筛、人工复核校验。

时间约定：
- 会话 state 中 duration / start / end 使用「原片秒」；
- evidence.t、event.start / event.end 使用「原片毫秒」；
- /api/add 请求使用「原片秒」。
"""
from __future__ import annotations

import csv
import io
import json
import re
import time
import uuid
from pathlib import Path
from typing import Any

from backend.integrations import local_media
from backend.errors import ApiError
from backend.storage.store import PROJECT_ROOT

DEMO_SESSION_ID = "demo-s01"
DEMO_PROJECT = "期末学习管家"
DEMO_STUDENT = "S01"
DEMO_CLIP_START = 300.0
DEMO_CLIP_END = 600.0
DEMO_DURATION = 1800.0

BOOK_FIELDS = [
    "id",
    "label",
    "definition",
    "inclusion_guidance",
    "exclusion_guidance",
    "examples",
    "counterexamples",
]

EVIDENCE_PREFIX = {"chat": "D", "audio": "A", "screen": "V"}

# 机器产生的证据（本机 Whisper 转写 / Mac Vision 屏幕 OCR）：主体一律 unknown，不得直接确认为学生行为
MACHINE_ORIGINS = ("whisper", "ocr")
MACHINE_ORIGIN_LABEL = {"whisper": "本机转写", "ocr": "屏幕文字识别"}

SPEAKER_MAP = {
    "学生": "student",
    "s": "student",
    "S": "student",
    "ai": "ai",
    "AI": "ai",
    "助手": "ai",
    "老师": "researcher",
    "教师": "researcher",
    "研究者": "researcher",
    "t": "researcher",
    "T": "researcher",
    "unknown": "unknown",
}

_SPEAKERS = "学生|老师|教师|研究者|助手|AI|ai|S|T|A"
_TIME = r"(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?"
_RE_TIME_SPEAKER = re.compile(rf"^\s*\[?{_TIME}\]?\s*({_SPEAKERS})\s*[:：]\s*(.*)$")
_RE_SPEAKER = re.compile(rf"^\s*({_SPEAKERS})\s*[:：]\s*(.*)$")
_RE_TIME_ONLY = re.compile(rf"^\s*\[?{_TIME}\]?\s+(.+)$")
_RE_SRT_SPEAKER = re.compile(rf"^\s*({_SPEAKERS})\s*[:：]\s*(.*)$", re.S)


# ---------------------------------------------------------------------------
# 通用小工具
# ---------------------------------------------------------------------------


def _num(value: Any, field: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ApiError(400, f"{field} 必须是数字")
    if value != value or value in (float("inf"), float("-inf")):
        raise ApiError(400, f"{field} 不是有效数字")
    return float(value)


def _ms_to_time(h: str | None, m: str, s: str, frac: str | None) -> int:
    hour = int(h) if h else 0
    minute = int(m)
    second = int(s)
    if minute >= 60 or second >= 60:
        return -1
    millis = int((frac or "").ljust(3, "0")) if frac else 0
    return hour * 3600000 + minute * 60000 + second * 1000 + millis


def _seq_of(sess: dict[str, Any]) -> dict[str, int]:
    seq = sess.get("seq")
    if not isinstance(seq, dict):
        seq = {}
        sess["seq"] = seq
    for key in ("E", "D", "A", "V"):
        seq.setdefault(key, 1)
    return seq


def next_id(sess: dict[str, Any], prefix: str) -> str:
    seq = _seq_of(sess)
    used = {e.get("id") for e in sess.get("events", [])} | {e.get("id") for e in sess.get("evidence", [])}
    n = int(seq.get(prefix, 1))
    while True:
        candidate = f"{prefix}{n:02d}"
        n += 1
        if candidate not in used:
            seq[prefix] = n
            return candidate


def compute_ready(sess: dict[str, Any]) -> bool:
    if sess.get("demo"):
        return True
    files = sess.get("files") or []
    evidence = sess.get("evidence") or []
    has_material = bool(files) or bool(evidence)
    has_book = bool(sess.get("book"))
    duration = float(sess.get("duration") or 0)
    start = float(sess.get("start") or 0)
    end = float(sess.get("end") or 0)
    clip_ok = duration > 0 and end > start and end <= duration + 0.01 and (end - start) <= 600 + 0.01
    text_ok = duration <= 0 and bool(evidence)
    return bool(has_material and has_book and (clip_ok or text_ok))


def refresh_ready(sess: dict[str, Any]) -> None:
    sess["ready"] = compute_ready(sess)


# ---------------------------------------------------------------------------
# 演示样例（虚构，不接触任何真实学生材料）
# ---------------------------------------------------------------------------


def _read_demo_book() -> list[dict[str, Any]]:
    path = PROJECT_ROOT / "backend" / "fixtures" / "book.csv"
    book: list[dict[str, Any]] = []
    if path.is_file():
        with path.open("r", encoding="utf-8-sig", newline="") as fh:
            for row in csv.DictReader(fh):
                item = {k: (row.get(k) or "").strip() for k in BOOK_FIELDS}
                if item["id"]:
                    book.append(item)
    if not book:
        book = [
            {
                "id": "C01",
                "label": "需求规划",
                "definition": "明确目标并安排操作次序",
                "inclusion_guidance": "明确目标和步骤",
                "exclusion_guidance": "只复述题目",
                "examples": "先整理课程再设计日历",
                "counterexamples": "做个工具",
            },
            {
                "id": "C02",
                "label": "方案比较",
                "definition": "学生围绕需求比较两种方案并说明选择依据",
                "inclusion_guidance": "明确差异且解释取舍",
                "exclusion_guidance": "只有AI列出选项",
                "examples": "列表要逐条翻所以用日历",
                "counterexamples": "就选第一个",
            },
        ]
    return book


def _read_demo_fixture() -> dict[str, Any]:
    path = PROJECT_ROOT / "backend" / "fixtures" / "session.json"
    raw: dict[str, Any] = {}
    if path.is_file():
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            raw = {}
    evidence = [
        {
            "id": str(e.get("id")),
            "kind": e.get("kind") if e.get("kind") in ("screen", "audio", "chat") else "chat",
            "actor": str(e.get("actor") or "unknown"),
            "t": int(e.get("t") or 0),
            "text": str(e.get("text") or ""),
        }
        for e in raw.get("evidence", [])
        if e.get("id")
    ]
    events = [
        {
            "id": str(e.get("id")),
            "actor": e.get("actor") if e.get("actor") in ("student", "ai", "unknown") else "unknown",
            "start": int(e.get("start") or 0),
            "end": int(e.get("end") or 0),
            "codes": [str(c) for c in (e.get("codes") or [])],
            "refs": [str(r) for r in (e.get("refs") or [])],
            "status": "pending",
            "final_codes": [],
            "note": "",
            "revision": 0,
            "final_actor": "",
            "auto": True,
            "history": [],
        }
        for e in raw.get("events", [])
        if e.get("id")
    ]
    if not evidence or not events:
        # 兜底：与设计样例一致的最小虚构数据
        evidence = evidence or [
            {"id": "D01", "kind": "chat", "actor": "ai", "t": 362000, "text": "复习任务可以用列表展示，也可以按日期放进日历。"},
            {"id": "A02", "kind": "audio", "actor": "student", "t": 372000, "text": "列表要逐条翻，我想一眼看出考试冲突。"},
            {"id": "D02", "kind": "chat", "actor": "student", "t": 378000, "text": "用日历吧，同一天有两门就标红。"},
            {"id": "V02", "kind": "screen", "actor": "student", "t": 379000, "text": "画面显示 D02 发送完成。"},
            {"id": "V03", "kind": "screen", "actor": "student", "t": 455000, "text": "在同一天录入两门考试，出现红色冲突提醒。"},
            {"id": "A03", "kind": "audio", "actor": "student", "t": 470000, "text": "确实标红了，我再看一眼两门课的时间。"},
        ]
        events = events or [
            {"id": "E01", "actor": "ai", "start": 362000, "end": 367000, "codes": ["C02"], "refs": ["D01"], "status": "pending", "final_codes": [], "note": "", "revision": 0, "final_actor": "", "auto": True, "history": []},
            {"id": "E02", "actor": "student", "start": 372000, "end": 380000, "codes": ["C02"], "refs": ["A02", "D02", "V02"], "status": "pending", "final_codes": [], "note": "", "revision": 0, "final_actor": "", "auto": True, "history": []},
            {"id": "E03", "actor": "student", "start": 455000, "end": 474000, "codes": ["C03"], "refs": ["V03", "A03"], "status": "pending", "final_codes": [], "note": "", "revision": 0, "final_actor": "", "auto": True, "history": []},
        ]
    return {"evidence": evidence, "events": events}


DEMO_VIRTUAL_FILES = [
    {"name": "S01_screen.mp4", "kind": "video", "size": 48 * 1024 * 1024, "path": None, "virtual": True},
    {"name": "S01_voice.m4a", "kind": "audio", "size": 5 * 1024 * 1024, "path": None, "virtual": True},
    {"name": "S01_chat.txt", "kind": "text", "size": 12 * 1024, "path": None, "virtual": True},
]


def apply_demo_fixture(sess: dict[str, Any]) -> None:
    """把虚构样例（固定结果）写入演示会话；全部候选重置为待复核。"""
    fixture = _read_demo_fixture()
    book = _read_demo_book()
    sess.update(
        {
            "project": DEMO_PROJECT,
            "student": DEMO_STUDENT,
            "demo": True,
            "media": False,
            "duration": DEMO_DURATION,
            "start": DEMO_CLIP_START,
            "end": DEMO_CLIP_END,
            "model": "fixture",
            "book": book,
            "book_rules": derive_rules(book),
            "book_version": "demo-v0.1",
            "files": [dict(f) for f in DEMO_VIRTUAL_FILES],
            "evidence": fixture["evidence"],
            "events": fixture["events"],
            "ready": True,
        }
    )
    sess["seq"] = {"E": 4, "D": 3, "A": 4, "V": 4}


def make_demo_session() -> dict[str, Any]:
    now = time.time()
    sess: dict[str, Any] = {
        "id": DEMO_SESSION_ID,
        "created_at": now,
        "updated_at": now,
    }
    apply_demo_fixture(sess)
    return sess


def make_real_session(project: str, student: str) -> dict[str, Any]:
    now = time.time()
    return {
        "id": "s-" + uuid.uuid4().hex[:10],
        "project": project,
        "student": student,
        "demo": False,
        "media": False,
        "duration": 0.0,
        "start": 0.0,
        "end": 0.0,
        "model": "offline-rule",
        "book": [],
        "book_rules": [],
        "book_version": "",
        "files": [],
        "evidence": [],
        "events": [],
        "ready": False,
        "seq": {"E": 1, "D": 1, "A": 1, "V": 1},
        "created_at": now,
        "updated_at": now,
    }


# ---------------------------------------------------------------------------
# 编码表 / 状态投影
# ---------------------------------------------------------------------------


def derive_rules(book: list[dict[str, Any]]) -> list[dict[str, Any]]:
    rules: list[dict[str, Any]] = []
    for item in book:
        kw = item.get("keywords") or []
        if isinstance(kw, str):
            kw = local_media.split(kw)
        kw = [str(k).strip() for k in kw if str(k).strip()]
        ex = item.get("exclude") or []
        if isinstance(ex, str):
            ex = local_media.split(ex)
        ex = [str(k).strip() for k in ex if str(k).strip()]
        try:
            priority = int(item.get("priority") or 0)
        except Exception:
            priority = 0
        rules.append(
            {
                "code": str(item.get("id") or ""),
                "priority": priority,
                "keywords": kw,
                "exclude": ex,
                "mode": "全部" if str(item.get("mode") or "") in ("all", "全部", "所有") else "任一",
            }
        )
    return rules


def public_book(sess: dict[str, Any]) -> list[dict[str, str]]:
    return [{k: str(item.get(k) or "") for k in BOOK_FIELDS} for item in (sess.get("book") or [])]


def public_files(sess: dict[str, Any]) -> list[dict[str, Any]]:
    return [
        {"name": f.get("name", ""), "kind": f.get("kind", "other"), "size": int(f.get("size") or 0)}
        for f in (sess.get("files") or [])
    ]


def public_evidence(sess: dict[str, Any]) -> list[dict[str, Any]]:
    return [
        {
            "id": e.get("id", ""),
            "kind": e.get("kind", "chat"),
            "actor": e.get("actor", "unknown"),
            "t": int(e.get("t") or 0),
            "text": e.get("text", ""),
            "dur": int(e.get("dur") or 0),
            "source": str(e.get("source") or ""),
            "origin": str(e.get("origin") or ""),
        }
        for e in (sess.get("evidence") or [])
    ]


def public_events(sess: dict[str, Any]) -> list[dict[str, Any]]:
    return [
        {
            "id": e.get("id", ""),
            "actor": e.get("actor", "unknown"),
            "start": int(e.get("start") or 0),
            "end": int(e.get("end") or 0),
            "codes": list(e.get("codes") or []),
            "refs": list(e.get("refs") or []),
            "status": e.get("status", "pending"),
            "final_codes": list(e.get("final_codes") or []),
            "note": e.get("note", ""),
            "revision": int(e.get("revision") or 0),
            "final_actor": e.get("final_actor", ""),
            "reason": str(e.get("reason") or ""),
        }
        for e in (sess.get("events") or [])
    ]


def public_state(sess: dict[str, Any], sessions: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "id": sess.get("id", ""),
        "project": sess.get("project", ""),
        "student": sess.get("student", ""),
        "demo": bool(sess.get("demo")),
        "media": bool(sess.get("media")),
        "duration": float(sess.get("duration") or 0),
        "start": float(sess.get("start") or 0),
        "end": float(sess.get("end") or 0),
        "files": public_files(sess),
        "book": public_book(sess),
        "events": public_events(sess),
        "evidence": public_evidence(sess),
        "model": sess.get("model", "offline-rule"),
        "ready": bool(sess.get("ready")),
        "sessions": sessions,
    }


# ---------------------------------------------------------------------------
# 证据解析：TXT 对话 / SRT 字幕
# ---------------------------------------------------------------------------


def parse_chat_txt(text: str) -> list[dict[str, Any]]:
    """解析对话 TXT：
    - 支持 `[mm:ss] 学生：内容` / `学生：内容` / `[mm:ss] 内容` / 普通行；
    - 没有时间的文字不生成时间戳（t=0）；
    - 无法判断角色时 actor=unknown。
    """
    items: list[dict[str, Any]] = []
    for raw in text.replace("\r\n", "\n").replace("\r", "\n").lstrip("\ufeff").split("\n"):
        line = raw.strip()
        if not line:
            continue
        m = _RE_TIME_SPEAKER.match(line)
        if m:
            t = _ms_to_time(m.group(1), m.group(2), m.group(3), m.group(4))
            speaker = SPEAKER_MAP.get(m.group(5), "unknown")
            content = m.group(6).strip()
            if not content:
                continue
            items.append({"kind": "chat", "actor": speaker, "t": max(0, t), "text": content, "dur": 5000})
            continue
        m = _RE_SPEAKER.match(line)
        if m:
            speaker = SPEAKER_MAP.get(m.group(1), "unknown")
            content = m.group(2).strip()
            if not content:
                continue
            items.append({"kind": "chat", "actor": speaker, "t": 0, "text": content, "dur": 0})
            continue
        m = _RE_TIME_ONLY.match(line)
        if m:
            t = _ms_to_time(m.group(1), m.group(2), m.group(3), m.group(4))
            content = m.group(5).strip()
            if content:
                items.append({"kind": "chat", "actor": "unknown", "t": max(0, t), "text": content, "dur": 5000})
            continue
        items.append({"kind": "chat", "actor": "unknown", "t": 0, "text": line, "dur": 0})
    return items


def parse_srt_text(text: str) -> list[dict[str, Any]]:
    """SRT 字幕 → 口述/字幕证据；支持行首 `学生：` / `AI：` 等角色前缀。"""
    items: list[dict[str, Any]] = []
    for start, end, content in local_media.parse_srt(text):
        actor = "unknown"
        body = content.replace("\n", " ").strip()
        m = _RE_SRT_SPEAKER.match(body)
        if m:
            actor = SPEAKER_MAP.get(m.group(1), "unknown")
            body = m.group(2).strip()
        if not body:
            continue
        items.append(
            {
                "kind": "audio",
                "actor": actor,
                "t": int(start),
                "dur": max(1, int(end) - int(start)),
                "text": body,
            }
        )
    return items


def add_evidence(sess: dict[str, Any], items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    added: list[dict[str, Any]] = []
    for item in items:
        kind = item.get("kind", "chat")
        prefix = EVIDENCE_PREFIX.get(kind, "D")
        ev = {
            "id": next_id(sess, prefix),
            "kind": kind,
            "actor": item.get("actor", "unknown"),
            "t": int(item.get("t") or 0),
            "text": str(item.get("text") or ""),
            "dur": int(item.get("dur") or 0),
            "source": item.get("source", ""),
            "origin": item.get("origin", ""),
        }
        sess.setdefault("evidence", []).append(ev)
        added.append(ev)
    return added


# ---------------------------------------------------------------------------
# 文字规则初筛
# ---------------------------------------------------------------------------


def _scope_events(sess: dict[str, Any], events: list[dict[str, Any]]) -> None:
    sess["events"] = events


def prescreen(sess: dict[str, Any]) -> list[dict[str, Any]]:
    """真实会话的本机文字规则初筛（不调用任何外部模型）。

    - 编码表配置了命中词：按 local_media.match 规则匹配，只保留命中或同优先级冲突的证据；
    - 编码表未配置命中词：为选段内每条文字证据生成一个待人工定码的候选（codes=[]）。
    重新运行时只替换上一轮尚未复核的自动候选，保留已复核事件与手工补录。
    """
    duration = float(sess.get("duration") or 0)
    start_sec = float(sess.get("start") or 0)
    end_sec = float(sess.get("end") or 0)
    clip_start_ms = int(round(start_sec * 1000))
    clip_end_ms = int(round(end_sec * 1000))
    timed = duration > 0 and clip_end_ms > clip_start_ms

    kept: list[dict[str, Any]] = []
    for e in sess.get("events") or []:
        if e.get("auto") and e.get("status") == "pending" and int(e.get("revision") or 0) == 0:
            continue
        kept.append(e)
    referenced = {r for e in kept for r in (e.get("refs") or [])}

    rules = sess.get("book_rules") or []
    any_keywords = any(r.get("keywords") for r in rules)

    created: list[dict[str, Any]] = []
    for ev in sess.get("evidence") or []:
        if ev.get("id") in referenced:
            continue
        # 零秒是有效定位：是否带时间看证据自身的时长/时刻，而不是 t > 0
        t = int(ev.get("t") or 0)
        dur = int(ev.get("dur") or 0)
        ev_timed = dur > 0 or t > 0
        if timed:
            # 跨选段边界的字幕：只要与选段有重叠就保留，事件边界裁到选段内
            if not ev_timed:
                if t < clip_start_ms or t >= clip_end_ms:
                    continue
            elif not (t < clip_end_ms and (t + dur) > clip_start_ms):
                continue
        code = ""
        reason = ""
        if any_keywords:
            code, _quote, reason = local_media.match(str(ev.get("text") or ""), rules)
            if not code and not str(reason).startswith("同优先级冲突"):
                continue
        else:
            reason = "编码表未配置命中词，未自动定码；请人工判断"
        if ev.get("origin") in MACHINE_ORIGINS:
            reason = f"{MACHINE_ORIGIN_LABEL[ev['origin']]}为机器识别结果，主体未知；需人工回看后附理由核定"

        actor = ev.get("actor") if ev.get("actor") in ("student", "ai") else "unknown"
        start_ms = 0
        end_ms = 0
        if ev_timed:
            span = dur if dur > 0 else 5000
            start_ms = max(clip_start_ms if timed else 0, t)
            end_ms = min(clip_end_ms if timed else t + span, t + span)
            if end_ms <= start_ms:
                end_ms = start_ms + 1000
        created.append(
            {
                "id": next_id(sess, "E"),
                "actor": actor,
                "start": start_ms,
                "end": end_ms,
                "codes": [code] if code else [],
                "refs": [ev.get("id")],
                "status": "pending",
                "final_codes": [],
                "note": "",
                "revision": 0,
                "final_actor": "",
                "auto": True,
                "reason": reason,
                "created": time.time(),
                "history": [],
            }
        )
    _scope_events(sess, kept + created)
    sess["model"] = "offline-rule"
    refresh_ready(sess)
    return created


# ---------------------------------------------------------------------------
# 人工补录与复核
# ---------------------------------------------------------------------------


def add_manual(sess: dict[str, Any], start: Any, end: Any, text: Any, actor: Any) -> dict[str, Any]:
    if actor not in ("student", "ai", "unknown"):
        raise ApiError(400, "行为主体必须是 student / ai / unknown")
    if not isinstance(text, str) or not text.strip():
        raise ApiError(400, "请填写补录的事件描述")
    if len(text) > 4000:
        raise ApiError(400, "补录描述过长（最多 4000 字）")
    start_sec = _num(start, "start")
    end_sec = _num(end, "end")
    duration = float(sess.get("duration") or 0)
    start_ms = int(round(start_sec * 1000))
    end_ms = int(round(end_sec * 1000))
    clip_start = float(sess.get("start") or 0)
    clip_end = float(sess.get("end") or 0)

    if duration > 0:
        if start_sec < 0 or end_sec > duration + 0.001:
            raise ApiError(400, f"补录时间需位于原片 00:00–{int(duration // 60):02d}:{int(duration % 60):02d} 内")
        if start_ms >= end_ms:
            raise ApiError(400, "开始时间必须早于结束时间")
        if end_ms - start_ms > 600000:
            raise ApiError(400, "单个事件时长不能超过 10 分钟")
        if clip_end > clip_start and (start_sec < clip_start - 0.001 or end_sec > clip_end + 0.001):
            raise ApiError(400, "补录事件需位于当前选段范围内")
    else:
        if start_sec != 0 or end_sec != 0:
            if start_ms >= end_ms:
                raise ApiError(400, "开始时间必须早于结束时间")
        else:
            start_ms = 0
            end_ms = 0

    ev = {
        "id": next_id(sess, "D"),
        "kind": "chat",
        "actor": actor,
        "t": start_ms if start_ms > 0 else 0,
        "text": text.strip(),
        "dur": (end_ms - start_ms) if end_ms > start_ms else 0,
        "source": "manual",
        "origin": "manual",
    }
    sess.setdefault("evidence", []).append(ev)
    event = {
        "id": next_id(sess, "E"),
        "actor": actor,
        "start": start_ms,
        "end": end_ms,
        "codes": [],
        "refs": [ev["id"]],
        "status": "pending",
        "final_codes": [],
        "note": "",
        "revision": 0,
        "final_actor": "",
        "auto": False,
        "reason": "手工补录",
        "created": time.time(),
        "history": [],
    }
    sess.setdefault("events", []).append(event)
    refresh_ready(sess)
    return event


def _event_untimed(ev: dict[str, Any]) -> bool:
    return int(ev.get("start") or 0) == 0 and int(ev.get("end") or 0) == 0


def validate_and_apply_review(
    sess: dict[str, Any],
    event_id: Any,
    actor: Any,
    status: Any,
    codes: Any,
    note: Any,
    revision: Any,
) -> dict[str, Any]:
    if not isinstance(event_id, str) or not event_id:
        raise ApiError(400, "缺少事件 id")
    event = next((e for e in (sess.get("events") or []) if e.get("id") == event_id), None)
    if not event:
        raise ApiError(404, f"事件 {event_id} 不存在")
    if status not in ("confirmed", "excluded", "deferred"):
        raise ApiError(400, "status 必须是 confirmed / excluded / deferred")
    if actor not in ("student", "ai", "unknown"):
        raise ApiError(400, "actor 必须是 student / ai / unknown")
    if isinstance(revision, bool) or not isinstance(revision, int):
        try:
            revision = int(revision)
        except Exception:
            raise ApiError(400, "revision 必须是整数")
    if revision != int(event.get("revision") or 0):
        raise ApiError(409, "该事件已被更新（修订冲突），请刷新最新状态后重试")
    if not isinstance(note, str):
        raise ApiError(400, "note 必须是字符串")
    note = note.strip()
    if len(note) > 2000:
        raise ApiError(400, "复核备注过长（最多 2000 字）")
    if codes is None:
        codes = []
    if not isinstance(codes, list) or any(not isinstance(c, str) for c in codes):
        raise ApiError(400, "codes 必须是字符串数组")
    # 去重并保持顺序
    seen: set[str] = set()
    codes = [c for c in codes if not (c in seen or seen.add(c))]
    book_ids = {str(b.get("id")) for b in (sess.get("book") or [])}
    bad = [c for c in codes if c not in book_ids]
    if bad:
        raise ApiError(400, f"编码 {bad[0]} 不在当前编码表中")

    base_actor = event.get("actor") if event.get("status") == "pending" else (event.get("final_actor") or event.get("actor"))
    base_codes = list(event.get("codes") or []) if event.get("status") == "pending" else list(event.get("final_codes") or [])
    changed_actor = actor != base_actor
    changed_codes = sorted(codes) != sorted(base_codes)

    evidence_map = {e.get("id"): e for e in (sess.get("evidence") or [])}

    if status == "confirmed":
        if actor != "student":
            raise ApiError(400, "确认入表要求学生主体；AI 或未知主体的事件请排除或暂缓")
        if not codes:
            raise ApiError(400, "确认编码至少需要一个人工定码")
        refs = list(event.get("refs") or [])
        if not refs:
            raise ApiError(400, "该事件没有关联证据，不能确认")
        missing = [r for r in refs if r not in evidence_map]
        if missing:
            raise ApiError(400, f"关联证据 {missing[0]} 不存在，不能确认")
        if all(evidence_map[r].get("actor") == "ai" for r in refs):
            raise ApiError(400, "关联证据均为 AI 发言，不能确认为学生行为")
        if not _event_untimed(event):
            start, end = int(event.get("start") or 0), int(event.get("end") or 0)
            if not (0 <= start < end):
                raise ApiError(400, "事件时间边界无效")
            for r in refs:
                item = evidence_map[r]
                t = int(item.get("t") or 0)
                dur = int(item.get("dur") or 0)
                # 证据起点在边界内，或（跨选段边界的字幕）证据时间范围与事件有重叠
                inside = start <= t < end or (dur > 0 and t < end and t + dur > start)
                if not inside:
                    raise ApiError(400, f"证据 {r} 的时间不在事件边界内，请核对边界")
        final_codes = codes
    elif status == "excluded":
        if not note:
            raise ApiError(400, "排除事件需要填写原因")
        final_codes = []
    else:
        final_codes = codes

    # 仅「确认」时把定码差异视为改码；暂缓/排除允许清空最终码而不强制理由
    if changed_actor and not note:
        if actor == "student" and base_actor in ("ai", "unknown"):
            raise ApiError(400, "将 AI 或未知主体核定为学生，必须填写人工回看后的理由")
        raise ApiError(400, "修改行为主体需填写理由")
    if changed_codes and status == "confirmed" and not note:
        raise ApiError(400, "人工改码需填写理由")

    event["status"] = status
    event["final_actor"] = actor
    event["final_codes"] = final_codes
    event["note"] = note
    event["revision"] = int(event.get("revision") or 0) + 1
    history = event.get("history")
    if not isinstance(history, list):
        history = []
        event["history"] = history
    history.append(
        {
            "revision": event["revision"],
            "status": status,
            "actor": actor,
            "codes": list(final_codes),
            "note": note,
            "at": time.time(),
        }
    )
    refresh_ready(sess)
    return event


# ---------------------------------------------------------------------------
# 导出
# ---------------------------------------------------------------------------


def _event_num(event_id: str) -> int:
    m = re.search(r"(\d+)$", event_id)
    return int(m.group(1)) if m else 0


def export_rows(sess: dict[str, Any]) -> dict[str, list[list[Any]]]:
    """只收集「当前已确认且主体为学生」的事件，按原片开始时刻和事件 ID 排序。"""
    evidence_map = {e.get("id"): e for e in (sess.get("evidence") or [])}
    book_map = {str(b.get("id")): str(b.get("label") or "") for b in (sess.get("book") or [])}
    events = [
        e
        for e in (sess.get("events") or [])
        if e.get("status") == "confirmed" and (e.get("final_actor") or e.get("actor")) == "student"
    ]
    events.sort(key=lambda e: (1 if _event_untimed(e) else 0, int(e.get("start") or 0), _event_num(str(e.get("id")))))

    main_head = [
        "event_id",
        "student_alias",
        "start_ms",
        "end_ms",
        "actor",
        "final_codes",
        "evidence_count",
        "session_id",
        "book_version",
        "source",
        "revision",
        "message_id",
        "initial_codes",
        "reviewer_alias",
    ]
    detail_head = ["event_id", "code_id", "label"]
    ref_head = ["event_id", "evidence_id", "channel", "time_ms", "message_id"]
    main: list[list[Any]] = [main_head]
    details: list[list[Any]] = [detail_head]
    refs: list[list[Any]] = [ref_head]

    for e in events:
        untimed = _event_untimed(e)
        ref_ids = [r for r in (e.get("refs") or []) if r in evidence_map]
        main.append(
            [
                e.get("id", ""),
                sess.get("student", ""),
                None if untimed else int(e.get("start") or 0),
                None if untimed else int(e.get("end") or 0),
                "student",
                "|".join(e.get("final_codes") or []),
                len(ref_ids),
                sess.get("id", ""),
                sess.get("book_version", "") or ("demo-v0.1" if sess.get("demo") else ""),
                sess.get("model", "offline-rule"),
                int(e.get("revision") or 0),
                "",
                "|".join(e.get("codes") or []),
                "A",
            ]
        )
        for code in e.get("final_codes") or []:
            details.append([e.get("id", ""), code, book_map.get(code, "")])
        for r in ref_ids:
            ev = evidence_map[r]
            refs.append(
                [
                    e.get("id", ""),
                    r,
                    ev.get("kind", ""),
                    None if untimed else int(ev.get("t") or 0),
                    "",
                ]
            )
    return {"main": main, "details": details, "refs": refs}
