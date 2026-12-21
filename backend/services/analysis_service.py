"""Chunked offline evidence extraction and rule prescreening."""
from __future__ import annotations

import json
import math
import threading
import uuid
from pathlib import Path
from typing import Any

from backend.integrations import local_media, recognize
from backend.storage.db import (DATA_DIR, audit, canonical, digest, new_id, now, one, remember_request,
                 replay_request, require_one, rows, transaction)
from backend.errors import ApiError
from backend.storage.repository import book_items, phase_for, public_book, session_context, workspace

BRANCHES = {"asr", "ocr", "text", "rules"}
CHUNK_MS = 300000
_WORKERS: set[str] = set()
_WORKER_LOCK = threading.Lock()


def prioritise(evidence):
    # Imported messages take precedence over an overlapping reading of the same screen.
    messages = {(ev["raw_text"].strip(), ev["start_ms"]) for ev in evidence if ev["source_type"] == "txt"
                and not json.loads(ev["anchor_json"] or "{}").get("operation")}
    for ev in evidence:
        if ev["source_type"] == "ocr" and any(text == ev["raw_text"].strip() and t is not None and
                ev["start_ms"] is not None and abs(t - ev["start_ms"]) <= 1000 for text, t in messages):
            continue
        yield ev


def replaceable(conn, sid, evidence_id, run_id, start, end, *, append_only=False, check_only=False):
    linked = rows(conn, """SELECT e.*, EXISTS(SELECT 1 FROM reviews r WHERE r.session_id=e.session_id
        AND r.event_id=e.event_id) reviewed, EXISTS(SELECT 1 FROM drafts d WHERE d.session_id=e.session_id
        AND d.event_id=e.event_id) drafted FROM event_evidence j JOIN events e USING(session_id,event_id)
        WHERE j.session_id=? AND j.evidence_id=? AND e.lifecycle='active'""", (sid, evidence_id))
    for event in linked:
        if (append_only or event["origin"] != "auto" or event["run_id"] == run_id or event["reviewed"]
                or event["drafted"] or (start is not None and (event["start_ms"] is None
                or event["end_ms"] is None or not start <= event["start_ms"] < event["end_ms"] <= end))):
            return False
    if check_only:
        return True
    for event in linked:
        conn.execute("UPDATE events SET lifecycle='retired' WHERE session_id=? AND event_id=?", (sid, event["event_id"]))
    return True


def _empty_book(conn, project_id: str) -> str:
    row = one(conn, "SELECT * FROM book_versions WHERE project_id=? AND mapping_json LIKE '%evidence_only%'", (project_id,))
    if row:
        return row["book_version"]
    version = new_id("B")
    number = int(conn.execute("SELECT COALESCE(MAX(version_no),0)+1 FROM book_versions WHERE project_id=?", (project_id,)).fetchone()[0])
    conn.execute("INSERT INTO book_versions(book_version,project_id,version_no,checksum,mapping_json,created_at) VALUES(?,?,?,?,?,?)",
                 (version, project_id, number, digest(["evidence_only", project_id, number]), canonical({"mode": "evidence_only"}), now()))
    return version


