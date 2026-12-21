"""V3-01--V3-12 isolated acceptance run.

Only synthetic media and temporary databases are used.  The script starts and
stops only its own child processes.  Recognition in this file is explicitly a
stub; no result here is presented as a real Whisper/Vision run.
"""
from __future__ import annotations

import hashlib
import io
import json
import os
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from openpyxl import load_workbook

ROOT = Path(__file__).resolve().parents[2]
ARTIFACTS = ROOT / "docs" / "reports" / "evidence"
ARTIFACTS.mkdir(parents=True, exist_ok=True)
sys.path.insert(0, str(ROOT / "tests" / "integration"))
from real_run_check import Chrome  # noqa: E402

CODES = [f"V3-{i:02d}" for i in range(1, 13)]
RESULTS: dict[str, dict[str, Any]] = {
    code: {"status": "NOT_RUN", "detail": "", "evidence": []} for code in CODES
}
WORK = Path(tempfile.mkdtemp(prefix="xingji-v3-acceptance-"))
SHARED: dict[str, Any] = {}


def require(condition: Any, message: str) -> None:
    if not condition:
        raise AssertionError(message)


def artifact_path(name: str) -> str:
    return str((ARTIFACTS / name).relative_to(ROOT))


def save_json(name: str, value: Any) -> str:
    path = ARTIFACTS / name
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding="utf-8")
    return artifact_path(name)


def record(code: str, ok: bool, detail: str, evidence: list[str] | None = None, *, append: bool = False) -> None:
    old = RESULTS[code]
    status = "PASS" if ok else "FAIL"
    if append and old["status"] == "FAIL":
        status = "FAIL"
    RESULTS[code] = {
        "status": status,
        "detail": (old["detail"] + "\n" + detail) if append and old["detail"] else detail,
        "evidence": sorted(set(old["evidence"] + (evidence or []))),
    }
    print(f"{status:4} {code}  {detail}", flush=True)


def stage(code: str, function) -> None:
    try:
        detail, evidence = function()
        record(code, True, detail, evidence)
    except Exception as exc:
        log = ARTIFACTS / f"{code}-error.log"
        log.write_text(traceback.format_exc(), encoding="utf-8")
        record(code, False, f"{type(exc).__name__}: {exc}", [artifact_path(log.name)])


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def health(base: str, timeout: float = 20) -> dict[str, Any]:
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(base + "/api/health", timeout=1) as response:
                return json.loads(response.read())
        except Exception as exc:
            last = exc
            time.sleep(0.12)
    raise RuntimeError(f"隔离服务未启动: {last}")


class Server:
    def __init__(self, data: Path, log: Path, stub: str = "ocr-fail-once"):
        self.data = data
        self.log = log
        self.stub = stub
        self.port = free_port()
        self.base = f"http://127.0.0.1:{self.port}"
        self.proc: subprocess.Popen | None = None
        self.log_handle = None

    def start(self) -> None:
        env = dict(os.environ)
        env.update(XINGJI_DATA=str(self.data), XINGJI_PORT=str(self.port), XINGJI_RECOGNIZE_STUB=self.stub)
        self.log.parent.mkdir(parents=True, exist_ok=True)
        self.log_handle = self.log.open("a", encoding="utf-8")
        self.proc = subprocess.Popen(
            [str(ROOT / ".venv" / "bin" / "python"), str(ROOT / "main.py"), "--no-browser", "--port", str(self.port)],
            cwd=ROOT, env=env, stdout=self.log_handle, stderr=subprocess.STDOUT,
        )
        health(self.base)

    def stop(self) -> None:
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(timeout=5)
        self.proc = None
        if self.log_handle:
            self.log_handle.close()
            self.log_handle = None

    def call(self, method: str, path: str, body: Any = None, raw: bytes | None = None,
             request_id: str | None = None) -> tuple[int, Any, dict[str, str]]:
        data = raw if raw is not None else (json.dumps(body, ensure_ascii=False).encode() if body is not None else None)
        headers = {"X-Xingji": "1", "Accept": "application/json"}
        if data is not None or method in ("POST", "PUT", "PATCH"):
            headers["X-Request-Id"] = request_id or str(uuid.uuid4())
        if raw is not None:
            headers["Content-Type"] = "application/octet-stream"
        elif data is not None:
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(self.base + path, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=180) as response:
                payload = response.read()
                hdrs = {k.lower(): v for k, v in response.headers.items()}
                if "json" in hdrs.get("content-type", ""):
                    return response.status, json.loads(payload), hdrs
                return response.status, payload, hdrs
        except urllib.error.HTTPError as exc:
            payload = exc.read()
            try:
                value = json.loads(payload)
            except Exception:
                value = payload
            return exc.code, value, {k.lower(): v for k, v in exc.headers.items()}

    def wait_run(self, sid: str, run_id: str, timeout: float = 180) -> dict[str, Any]:
        deadline = time.time() + timeout
        while time.time() < deadline:
            status, value, _ = self.call("GET", f"/api/v1/sessions/{sid}/runs/{run_id}")
            require(status == 200, value)
            if value["state"] in ("done", "partial", "failed", "cancelled"):
                return value
            time.sleep(0.2)
        raise TimeoutError("识别任务未按时结束")


def stop_process(proc: subprocess.Popen) -> None:
    if proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)


