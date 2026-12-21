"""Reused local helpers from video-lab-py. All model calls use a locally cropped file."""
import json, re, os, tempfile, subprocess, subprocess as sp, shutil
from pathlib import Path
ROOT=Path(__file__).resolve().parent
DATA=Path(os.getenv("XINGJI_DATA",str(Path.home()/"Library/Application Support/Xingji")))
FFMPEG=shutil.which("ffmpeg") or "/opt/homebrew/bin/ffmpeg"
FFPROBE=shutil.which("ffprobe") or "/opt/homebrew/bin/ffprobe"
WHISPER=shutil.which("whisper-cli") or "/opt/homebrew/bin/whisper-cli"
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
        cmd = [cmd[0], "-protocol_whitelist", "file,pipe", "-format_whitelist", "mov,matroska,webm,avi,flv,mpegts,mpeg,wav"] + cmd[1:]
    return subprocess.run(cmd, capture_output=True, text=True, errors="replace", timeout=timeout)

def _whisper_srt(video, model):
    """用本机 whisper-cli 在临时目录生成 SRT，退出时自动清理全部临时文件。

    先尝试本机 GPU（Apple Metal），失败时回退到 CPU（-ng），两种模式结果一致、仅速度不同。
    """
    with tempfile.TemporaryDirectory(prefix="video-lab-py-") as workdir:
        base = os.path.join(workdir, "transcript")
        wave = os.path.join(workdir, "audio.wav")
        audio = _run([FFMPEG, "-nostdin", "-v", "error", "-i", video, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", wave])
        if audio.returncode:
            raise ValueError("提取音频失败：" + audio.stderr[-350:])
        common = ["-f", wave, "-t", "4", "-l", "auto", "-osrt", "-of", base]
        # GPU（Metal）模式：-m 与模型路径必须相邻，否则模型路径会被解析错
        completed = _run([WHISPER, "-m", model] + common, timeout=43200)
        if completed.returncode != 0:
            # CPU 回退：-ng 放在最前面的选项位置，保持「-m <模型路径>」相邻
            completed = _run([WHISPER, "-ng", "-m", model] + common, timeout=43200)
        srt_path = base + ".srt"
        if completed.returncode != 0 or not os.path.isfile(srt_path):
            raise ValueError("本地 whisper-cli 转写失败：" + completed.stderr.strip())
        with open(srt_path, "r", encoding="utf-8") as handle:
            return handle.read()

def split(value):
    if isinstance(value,list):
        return [str(x).strip() for x in value if str(x).strip()]
    return [x.strip() for x in re.split(r'[|｜,，、；;\n]',str(value)) if x.strip()]

def match(text,rules):
    hits=[]
    for rule in rules:
        keys=rule['keywords']
        if not keys or any(word in text for word in rule['exclude']):
            continue
        found=[word for word in keys if word in text]
        if found and (rule['mode']=='任一' or len(found)==len(keys)):
            start=min(text.index(w) for w in found)
            end=max(text.index(w)+len(w) for w in found)
            hits.append((rule['priority'],rule['code'],text[start:end],found))
    hits.sort(key=lambda h:-h[0])
    if not hits:
        return '', '', '未命中可执行规则，请结合指标定义人工判断'
    best=[h for h in hits if h[0]==hits[0][0]]
    if len(best)>1:
        return '', '', '同优先级冲突，待复核 · '+'、'.join(h[1] for h in best)
    _,code,quote,words=best[0]
    return code,quote,'命中 '+'、'.join(words)

def model_path():
    for candidate in (os.getenv("WHISPER_MODEL"), ROOT.parent / "models/ggml-large-v3-q5_0.bin",
                      Path.home() / "Documents/Codex/2026-09-01/referenced-chatgpt-conversation-this-is-an/work/models/ggml-large-v3-q5_0.bin"):
        if candidate and Path(candidate).is_file():
            return str(Path(candidate).resolve())
    return ""

def ocr(video, duration, progress, exe=None):
    """Feed time sampled JPEG frames to the local Vision helper.

    exe: optional pre-built helper path; when given and present the Swift compile step is skipped.
    """
    with tempfile.TemporaryDirectory() as tmp:
        if exe and Path(exe).is_file():
            exe = Path(exe)
        else:
            exe = Path(tmp)/"screen"
            sp.run(["/usr/bin/swiftc", "-module-cache-path", str(DATA/"SwiftCache"), str(ROOT/"screen.swift"),
                "-o",str(exe)],capture_output=True,timeout=200,check=True)
        frames = [FFMPEG,"-nostdin","-v","error","-protocol_whitelist","file,pipe","-i",str(video),
                  "-vf","fps=1/4:start_time=0:round=up,scale=min(iw\\,1920):-2","-an","-q:v","2","-f","image2pipe","-c:v","mjpeg","-"]
        with sp.Popen(frames, stdout=sp.PIPE,stderr=sp.PIPE) as stream, sp.Popen(
                [str(exe)],stdin=sp.PIPE,stdout=sp.PIPE,stderr=sp.PIPE) as vision:
            prev, buf, n = set(), bytearray(), 0
            try:
                while True:
                    part = stream.stdout.read1(65536)
                    if not part:
                        break
                    buf.extend(part)
                    while b'\xff\xd9' in buf:
                        end = buf.index(b'\xff\xd9')+2
                        vision.stdin.write(end.to_bytes(4,"big")+buf[:end])
                        vision.stdin.flush()
                        del buf[:end]
                        line = vision.stdout.readline()
                        if not line:
                            # 保留组件真实报错，便于界面说明是哪一步不可用
                            detail = (vision.stderr.read() or b"").decode("utf-8","replace").strip()[-300:]
                            raise RuntimeError("系统文字识别组件在第 %d 帧退出（退出码 %s）%s" % (n, vision.wait(), f"：{detail}" if detail else ""))
                        lines = list(dict.fromkeys(s.strip() for s in json.loads(line) if len(s.strip())>2))
                        text = '\n'.join(s for s in lines if s not in prev)
                        prev = set(lines)
                        if n % 10 == 0:
                            progress(f"屏幕文字识别 · 已检查 {n*4} 秒")
                        if text and n*4 < duration:
                            code, evidence = "", ""
                            yield dict(start=n*4000,end=min(round(duration*1000),(n+1)*4000),text=text,
                                       code=code,evidence=evidence,role="未知",source="画面 OCR")
                        n += 1
                if stream.wait() or not n:
                    detail = (stream.stderr.read() or b"").decode("utf-8","replace").strip()[-300:]
                    raise RuntimeError("无法提取画面%s" % (f"：{detail}" if detail else ""))
            finally:
                for p in (stream,vision):
                    if p.poll() is None:
                        p.kill()


def encode_omni_clip(path: Path, start_ms: int, end_ms: int, *, include_audio: bool = False) -> bytes:
    """Re-encode only the approved interval. Never fall back to the original file."""
    duration = (end_ms - start_ms) / 1000
    # Reserve space for AAC and MP4 headers below the 10 MB base64 limit.
    rate = min(1800, max(48, int(54000 / duration) - 36))
    with tempfile.TemporaryDirectory(prefix="xingji-clip-") as folder:
        output = Path(folder) / "clip.mp4"
        result = _run([
            FFMPEG, "-nostdin", "-v", "error", "-ss", f"{start_ms/1000:.3f}",
            "-t", f"{duration:.3f}", "-i", str(path), "-t", f"{duration:.3f}",
            "-map", "0:v:0", *(["-map", "0:a:0"] if include_audio else ["-an"]), "-map_metadata", "-1", "-map_chapters", "-1",
            "-vf", "fps=4,scale='min(1280,trunc(iw/2)*2)':-2", "-pix_fmt", "yuv420p",
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "24",
            "-maxrate", f"{rate}k", "-bufsize", f"{rate*2}k",
            *(["-c:a", "aac", "-ac", "1", "-ar", "16000", "-b:a", "32k"] if include_audio else []),
            "-movflags", "+faststart", str(output)
        ], timeout=300)
        if result.returncode or not output.exists() or not output.stat().st_size:
            raise ValueError("无法生成音视频选段")
        if output.stat().st_size > 7_400_000:
            raise ValueError("选段过大")
        check = _run([FFPROBE, "-v", "error", "-select_streams", "v:0",
                      "-show_entries", "stream=duration", "-of", "csv=p=0", str(output)], timeout=15)
        if check.returncode or abs(float(check.stdout.strip()) - duration) > 0.26:
            raise ValueError("选段时长不符")
        return output.read_bytes()