def create_run(session_id: str, reviewer_id: str, body: dict[str, Any], request_id: str = "") -> dict[str, Any]:
    raw_branches = body.get("branches", ["text", "rules"])
    if not isinstance(raw_branches, list):
        raw_branches = [raw_branches]
    branches = []
    for branch in raw_branches:
        normalized = {"transcribe": "asr", "whisper": "asr"}.get(branch, branch)
        if normalized in BRANCHES and normalized not in branches:
            branches.append(normalized)
    if not branches:
        raise ApiError(422, "请至少选择一个分析分支", "BRANCH_REQUIRED")
    with transaction() as conn:
        ctx = session_context(conn, session_id, reviewer_id)
        book = body.get("book_version") or ctx["active_book"] or _empty_book(conn, ctx["project_id"])
        require_one(conn, "SELECT * FROM book_versions WHERE project_id=? AND book_version=?",
                    (ctx["project_id"], book), "编码版本不属于当前项目")
        media = rows(conn, "SELECT * FROM media WHERE session_id=? AND state!='archived'", (session_id,))
        if not media:
            raise ApiError(422, "当前会话没有材料，请先导入", "MEDIA_REQUIRED")
        duration = next((m["duration_ms"] for m in media if m["kind"]=="video" and m["state"]=="ready"), None) or max([m["duration_ms"] or 0 for m in media] or [0])
        if duration:
            start = body.get("start_ms", 0)
            end = body.get("end_ms", duration)
            if any(isinstance(v, bool) or not isinstance(v, int) for v in (start, end)) or start < 0 or end <= start or end > duration:
                raise ApiError(422, "分析范围超出原片或区间无效", "INVALID_RANGE")
        else:
            start = end = None
        if body.get("audio_id") and not any(m["media_id"] == body["audio_id"] and m["kind"] == "audio"
                and m["state"] == "ready" for m in media):
            raise ApiError(422, "独立录音不存在或未对齐", "AUDIO_UNAVAILABLE")
        from backend.services import model_service
        filters = workspace(conn, session_id, reviewer_id)["filters"]
        phase = phase_for(filters, start, end)
        model_info = {"model": "offline", "prompt_version": model_service.current_model().get("prompt_version")}
        config = {"scope": body.get("scope", "selection"), "start_ms": start, "end_ms": end,
                  "branches": branches, "book_version": book, "chunk_ms": CHUNK_MS,
                  "recognition": "local-only", "model": model_info, "phase": phase, "audio_id": body.get("audio_id")}
        input_hash = digest({"config": config, "media": [[m["media_id"], m["sha256"], m["offset_ms"]] for m in media]})
        scope = f"reviewer:{reviewer_id}:POST:/api/v1/sessions/{session_id}/runs"
        if request_id:
            old = replay_request(conn, request_id, scope, body)
            if old is not None:
                return old
        existing = one(conn, """SELECT run_id FROM runs WHERE session_id=? AND input_hash=?
                                ORDER BY created_at DESC LIMIT 1""", (session_id, input_hash))
        if existing and not body.get("refresh") and "rules" not in branches:
            return run_status(session_id, existing["run_id"], reviewer_id) | {"deduplicated": True}
        busy = one(conn, "SELECT run_id,state FROM runs WHERE session_id=? AND state IN ('queued','running','paused')", (session_id,))
        if busy:
            raise ApiError(409, "请先完成、恢复或取消当前批次", "RUN_BUSY")
        run_id = new_id("J")
        ts = now()
        conn.execute("INSERT INTO runs(session_id,run_id,project_id,book_version,input_hash,config_json,state,created_at) VALUES(?,?,?,?,?,?,?,?)",
                     (session_id, run_id, ctx["project_id"], book, input_hash, canonical(config), "queued", ts))
        count = max(1, math.ceil((end - start) / CHUNK_MS)) if start is not None else 1
        for number in range(count):
            chunk_start = start + number * CHUNK_MS if start is not None else None
            chunk_end = min(end, chunk_start + CHUNK_MS) if start is not None else None
            for branch in branches:
                conn.execute("""INSERT INTO chunks(session_id,run_id,chunk_no,start_ms,end_ms,branch,state,attempts)
                                VALUES(?,?,?,?,?,?, 'queued',0)""",
                             (session_id, run_id, number, chunk_start, chunk_end, branch))
        if request_id:
            result = {"run_id": run_id, "state": "queued", "chunks": count, "branches": branches}
            remember_request(conn, request_id, scope, body, result)
    # Text and rules are deterministic local SQLite work; finish them before returning.
    if "text" in branches:
        for number in range(count):
            _finish_text(session_id, run_id, number)
    if "rules" in branches and not {"asr","ocr"}.intersection(branches):
        for number in range(count):
            _apply_rules(session_id, run_id, number)
    if any(b in branches for b in ("asr", "ocr")):
        _start_worker(session_id, run_id)
    else:
        _summarize(session_id, run_id)
    return run_status(session_id, run_id, reviewer_id)


