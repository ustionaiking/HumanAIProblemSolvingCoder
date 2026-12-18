"""本地视频分析核心：仅用 Python 3.9 标准库，无网络、无模型训练、不读取真实数据。

ffmpeg / ffprobe / whisper-cli 固定从 /opt/homebrew/bin 调用。所有产物都是
JSON 可序列化的普通字典；字幕只作为数据，不执行其中的任何指令。
"""

import json
import os
import re
import subprocess
import tempfile

BIN_DIR = "/opt/homebrew/bin"
FFPROBE = os.path.join(BIN_DIR, "ffprobe")
FFMPEG = os.path.join(BIN_DIR, "ffmpeg")
WHISPER = os.path.join(BIN_DIR, "whisper-cli")

# 低分辨率阈值：任一边低于该值给出警告（不阻止分析）。
MIN_WIDTH = 640
MIN_HEIGHT = 360

BEHAVIOR_CODES = [
    "问题分析", "认知整合", "批判评价",
    "任务分配", "共同理解", "协作适应",
    "创意组合", "创意改进",
    "认知计划", "认知监测", "策略调节",
]

# 四维 11 码关键词规则。顺序即优先级：更具体的规则放在前面。
CODE_RULES = [
    ("认知监测", r"我发现|我意识到|还没(?:验证|检查)|没验证|不理解|困惑"),
    ("策略调节", r"改用|换成|换个|调整策略|重新规划|这条路走不通|走不通"),
    # 协作适应放在通用“先…再”计划模式之前，避免被误标为认知计划。
    ("协作适应", r"那我们改|按照你的建议|协作方式|重新分工"),
    ("认知计划", r"先.{0,10}再|计划|步骤|第一步|接下来先|规划"),
    ("批判评价", r"不符合要求|但是|然而|证据|质疑|缺.{0,8}对照|不一定|合理吗|漏洞|未必"),
    ("共同理解", r"对吗|你的意思|也就是说|确认一下|是否理解|复述"),
    ("任务分配", r"你负责|我负责|分工|你来|我来|各自"),
    ("创意改进", r"改进|优化|再加上|补充一个|更有说服力"),
    ("创意组合", r"结合|组合|融合|跨界|新方案"),
    ("问题分析", r"问题|目标|拆解|变量|比较.{0,8}方案|分析"),
    ("认知整合", r"综合|合起来|联系起来|整合|因此.{0,8}所以"),
]


def suggest(text):
    """返回 (code, evidence)：命中关键词时给出行为码与原文连续子串，否则都为空串。

    evidence 直接取正则命中的文本，保证一定是 text 的连续子串；不做评分。
    """
    if not isinstance(text, str) or not text.strip():
        return "", ""
    for code, pattern in CODE_RULES:
        match = re.search(pattern, text)
        if match:
            evidence = match.group(0)
            if evidence and evidence in text:
                return code, evidence
    return "", ""


def _srt_time(token):
    """把 SRT 时间码解析为整数毫秒，支持 HH:MM:SS.mmm 与 MM:SS.mmm。"""
    token = token.strip().replace(",", ".")
    parts = token.split(":")
    if len(parts) not in (2, 3):
        raise ValueError("无法解析 SRT 时间：" + token)
    if len(parts) == 3:
        hour, minute, rest = int(parts[0]), int(parts[1]), parts[2]
    else:
        hour, minute, rest = 0, int(parts[0]), parts[1]
    if minute >= 60:
        raise ValueError("SRT 分钟越界：" + token)
    sec_text, _, frac = rest.partition(".")
    second = int(sec_text)
    if second >= 60:
        raise ValueError("SRT 秒数越界：" + token)
    milliseconds = int((frac + "000")[:3]) if frac else 0
    return hour * 3600000 + minute * 60000 + second * 1000 + milliseconds


def parse_srt(text):
    """解析 SRT 字符串，返回 [(start_ms, end_ms, text), ...]，纯函数便于测试。"""
    if not isinstance(text, str) or not text.strip():
        return []
    normalized = text.replace("\r\n", "\n").replace("\r", "\n").lstrip("\ufeff").strip()
    rows = []
    for block in re.split(r"\n{2,}", normalized):
        lines = block.split("\n")
        timing = next((i for i, line in enumerate(lines) if "-->" in line), None)
        if timing is None:
            continue
        left, right = lines[timing].split("-->", 1)
        try:
            start = _srt_time(left)
            end_token = right.strip().split()[0]
            end = _srt_time(end_token)
        except (ValueError, IndexError):
            continue
        content = "\n".join(line.strip() for line in lines[timing + 1:] if line.strip())
        if not content or end <= start:
            continue
        rows.append((start, end, content))
    return rows


def _run(cmd, timeout=7200):
    """统一的子进程调用点，便于在测试中用 mock 替换。"""
    if cmd[0] in (FFPROBE, FFMPEG):
        cmd = [cmd[0], "-protocol_whitelist", "file,pipe", "-format_whitelist", "mov,matroska,webm,avi,flv,mpegts,mpeg"] + cmd[1:]
    return subprocess.run(cmd, capture_output=True, text=True, errors="replace", timeout=timeout)


