#!/usr/bin/env python3
"""行迹统一工作区启动入口。PyCharm、启动行迹.command 和 scripts/start.sh 共用本文件。"""
from __future__ import annotations

import argparse
import json
import os
import socket
import sys
import threading
import urllib.request
import webbrowser
from pathlib import Path

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.storage.db import BUILD_ID, DATA_DIR, DB_PATH, SCHEMA_VERSION

EXPECTED = {"app_id": "xingji", "build_id": BUILD_ID, "schema_version": SCHEMA_VERSION}


def _port_in_use(port: int) -> bool:
    # 只把“能建立 TCP 连接”的端口视为被占用；TIME_WAIT 不算。
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.settimeout(0.25)
        return sock.connect_ex(("127.0.0.1", port)) == 0


def _health(port: int) -> dict:
    local = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with local.open(f"http://127.0.0.1:{port}/api/health", timeout=2) as response:
        return json.loads(response.read())


def main() -> int:
    if any(name == "debugpy" or name.startswith("debugpy.") for name in sys.modules):
        print("[行迹] 检测到 debugpy 调试模式。若出现 attach.dylib 提示，日常启动请选择 Run（运行）。", flush=True)
    parser = argparse.ArgumentParser(description="行迹统一工作区（仅本机回环地址）")
    parser.add_argument("--no-browser", action="store_true", help="启动后不自动打开浏览器")
    parser.add_argument("--port", type=int, default=int(os.getenv("XINGJI_PORT", "18779")), help="显式指定端口；不会自动换端口")
    args = parser.parse_args()
    if not (ROOT / "frontend" / "dist" / "index.html").is_file():
        print("[行迹] 缺少 frontend/dist/index.html，请先在 frontend 目录执行 npm run build。", file=sys.stderr)
        return 1
    if not (ROOT / "backend" / "storage" / "schema.sql").is_file():
        print("[行迹] 缺少 backend/storage/schema.sql，已停止启动。", file=sys.stderr)
        return 1
    port = args.port
    if _port_in_use(port):
        try:
            health = _health(port)
            same = all(health.get(k) == v for k, v in EXPECTED.items())
            workspace_file = DATA_DIR / ".workspace_id"
            same_workspace = (workspace_file.is_file()
                              and health.get("workspace_id") == workspace_file.read_text(encoding="utf-8").strip()
                              and health.get("database") == str(DB_PATH))
            if same and same_workspace:
                print(f"[行迹] 已运行：http://127.0.0.1:{port}（未重复启动，未自动打开新窗口）")
                return 0
            if same_workspace and health.get("app_id") == "xingji":
                print("[行迹] 旧版服务仍在运行。请先保存工作并等待任务结束，在原终端按 Ctrl+C 或在 PyCharm 停止运行，再重新启动行迹并刷新页面。未停止原进程。", file=sys.stderr)
            else:
                print(f"[行迹] 端口 {port} 上是其他程序或另一工作区，已退出且未停止原进程。", file=sys.stderr)
        except Exception as exc:
            print(f"[行迹] 端口 {port} 被其他程序占用，无法核对身份：{type(exc).__name__}；已退出且未停止原进程。", file=sys.stderr)
        return 1
    import uvicorn
    from backend.app import app
    from backend.storage.db import workspace_id

    url = f"http://127.0.0.1:{port}"
    print(f"[行迹] 统一工作区：{url}", flush=True)
    print(f"[行迹] 工作区：{workspace_id()}；仅监听 127.0.0.1。云端连接测试和确认发送选段时会访问模型服务。")
    if not args.no_browser:
        threading.Timer(1.0, lambda: webbrowser.open(url)).start()
    uvicorn.run(app, host="127.0.0.1", port=port, log_level="info")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