def run_status(session_id: str, run_id: str, reviewer_id: str | None = None) -> dict[str, Any]:
    with transaction(immediate=False) as conn:
        if reviewer_id:
            session_context(conn, session_id, reviewer_id)
        run = require_one(conn, "SELECT * FROM runs WHERE session_id=? AND run_id=?", (session_id, run_id), "分析批次不存在")
        chunks = rows(conn, "SELECT * FROM chunks WHERE session_id=? AND run_id=? ORDER BY chunk_no,branch", (session_id, run_id))
        done = sum(1 for c in chunks if c["state"] in ("done", "skipped"))
        failed = [c for c in chunks if c["state"] == "failed"]
        config = json.loads(run["config_json"])
        results = {}
        for branch in ("asr", "ocr"):
            selected = [c for c in chunks if c["branch"] == branch]
            if selected:
                results[{"asr": "transcribe", "ocr": "ocr"}[branch]] = {
                    "ok": all(c["state"] != "failed" for c in selected),
                    "added": int(conn.execute("SELECT count(*) FROM evidence WHERE session_id=? AND run_id=? AND source_type=?",
                                              (session_id, run_id, "whisper" if branch == "asr" else "ocr")).fetchone()[0]),
                    "reason": next((c["error_code"] for c in selected if c["state"] == "failed"), "")}
        return {**run, "config": config, "chunks": chunks, "chunk_count": len({c["chunk_no"] for c in chunks}),
                "completed_chunks": len({c["chunk_no"] for c in chunks if c["state"] in ("done", "skipped")}),
                "done_branches": done, "total_branches": len(chunks), "failed_branches": len(failed),
                "errors": [{"chunk_no": c["chunk_no"], "branch": c["branch"], "error": c["error_code"]} for c in failed],
                "results": results}


def _chunk(conn, session_id: str, run_id: str, number: int, branch: str) -> dict[str, Any]:
    return require_one(conn, """SELECT * FROM chunks WHERE session_id=? AND run_id=? AND chunk_no=? AND branch=?""",
                       (session_id, run_id, number, branch), "分段分支不存在")


def _finish_text(session_id: str, run_id: str, number: int) -> None:
    with transaction() as conn:
        chunk = _chunk(conn, session_id, run_id, number, "text")
        if chunk["state"] == "done":
            return
        conn.execute("UPDATE chunks SET state='done',attempts=attempts+1,output_hash=? WHERE session_id=? AND run_id=? AND chunk_no=? AND branch='text'",
                     (digest([session_id, run_id, number, "text"]), session_id, run_id, number))


