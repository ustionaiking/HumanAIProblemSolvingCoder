"""本机识别（按需）：仅对「当前选段的裁片」执行 Whisper 转写与 Mac Vision 屏幕 OCR。

约束：
- 不联网、不下载模型：只使用本机已安装的 whisper-cli、已有的 ggml 模型文件与 macOS Vision；
- 只处理用户确认的选段裁片，不处理全片；
- 结果是机器建议：证据主体一律 unknown，必须由研究者人工回看并附理由后才能核定为学生行为；
- 任一环节在本机不可用时抛出带中文说明的 RuntimeError，界面据此提示并保留手工补录。
"""
from __future__ import annotations

import os
import platform
import shutil
import subprocess
import threading
from pathlib import Path
from typing import Any, Callable

from backend.integrations import local_media
from backend.storage.store import DATA_DIR

BUILD_LOCK = threading.Lock()


def whisper_status() -> tuple[bool, str]:
    """返回 (是否可用, 不可用原因)。"""
    if os.getenv("XINGJI_RECOGNIZE_STUB"):
        return True, ""
    if not shutil.which("whisper-cli") and not Path(local_media.WHISPER).is_file():
        return False, "本机未找到 whisper-cli，无法做口述转写；可改为上传 SRT 字幕或手工补录"
    if not local_media.model_path():
        return False, "本机没有 Whisper 模型文件（不会自动下载）；请设置 WHISPER_MODEL 或放入 backend/models/，或改用上传字幕、手工补录"
    return True, ""


def ocr_status() -> tuple[bool, str]:
    if os.getenv("XINGJI_RECOGNIZE_STUB"):
        return True, ""
    if platform.system() != "Darwin":
        return False, "屏幕文字识别依赖 macOS Vision，当前系统不支持；可手工补录"
    if not shutil.which("swiftc") and not Path("/usr/bin/swiftc").is_file():
        return False, "本机缺少 swiftc，无法编译屏幕文字识别组件；可手工补录"
    return True, ""


def vision_exe() -> Path:
    """编译（一次）并缓存 Vision 文字识别小工具到数据目录。"""
    cache = DATA_DIR / "SwiftCache"
    exe = cache / "screen"
    if exe.is_file():
        return exe
    with BUILD_LOCK:
        if exe.is_file():
            return exe
        cache.mkdir(parents=True, exist_ok=True)
        tmp = cache / f".screen.{os.getpid()}"
        swiftc = shutil.which("swiftc") or "/usr/bin/swiftc"
        try:
            subprocess.run(
                [swiftc, "-module-cache-path", str(cache), str(Path(__file__).with_name("screen.swift")), "-o", str(tmp)],
                capture_output=True,
                timeout=200,
                check=True,
            )
            tmp.replace(exe)
        except Exception as exc:
            tmp.unlink(missing_ok=True)
            raise RuntimeError("屏幕文字识别组件编译失败（需要 macOS 命令行工具 swiftc）；可手工补录") from exc
    return exe


def _stub(fail: str | None = None) -> dict[str, str] | None:
    """仅自动化测试使用：设置 XINGJI_RECOGNIZE_STUB 时不调用真实模型。

    值为 "1"：两类识别都返回固定结果；
    值为 "ocr-fail"：持续模拟屏幕识别失败；
    值为 "ocr-fail-once"：首次失败、仅重试该分支后成功；
    值为 "ocr-fail-second"：首次成功、再次失败，用于验证既有证据保留。
    真实模型链路不经过这里，由 tests/integration/real_run_check.py 与 docs/reports/workbuddy.md 的实测记录覆盖。
    """
    mode = os.getenv("XINGJI_RECOGNIZE_STUB", "")
    if not mode:
        return None
    if fail == "ocr":
        if mode == "ocr-fail-once" and not _ONCE_SEEN[0]:
            _ONCE_SEEN[0] = True
            raise RuntimeError("屏幕文字识别组件运行失败（测试桩首次模拟）；可仅重试画面识别")
        if mode == "ocr-fail" or (mode == "ocr-fail-second" and _SECOND_SEEN[0]):
            raise RuntimeError("屏幕文字识别组件运行失败（测试桩模拟）；可手工补录")
        if mode == "ocr-fail-second":
            _SECOND_SEEN[0] = True
    return {
        "srt": "1\n00:00:00,000 --> 00:00:02,000\n我选日历因为更直观\n\n2\n00:00:02,000 --> 00:00:04,000\n把两门考试在日历里标红\n",
        "ocr": "日历视图\n考试冲突提醒\n",
    }


_SECOND_SEEN = [False]
_ONCE_SEEN = [False]


def transcribe(clip: Path, offset_ms: int, stage: Callable[[str], None]) -> list[dict[str, Any]]:
    """Whisper 转写裁片 → 字幕证据（时间为原片毫秒）。"""
    stub = _stub()
    if stub is None:
        ok, why = whisper_status()
        if not ok:
            raise RuntimeError(why)
    stage("本机 Whisper 转写中（仅当前选段，可能需要数分钟）")
    if stub is not None:
        srt_text = stub["srt"]
    else:
        try:
            srt_text = local_media._whisper_srt(str(clip), local_media.model_path())
        except ValueError as exc:
            raise RuntimeError(f"本机 Whisper 转写失败：{str(exc)[:300]}；可改为上传 SRT 字幕或手工补录") from exc
    from backend.services import engine

    items: list[dict[str, Any]] = []
    for it in engine.parse_srt_text(srt_text):
        # 机器转写不做说话人归属：即便文本形如「学生：」，也保持 unknown，由人工核定
        it["actor"] = "unknown"
        it["t"] = int(it["t"]) + offset_ms
        it["source"] = "本机 Whisper 转写"
        it["origin"] = "whisper"
        items.append(it)
    return items


def ocr_frames(clip: Path, clip_sec: float, offset_ms: int, stage: Callable[[str], None]) -> list[dict[str, Any]]:
    """对裁片每 4 秒取一帧做 Mac Vision 文字识别 → 画面证据（时间为原片毫秒）。"""
    stub = _stub(fail="ocr")
    if stub is None:
        ok, why = ocr_status()
        if not ok:
            raise RuntimeError(why)
    stage("屏幕文字识别中（本机 Vision，每 4 秒取一帧）")
    rows: list[dict[str, Any]]
    if stub is not None:
        rows = [dict(start=0, end=4000, text=stub["ocr"])]
    else:
        try:
            exe = vision_exe()
        except RuntimeError:
            raise
        rows = []
        try:
            for row in local_media.ocr(str(clip), clip_sec, lambda msg: stage(msg), exe=str(exe)):
                rows.append(row)
        except Exception as exc:
            raise RuntimeError(f"屏幕文字识别不可用（{str(exc)[:300]}）；已有画面证据不会被改动，可手工补录") from exc
    items: list[dict[str, Any]] = []
    for row in rows:
        text = str(row.get("text") or "").strip()
        if not text:
            continue
        start = int(row.get("start") or 0)
        end = int(row.get("end") or start)
        items.append(
            {
                "kind": "screen",
                "actor": "unknown",
                "t": offset_ms + start,
                "dur": max(1000, end - start),
                "text": text.replace("\n", " / "),
                "source": "屏幕 OCR（本机 Vision）",
                "origin": "ocr",
            }
        )
    return items
