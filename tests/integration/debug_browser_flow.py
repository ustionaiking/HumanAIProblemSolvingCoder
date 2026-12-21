"""Debug the browser workflow transcript page failure in isolation."""
from __future__ import annotations

import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tests" / "integration"))
from real_run_check import Chrome  # noqa: E402


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def health(base: str, timeout: float = 20) -> dict:
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(base + "/api/health", timeout=1) as response:
                return json.loads(response.read())
        except Exception as exc:
            last = exc
            time.sleep(0.12)
    raise RuntimeError(f"server not up: {last}")


WORK = Path(tempfile.mkdtemp(prefix="xingji-debug-"))
data = WORK / "data"
port = free_port()
base = f"http://127.0.0.1:{port}"
env = dict(os.environ, XINGJI_DATA=str(data), XINGJI_PORT=str(port), XINGJI_RECOGNIZE_STUB="ocr-fail-once")
log = (WORK / "server.log").open("w", encoding="utf-8")
proc = subprocess.Popen([str(ROOT / ".venv" / "bin" / "python"), str(ROOT / "main.py"),
                         "--no-browser", "--port", str(port)], cwd=ROOT, env=env, stdout=log, stderr=subprocess.STDOUT)
chrome = None
try:
    health(base)

    def call(method, path, body=None, raw=None):
        headers = {"X-Xingji": "1", "Accept": "application/json"}
        data_ = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
        if data_ is not None or method in ("POST", "PUT", "PATCH"):
            headers["X-Request-Id"] = str(time.time_ns())
        if data_ is not None:
            headers["Content-Type"] = "application/octet-stream" if raw is not None else "application/json"
        req = urllib.request.Request(base + path, data=data_, headers=headers, method=method)
        with urllib.request.urlopen(req, timeout=60) as response:
            payload = response.read()
            try:
                return json.loads(payload)
            except Exception:
                return payload

    video = WORK / "S01.mp4"
    ffmpeg = shutil.which("ffmpeg") or "/opt/homebrew/bin/ffmpeg"
    subprocess.run([ffmpeg, "-nostdin", "-v", "error", "-y", "-f", "lavfi", "-i",
                    "testsrc=size=160x90:rate=2:duration=620", "-f", "lavfi", "-i",
                    "sine=frequency=440:duration=620", "-c:v", "libx264", "-preset", "ultrafast",
                    "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(video)],
                   check=True, capture_output=True, timeout=180)
    state = call("POST", "/api/new", {"project": "调试项目", "student": "S01", "reviewer_id": "R"})
    sid = state["id"]
    call("POST", f"/api/v1/sessions/{sid}/media?name=S01.mp4", raw=video.read_bytes())
    srt = "1\n00:06:12,000 --> 00:06:15,000\n学生：我选日立，因为能看到冲突。\n"
    call("POST", f"/api/v1/sessions/{sid}/media?name=S01.srt", raw=srt.encode())
    # 复刻 V3-04/V3-07：先保存校订，再保存独立草稿
    ev = call("GET", f"/api/v1/sessions/{sid}/evidence?start_ms=300000&end_ms=600000")
    eid = ev["items"][0]["id"]
    call("POST", f"/api/v1/sessions/{sid}/evidence/{eid}/corrections", {
        "expected_revision": 0, "corrected_text": "我选日历，因为能看到冲突。", "actor": "student",
        "status": "corrected", "note": "已回听原片并核对画面"})
    call("PUT", f"/api/v1/sessions/{sid}/evidence/{eid}/draft", {
        "base_revision": 1, "expected_draft_version": 0,
        "form": {"corrected_text": "S01 的未提交草稿", "actor": "student", "status": "corrected", "note": "切人前草稿"}})
    # 模拟验收流程：设置工作区到 300000-600000 并带筛选
    call("PUT", f"/api/v1/sessions/{sid}/workspace", {
        "route": "transcript", "evidence_id": eid, "cursor_ms": 372000,
        "filters": {"start_ms": 300000, "end_ms": 600000, "actor": "", "source": "srt", "query": "日立"},
    })

    chrome = Chrome(WORK / "chrome-profile")
    chrome.goto(base + "/#/transcript")
    time.sleep(3)
    print("=== readyState ===")
    print(chrome.eval("document.readyState"))
    print("=== app shell present ===")
    print(chrome.eval("!!document.querySelector('.app-shell')"))
    print("=== root innerHTML first 2000 chars ===")
    print(chrome.eval("document.querySelector('#root').innerHTML.slice(0,2000)"))
    print("=== body classes ===")
    print(chrome.eval("document.body.className"))
    print("=== page title h1 ===")
    print(chrome.eval("document.querySelector('.page-title')?.textContent"))
    print("=== transcript layout exists ===")
    print(chrome.eval("!!document.querySelector('.transcript-layout')"))
    print("=== video exists ===")
    print(chrome.eval("!!document.querySelector('video')"))
    print("=== editor exists ===")
    print(chrome.eval("!!document.querySelector('.transcript-editor textarea')"))
    print("=== rows count ===")
    print(chrome.eval("document.querySelectorAll('.transcript-row').length"))
    print("=== editor textarea value（应为草稿「S01 的未提交草稿」）===")
    print(repr(chrome.eval("document.querySelector('.transcript-editor textarea')?.value")))
    print("=== search input value（应为「日立」）===")
    print(repr(chrome.eval("document.querySelector('.transcript-search input')?.value")))
    print("=== save-state ===")
    print(chrome.eval("document.querySelector('.save-state')?.textContent"))
    print("=== chrome errors ===")
    print(chrome.errors[:10])
    chrome.shot(WORK / "debug-transcript.png")
    print(f"saved: {WORK / 'debug-transcript.png'}")
finally:
    if chrome:
        chrome.close()
    if proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
    log.close()
    print(f"work dir kept for inspection: {WORK}")