def _apply_rules(session_id: str, run_id: str, number: int) -> None:
    with transaction() as conn:
        chunk = _chunk(conn, session_id, run_id, number, "rules")
        if chunk["state"] == "done":
            return
        run = require_one(conn, "SELECT * FROM runs WHERE session_id=? AND run_id=?", (session_id, run_id))
        conn.execute("UPDATE chunks SET state='running',attempts=attempts+1 WHERE session_id=? AND run_id=? AND chunk_no=? AND branch='rules'",
                     (session_id, run_id, number))
        rules = public_book(book_items(conn, run["book_version"]))
        candidates = []
        for item in rules:
            candidates.append({"code": item["id"], "priority": item["priority"], "keywords": item["keywords"],
                               "exclude": item["exclude"], "mode": "全部" if item["mode"] == "all" else "任一"})
        any_keywords = any(x["keywords"] for x in candidates)
        phase = json.loads(run["config_json"]).get("phase", "task")
        evidence = rows(conn, "SELECT * FROM active_evidence WHERE session_id=? ORDER BY ordinal,evidence_id", (session_id,))
        created = 0
        for ev in prioritise(evidence):
            start, end = ev["start_ms"], ev["end_ms"]
            if chunk["start_ms"] is not None:
                if start is None or not (start < chunk["end_ms"] and end > chunk["start_ms"]):
                    continue
            code, _quote, reason = local_media.match(ev["raw_text"], candidates) if any_keywords else ("", "", "未建议编码，请人工判断")
            if ev["source_type"] in ("whisper", "ocr"):
                reason = "机器识别结果，主体未知，需人工回看。" + reason
            if ev["actor"] in ("ai","researcher"):
                code, reason = "", "非学生原话，不能据此推断学生行为"
            event_id = new_id("E")
            if ev["source_type"] == "frame":
                continue
            if not replaceable(conn, session_id, ev["evidence_id"], run_id, chunk["start_ms"], chunk["end_ms"]):
                continue
            event_start, event_end = start, end
            ordinal = int(conn.execute("SELECT COALESCE(MAX(ordinal),-1)+1 FROM events WHERE session_id=?", (session_id,)).fetchone()[0])
            candidate_key = digest([session_id, [ev["evidence_id"]], ev["actor"], run["book_version"]])
            conn.execute("""INSERT INTO events(session_id,event_id,project_id,book_version,run_id,origin,actor,start_ms,end_ms,
                ordinal,lifecycle,generation,candidate_key,created_at) VALUES(?,?,?,?,?,'auto',?,?,?,?,'active',1,?,?)""",
                (session_id, event_id, run["project_id"], run["book_version"], run_id, ev["actor"], event_start,
                 event_end, ordinal, candidate_key, now()))
            conn.execute("UPDATE events SET phase=? WHERE session_id=? AND event_id=?", (phase, session_id, event_id))
            conn.execute("INSERT INTO event_evidence VALUES(?,?,?,'support')", (session_id, event_id, ev["evidence_id"]))
            conn.execute("INSERT INTO proposals(session_id,proposal_id,event_id,book_version,run_id,method,reason,payload_json,created_at) VALUES(?,?,?,?,?,'rule',?,?,?)",
                         (session_id, new_id("PR"), event_id, run["book_version"], run_id, reason,
                          canonical({"codes": [code] if code else [], "quote": ev["raw_text"], "phase": phase}), now()))
            created += 1
        conn.execute("UPDATE chunks SET state='done',output_hash=? WHERE session_id=? AND run_id=? AND chunk_no=? AND branch='rules'",
                     (digest([created, session_id, run_id, number]), session_id, run_id, number))


def _summarize(session_id: str, run_id: str) -> None:
    with transaction() as conn:
        run = one(conn, "SELECT state FROM runs WHERE session_id=? AND run_id=?", (session_id, run_id))
        if not run or run["state"] in ("paused", "cancelled"):
            return
        chunks = rows(conn, "SELECT * FROM chunks WHERE session_id=? AND run_id=?", (session_id, run_id))
        if any(c["state"] in ("queued", "running") for c in chunks):
            state = "running"
        elif all(c["state"] == "failed" for c in chunks):
            state = "failed"
        elif any(c["state"] == "failed" for c in chunks):
            state = "partial"
        else:
            state = "done"
        conn.execute("UPDATE runs SET state=?,finished_at=? WHERE session_id=? AND run_id=?",
                     (state, now() if state in ("done", "partial", "failed") else None, session_id, run_id))


def _start_worker(session_id: str, run_id: str) -> None:
    key = f"{session_id}:{run_id}"
    with _WORKER_LOCK:
        if key in _WORKERS:
            return
        _WORKERS.add(key)
    threading.Thread(target=_worker, args=(session_id, run_id), daemon=True, name="xingji-v12-analysis").start()


