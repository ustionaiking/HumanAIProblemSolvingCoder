"""A11 五表导出 · 浏览器实测：行为编码结果区接入五表快照流程。

隔离运行：独立数据目录、随机端口、无头 Chrome（CDP）。
覆盖：
  1. API 准备：会话 + 材料 + 编码表（C1 一级 + C1.1/C1.2 二级）+ rules + 复核（双标签 + 暂缓）
  2. UI：数据导出 → 行为编码结果 → 预览结果 → 五表徽标与行数
  3. 预览表 8 列、双标签两行；切换 csv 格式重新生成
  4. 1440 宽截图存入 docs/reports/evidence；无 JS 错误
"""
from __future__ import annotations

import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tests" / "integration"))
from real_run_check import Chrome  # noqa: E402

ARTIFACTS = ROOT / "docs" / "reports" / "evidence"
ARTIFACTS.mkdir(parents=True, exist_ok=True)


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def require(ok: bool, msg: str) -> None:
    if not ok:
        raise AssertionError(msg)
    print("PASS:", msg)


WORK = Path(tempfile.mkdtemp(prefix="xingji-a11ui-"))
PORT = free_port()
BASE = f"http://127.0.0.1:{PORT}"
env = dict(os.environ, XINGJI_DATA=str(WORK / "data"), XINGJI_PORT=str(PORT))
log = (WORK / "server.log").open("w", encoding="utf-8")
proc = subprocess.Popen([str(ROOT / ".venv" / "bin" / "python"), str(ROOT / "main.py"),
                         "--no-browser", "--port", str(PORT)], cwd=ROOT, env=env, stdout=log, stderr=subprocess.STDOUT)
