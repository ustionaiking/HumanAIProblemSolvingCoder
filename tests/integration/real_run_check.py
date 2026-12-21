"""真实运行检查（可选，不参与 unittest 自动发现）：用合成素材走一遍真实链路。

与模拟测试的区别：
- tests/test_api.py 里的识别用例设置 XINGJI_RECOGNIZE_STUB，不调用真实模型，只验证流程与规则；
- 本脚本不设桩，调用本机真实的 whisper-cli、macOS Vision，并用无头 Chrome 实际打开界面核对显示与操作。

约束：只用本脚本临时合成的虚构素材（系统语音 + 画面文字），不读取任何学生材料；
数据写入临时目录，不触碰正式实例的 data/；不联网、不下载模型。

用法：cd 到项目根目录，执行  .venv/bin/python tests/integration/real_run_check.py
可选环境变量：XINGJI_CHECK_KEEP=1 保留临时目录（含截图）。
"""
from __future__ import annotations

import base64
import json
import os
import select
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CHROME_CANDIDATES = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
]
SPEECH = "我想用日历，因为日历能一眼看出考试冲突。"
DRAW_FRAMES = """
import sys
from PIL import Image, ImageDraw, ImageFont
args = sys.argv[1:]
n = int(args[-1]); texts = args[n:-1]; paths = args[:n]
font = ImageFont.truetype("/System/Library/Fonts/STHeiti Medium.ttc", 56)
small = ImageFont.truetype("/System/Library/Fonts/STHeiti Medium.ttc", 36)
for i, path in enumerate(paths):
    im = Image.new("RGB", (1280, 720), (24, 32, 54)); d = ImageDraw.Draw(im)
    d.rectangle([60, 60, 1220, 660], outline=(90, 120, 200), width=3)
    for k, t in enumerate(texts[i*n:(i+1)*n]):
        d.text((110, 220 + 120*k), t, font=font if k == 0 else small, fill=(255, 255, 255))
    im.save(path)
"""
FFMPEG = shutil.which("ffmpeg") or "/opt/homebrew/bin/ffmpeg"

RESULTS: list[dict] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    RESULTS.append({"name": name, "ok": bool(ok), "detail": detail})
    print(("PASS  " if ok else "FAIL  ") + name + (f"  ->  {detail}" if detail else ""), flush=True)


# ---------------------------------------------------------------------------
# 隔离实例
# ---------------------------------------------------------------------------


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