def _worker(session_id: str, run_id: str) -> None:
    try:
        while True:
            with transaction() as conn:
                run = require_one(conn, "SELECT * FROM runs WHERE session_id=? AND run_id=?", (session_id, run_id))
                if run["state"] in ("paused", "cancelled"):
                    return
                chunk = one(conn, """SELECT * FROM chunks WHERE session_id=? AND run_id=? AND branch IN ('asr','ocr','rules')
                    AND state='queued' ORDER BY chunk_no,branch LIMIT 1""", (session_id, run_id))
                if not chunk:
                    conn.execute("UPDATE runs SET state='running' WHERE session_id=? AND run_id=? AND state='queued'",
                                 (session_id, run_id))
                    break
                if chunk["branch"]=="rules":
                    conn.execute("UPDATE chunks SET state='running' WHERE session_id=? AND run_id=? AND chunk_no=? AND branch='rules'",
                                 (session_id, run_id, chunk["chunk_no"]))
                else:
                    conn.execute("UPDATE chunks SET state='running',attempts=attempts+1,error_code=NULL WHERE session_id=? AND run_id=? AND chunk_no=? AND branch=?",
                             (session_id, run_id, chunk["chunk_no"], chunk["branch"]))
            try:
                if chunk["branch"] == "rules":
                    _apply_rules(session_id,run_id,chunk["chunk_no"])
                    _summarize(session_id,run_id)
                    continue
                added = _recognize_chunk(session_id, run_id, chunk)
                with transaction() as conn:
                    conn.execute("UPDATE chunks SET state='done',output_hash=? WHERE session_id=? AND run_id=? AND chunk_no=? AND branch=?",
                                 (digest(added), session_id, run_id, chunk["chunk_no"], chunk["branch"]))
            except Exception as exc:
                with transaction() as conn:
                    conn.execute("UPDATE chunks SET state='failed',error_code=? WHERE session_id=? AND run_id=? AND chunk_no=? AND branch=?",
                                 ((str(exc) or type(exc).__name__)[:500], session_id, run_id, chunk["chunk_no"], chunk["branch"]))
            _summarize(session_id, run_id)
    finally:
        _summarize(session_id, run_id)
        with _WORKER_LOCK:
            _WORKERS.discard(f"{session_id}:{run_id}")
        # A resume received just before worker exit must not strand queued chunks.
        with transaction(immediate=False) as conn:
            restart = one(conn, """SELECT 1 FROM chunks c JOIN runs r USING(session_id,run_id)
                WHERE c.session_id=? AND c.run_id=? AND r.state='running' AND c.state='queued'
                AND c.branch IN ('asr','ocr','rules')""", (session_id,run_id))
        if restart:
            _start_worker(session_id,run_id)