def v3_01() -> tuple[str, list[str]]:
    data = WORK / "entry-data"
    port = free_port()
    base = f"http://127.0.0.1:{port}"
    env = dict(os.environ, XINGJI_DATA=str(data), XINGJI_PORT=str(port))
    pycharm_log = ARTIFACTS / "V3-01-pycharm-entry.log"
    with pycharm_log.open("w", encoding="utf-8") as log:
        proc = subprocess.Popen([str(ROOT / ".venv" / "bin" / "python"), str(ROOT / "main.py"),
                                 "--no-browser", "--port", str(port)], cwd=ROOT, env=env,
                                stdout=log, stderr=subprocess.STDOUT)
        try:
            first = health(base)
            reuse = subprocess.run([str(ROOT / ".venv" / "bin" / "python"), str(ROOT / "main.py"),
                                    "--no-browser", "--port", str(port)], cwd=ROOT, env=env,
                                   capture_output=True, text=True, timeout=15)
            require(reuse.returncode == 0 and "已运行" in reuse.stdout, reuse.stdout + reuse.stderr)
            with urllib.request.urlopen(base + "/", timeout=3) as response:
                require(response.status == 200 and b"<div id=\"root\"></div>" in response.read(), "同源页面不可访问")
        finally:
            stop_process(proc)

    launcher = WORK / "double-click-entry"
    launcher.mkdir()
    for name in ("main.py", "启动行迹.command"):
        shutil.copy2(ROOT / name, launcher / name)
    for name in (".venv", "backend", "frontend", "scripts"):
        (launcher / name).symlink_to(ROOT / name, target_is_directory=True)
    bin_dir = WORK / "entry-bin"
    bin_dir.mkdir()
    open_stub = bin_dir / "open"
    open_stub.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    open_stub.chmod(0o755)
    double_log = ARTIFACTS / "V3-01-double-click-entry.log"
    double_env = dict(env, PATH=str(bin_dir) + os.pathsep + env.get("PATH", ""))
    with double_log.open("w", encoding="utf-8") as log:
        proc = subprocess.Popen(["/bin/bash", str(launcher / "启动行迹.command")], cwd=launcher,
                                env=double_env, stdout=log, stderr=subprocess.STDOUT)
        try:
            second = health(base, timeout=35)
            require(all(second.get(k) == first.get(k) for k in ("app_id", "build_id", "schema_version", "workspace_id")),
                    f"入口身份不同: {first} != {second}")
        finally:
            stop_process(proc)

    dummy_port = free_port()
    dummy = subprocess.Popen([sys.executable, "-m", "http.server", str(dummy_port), "--bind", "127.0.0.1"],
                             cwd=WORK, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        conflict = subprocess.run([str(ROOT / ".venv" / "bin" / "python"), str(ROOT / "main.py"),
                                   "--no-browser", "--port", str(dummy_port)], cwd=ROOT,
                                  env=dict(env, XINGJI_PORT=str(dummy_port)), capture_output=True, text=True, timeout=15)
    finally:
        stop_process(dummy)
    require(conflict.returncode == 1 and "未停止原进程" in conflict.stderr, conflict.stdout + conflict.stderr)
    conflict_log = ARTIFACTS / "V3-01-port-conflict.log"
    conflict_log.write_text(conflict.stdout + conflict.stderr, encoding="utf-8")
    return (f"PyCharm 等价解释器入口与 .command 均指向 {first['build_id']} / schema {first['schema_version']} / "
            f"workspace {first['workspace_id']}；同版复用返回 0；其他程序占端口返回 1 且未停止原进程。"
            "自动化执行了 .command，浏览器 open 为空操作；未点击 PyCharm 图形界面。",
            [artifact_path(pycharm_log.name), artifact_path(double_log.name), artifact_path(conflict_log.name)])


def v3_02() -> tuple[str, list[str]]:
    server = Server(WORK / "main-data", ARTIFACTS / "V3-server.log")
    server.start()
    SHARED["server"] = server
    empty_status, empty, _ = server.call("GET", "/api/state")
    require(empty_status == 200 and empty.get("empty") and not empty["sessions"], "空库自动创建了演示")
    video = WORK / "S01.mp4"
    ffmpeg = shutil.which("ffmpeg") or "/opt/homebrew/bin/ffmpeg"
    subprocess.run([ffmpeg, "-nostdin", "-v", "error", "-y", "-f", "lavfi", "-i",
                    "testsrc=size=160x90:rate=2:duration=620", "-f", "lavfi", "-i",
                    "sine=frequency=440:duration=620", "-c:v", "libx264", "-preset", "ultrafast",
                    "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(video)],
                   check=True, capture_output=True, timeout=180)
    status, state, _ = server.call("POST", "/api/new", {"project": "期末学习管家（合成验收）", "student": "S01", "reviewer_id": "R"})
    require(status == 200, state)
    sid = state["id"]
    SHARED.update(sid=sid, project_id=state["project_id"], reviewer_id=state["reviewer_id"])
    status, media, _ = server.call("POST", f"/api/v1/sessions/{sid}/media?name=S01.mp4", raw=video.read_bytes())
    require(status == 201 and media["duration_ms"] == 620000, media)
    srt = """1
00:00:00,000 --> 00:00:02,000
学生：零秒字幕可以定位

2
00:04:59,000 --> 00:05:02,000
学生：跨边界的字幕仍保留

3
00:06:08,000 --> 00:06:11,000
AI：可以用列表，也可以用日历。

4
00:06:12,000 --> 00:06:15,000
学生：我选日立，因为能看到冲突。

5
00:06:16,000 --> 00:06:19,000
日历视图已打开

6
00:10:01,000 --> 00:10:04,000
学生：后一个片段的口述
"""
    txt = "学生：这条补充没有时间戳\n"
    SHARED.update(srt=srt, txt=txt)
    for name, raw in (("S01.srt", srt.encode()), ("S01.txt", txt.encode())):
        status, value, _ = server.call("POST", f"/api/v1/sessions/{sid}/media?name={name}", raw=raw)
        require(status == 201, value)
    _, state, _ = server.call("GET", "/api/state")
    require(state["book"] == [] and state["events"] == [] and state["active_book"] is None, "导入了编码表或生成了事件")
    require(len(state["evidence"]) == 7, f"证据数不是 7: {len(state['evidence'])}")
    _, demo, _ = server.call("POST", "/api/demo", {})
    require(demo["demo"] and all(x["demo"] for x in demo["sessions"]), "演示列表混入正式会话")
    _, restored, _ = server.call("POST", "/api/switch", {"id": sid})
    require(not restored["demo"] and all(not x["demo"] for x in restored["sessions"]), "正式列表混入演示")
    return "S01 已导入 620 秒合成 MP4、6 条 SRT 和 1 条无时间 TXT；active_book=NULL、events=0；可读取证据并进入校对/导出接口；演示与正式会话列表分离。", []


def evidence(sid: str | None = None, query: str = "") -> dict[str, Any]:
    server: Server = SHARED["server"]
    sid = sid or SHARED["sid"]
    status, value, _ = server.call("GET", f"/api/v1/sessions/{sid}/evidence{query}")
    require(status == 200, value)
    return value


def save_workspace(sid: str, evidence_id: str, cursor: int, start: int, end: int,
                   actor: str = "", source: str = "", query: str = "") -> None:
    server: Server = SHARED["server"]
    status, value, _ = server.call("PUT", f"/api/v1/sessions/{sid}/workspace", {
        "route": "transcript", "evidence_id": evidence_id, "cursor_ms": cursor,
        "filters": {"start_ms": start, "end_ms": end, "actor": actor, "source": source, "query": query},
    })
    require(status == 200, value)


def row_at(ms: int) -> dict[str, Any]:
    data = evidence(query="?start_ms=0&end_ms=620000")
    return next(x for x in data["items"] if x["start_ms"] == ms and x["origin"] == "srt")


def v3_03() -> tuple[str, list[str]]:
    sid = SHARED["sid"]
    target = row_at(372000)
    SHARED["target_id"] = target["id"]
    save_workspace(sid, target["id"], 372000, 300000, 600000)
    selected = evidence(query="?start_ms=300000&end_ms=600000")
    previous = evidence(query="?start_ms=0&end_ms=300000")
    require(any(x["id"] == target["id"] for x in selected["items"]), "372 秒证据不在选段")
    cross = row_at(299000)
    require(any(x["id"] == cross["id"] for x in selected["items"]) and any(x["id"] == cross["id"] for x in previous["items"]),
            "跨边界字幕未同时出现在相邻选段")
    status, run, _ = SHARED["server"].call("POST", f"/api/v1/sessions/{sid}/runs", {
        "start_ms": 300000, "end_ms": 600000, "branches": ["text"],
    })
    require(status == 202 and run["config"]["start_ms"] == 300000 and run["config"]["end_ms"] == 600000, run)
    SHARED["text_run_id"] = run["run_id"]
    return "05:00–10:00 的任务配置严格为 300000–600000ms；06:12 证据为原片 372000ms，片内相对位置 72 秒；299–302 秒字幕在相邻两段均按重叠保留。", []


def v3_04() -> tuple[str, list[str]]:
    server: Server = SHARED["server"]
    sid, eid = SHARED["sid"], SHARED["target_id"]
    form = {"corrected_text": "我选日历，因为能看到冲突。", "actor": "student", "status": "corrected", "note": "已回听原片并核对画面"}
    draft_body = {"base_revision": 0, "expected_draft_version": 0, "form": form}
    status, draft, _ = server.call("PUT", f"/api/v1/sessions/{sid}/evidence/{eid}/draft", draft_body, request_id="v3-04-draft")
    require(status == 200 and draft["draft_version"] == 1, draft)
    _, replay, _ = server.call("PUT", f"/api/v1/sessions/{sid}/evidence/{eid}/draft", draft_body, request_id="v3-04-draft")
    require(replay == draft, "草稿请求重放改变了回执")
    current = next(x for x in evidence()["items"] if x["id"] == eid)
    require(current["draft"]["draft_version"] == 1, "草稿重放实际递增了版本")
    correction = {"expected_revision": 0, **form, "draft_version": 1}
    status, saved, _ = server.call("POST", f"/api/v1/sessions/{sid}/evidence/{eid}/corrections", correction, request_id="v3-04-correction")
    require(status == 200 and saved["revision"] == 1, saved)
    _, saved_replay, _ = server.call("POST", f"/api/v1/sessions/{sid}/evidence/{eid}/corrections", correction, request_id="v3-04-correction")
    require(saved_replay == saved, "校订请求重放不是同一回执")
    save_workspace(sid, eid, 372000, 300000, 600000)
    server.stop()
    server.start()
    current = next(x for x in evidence()["items"] if x["id"] == eid)
    require(current["text"] == "我选日立，因为能看到冲突。" and current["corrected_text"] == form["corrected_text"], "重启后原文或校订变化")
    require(current["note"] == form["note"] and current["revision"] == 1, "备注或修订号未恢复")
    _, state, _ = server.call("GET", "/api/state")
    require(state["workspace"]["evidence_id"] == eid and state["workspace"]["cursor_ms"] == 372000, "工作区位置未恢复")
    conn = sqlite3.connect(server.data / "xingji-v12.sqlite3")
    try:
        count = conn.execute("SELECT count(*) FROM evidence_corrections WHERE session_id=? AND evidence_id=?", (sid, eid)).fetchone()[0]
    finally:
        conn.close()
    require(count == 1, f"重放产生多条校订历史: {count}")
    return "原文、独立草稿和备注同时保存；相同草稿/校订请求重放只保存一次；重启隔离服务后校订 revision=1、备注、当前证据与 372000ms 位置均恢复。", [artifact_path("V3-server.log")]


def v3_05() -> tuple[str, list[str]]:
    server: Server = SHARED["server"]
    sid, eid = SHARED["sid"], SHARED["target_id"]
    before = evidence(query="?start_ms=0&end_ms=620000")
    before_ids = {x["id"] for x in before["items"] + before["untimed"]}
    save_workspace(sid, eid, 601000, 600000, 620000)
    require(any(x["start_ms"] == 601000 for x in evidence(query="?start_ms=600000&end_ms=620000")["items"]), "后一片段不可见")
    save_workspace(sid, eid, 372000, 300000, 600000)
    status, rerun, _ = server.call("POST", f"/api/v1/sessions/{sid}/runs", {"start_ms": 300000, "end_ms": 600000, "branches": ["text"]})
    require(status == 202 and rerun.get("deduplicated") and rerun["run_id"] == SHARED["text_run_id"], rerun)
    status, duplicate, _ = server.call("POST", f"/api/v1/sessions/{sid}/media?name=S01.srt", raw=SHARED["srt"].encode())
    require(status == 201 and duplicate["duplicate"] and duplicate["added_evidence"] == 0, duplicate)
    after = evidence(query="?start_ms=0&end_ms=620000")
    after_ids = {x["id"] for x in after["items"] + after["untimed"]}
    require(before_ids == after_ids and len(after_ids) == 7, "切片/重跑/重复导入改变了原文编号或数量")
    target = next(x for x in after["items"] if x["id"] == eid)
    require(target["revision"] == 1 and target["note"] == "已回听原片并核对画面", "重跑丢失校订或备注")
    return "切到 10:00–10:20 再返回后，原文证据 ID 集合不变；同配置重跑 deduplicated=true；同 SRT 再导入 added_evidence=0；校订和备注保持 revision=1。", []


def v3_06() -> tuple[str, list[str]]:
    server: Server = SHARED["server"]
    sid, eid = SHARED["sid"], SHARED["target_id"]
    body = {"expected_revision": 0, "corrected_text": "旧窗口不应覆盖", "actor": "student", "status": "corrected", "note": "旧窗口"}
    status, error, _ = server.call("POST", f"/api/v1/sessions/{sid}/evidence/{eid}/corrections", body)
    require(status == 409 and error["code"] == "REVISION_CONFLICT" and error["current_revision"] == 1, error)
    current = next(x for x in evidence()["items"] if x["id"] == eid)
    require(current["revision"] == 1 and current["corrected_text"] == "我选日历，因为能看到冲突。", "旧版本覆盖了先保存内容")
    evidence_file = save_json("V3-06-conflict.json", {"response": error, "preserved": current})
    return "第二窗口以 expected_revision=0 提交不同校订，收到 409 REVISION_CONFLICT；服务器仍为第 1 版「我选日历…」，旧窗口未覆盖。", [evidence_file]


def v3_07() -> tuple[str, list[str]]:
    server: Server = SHARED["server"]
    sid, eid = SHARED["sid"], SHARED["target_id"]
    draft = {"base_revision": 1, "expected_draft_version": 0,
             "form": {"corrected_text": "S01 的未提交草稿", "actor": "student", "status": "corrected", "note": "切人前草稿"}}
    status, saved, _ = server.call("PUT", f"/api/v1/sessions/{sid}/evidence/{eid}/draft", draft)
    require(status == 200 and saved["draft_version"] == 1, saved)
    save_workspace(sid, eid, 372000, 300000, 600000, source="srt", query="日立")
    status, s02, _ = server.call("POST", "/api/new", {"project": "期末学习管家（合成验收）", "student": "S02", "reviewer_id": "R"})
    require(status == 200, s02)
    s02id = s02["id"]
    SHARED["s02id"] = s02id
    status, _, _ = server.call("POST", f"/api/v1/sessions/{s02id}/media?name=S02.txt", raw="学生：S02 专属无时间消息\n".encode())
    require(status == 201, "S02 TXT 导入失败")
    s02data = evidence(s02id)
    require(not s02data["items"] and len(s02data["untimed"]) == 1 and "S02 专属" in s02data["untimed"][0]["text"], "S02 混入 S01")
    _, state, _ = server.call("POST", "/api/switch", {"id": sid})
    work = state["workspace"]
    require(work["evidence_id"] == eid and work["cursor_ms"] == 372000, "切回 S01 位置变化")
    require(work["filters"]["source"] == "srt" and work["filters"]["query"] == "日立", "切回 S01 筛选变化")
    target = next(x for x in evidence()["items"] if x["id"] == eid)
    require(target["draft"]["form"]["corrected_text"] == "S01 的未提交草稿", "切回 S01 草稿丢失")
    require(all("S02 专属" not in x["text"] for x in evidence()["untimed"]), "S01 混入 S02")
    return "S01→S02→S01 后，S02 仅有自己的 1 条消息；S01 恢复 372000ms、原证据、srt 来源筛选、「日立」查询和独立草稿；浏览器延迟响应实测另记于本项。", []


def v3_08() -> tuple[str, list[str]]:
    data = evidence(query="?start_ms=0&end_ms=620000")
    zero = next(x for x in data["items"] if x["origin"] == "srt" and x["start_ms"] == 0)
    require((zero["start_ms"], zero["end_ms"], zero["has_time"]) == (0, 2000, True), zero)
    require(len(data["untimed"]) == 1, data["untimed"])
    untimed = data["untimed"][0]
    require(untimed["start_ms"] is None and untimed["end_ms"] is None and not untimed["has_time"], untimed)
    require(untimed["anchor"]["message_id"] == 1, "无时间消息原顺序丢失")
    return "00:00–00:02 字幕为 start_ms=0、end_ms=2000、has_time=true；无时间 TXT 起止均为 null，保留 message_id=1，未放到第 0 秒。", []


def v3_09() -> tuple[str, list[str]]:
    server: Server = SHARED["server"]
    sid, eid = SHARED["sid"], SHARED["target_id"]
    original_ids = {x["id"] for x in evidence(query="?start_ms=0&end_ms=620000")["items"]}
    status, run, _ = server.call("POST", f"/api/v1/sessions/{sid}/runs", {
        "start_ms": 300000, "end_ms": 600000, "branches": ["asr", "ocr"],
    })
    require(status == 202, run)
    run_id = run["run_id"]
    SHARED["recognize_run_id"] = run_id
    first = server.wait_run(sid, run_id)
    first_file = save_json("V3-09-first-partial.json", first)
    require(first["state"] == "partial" and first["results"]["transcribe"]["added"] == 2, first)
    require(not first["results"]["ocr"]["ok"] and "测试桩首次模拟" in first["results"]["ocr"]["reason"], first)
    asr_before = [x for x in evidence(query="?start_ms=300000&end_ms=600000")["items"] if x["origin"] == "whisper"]
    require(len(asr_before) == 2 and all(x["actor"] == "unknown" for x in asr_before), asr_before)
    target = next(x for x in evidence(query="?start_ms=300000&end_ms=600000")["items"] if x["id"] == eid)
    require(target["revision"] == 1 and target["corrected_text"] == "我选日历，因为能看到冲突。", "OCR 失败拖垮原校订")

    chrome = Chrome(WORK / "chrome-profile")
    SHARED["chrome"] = chrome
    chrome.send("Page.enable", session=True)
    chrome.goto(server.base + "/#/runs")
    failure_text = chrome.wait("document.querySelector('.recog-card .inline-error')?.textContent || ''", 20)
    require(failure_text and "屏幕文字识别未完成" in failure_text, f"界面未显示失败原因: {failure_text}")
    chrome.shot(ARTIFACTS / "V3-09-识别部分失败.png")
    clicked = chrome.eval("(() => { const b=[...document.querySelectorAll('.recog-retry')].find(x=>x.textContent.includes('画面')); if(!b)return false; b.click(); return true; })()")
    require(clicked, "没有仅重试画面识别按钮")
    done_text = chrome.wait("document.querySelector('.recog-card .recog-done')?.textContent.includes('屏幕文字识别新增 1 条')", 180)
    require(done_text, "界面仅重试 OCR 后未显示成功结果")
    second = server.wait_run(sid, run_id)
    second_file = save_json("V3-09-after-ocr-retry.json", second)
    require(second["state"] == "done" and second["results"]["ocr"]["added"] == 1, second)
    chunks_asr = [x for x in second["chunks"] if x["branch"] == "asr"]
    chunks_ocr = [x for x in second["chunks"] if x["branch"] == "ocr"]
    require(sum(x["attempts"] for x in chunks_asr) == 1 and sum(x["attempts"] for x in chunks_ocr) == 2, second["chunks"])
    after_items = evidence(query="?start_ms=300000&end_ms=600000")["items"]
    asr_after = [x for x in after_items if x["origin"] == "whisper"]
    require([x["id"] for x in asr_after] == [x["id"] for x in asr_before], "重试 OCR 重复或替换转写")
    require(original_ids.issubset({x["id"] for x in evidence(query="?start_ms=0&end_ms=620000")["items"]}), "原证据被覆盖")
    clips = list((server.data / "clips" / sid).glob("*.mp4"))
    require(len(clips) == 1 and clips[0].stat().st_size > 0, clips)
    SHARED["asr_ids"] = [x["id"] for x in asr_before]
    SHARED["ocr_ids"] = [x["id"] for x in after_items if x["origin"] == "ocr"]
    return ("模拟识别：首次 ASR 新增 2 条、OCR 失败，界面显示具体测试桩原因；点击「仅重试画面识别」后 OCR 新增 1 条。"
            "ASR attempts=1、OCR attempts=2，转写 ID 与原校订不变；仅生成一个 05:00–10:00 裁片。未调用真实 Whisper/Vision。",
            [first_file, second_file, artifact_path("V3-09-识别部分失败.png")])


def v3_10() -> tuple[str, list[str]]:
    items = evidence(query="?start_ms=300000&end_ms=600000")["items"]
    ai = next(x for x in items if x["origin"] == "srt" and x["start_ms"] == 368000)
    require(ai["original_actor"] == "ai" and ai["actor"] == "ai", ai)
    ocr = [x for x in items if x["origin"] == "ocr"]
    require(len(ocr) == 1 and ocr[0]["actor"] == "unknown" and ocr[0]["original_actor"] == "unknown", ocr)
    _, state, _ = SHARED["server"].call("GET", "/api/state")
    require(state["events"] == [], "仅凭文字/画面生成了正式行为事件")
    return "06:08 的 AI 建议仍为 AI；同时段 OCR 画面文字主体仍为未知；没有把屏幕内容推断为学生采纳，也未生成行为事件。", []


def exclude(eid: str, actor: str = "unknown") -> None:
    status, value, _ = SHARED["server"].call("POST", f"/api/v1/sessions/{SHARED['sid']}/evidence/{eid}/corrections", {
        "expected_revision": 0, "corrected_text": "", "actor": actor, "status": "excluded", "note": "识别/边界流程证据，不纳入第 4 页三行样例",
    })
    require(status == 200, value)


def v3_11() -> tuple[str, list[str]]:
    server: Server = SHARED["server"]
    sid = SHARED["sid"]
    exclude(row_at(299000)["id"], "student")
    for eid in SHARED["asr_ids"] + SHARED["ocr_ids"]:
        exclude(eid)
    body = {"scope": "selection", "start_ms": 300000, "end_ms": 600000, "status": "all", "include_untimed": True, "format": "xlsx"}
    status, snapshot, _ = server.call("POST", f"/api/v1/sessions/{sid}/transcript-exports", body)
    require(status == 201 and snapshot["rows"] == 3 and snapshot["untimed_rows"] == 1, snapshot)
    status, content, _ = server.call("GET", snapshot["download"])
    require(status == 200 and isinstance(content, bytes), status)
    export_path = ARTIFACTS / "合成数据-S01-会话记录.xlsx"
    export_path.write_bytes(content)
    wb = load_workbook(io.BytesIO(content))
    try:
        require(wb.sheetnames == ["会话记录", "未定位文字", "导出范围"], wb.sheetnames)
        main = list(wb["会话记录"].iter_rows(values_only=True))
        untimed = list(wb["未定位文字"].iter_rows(values_only=True))
        require(len(main) == 4 and len(main[0]) == 20 and len(untimed) == 2, (len(main), len(untimed)))
        require([row[9] for row in main[1:]] == [368000, 372000, 376000], main)
        require(main[2][13] == "我选日立，因为能看到冲突。" and main[2][14] == "我选日历，因为能看到冲突。", main[2])
        require([row[12] for row in main[1:]] == ["AI", "S01", "未知"], main)
        require(untimed[1][9] is None and untimed[1][10] is None, untimed[1])
        all_text = "\n".join(str(v or "") for sheet in wb for row in sheet.iter_rows(values_only=True) for v in row)
        require("S01 的未提交草稿" not in all_text and str(WORK) not in all_text, "草稿或本机绝对路径进入导出")
    finally:
        wb.close()
    for preview, row in zip(snapshot["preview"], main[1:]):
        require(preview["raw_text"] == row[13] and preview["corrected_text"] == row[14] and preview["actor"] == row[12], "预览与下载不同版")
    status, csv_snapshot, _ = server.call("POST", f"/api/v1/sessions/{sid}/transcript-exports", dict(body, format="csv"))
    require(status == 201, csv_snapshot)
    _, zipped, _ = server.call("GET", csv_snapshot["download"])
    with zipfile.ZipFile(io.BytesIO(zipped)) as zf:
        require(set(zf.namelist()) == {"会话记录.csv", "未定位文字.csv", "导出范围.csv"}, zf.namelist())
        require(len(zf.read("会话记录.csv").decode("utf-8-sig").splitlines()) == 4, "CSV 主表不是三行")
    snapshot_file = save_json("V3-11-export-preview.json", snapshot)
    return "无编码表、无事件完成独立导出；Excel 主表 3 行、未定位附表 1 行、20 列，主体依次 AI/S01/未知；原文、校订与预览一致，草稿和绝对路径未入表；CSV 分表也通过。", [artifact_path(export_path.name), snapshot_file]


def set_input(selector: str, value: str) -> str:
    return """(() => { const el=document.querySelector(%s); if(!el)return false;
      const proto=el.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:el.tagName==='SELECT'?HTMLSelectElement.prototype:HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto,'value').set.call(el,%s);
      el.dispatchEvent(new Event(el.tagName==='SELECT'?'change':'input',{bubbles:true})); return true; })()""" % (json.dumps(selector), json.dumps(value))


def browser_workflow() -> None:
    chrome: Chrome = SHARED["chrome"]
    server: Server = SHARED["server"]
    sid, s02id, eid = SHARED["sid"], SHARED["s02id"], SHARED["target_id"]
    chrome.send("Emulation.setDeviceMetricsOverride", {"width": 1440, "height": 1200, "deviceScaleFactor": 1, "mobile": False}, session=True)
    chrome.goto(server.base + "/#/sources")
    require(chrome.wait("document.querySelector('.sources-table') && document.querySelectorAll('.sources-table tbody tr').length >= 3"), "研究材料页未显示材料")
    chrome.shot(ARTIFACTS / "V3-页面1-研究材料-1440.png")

    for link, target, selector in (
        ("crumb-mono", "#/clips?analysis=1", ".page-title"),
        ("crumb-strong", "#/home?view=sessions", ".sessions-card:focus"),
        ("crumb-session", "#/sources", ".sources-table"),
        ("crumb-root", "#/home", ".home-page"),
    ):
        chrome.eval(f"document.querySelector('.crumbs .{link}').click()")
        require(chrome.wait(f"location.hash === '{target}' && !!document.querySelector('{selector}')"),
                f"顶部导航未到达 {target}")
    require(server.call("GET", "/api/state")[1]["id"] == sid, "导航改变了所选会话")

    chrome.goto(server.base + "/#/transcript")
    # 注意：wait 表达式必须返回布尔值。返回 DOM 节点会被 CDP returnByValue 序列化失败（Object reference chain is too long），
    # 导致 wait 静默重试直到超时。所有元素存在性判断一律用 !! 布尔化。
    require(chrome.wait("!!document.querySelector('.transcript-editor textarea') && !!document.querySelector('video')"), "会话校对页未加载")
    require(chrome.eval("document.querySelector('.transcript-editor textarea').value") == "S01 的未提交草稿", "界面未恢复 S01 草稿")
    require(chrome.eval("document.querySelector('.transcript-search input').value") == "日立", "界面未恢复筛选")
    require(chrome.eval("document.querySelector('.transcript-raw p').textContent") == "我选日立，因为能看到冲突。", "原文不是只读原值")
    require(chrome.eval(set_input(".transcript-editor textarea", "我选日历，因为能看到冲突。（界面草稿）")), "无法编辑校订")
    chrome.eval("[...document.querySelectorAll('button')].find(b=>b.textContent.includes('查看原始材料')).click()")
    require(chrome.wait("!!document.querySelector('.transcript-original-file')"), "原始材料未展开")
    chrome.eval("[...document.querySelectorAll('button')].find(b=>b.textContent.includes('收起原始材料')).click()")
    require(chrome.eval("document.querySelector('.transcript-editor textarea').value") == "我选日历，因为能看到冲突。（界面草稿）", "材料返回后草稿变化")
    require(chrome.wait("document.querySelector('.save-state')?.textContent.includes('已保存')", 15), "草稿未自动保存")
    record("V3-04", True, "浏览器实测：编辑草稿→展开原始材料→返回，仍是同一证据，原文和草稿同时可见，草稿自动保存。", append=True)

    chrome.eval(set_input(".transcript-search input", ""))
    for label, option in [("按来源筛选","全部来源"),("按发言者筛选","全部发言者")]:
        chrome.eval(f"""document.querySelector('[role=combobox][aria-label="{label}"]').click()""")
        chrome.wait("!!document.querySelector('.choice-menu [role=option]')")
        chrome.eval(f"[...document.querySelectorAll('.choice-menu [role=option]')].find(el=>el.textContent.trim()==='{option}').click()")
    require(chrome.wait("document.querySelectorAll('.transcript-row').length >= 7"), "清除筛选后记录未恢复")
    chrome.eval("document.querySelector('video').currentTime=350; document.querySelector('video').pause()")
    chrome.eval("[...document.querySelectorAll('.transcript-row')].find(r=>r.textContent.includes('可以用列表')).click()")
    time.sleep(0.3)
    chrome.eval("[...document.querySelectorAll('.transcript-row')].find(r=>r.textContent.includes('我选日历')).click()")
    positioned = chrome.wait("Math.abs(document.querySelector('video').currentTime-372)<0.2 && document.querySelector('video').paused", 15)
    require(positioned, "播放器未定位到原片 372 秒并暂停")
    record("V3-03", True, "浏览器实测：点击 06:12 口述后 video.currentTime=372 且暂停，片内相对位置 72 秒。", append=True)
    chrome.shot(ARTIFACTS / "V3-页面2-会话校对-1440.png")

    delay_script = """(() => { const original=window.fetch.bind(window); window.__originalFetch=original;
      window.fetch=async (...args) => { const url=String(args[0]); if(url.includes('/sessions/%s/evidence')) await new Promise(r=>setTimeout(r,1200)); return original(...args); };
      document.querySelector('.head-actions button').click(); return true; })()""" % sid
    chrome.eval(delay_script)
    time.sleep(0.1)
    chrome.eval("[...document.querySelectorAll('.nav-item')].find(b=>b.textContent.includes('最近使用')).click()")
    require(chrome.wait("!!document.querySelector('.sessions-card')"), "未进入最近使用")
    time.sleep(1.5)
    chrome.eval("[...document.querySelectorAll('.sessions-table tbody tr')].find(r=>r.textContent.includes('S02')).querySelector('button').click()")
    require(chrome.wait("document.querySelector('.topbar')?.textContent.includes('S02')"), "未切到 S02")
    chrome.eval("location.hash='#/review?all=1'")
    require(chrome.wait("!!document.querySelector('.review-page .workflow-links')"), "复核入口未加载")
    chrome.eval("[...document.querySelectorAll('.workflow-links button')].find(b=>b.textContent.includes('文字校对')).click()")
    require(chrome.wait("!!document.querySelector('.transcript-untimed-title')"), "S02 校对页未加载")
    s02_text = chrome.eval("document.querySelector('.transcript-page').innerText")
    require("S02 专属" in s02_text and "S01 的未提交草稿" not in s02_text and "我选日立" not in s02_text, "延迟响应导致串人")
    chrome.eval("[...document.querySelectorAll('.nav-item')].find(b=>b.textContent.includes('最近使用')).click()")
    require(chrome.wait("!!document.querySelector('.sessions-card')"), "未返回最近使用")
    chrome.eval("[...document.querySelectorAll('.sessions-table tbody tr')].find(r=>r.textContent.includes('S01')).querySelector('button').click()")
    require(chrome.wait("document.querySelector('.topbar')?.textContent.includes('S01')"), "未切回 S01")
    chrome.eval("location.hash='#/review?all=1'")
    require(chrome.wait("!!document.querySelector('.review-page .workflow-links')"), "复核入口未加载")
    chrome.eval("[...document.querySelectorAll('.workflow-links button')].find(b=>b.textContent.includes('文字校对')).click()")
    require(chrome.wait("!!document.querySelector('.transcript-editor textarea')"), "S01 校对页未恢复")
    require(chrome.eval("document.querySelector('.transcript-editor textarea').value") == "我选日历，因为能看到冲突。（界面草稿）", "切回 S01 草稿未恢复")
    require(chrome.eval("document.querySelector('.transcript-editor .card-title').textContent.includes('%s')" % eid), "切回 S01 当前证据未恢复")
    require("S02 专属" not in chrome.eval("document.querySelector('.transcript-page').innerText"), "切回 S01 混入 S02")
    chrome.shot(ARTIFACTS / "V3-页面2-会话校对-1440.png")
    record("V3-07", True, "浏览器实测：给 S01 evidence 响应增加 1200ms 延迟后切到 S02，当前页无 S01 内容；切回恢复当前证据、位置、筛选和草稿。", append=True)

    chrome.eval("[...document.querySelectorAll('.nav-item')].find(b=>b.textContent.includes('数据导出')).click()")
    require(chrome.wait("document.querySelector('.format-btn.is-active')?.textContent.includes('行为编码结果')"), "未默认打开编码结果")
    chrome.eval("[...document.querySelectorAll('.format-btn')].find(b=>b.textContent.includes('会话记录')).click()")
    require(chrome.wait("document.querySelector('.export-preview .badge')?.textContent.includes('主表 3 行')", 30), "导出页不是主表三行")
    require(chrome.eval("document.querySelectorAll('.export-table tbody tr').length") == 3, "导出预览行数不符")
    require("未定位 1 行" in chrome.eval("document.querySelector('.export-preview .badge').textContent"), "导出页未显示未定位一行")
    chrome.shot(ARTIFACTS / "V3-页面3-数据导出-1440.png")
    chrome.eval("location.hash='#/review?all=1'")
    require(chrome.wait("!!document.querySelector('.review-page .workflow-links')"), "复核入口未加载")
    chrome.eval("[...document.querySelectorAll('.workflow-links button')].find(b=>b.textContent.includes('文字校对')).click()")
    require(chrome.wait("!!document.querySelector('.transcript-layout')"), "窄屏检查页未加载")
    chrome.send("Emulation.setDeviceMetricsOverride", {"width": 800, "height": 1200, "deviceScaleFactor": 1, "mobile": False}, session=True)
    time.sleep(0.5)
    columns = chrome.eval("getComputedStyle(document.querySelector('.transcript-layout')).gridTemplateColumns")
    require(len(str(columns).split()) == 1, f"窄屏不是上下排列: {columns}")
    chrome.shot(ARTIFACTS / "V3-窄屏-会话校对-800.png")
    require(not chrome.errors, "; ".join(chrome.errors[:5]))
    for code in ("V3-03", "V3-04", "V3-07"):
        RESULTS[code]["evidence"] = sorted(set(RESULTS[code]["evidence"] + [
            artifact_path("V3-页面1-研究材料-1440.png"), artifact_path("V3-页面2-会话校对-1440.png"),
            artifact_path("V3-页面3-数据导出-1440.png"), artifact_path("V3-窄屏-会话校对-800.png"),
        ]))


def v3_12() -> tuple[str, list[str]]:
    server: Server = SHARED["server"]
    sid, project_id = SHARED["sid"], SHARED["project_id"]
    archive = json.dumps({"version": 1, "title": "合成旧盲编存档", "records": [
        {"id": "old-1", "role": "学生", "text": "旧存档中的无时间文字"},
        {"id": "old-2", "role": "AI", "text": "旧存档中的 AI 建议", "start": 372000, "end": 374000},
    ]}, ensure_ascii=False, indent=2).encode()
    source_hash = hashlib.sha256(archive).hexdigest()
    before_sessions = len(server.call("GET", "/api/state")[1]["sessions"])

    def preview() -> dict[str, Any]:
        status, value, _ = server.call("POST", f"/api/v1/projects/{project_id}/imports/preview?source_type=blind", raw=archive)
        require(status == 200 and value["records"] == 2 and value["writable"], value)
        return value

    first_preview = preview()
    body = {"preview_id": first_preview["preview_id"], "confirm": True, "session_id": sid, "reviewer_id": SHARED["reviewer_id"]}
    status, first, _ = server.call("POST", f"/api/v1/projects/{project_id}/imports", body)
    require(status == 201 and first["created"] == 2 and not first["duplicate"], first)
    second_preview = preview()
    status, second, _ = server.call("POST", f"/api/v1/projects/{project_id}/imports", dict(body, preview_id=second_preview["preview_id"]))
    require(status == 201 and second["duplicate"] and second["created"] == 0, second)
    cancel_preview = preview()
    status, cancelled, _ = server.call("POST", f"/api/v1/projects/{project_id}/imports", dict(body, preview_id=cancel_preview["preview_id"], confirm=False))
    require(status == 201 and cancelled["cancelled"] and cancelled["written"] == 0, cancelled)
    require(hashlib.sha256(archive).hexdigest() == source_hash, "旧存档字节变化")
    data = evidence(query="?start_ms=0&end_ms=620000")
    legacy = [x for x in data["items"] + data["untimed"] if x["origin"] == "legacy"]
    require(len(legacy) == 2, f"重复导入或取消产生额外记录: {len(legacy)}")
    after_sessions = len(server.call("GET", "/api/state")[1]["sessions"])
    require(before_sessions == after_sessions, "取消迁移产生半份会话")
    report = save_json("V3-12-legacy-import.json", {"source_sha256": source_hash, "first": first, "second": second, "cancelled": cancelled,
                                                    "legacy_evidence_count": len(legacy), "sessions_before": before_sessions, "sessions_after": after_sessions})
    return "同一合成盲编 JSON 首次创建 2 条，第二次 duplicate=true、created=0；第三次取消 written=0；旧存档 SHA-256 不变，未产生半份会话或额外证据。", [report]


def main() -> int:
    server = None
    chrome = None
    try:
        stage("V3-01", v3_01)
        stage("V3-02", v3_02)
        server = SHARED.get("server")
        for code, function in ((("V3-03"), v3_03), (("V3-04"), v3_04), (("V3-05"), v3_05),
                               (("V3-06"), v3_06), (("V3-07"), v3_07), (("V3-08"), v3_08),
                               (("V3-09"), v3_09), (("V3-10"), v3_10), (("V3-11"), v3_11)):
            if server is None:
                record(code, False, "前置隔离服务未启动")
                continue
            stage(code, function)
        chrome = SHARED.get("chrome")
        if chrome and all(RESULTS[c]["status"] == "PASS" for c in ("V3-03", "V3-04", "V3-07", "V3-11")):
            try:
                browser_workflow()
            except Exception as exc:
                log = ARTIFACTS / "V3-browser-error.log"
                log.write_text(traceback.format_exc(), encoding="utf-8")
                for code in ("V3-03", "V3-04", "V3-07"):
                    record(code, False, f"浏览器流程失败：{type(exc).__name__}: {exc}", [artifact_path(log.name)], append=True)
        else:
            for code in ("V3-03", "V3-04", "V3-07"):
                record(code, False, "前置条件失败，浏览器流程未完整执行", append=True)
        if server:
            stage("V3-12", v3_12)
    finally:
        if chrome:
            chrome.close()
        if server:
            server.stop()
        report = {
            "generated_at": datetime.now(timezone.utc).isoformat(),
            "project_root": str(ROOT),
            "synthetic_only": True,
            "recognition": "stub-only (ocr-fail-once); real Whisper/Vision not tested in this run",
            "results": RESULTS,
            "passed": sum(1 for x in RESULTS.values() if x["status"] == "PASS"),
            "failed": sum(1 for x in RESULTS.values() if x["status"] == "FAIL"),
        }
        save_json("V3-acceptance-results.json", report)
        shutil.rmtree(WORK, ignore_errors=True)
    print(f"\n通过 {report['passed']} / 12；失败 {report['failed']}；证据：{ARTIFACTS}")
    return 0 if report["passed"] == 12 else 1


if __name__ == "__main__":
    raise SystemExit(main())
