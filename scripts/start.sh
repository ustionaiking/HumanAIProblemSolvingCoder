#!/bin/bash
# 行迹 V3 本地启动脚本：使用项目内 .venv，绑定 127.0.0.1:18779；占用时核对身份，不自动换端口
cd "$(dirname "$0")/.." || exit 1
if [ ! -x ".venv/bin/python" ]; then
  echo "未找到 .venv/bin/python，请确认项目虚拟环境存在。" >&2
  exit 1
fi
# 可选的本地配置文件（不打包、不含密钥）：XINGJI_PORT=18779  WHISPER_MODEL=/路径/ggml-xxx.bin  XINGJI_DATA=/路径
if [ -f "xingji.env" ]; then
  set -a
  # shellcheck disable=SC1091
  . "./xingji.env"
  set +a
fi
exec .venv/bin/python main.py "$@"