def _recognize_chunk(session_id: str, run_id: str, chunk: dict[str, Any]) -> list[dict[str, Any]]:
    with transaction(immediate=False) as conn:
        media = rows(conn, "SELECT * FROM media WHERE session_id=? AND kind IN ('video','audio') AND state<>'archived'", (session_id,))
        config = json.loads(require_one(conn,"SELECT config_json FROM runs WHERE session_id=? AND run_id=?", (session_id,run_id),"找不到批次")["config_json"])
    audio_id = config.get("audio_id") if chunk["branch"]=="asr" else None
    if audio_id:
        source = next((m for m in media if m["media_id"]==audio_id and m["state"]=="ready"),None)
    else:
        source = next((m for m in media if m["kind"]=="video"), None) or next((m for m in media if m["kind"]=="audio" and m["state"]=="ready"),None)
    if not source or (not source.get("rel_path") and not source.get("external_path")):
        raise RuntimeError("没有可用于本机识别的音视频")
    if chunk["branch"] == "ocr" and source["kind"] != "video":
        raise RuntimeError("当前只有录音，没有画面，无法 OCR")
    if source.get("storage_mode") == "external" and source.get("external_path"):
        # A03 引用模式：从原位置读取，不复制进数据目录。
        src = Path(source["external_path"]).expanduser().resolve()
        if not src.is_file():
            raise RuntimeError("引用的原文件不在记录的位置，请先在研究材料页重新关联")
    else:
        src = (DATA_DIR / source["rel_path"]).resolve()
        src.relative_to(DATA_DIR)
    clip = DATA_DIR / "clips" / session_id / f"{run_id}-{chunk['chunk_no']}.{src.suffix.lstrip('.')}"
    clip.parent.mkdir(parents=True, exist_ok=True)
    start = chunk["start_ms"] or 0
    end = chunk["end_ms"] or (start + CHUNK_MS)
    offset = source["offset_ms"] if source["kind"]=="audio" else 0
    start = max(start, offset)
    end = min(end, source["duration_ms"]+offset)
    if end <= start:
        raise RuntimeError("音源与选段没有重叠")
    if not clip.is_file():
        tmp = clip.with_name(f".{uuid.uuid4().hex}{clip.suffix}")
        cmd = [local_media.FFMPEG, "-nostdin", "-v", "error", "-y", "-ss", f"{(start-offset)/1000:.3f}",
               "-to", f"{(end-offset)/1000:.3f}", "-i", str(src)]
        if source["kind"] == "video":
            cmd += ["-c:v", "libx264", "-preset", "ultrafast", "-crf", "28", "-c:a", "aac", "-b:a", "96k"]
        else:
            cmd += ["-vn", "-c:a", "pcm_s16le"] if src.suffix.lower() == ".wav" else ["-vn", "-c:a", "aac"]
        cmd.append(str(tmp))
        result = local_media._run(cmd, timeout=300)
        if result.returncode != 0:
            tmp.unlink(missing_ok=True)
            raise RuntimeError("裁片失败，请检查文件与音轨")
        tmp.replace(clip)
    try:
        if chunk["branch"] == "asr":
            items = recognize.transcribe(clip, start, lambda _msg: None)
        else:
            items = recognize.ocr_frames(clip, (end - start) / 1000, start, lambda _msg: None)
    finally:
        clip.unlink(missing_ok=True)
    added = []
    with transaction() as conn:
        for index, item in enumerate(items):
            evidence_id = new_id("E")
            t = int(item.get("t") or 0)
            dur = max(1, int(item.get("dur") or 0))
            source_type = "whisper" if chunk["branch"] == "asr" else "ocr"
            if t < start or t >= end:
                continue
            dur = min(dur, end-t)
            source_key = digest([source["media_id"], source_type, t, item.get("text")])
            if one(conn,"SELECT 1 FROM evidence WHERE session_id=? AND source_key=?", (session_id,source_key)):
                continue
            conn.execute("""INSERT INTO evidence(session_id,evidence_id,media_id,run_id,source_type,source_ref,source_key,actor,
                start_ms,end_ms,ordinal,raw_text,anchor_json,created_at) VALUES(?,?,?,?,?,?,?,'unknown',?,?,?,?,?,?)""",
                (session_id, evidence_id, source["media_id"], run_id, source_type,
                 "本机 Whisper 转写" if source_type == "whisper" else "屏幕 OCR（本机 Vision）",
                 source_key, t, t + dur,
                 int(conn.execute("SELECT COALESCE(MAX(ordinal),-1)+1 FROM evidence WHERE session_id=?", (session_id,)).fetchone()[0]),
                 str(item.get("text") or ""), "{}", now()))
            added.append(evidence_id)
    return added


