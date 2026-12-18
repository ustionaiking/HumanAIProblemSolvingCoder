"""本机录屏处理和导出。分离自动建议与人工复核。"""
import csv
import io
import json
import os
from pathlib import Path
import re
import subprocess as sp
import tempfile
from collections import Counter
import analysis_engine as engine

ROOT = Path(__file__).resolve().parent
DATA = Path(os.environ.get("LAB_DATA", Path.home() / "Library/Application Support/CollabVideoLab"))
CODES = engine.BEHAVIOR_CODES
DIM = dict(zip(CODES, ['协同认知']*3+['协同交互']*3+['协同创造']*2+['协同元认知']*3))
ROLES = ['未知','学生','AI','研究者']
OPTIONS = CODES + ['无法判断','无关']


def model_path():
    for candidate in (os.getenv("WHISPER_MODEL"), ROOT / "models/ggml-large-v3-q5_0.bin",
                      Path.home() / "Documents/Codex/2026-09-01/referenced-chatgpt-conversation-this-is-an/work/models/ggml-large-v3-q5_0.bin"):
        if candidate and Path(candidate).is_file():
            return str(Path(candidate).resolve())
    return ""


def keyframes(video, duration):
    # Scan reduced frames at 1 Hz. These are approximate positions, not human actions.
    proc = sp.run([engine.FFMPEG, "-nostdin", "-v", "info", "-protocol_whitelist", "file,pipe",
                   "-i", str(video), "-an", "-vf", "fps=1,scale=480:-2,select=gt(scene\\,0.004),showinfo",
                   "-f","null","-"], capture_output=True, timeout=7200)
    if proc.returncode:
        raise ValueError("画面变化检测未完成")
    times = [float(t) for t in re.findall(rb'pts_time:([0-9.]+)',proc.stderr)]
    return [0]+[t for t in times if 0 < t < duration]


def ocr(video, duration, progress):
    """Feed time sampled JPEG frames to the local Vision helper."""
    with tempfile.TemporaryDirectory() as tmp:
        exe = Path(tmp)/"screen"
        sp.run(["/usr/bin/swiftc", "-module-cache-path", str(DATA/"SwiftCache"), str(ROOT/"screen.swift"),
                "-o",str(exe)],capture_output=True,timeout=200,check=True)
        frames = [engine.FFMPEG,"-nostdin","-v","error","-protocol_whitelist","file,pipe","-i",str(video),
                  "-vf","fps=1/4:start_time=0:round=up,scale=min(iw\\,1920):-2","-an","-q:v","2","-f","image2pipe","-c:v","mjpeg","-"]
        with sp.Popen(frames, stdout=sp.PIPE,stderr=sp.DEVNULL) as stream, sp.Popen(
                [str(exe)],stdin=sp.PIPE,stdout=sp.PIPE,stderr=sp.DEVNULL) as vision:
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
                            raise RuntimeError("系统文字识别不可用")
                        lines = list(dict.fromkeys(s.strip() for s in json.loads(line) if len(s.strip())>2))
                        text = '\n'.join(s for s in lines if s not in prev)
                        prev = set(lines)
                        if n % 10 == 0:
                            progress(f"屏幕文字识别 · 已检查 {n*4} 秒")
                        if text and n*4 < duration:
                            code, evidence = engine.suggest(text)
                            yield dict(start=n*4000,end=min(round(duration*1000),(n+1)*4000),text=text,
                                       code=code,evidence=evidence,role="未知",source="画面 OCR")
                        n += 1
                if stream.wait() or not n:
                    raise RuntimeError("无法提取画面")
            finally:
                for p in (stream,vision):
                    if p.poll() is None:
                        p.kill()