class Server:
    def __init__(self, data_dir: Path):
        self.base = f"http://127.0.0.1:{free_port()}"
        env = {k: v for k, v in os.environ.items() if k != "XINGJI_RECOGNIZE_STUB"}
        env["XINGJI_DATA"] = str(data_dir)
        env["XINGJI_PORT"] = self.base.rsplit(":", 1)[1]
        self.proc = subprocess.Popen([sys.executable, str(ROOT / "main.py")], cwd=str(ROOT), env=env,
                                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(60):
            try:
                with urllib.request.urlopen(self.base + "/api/health", timeout=1) as r:
                    if r.status == 200:
                        return
            except Exception:
                time.sleep(0.25)
        raise RuntimeError("隔离实例未能启动")

    def call(self, method: str, path: str, body=None, raw: bytes | None = None):
        data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
        headers = {"X-Xingji": "1", "Accept": "application/json"}
        if data is not None:
            headers["Content-Type"] = "application/octet-stream" if raw is not None else "application/json"
        req = urllib.request.Request(self.base + path, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=120) as r:
                return r.status, json.loads(r.read())
        except urllib.error.HTTPError as exc:
            return exc.code, json.loads(exc.read())

    def wait_recognize(self) -> dict:
        while True:
            _, rec = self.call("GET", "/api/recognize")
            if not rec["running"]:
                return rec
            time.sleep(1)

    def stop(self) -> None:
        self.proc.terminate()
        try:
            self.proc.wait(timeout=8)
        except subprocess.TimeoutExpired:
            self.proc.kill()


# ---------------------------------------------------------------------------
# 合成素材（虚构）
# ---------------------------------------------------------------------------


def make_video(work: Path, name: str, lines: list[list[str]] | None) -> Path:
    """生成 14 秒合成视频：系统中文语音 + 画面文字（lines 为空时是纯色画面）。"""
    aiff = work / f"{name}.aiff"
    voices = [v.split()[0] for v in subprocess.run(["say", "-v", "?"], capture_output=True, text=True).stdout.splitlines() if "zh_CN" in v]
    # 优先用可写文件的标准中文语音（Tingting 等）；部分趣味语音无法输出到文件
    order = [v for v in ("Tingting", "Meijia", "Sinji") if v in voices] + voices
    for voice in order:
        subprocess.run(["say", "-v", voice, "-o", str(aiff), SPEECH], check=True, capture_output=True, timeout=60)
        if aiff.is_file() and aiff.stat().st_size > 1000:
            break
    if not aiff.is_file() or aiff.stat().st_size <= 1000:
        raise RuntimeError("系统语音合成不可用，无法生成虚构语音")
    out = work / f"{name}.mp4"
    base = [FFMPEG, "-nostdin", "-v", "error", "-y", "-f", "lavfi", "-i", "color=c=0x182036:s=1280x720:r=25:d=14"]
    if lines:
        # 用系统 Python 的 PIL 画两张带中文文字的静态画面（本机 ffmpeg 未带 drawtext）
        frames = [work / f"{name}_{i}.png" for i in range(len(lines))]
        draw = subprocess.run(
            ["python3", "-c", DRAW_FRAMES, *[str(f) for f in frames], *[t for g in lines for t in g], str(len(frames))],
            capture_output=True, timeout=60,
        )
        if draw.returncode or not all(f.is_file() for f in frames):
            return Path()
        # 输入序号：0=底色画面，1=语音，2..=静态文字画面；每 7 秒切换一张
        filt = ""
        prev = "[0:v]"
        for i in range(len(frames)):
            label = "[v]" if i == len(frames) - 1 else f"[x{i}]"
            filt += f"{prev}[{i + 2}:v]overlay=0:0:enable='gte(t,{i * 7})'{label};"
            prev = label
        cmd = base + ["-i", str(aiff)] + [a for f in frames for a in ("-i", str(f))] + [
            "-filter_complex", filt + "[1:a]apad=pad_dur=14[a]", "-map", "[v]", "-map", "[a]",
            "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-t", "14", str(out)]
    else:
        cmd = base + ["-i", str(aiff), "-filter_complex", "[1:a]apad=pad_dur=14[a]", "-map", "0:v", "-map", "[a]",
                      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-t", "14", str(out)]
    subprocess.run(cmd, check=True, capture_output=True, timeout=180)
    return out


# ---------------------------------------------------------------------------
# 无头 Chrome（CDP 管道）
# ---------------------------------------------------------------------------


class Chrome:
    def __init__(self, profile: Path):
        exe = next((p for p in CHROME_CANDIDATES if Path(p).is_file()), "")
        if not exe:
            raise RuntimeError("未找到本机 Chrome / Edge，无法做界面检查")
        cr, cw = os.pipe()   # Chrome 读 cr
        dr, dw = os.pipe()   # Chrome 写 dw
        self._read = dr
        self._write = cw
        os.set_inheritable(cr, True)
        os.set_inheritable(dw, True)

        def child() -> None:
            os.dup2(cr, 3)
            os.dup2(dw, 4)

        self.proc = subprocess.Popen(
            [exe, "--headless=new", "--remote-debugging-pipe", f"--user-data-dir={profile}",
             "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--window-size=1440,1000",
             "--allow-file-access-from-files", "--disable-gpu", "--no-sandbox", "about:blank"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, pass_fds=(3, 4), preexec_fn=child,
        )
        os.close(cr)
        os.close(dw)
        self._id = 0
        self._buf = bytearray()
        self.errors: list[str] = []
        target = self.send("Target.createTarget", {"url": "about:blank"})["targetId"]
        self.session = self.send("Target.attachToTarget", {"targetId": target, "flatten": True})["sessionId"]
        self.send("Runtime.enable", session=True)
        self.send("Log.enable", session=True)
        self.send("Emulation.setDeviceMetricsOverride", {"width": 1440, "height": 1000, "deviceScaleFactor": 1, "mobile": False}, session=True)

    def _read_msg(self, deadline: float | None = None) -> dict:
        # 一次读取可能同时包含事件和响应：先取缓冲区里已有的消息，再等待新数据
        buf = self._buf
        while True:
            while b"\0" in buf:
                end = buf.index(b"\0")
                msg = json.loads(bytes(buf[:end]).decode("utf-8"))
                del buf[: end + 1]
                return msg
            if deadline is not None:
                left = deadline - time.time()
                if left <= 0 or not select.select([self._read], [], [], left)[0]:
                    raise RuntimeError("等待 Chrome 响应超时")
            chunk = os.read(self._read, 65536)
            if not chunk:
                raise RuntimeError("Chrome 调试管道已关闭")
            buf.extend(chunk)

    def send(self, method: str, params: dict | None = None, session: bool = False) -> dict:
        self._id += 1
        msg = {"id": self._id, "method": method, "params": params or {}}
        if session:
            msg["sessionId"] = self.session
        os.write(self._write, json.dumps(msg).encode("utf-8") + b"\0")
        deadline = time.time() + 60
        while True:
            got = self._read_msg(deadline)
            if got.get("id") == self._id:
                if "error" in got:
                    raise RuntimeError(f"{method}: {got['error']}")
                return got.get("result", {})
            m = got.get("method")
            if m == "Runtime.exceptionThrown":
                self.errors.append(str(got["params"]["exceptionDetails"].get("exception", {}).get("description", ""))[:300])
            elif m == "Log.entryAdded" and got["params"]["entry"].get("level") == "error":
                self.errors.append(str(got["params"]["entry"].get("text", ""))[:300])

    def eval(self, expression: str):
        res = self.send("Runtime.evaluate", {"expression": expression, "returnByValue": True, "awaitPromise": True}, session=True)
        if "exceptionDetails" in res:
            raise RuntimeError(str(res["exceptionDetails"])[:400])
        return res.get("result", {}).get("value")

    def goto(self, url: str) -> None:
        print(f"  … 打开 {url.rsplit('#', 1)[1]}", flush=True)
        # 先离开再进入，确保重新拉取 /api/state（hash 路由不会自动刷新状态）
        self.send("Page.navigate", {"url": "about:blank"}, session=True)
        self.send("Page.navigate", {"url": url}, session=True)
        for _ in range(100):
            if self.eval("document.readyState") == "complete" and self.eval("!!document.querySelector('.app-shell, #root > *')"):
                break
            time.sleep(0.1)
        time.sleep(0.5)

    def wait(self, expression: str, timeout: float = 10.0):
        deadline = time.time() + timeout
        while time.time() < deadline:
            try:
                value = self.eval(expression)
                if value:
                    return value
            except RuntimeError:
                pass
            time.sleep(0.25)
        return None

    def shot(self, path: Path) -> None:
        data = self.send("Page.captureScreenshot", {"format": "png"}, session=True)["data"]
        path.write_bytes(base64.b64decode(data))

    def close(self) -> None:
        self.proc.terminate()
        try:
            self.proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.proc.kill()


TL_NOW = "document.querySelector('.tl-now')?.textContent.trim()"
SET_VALUE = """
(function(kind, value){
  const el = document.querySelector(kind);
  if (!el) return false;
  const owner = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLSelectElement.prototype;
  Object.getOwnPropertyDescriptor(owner, 'value').set.call(el, value);
  el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  return true;
})(%s, %s)
"""


# ---------------------------------------------------------------------------
# 检查项
# ---------------------------------------------------------------------------


def main() -> int:
    keep = os.getenv("XINGJI_CHECK_KEEP") == "1"
    work = Path(tempfile.mkdtemp(prefix="xingji-realrun-"))
    shots = work / "shots"
    shots.mkdir()
    server = None
    chrome = None
    try:
        book = "id,label,definition,keywords,priority\nC01,方案比较,学生对照方案并说明理由,日历|列表,1\n".encode()
        text_video = make_video(work, "fiction_ui", [["学习管家 · 日历视图", "同一天有两门考试，已标红提醒"], ["学习管家 · 设置页面", "提醒方式：日历"]])
        blank_video = make_video(work, "fiction_blank", None)
        check("合成素材", bool(text_video) and bool(blank_video) and text_video.is_file() and blank_video.is_file(),
              f"带文字画面 {text_video.name if text_video else '(生成失败)'}，纯色画面 {blank_video.name if blank_video.is_file() else '(生成失败)'}，均为 14 秒虚构内容")

        server = Server(work / "data")
        check("隔离实例启动（独立临时数据目录，不触碰正式 data/）", True, server.base)
        rec = server.call("GET", "/api/recognize")[1]
        check("真实识别环境探测", True, json.dumps(rec["available"], ensure_ascii=False))

        chrome = Chrome(work / "chrome-profile")
        chrome.send("Page.enable", session=True)

        # ① 仅一条 0–2 秒 SRT：材料预览、播放器、复核卡都应显示 00:00，并可定位
        server.call("POST", "/api/new", {"project": "虚构-零秒字幕", "student": "F01"})
        server.call("POST", "/api/book?name=book.csv", raw=book)
        _, st = server.call("POST", "/api/upload?name=only.srt", raw="1\n00:00:00,000 --> 00:00:02,000\n学生：我想用日历安排复习\n".encode())
        _, st = server.call("POST", "/api/run", {})
        check("① 后端：0–2 秒 SRT 生成 start=0,end=2000 的事件", [(e["start"], e["end"]) for e in st["events"]] == [(0, 2000)], str([(e["start"], e["end"]) for e in st["events"]]))

        chrome.goto(server.base + "/#/sources")
        chrome.wait("[...document.querySelectorAll('button.link-btn')].some(b => b.textContent.trim().startsWith('查看'))")
        chrome.eval("[...document.querySelectorAll('button.link-btn')].find(b => b.textContent.trim().startsWith('查看')).click()")
        chrome.wait("!!document.querySelector('.modal-dialog')")
        times = chrome.eval("[...document.querySelectorAll('.modal-dialog .text-msg-time')].map(n => n.textContent.trim())")
        notime = chrome.eval("[...document.querySelectorAll('.modal-dialog .text-msg-notime')].map(n => n.textContent.trim())")
        chrome.shot(shots / "01_sources_srt.png")
        check("① 材料预览：SRT 条目显示 00:00", times == ["00:00"] and notime == [], f"时间标签 {times}，无时间标签 {notime}")

        chrome.goto(server.base + "/#/review")
        ev_time = chrome.wait("document.querySelector('.ev-time')?.textContent.trim()")
        player_times = chrome.eval("[...document.querySelectorAll('.text-panel .text-msg-time')].map(n => n.textContent.trim())")
        sub = chrome.eval("document.querySelector('.text-panel-sub')?.textContent.trim()")
        chrome.shot(shots / "02_review_srt.png")
        check("① 复核卡与播放器：显示 00:00（不显示「无时间」）", ev_time == "00:00" and player_times == ["00:00"], f"复核卡 {ev_time}，播放器 {player_times}；说明：{sub}")
        check("① 带时间字幕显示时间轴而不是「文字证据顺序」", chrome.eval("!!document.querySelector('.timeline-card') && !document.querySelector('.text-order-card')") is True)
        lane = "document.querySelector('.timeline-card .tl-lane-chat')"
        chrome.eval(f"{{ const r = {lane}.getBoundingClientRect(); {lane}.dispatchEvent(new PointerEvent('pointerdown', {{bubbles:true, clientX: r.right - 5, clientY: r.top + 5}})); }}")
        chrome.wait(f"parseFloat({TL_NOW}) > 1000")
        moved = chrome.eval(TL_NOW)
        chrome.eval("document.querySelector('.text-panel .text-msg').click()")
        back = chrome.wait(f"{TL_NOW}?.startsWith('00:00') && parseFloat({TL_NOW}) < 100")
        check("① 允许定位：点击 0 秒字幕可把游标定位到 00:00", bool(back), f"先拖到 {moved}，再点击字幕后回到 {chrome.eval(TL_NOW)}")

        # ② TXT 无时间：保持原样
        server.call("POST", "/api/new", {"project": "虚构-无时间文本", "student": "F02"})
        server.call("POST", "/api/book?name=book.csv", raw=book)
        server.call("POST", "/api/upload?name=notes.txt", raw="学生：我想选日历，但这句话没有时间戳\n".encode())
        _, st = server.call("POST", "/api/run", {})
        chrome.goto(server.base + "/#/sources")
        chrome.wait("[...document.querySelectorAll('button.link-btn')].some(b => b.textContent.trim().startsWith('查看'))")
        chrome.eval("[...document.querySelectorAll('button.link-btn')].find(b => b.textContent.trim().startsWith('查看')).click()")
        chrome.wait("!!document.querySelector('.modal-dialog')")
        notime = chrome.eval("[...document.querySelectorAll('.modal-dialog .text-msg-notime')].map(n => n.textContent.trim())")
        check("② 材料预览：TXT 无时间条目仍显示「无时间」", notime == ["无时间"], f"标签 {notime}；事件边界 {[(e['start'], e['end']) for e in st['events']]}")
        chrome.goto(server.base + "/#/review")
        ev_time = chrome.wait("document.querySelector('.ev-time')?.textContent.trim()")
        order = chrome.eval("!!document.querySelector('.text-order-card')")
        timeline = chrome.eval("!!document.querySelector('.timeline-card')")
        chrome.shot(shots / "03_review_txt.png")
        check("② 复核页：TXT 无时间保持「无时间」与文字证据顺序，不生成时间轴", ev_time == "无时间" and order and not timeline, f"复核卡 {ev_time}，文字顺序卡 {order}，时间轴 {timeline}")

        # ③ 跨选段字幕：前端按区间重叠校验，可以直接确认
        server.call("POST", "/api/new", {"project": "虚构-跨选段字幕", "student": "F03"})
        server.call("POST", "/api/book?name=book.csv", raw=book)
        server.call("POST", "/api/upload?name=screen.mp4", raw=text_video.read_bytes())
        server.call("POST", "/api/upload?name=sub.srt", raw="1\n00:00:03,000 --> 00:00:06,000\n学生：我想用日历看冲突\n\n2\n00:00:12,000 --> 00:00:14,000\n学生：就选日历\n".encode())
        _, st = server.call("POST", "/api/clip", {"start": 5, "end": 12})
        _, st = server.call("POST", "/api/run", {})
        e01 = next(e for e in st["events"] if e["id"] == "E01")
        chrome.goto(server.base + "/#/review")
        chrome.wait("!!document.querySelector('.rv-confirm')")
        chrome.eval("document.querySelector('.rv-confirm').click()")
        chrome.wait("document.querySelector('.toast, .inline-error, [role=alert]') !== null", 8)
        chrome.shot(shots / "04_review_cross_clip.png")
        _, st = server.call("GET", "/api/state")
        status = next(e["status"] for e in st["events"] if e["id"] == "E01")
        err = chrome.eval("document.querySelector('.review-grid [role=alert], .review-grid .inline-error')?.textContent.trim() || ''")
        check("③ 跨选段字幕（3–6s，选段 5–12s）可在界面直接确认", status == "confirmed", f"事件边界 {e01['start']}–{e01['end']}，状态 {status}，界面报错「{err}」")

        # ④ 真实本机识别（经界面操作）：第 2–12 秒，同时勾选转写与 OCR
        server.call("POST", "/api/new", {"project": "虚构-真实识别", "student": "F04"})
        server.call("POST", "/api/book?name=book.csv", raw=book)
        server.call("POST", "/api/upload?name=recording.mp4", raw=text_video.read_bytes())
        server.call("POST", "/api/clip", {"start": 2, "end": 12})
        chrome.goto(server.base + "/#/runs")
        chrome.wait("[...document.querySelectorAll('.recog-option input')].length === 2")
        boxes = chrome.eval("[...document.querySelectorAll('.recog-option input')].map(i => ({checked: i.checked, disabled: i.disabled}))")
        chrome.eval("[...document.querySelectorAll('.recog-option input')].filter(i => !i.disabled).forEach(i => { if (!i.checked) i.click(); })")
        t0 = time.time()
        chrome.eval("[...document.querySelectorAll('.recog-card button')].find(b => b.textContent.includes('执行本机识别')).click()")
        chrome.wait("document.querySelector('.recog-card .badge-blue, .recog-card .recog-done, .recog-card .inline-error') !== null", 20)
        chrome.wait("!document.querySelector('.recog-card .badge-blue') && document.querySelector('.recog-card .recog-done, .recog-card .inline-error') !== null", 600)
        elapsed = time.time() - t0
        done = chrome.eval("document.querySelector('.recog-card .recog-done')?.textContent.trim() || ''")
        fail = chrome.eval("document.querySelector('.recog-card .inline-error')?.textContent.trim() || ''")
        chrome.shot(shots / "05_runs_real_recognize.png")
        _, st = server.call("GET", "/api/state")
        origins: dict[str, list] = {}
        for e in st["evidence"]:
            origins.setdefault(e["origin"], []).append((e["t"], e["text"][:40]))
        whisper_ok = len(origins.get("whisper", [])) > 0 and all(e["actor"] == "unknown" for e in st["evidence"])
        check("④ 真实运行：界面勾选两类并执行，口述转写有结果且主体为未知", whisper_ok, f"耗时 {elapsed:.1f}s；转写 {origins.get('whisper', [])}")
        ocr_items = origins.get("ocr", [])
        check("④ 真实运行：Mac Vision 屏幕文字识别", bool(ocr_items), f"识别结果 {ocr_items}" if ocr_items else f"界面提示：{fail or done}")
        check("④ 界面提示与实际结果一致", bool(done) and (("未完成" in done) == (not ocr_items)), f"完成提示「{done}」 失败提示「{fail}」")

        # 人工核定：机器证据不能直接确认为学生，改主体并附理由后可以
        chrome.goto(server.base + "/#/review")
        chrome.wait("!!document.querySelector('.rv-confirm')")
        chrome.eval("document.querySelector('.rv-confirm').click()")
        first_err = chrome.wait("document.querySelector('.review-grid .inline-error, .review-grid [role=alert]')?.textContent.trim() || ''", 6)
        chrome.eval("document.querySelector('#review-actor').click()")
        chrome.wait("!!document.querySelector('.choice-menu [role=option]')")
        chrome.eval("[...document.querySelectorAll('.choice-menu [role=option]')].find(el=>el.textContent.trim()==='学生').click()")
        chrome.eval(SET_VALUE % (repr('.review-grid textarea'), repr("回看 00:02–00:12 的画面与语音，确认是学生本人在说")))
        chrome.eval("document.querySelector('.rv-confirm').click()")
        time.sleep(1.2)
        _, st = server.call("GET", "/api/state")
        confirmed = [e["id"] for e in st["events"] if e["status"] == "confirmed"]
        chrome.shot(shots / "06_review_machine_confirmed.png")
        check("④ 人工核定：直接确认被拒，改为学生并填写理由后通过", bool(first_err) and bool(confirmed), f"直接确认提示「{first_err}」；已确认 {confirmed}")

        # ⑤ 真实运行：纯色画面 + 语音（只有声音，没有可识别文字）——验证部分成功 / 无内容提示
        server.call("POST", "/api/new", {"project": "虚构-纯色画面", "student": "F05"})
        server.call("POST", "/api/upload?name=blank.mp4", raw=blank_video.read_bytes())
        server.call("POST", "/api/clip", {"start": 2, "end": 12})
        t0 = time.time()
        server.call("POST", "/api/recognize", {"kinds": ["transcribe", "ocr"]})
        rec = server.wait_recognize()
        _, st = server.call("GET", "/api/state")
        kinds = sorted({e["origin"] for e in st["evidence"]})
        check("⑤ 真实运行：画面无文字时转写结果保留，屏幕识别给出说明", "whisper" in kinds and rec["results"]["ocr"]["ok"] and "未识别到" in rec["results"]["ocr"]["reason"],
              f"耗时 {time.time() - t0:.1f}s；来源 {kinds}；屏幕识别说明「{rec['results']['ocr']['reason']}」；error「{rec['error']}」")

        check("界面无脚本异常", not chrome.errors, "; ".join(chrome.errors[:3]))
        print(f"\n截图与临时数据：{work}")
        return 0 if all(r["ok"] for r in RESULTS) else 1
    finally:
        if not keep:
            if chrome:
                chrome.close()
            if server:
                server.stop()
            shutil.rmtree(work, ignore_errors=True)
        else:
            print(f"已保留临时目录：{work}")


if __name__ == "__main__":
    sys.exit(main())