def missed_check(session_id: str, reviewer_id: str, body: dict[str, Any], request_id: str = "") -> dict[str, Any]:
    """A13 手动检查遗漏：默认关闭；仅处理研究者主动选定的时段。

    与常规规则初筛不同：只给「没有任何关联事件的证据」补建待审候选，
    绝不退休、覆盖或改动任何既有事件、人工复核与手工新增（原结果不变）。
    """
    from backend.services.settings_service import get_settings
    if not get_settings().get("missed_check_enabled"):
        raise ApiError(422, "「检查遗漏」默认关闭。请在系统设置中开启后，再手动选择时段触发。", "MISSED_CHECK_DISABLED")
    with transaction() as conn:
        ctx = session_context(conn, session_id, reviewer_id)
        scope = f"reviewer:{reviewer_id}:POST:/api/v1/sessions/{session_id}/missed-check"
        if request_id:
            replay = replay_request(conn, request_id, scope, body)
            if replay is not None:
                return replay
        media = rows(conn, "SELECT * FROM media WHERE session_id=? AND state!='archived'", (session_id,))
        duration = next((m["duration_ms"] for m in media if m["kind"]=="video" and m["state"]=="ready"), None) or max([m["duration_ms"] or 0 for m in media] or [0])
        start = body.get("start_ms", 0)
        end = body.get("end_ms", duration)
        if isinstance(start, bool) or isinstance(end, bool) or not isinstance(start, int) or not isinstance(end, int) or end <= start:
            raise ApiError(422, "查漏时段无效，请先确认选段范围", "INVALID_RANGE")
        if start < 0 or (duration and end > duration):
            raise ApiError(422, "查漏范围超出原片", "INVALID_RANGE")
        phase = phase_for(workspace(conn, session_id, reviewer_id)["filters"], start, end)
        book = ctx["active_book"] or _empty_book(conn, ctx["project_id"])
        rules = public_book(book_items(conn, book))
        candidates = [{"code": item["id"], "priority": item["priority"], "keywords": item["keywords"],
                       "exclude": item["exclude"], "mode": "全部" if item["mode"] == "all" else "任一"} for item in rules]
        any_keywords = any(x["keywords"] for x in candidates)
        # 查漏操作本身记录为一个已完成的独立批次（runs 表 run_id 非空约束 + 可追溯）。
        run_id = new_id("J")
        ts = now()
        conn.execute("""INSERT INTO runs(session_id,run_id,project_id,book_version,input_hash,config_json,state,created_at,finished_at)
                        VALUES(?,?,?,?,?,?,'done',?,?)""",
                     (session_id, run_id, ctx["project_id"], book,
                      digest([session_id, "missed-check", start, end, book]),
                      canonical({"scope": "missed-check", "start_ms": start, "end_ms": end, "branches": ["missed-check"],
                                 "book_version": book, "note": "手动检查遗漏：仅补建无事件证据的待审候选"}),
                      ts, ts))
        evidence = rows(conn, "SELECT * FROM active_evidence WHERE session_id=? ORDER BY ordinal,evidence_id", (session_id,))
        created = 0
        for ev in prioritise(evidence):
            start_ms, end_ms = ev["start_ms"], ev["end_ms"]
            if start_ms is None or not (start_ms < end and end_ms > start):
                continue
            # 只处理没有任何活跃事件关联的证据；已有候选（含人工成果）的证据一律跳过。
            linked = one(conn, """SELECT event_id FROM event_evidence j JOIN events e USING(session_id,event_id)
                                  WHERE j.session_id=? AND j.evidence_id=? AND e.lifecycle='active'""",
                         (session_id, ev["evidence_id"]))
            if linked:
                continue
            code, _quote, reason = local_media.match(ev["raw_text"], candidates) if any_keywords else ("", "", "未建议编码，请人工判断")
            if ev["source_type"] in ("whisper", "ocr"):
                reason = "机器识别结果，主体未知，需人工回看。" + reason
            if ev["actor"] in ("ai","researcher"):
                code, reason = "", "非学生原话，不能据此推断学生行为"
            event_id = new_id("E")
            event_start, event_end = start_ms, end_ms
            ordinal = int(conn.execute("SELECT COALESCE(MAX(ordinal),-1)+1 FROM events WHERE session_id=?", (session_id,)).fetchone()[0])
            candidate_key = digest([session_id, [ev["evidence_id"]], ev["actor"], book, "missed-check"])
            conn.execute("""INSERT INTO events(session_id,event_id,project_id,book_version,run_id,origin,actor,start_ms,end_ms,
                ordinal,lifecycle,generation,candidate_key,created_at) VALUES(?,?,?,?,?,'auto',?,?,?,?,'active',1,?,?)""",
                (session_id, event_id, ctx["project_id"], book, run_id, ev["actor"], event_start, event_end, ordinal, candidate_key, now()))
            conn.execute("UPDATE events SET phase=? WHERE session_id=? AND event_id=?", (phase, session_id, event_id))
            conn.execute("INSERT INTO event_evidence VALUES(?,?,?,'support')", (session_id, event_id, ev["evidence_id"]))
            conn.execute("""INSERT INTO proposals(session_id,proposal_id,event_id,book_version,run_id,method,reason,payload_json,created_at)
                VALUES(?,?,?,?,?,'rule',?,?,?)""",
                (session_id, new_id("PR"), event_id, book, run_id,
                 f"检查遗漏补建：{reason}",
                 canonical({"codes": [code] if code else [], "quote": ev["raw_text"], "phase": phase}), now()))
            created += 1
        result = {"added": created, "start_ms": start, "end_ms": end, "run_id": run_id,
                  "original_results_unchanged": True,
                  "note": "仅补入新的待审候选；原有候选、人工复核与手工新增均未改动。"}
        if request_id:
            remember_request(conn, request_id, scope, body, result)
        audit(conn, request_id, "missed.check", session_id, project_id=ctx["project_id"],
              session_id=session_id, reviewer_id=reviewer_id, delta={"added": created, "range": [start, end]})
        return result