chrome = None
try:
    for _ in range(120):
        try:
            urllib.request.urlopen(BASE + "/api/health", timeout=1)
            break
        except Exception:
            time.sleep(0.15)

    def call(method, path, body=None, raw=None):
        headers = {"X-Xingji": "1", "Accept": "application/json"}
        data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
        if data is not None or method in ("POST", "PUT", "PATCH"):
            headers["X-Request-Id"] = str(time.time_ns())
        if data is not None:
            headers["Content-Type"] = "application/octet-stream" if raw is not None else "application/json"
        req = urllib.request.Request(BASE + path, data=data, headers=headers, method=method)
        with urllib.request.urlopen(req, timeout=120) as r:
            payload = r.read()
            try:
                return r.status, json.loads(payload)
            except Exception:
                return r.status, payload

    # ---- API 准备 ----
    st, v = call("POST", "/api/new", {"project": "A11界面测试", "student": "S01", "reviewer_id": "R"})
    sid, pid = v["id"], v["project_id"]
    video = WORK / "v.mp4"
    subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=160x90:rate=2:duration=60",
                    "-f", "lavfi", "-i", "sine=frequency=440:duration=60", "-c:v", "libx264", "-preset", "ultrafast",
                    "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(video)], check=True, capture_output=True)
    call("POST", f"/api/v1/sessions/{sid}/media?name=S01.mp4", raw=video.read_bytes())
    srt = "1\n00:00:10,000 --> 00:00:14,000\n学生：先列出必须实现的功能\n\n2\n00:00:20,000 --> 00:00:24,000\n学生：我选日历，因为能看到冲突\n\n3\n00:00:30,000 --> 00:00:34,000\nAI：可以用列表，也可以用日历。\n"
    call("POST", f"/api/v1/sessions/{sid}/media?name=S01.srt", raw=srt.encode())
    book = [
        {"id": "C1", "label": "信息整理", "definition": "学生对任务信息进行组织与加工", "keywords": ["整理", "列出"]},
        {"id": "C1.1", "parent_id": "C1", "label": "方案比较", "definition": "比较不同方案的优劣并给出选择理由", "keywords": ["选", "因为", "对比"]},
        {"id": "C1.2", "parent_id": "C1", "label": "信息筛选", "definition": "从材料中筛选出关键信息", "keywords": ["列出", "必须", "关键"]},
    ]
    st, v = call("POST", f"/api/v1/projects/{pid}/books/preview?name=b.json", raw=json.dumps(book).encode())
    st, v = call("POST", f"/api/v1/projects/{pid}/books", {"preview_id": v["preview_id"]})
    bv = v["book_version"]
    call("PUT", f"/api/v1/sessions/{sid}/book", {"book_version": bv, "expected_active_book": None})
    call("POST", f"/api/v1/sessions/{sid}/runs", {"branches": ["rules"], "start_ms": 0, "end_ms": 60000})
    st, state = call("GET", "/api/state")
    events = state["events"]
    require(len(events) >= 2, f"rules 生成 {len(events)} 个事件")
    call("POST", "/api/review", {"id": events[0]["id"], "revision": 0, "status": "confirmed",
                                 "actor": "student", "codes": ["C1.1", "C1.2"], "note": "已复核双标签"})
    call("POST", "/api/review", {"id": events[1]["id"], "revision": 0, "status": "deferred",
                                 "actor": events[1]["actor"] or "student", "codes": [], "note": "证据不足暂缓"})

    # ---- UI 实测 ----
    chrome = Chrome(WORK / "chrome")
    chrome.goto(BASE + "/#/")
    require(chrome.wait("!!document.querySelector('.app-shell')"), "应用外壳未加载")
    chrome.send("Emulation.setDeviceMetricsOverride", {"width": 1440, "height": 1200, "deviceScaleFactor": 1, "mobile": False}, session=True)

    chrome.eval("[...document.querySelectorAll('.nav-item')].find(b=>b.textContent.includes('数据导出')).click()")
    require(chrome.wait("!!document.querySelector('.export-page')"), "导出页未加载")
    chrome.eval("[...document.querySelectorAll('.format-btn')].find(b=>b.textContent.includes('行为编码结果')).click()")
    require(chrome.wait("!!document.querySelector('.export-page .export-controls .btn')"), "行为编码导出区未渲染")

    chrome.eval("[...document.querySelectorAll('.export-controls .btn')].find(b=>b.textContent.includes('预览结果')).click()")
    require(chrome.wait("!!document.querySelector('.coding-snapshot')", 30), "五表快照未生成")
    meta = chrome.eval("document.querySelector('.coding-snapshot-meta').innerText")
    require("01 编码结果 · 2 行" in meta, f"主表行数不符：{meta}")
    require("03 编码体系 · 3 行" in meta, f"编码体系行数不符：{meta}")
    require("04 待复核记录 · 1 行" in meta, f"待复核行数不符：{meta}")
    rows = chrome.eval("document.querySelectorAll('.coding-snapshot .export-table tbody tr').length")
    require(rows == 2, f"预览行数 {rows} != 2（双标签两行）")
    require(chrome.eval("document.querySelector('.export-foot .btn-lg').disabled") is False, "下载按钮未启用")
    chrome.shot(ARTIFACTS / "V3-页面3-数据导出-行为编码五表-1440.png")
    print("shot saved:", ARTIFACTS / "V3-页面3-数据导出-行为编码五表-1440.png")

    # 切换 csv 格式 → 快照清空 → 重新生成
    chrome.eval("document.querySelector('.export-controls [role=combobox]').click()")
    chrome.wait("!!document.querySelector('.choice-menu [role=option]')")
    chrome.eval("[...document.querySelectorAll('.choice-menu [role=option]')].find(el=>el.textContent.includes('CSV')).click()")
    require(chrome.wait("!document.querySelector('.coding-snapshot')"), "切换格式后旧快照未清空")
    chrome.eval("[...document.querySelectorAll('.export-controls .btn')].find(b=>b.textContent.includes('预览结果')).click()")
    require(chrome.wait("!!document.querySelector('.coding-snapshot')", 30), "csv 快照未生成")
    require("01 编码结果 · 2 行" in str(chrome.eval("document.querySelector('.coding-snapshot-meta').innerText")), "csv 快照行数不符")
    chrome.shot(ARTIFACTS / "V3-页面3-数据导出-行为编码五表-CSV-1440.png")

    # 空导出守卫：新会话无确认 → 生成时报错且不崩溃
    st, v = call("POST", "/api/new", {"project": "A11空导出", "student": "S02", "reviewer_id": "R"})
    chrome.eval("location.reload()")
    require(chrome.wait("!!document.querySelector('.app-shell') && !!document.querySelector('.nav-item')"), "重载未完成")
    time.sleep(0.8)
    chrome.eval("[...document.querySelectorAll('.nav-item')].find(b=>b.textContent.includes('数据导出')).click()")
    chrome.eval("[...document.querySelectorAll('.format-btn')].find(b=>b.textContent.includes('行为编码结果')).click()")
    chrome.eval("[...document.querySelectorAll('.export-controls .btn')].find(b=>b.textContent.includes('预览结果')).click()")
    require(chrome.wait("!!document.querySelector('.export-page .inline-error')", 30), "空导出守卫未提示")
    err_text = chrome.eval("document.querySelector('.export-page .inline-error').innerText")
    require("还没有已确认" in err_text, f"守卫提示不符：{err_text}")
    require(chrome.eval("!document.querySelector('.coding-snapshot')"), "空导出不应出现快照")

    # 4xx 网络日志（如空导出守卫的 400 响应）不算页面 JS 错误
    js_errors = [e for e in chrome.errors if "Failed to load resource" not in e]
    require(not js_errors, f"页面存在 JS 错误：{js_errors[:3]}")
    print("ALL A11 UI CHECKS PASSED")
finally:
    if chrome:
        chrome.close()
    proc.terminate()
    try:
        proc.wait(timeout=10)
    except subprocess.TimeoutExpired:
        proc.kill()
    log.close()
    if os.environ.get("A11_KEEP_LOG"):
        print("server log:", WORK / "server.log")
    else:
        shutil.rmtree(WORK, ignore_errors=True)