def process(video, subtitle="", scan=False, progress=print, model=None):
    video = Path(video).resolve()
    if subtitle.strip():
        blocks = re.split(r'\n\s*\n',subtitle.strip().replace('\r',''))
        parsed = engine.parse_srt(subtitle)
        if len(parsed)!=len(blocks) or any(t[0]<0 for t in parsed):
            raise ValueError("SRT 中有无法解析的片段，请校正时间或正文。")
    try:
        out = engine.analyze(str(video),subtitle,model_path() if model is None else model,progress)
    except ValueError as e:
        if "转写失败" not in str(e) and "提取音频失败" not in str(e):
            raise
        out = engine.analyze(str(video),subtitle,"",progress)
        out['warnings'].append("音频转写失败，可重新导入同名 SRT 字幕。")
    dur = out["duration"]
    if dur <= 0:
        raise ValueError("无法确定视频时长")
    progress("定位画面变化")
    try:
        out["changes"] = keyframes(video,dur)
    except (sp.SubprocessError,ValueError):
        out["changes"] = [0]
        out["warnings"].append("画面变化检测未完成")
    rows = out['segments']
    for r in rows:
        r['source'] = '导入字幕' if subtitle.strip() else '语音转写'
    if any(r["end"]>dur*1000+500 for r in rows):
        out["warnings"].append("字幕超出视频时长，请核对视频与字幕是否对应。")
    if scan:
        progress("正在准备画面文字识别")
        try:
            rows.extend(list(ocr(video,dur,progress)))
        except (OSError, RuntimeError, ValueError, sp.SubprocessError):
            out["warnings"].append("未能运行 macOS 文字识别。请回看画面变化，或补充 SRT。")
    out['warnings'] = [w for w in out['warnings'] if "segments" not in w]
    if not rows:
        out["warnings"].append("没有提取到文字。以下时间点只记录画面变化，可手动补写证据。")
        times = out['changes']+[dur]
        for a,b in zip(times,times[1:]):
            rows.append(dict(start=round(a*1000),end=round(b*1000),text='',code='',evidence='',role='未知',source='画面变化'))
    rows.sort(key=lambda r:r["start"])
    for i,r in enumerate(rows):
        r.update(id=f"E{i+1:05d}",humanCode="",note="",status="pending",original=r['text'])
    return out


def dimensions(out):
    return {r['code']:r['group'] for r in out.get('rules',[])} or DIM


def review(out, body):
    row = next((r for r in out['segments'] if r['id']==body.get('id')),None)
    if row is None or body.get("role") not in ROLES:
        raise ValueError("片段或角色无效")
    text = str(body.get("text","")).strip()
    role = body["role"]
    human = body.get("humanCode","") if role=="学生" else ""
    if role=="学生" and (human not in list(dimensions(out))+["无法判断","无关"] or not text):
        raise ValueError("请填写学生行为证据并选择人工码")
    row.update(text=text, role=role, humanCode=human,note=str(body.get('note','')),
               status='pending' if role=='未知' else 'reviewed')
    return row


def stats(out):
    return Counter(r["humanCode"] for r in out['segments'] if r["role"]=="学生"
                   and r["status"]=="reviewed" and r['humanCode'] in dimensions(out))


def export(out, ext):
    if ext == "json":
        return json.dumps(out, ensure_ascii=False,indent=2).encode()
    rows = [['项目','编号','组别','片段','起始毫秒','结束毫秒','来源','原始证据','核对后证据','角色','规则建议','命中原文','人工维度','人工定码','状态','备注']]
    for r in out['segments']:
        rows.append([out.get(k,'') for k in ('title','student','group')]+
                    [r[k] for k in ('id','start','end','source','original','text','role','code','evidence')]+
                    [dimensions(out).get(r['humanCode'],''),r['humanCode'],'已复核' if r['status']=='reviewed' else '待核',r['note']])
    def safe(v):
        return "'"+v if isinstance(v,str) and v.lstrip().startswith(('=','+','-','@')) else v
    data = [[safe(v) for v in row] for row in rows]
    if ext=="csv":
        f=io.StringIO()
        csv.writer(f).writerows(data)
        return f.getvalue().encode('utf-8-sig')
    if ext!="xlsx":
        raise ValueError("不支持的导出格式")
    import openpyxl
    from openpyxl.styles import PatternFill, Font, Alignment
    book=openpyxl.Workbook()
    sheet=book.active
    sheet.title="编码记录"
    for row in data:
        sheet.append(row)
    summary=book.create_sheet("学生已复核频次")
    summary.append(["一级维度","二级码","频次"])
    counts=stats(out)
    for code in dimensions(out):
        summary.append([dimensions(out)[code],code,counts[code]])
    for s in book:
        s.freeze_panes="B2"
        s.auto_filter.ref=s.dimensions
        for col in s.columns:
            s.column_dimensions[col[0].column_letter].width=40 if col[0].column in [1,8,9,16] else 17
            for cell in col:
                cell.alignment=Alignment(vertical='center',wrap_text=True)
                if cell.row==1:
                    cell.fill=PatternFill('solid',fgColor='175A60')
                    cell.font=Font(b=True,color='FFFFFF')
    if out.get('rules'):
        rules=book.create_sheet("本次编码表")
        from codebook import FIELDS
        rules.append(FIELDS)
        for item in out['rules']:
            rules.append([safe('|'.join(v) if isinstance(v,list) else v) for v in
                          (item[k] for k in ('group','code','definition','keywords','exclude','mode','priority','positive','negative'))])
        for col in rules.columns:
            rules.column_dimensions[col[0].column_letter].width=25
        rules.freeze_panes='A2'
    buf=io.BytesIO()
    book.save(buf)
    return buf.getvalue()
