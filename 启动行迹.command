#!/bin/bash
# 行迹 V3 · 双击启动入口（macOS）
# 作用：在终端里用项目内 .venv 启动本地服务，就绪后自动打开浏览器；关闭终端窗口或按 Ctrl+C 即停止服务。
# 说明：服务只监听 127.0.0.1，不联网、不上传材料；数据保存在项目内 data/ 目录。
cd "$(dirname "$0")" || exit 1

if [ ! -x ".venv/bin/python" ]; then
  echo "未找到 .venv/bin/python。" >&2
  echo "请先按《docs/启动说明.md》第 2 步创建虚拟环境并安装依赖（需要 Python 3.11）。" >&2
  read -r -p "按回车键退出…"
  exit 1
fi

if [ ! -f "frontend/dist/index.html" ]; then
  echo "未找到前端构建产物 frontend/dist，请按《docs/启动说明.md》重新构建前端。" >&2
  read -r -p "按回车键退出…"
  exit 1
fi

mkdir -p data
LOG=$(mktemp "${TMPDIR:-/tmp}/xingji-launch.XXXXXXXX") || exit 1
trap 'rm -f "$LOG"' EXIT
PYTHONUNBUFFERED=1 ./scripts/start.sh --no-browser >"$LOG" 2>&1 &
PID=$!
trap 'kill "$PID" 2>/dev/null; exit 0' INT TERM

URL=""
for _ in $(seq 1 60); do
  URL=$(sed -nE 's/^\[行迹\] (统一工作区|已运行)：(http:\/\/127\.0\.0\.1:[0-9]+).*/\2/p' "$LOG" | head -1)
  if [ -n "$URL" ] && curl --noproxy 127.0.0.1 -fs -m 1 "$URL/api/health" >/dev/null 2>&1; then
    break
  fi
  if ! kill -0 "$PID" 2>/dev/null; then
    break
  fi
  sleep 0.5
done

if [ -n "$URL" ] && curl --noproxy 127.0.0.1 -fsS -m 2 "$URL/api/health" >/dev/null 2>&1; then
  if grep -q '^\[行迹\] 统一工作区：' "$LOG"; then
    mv "$LOG" data/server.log
  fi
  echo "行迹 V3 已启动：$URL"
  echo "停止服务：在本窗口按 Ctrl+C，或直接关闭此终端窗口。"
  open "$URL" >/dev/null 2>&1 || true
else
  echo "服务未能启动，最近日志如下："
  tail -n 30 "$LOG"
  read -r -p "按回车键退出…"
  exit 1
fi

wait "$PID"