def run_action(session_id: str, run_id: str, reviewer_id: str, body: dict[str, Any], request_id: str = "") -> dict[str, Any]:
    action = body.get("action")
    if action not in ("pause", "resume", "cancel", "retry"):
        raise ApiError(422, "不支持的分析操作", "INVALID_ACTION")
    with transaction() as conn:
        session_context(conn, session_id, reviewer_id)
        run = require_one(conn, "SELECT * FROM runs WHERE session_id=? AND run_id=?", (session_id, run_id))
        allowed = {"pause":("queued","running"),"cancel":("queued","running","paused"),
                   "resume":("paused",),"retry":("partial","failed")}
        if run["state"] not in allowed[action]:
            raise ApiError(409, "批次状态已变化，请刷新后操作", "INVALID_TRANSITION")
        if action == "pause":
            conn.execute("UPDATE runs SET state='paused' WHERE session_id=? AND run_id=?", (session_id, run_id))
        elif action == "cancel":
            conn.execute("UPDATE runs SET state='cancelled',finished_at=? WHERE session_id=? AND run_id=?", (now(), session_id, run_id))
            conn.execute("UPDATE chunks SET state='skipped' WHERE session_id=? AND run_id=? AND state='queued'", (session_id, run_id))
        else:
            if action == "retry":
                numbers = body.get("chunks") or [c["chunk_no"] for c in rows(conn,
                    "SELECT DISTINCT chunk_no FROM chunks WHERE session_id=? AND run_id=? AND state='failed'", (session_id,run_id))]
                branches = body.get("branches") or ["asr", "ocr", "text", "rules"]
                for number in numbers:
                    for branch in branches:
                        conn.execute("""UPDATE chunks SET state='queued',error_code=NULL WHERE session_id=? AND run_id=?
                                        AND chunk_no=? AND branch=? AND state='failed'""", (session_id, run_id, number, branch))
            conn.execute("UPDATE runs SET state='running',finished_at=NULL WHERE session_id=? AND run_id=?", (session_id, run_id))
    if action in ("resume", "retry"):
        _start_worker(session_id, run_id)
    return run_status(session_id, run_id, reviewer_id)