def _probe(video):
    completed = _run([FFPROBE, "-v", "error", "-print_format", "json",
                      "-show_format", "-show_streams", video])
    if completed.returncode != 0:
        raise ValueError("ffprobe 读取视频失败：" + completed.stderr.strip())
    try:
        data = json.loads(completed.stdout)
    except (TypeError, ValueError):
        raise ValueError("ffprobe 未返回有效 JSON，视频可能损坏")
    if not isinstance(data, dict):
        raise ValueError("ffprobe 输出格式异常")
    return data


def _decode_check(video):
    """解码整段视频；-v error 下任何 stderr 内容都视为解码问题。"""
    completed = _run([FFMPEG, "-v", "error", "-i", video, "-f", "null", "-"])
    return completed.returncode == 0 and not completed.stderr.strip(), completed.stderr.strip()


def _blackouts(video, min_seconds=1.0):
    completed = _run([FFMPEG, "-i", video,
                      "-vf", "blackdetect=d=%.2f:pix_th=0.10" % min_seconds,
                      "-an", "-f", "null", "-"])
    pairs = re.findall(r"black_start:([0-9.]+)\s+black_end:([0-9.]+)", completed.stderr)
    return [{"start": float(a), "end": float(b)} for a, b in pairs]


def _silences(video, min_seconds=1.0):
    completed = _run([FFMPEG, "-i", video,
                      "-af", "silencedetect=noise=-35dB:d=%.2f" % min_seconds,
                      "-vn", "-f", "null", "-"])
    starts = re.findall(r"silence_start:\s*([0-9.eE+\-]+)", completed.stderr)
    ends = re.findall(r"silence_end:\s*([0-9.eE+\-]+)", completed.stderr)
    result = []
    for i, start in enumerate(starts):
        if i < len(ends):
            result.append({"start": float(start), "end": float(ends[i])})
    return result


def _whisper_srt(video, model):
    """用本机 whisper-cli 在临时目录生成 SRT，退出时自动清理全部临时文件。"""
    with tempfile.TemporaryDirectory(prefix="video-lab-py-") as workdir:
        base = os.path.join(workdir, "transcript")
        wave = os.path.join(workdir, "audio.wav")
        audio = _run([FFMPEG, "-nostdin", "-v", "error", "-i", video, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", wave])
        if audio.returncode:
            raise ValueError("提取音频失败：" + audio.stderr[-350:])
        completed = _run([WHISPER, "-m", model, "-f", wave,
                          "-ng", "-t", "4", "-l", "auto",
                          "-osrt", "-of", base], timeout=43200)
        srt_path = base + ".srt"
        if completed.returncode != 0 or not os.path.isfile(srt_path):
            raise ValueError("本地 whisper-cli 转写失败：" + completed.stderr.strip())
        with open(srt_path, "r", encoding="utf-8") as handle:
            return handle.read()


def analyze(video, srt_text="", model="", progress=None):
    """分析本地视频，返回 JSON 可序列化的字典。

    video: 本地视频路径；srt_text: 优先使用的字幕字符串；
    model: 本地 whisper 模型路径；progress: 可选回调 progress('进度文本')。
    """
    def report(message):
        if callable(progress):
            progress(message)

    video = os.path.abspath(video)
    report("读取本地视频信息")
    probe = _probe(video)
    streams = probe.get("streams") or []
    video_streams = [s for s in streams if isinstance(s, dict) and s.get("codec_type") == "video"]
    audio_streams = [s for s in streams if isinstance(s, dict) and s.get("codec_type") == "audio"]
    if not video_streams:
        raise ValueError("未检测到视频流，无法分析该文件")

    video_stream = video_streams[0]
    width = int(video_stream.get("width") or 0)
    height = int(video_stream.get("height") or 0)
    duration_text = (probe.get("format") or {}).get("duration") or video_stream.get("duration") or 0
    try:
        duration = float(duration_text)
    except (TypeError, ValueError):
        duration = 0.0
    has_audio = bool(audio_streams)

    report("检查视频解码完整性")
    decoded, decode_error = _decode_check(video)
    if not decoded:
        raise ValueError("视频解码损坏：" + (decode_error or "ffmpeg 解码失败"))

    report("检测黑屏与静音")
    blackouts = _blackouts(video)
    silences = _silences(video)

    warnings = []
    if width < MIN_WIDTH or height < MIN_HEIGHT:
        warnings.append("低分辨率：%dx%d 低于 %dx%d" % (width, height, MIN_WIDTH, MIN_HEIGHT))
    if not has_audio:
        warnings.append("未检测到音轨，请人工整理屏幕记录")
    if blackouts:
        warnings.append("检测到 %d 段黑屏" % len(blackouts))
    if silences:
        warnings.append("检测到 %d 段静音" % len(silences))

    if isinstance(srt_text, str) and srt_text.strip():
        report("解析传入的 SRT 字幕")
        rows = parse_srt(srt_text)
    elif has_audio and model:
        report("本地 whisper-cli 转写（不联网）")
        rows = parse_srt(_whisper_srt(video, model))
    else:
        rows = []
        warnings.append("没有可用字幕或转写文本，segments 为空")

    report("生成行为码初标")
    segments = []
    for start, end, text in rows:
        code, evidence = suggest(text)
        segments.append({
            "start": start,
            "end": end,
            "text": text,
            "code": code,
            "evidence": evidence,
            "role": "未知",
        })

    report("分析完成")
    return {
        "duration": duration,
        "width": width,
        "height": height,
        "has_audio": has_audio,
        "warnings": warnings,
        "blackouts": blackouts,
        "silences": silences,
        "segments": segments,
    }
