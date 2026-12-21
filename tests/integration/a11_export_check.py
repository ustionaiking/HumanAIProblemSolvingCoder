"""A11 五表导出功能测试：虚构样本 + 编码表（一级/二级）+ 多标签双行验证。

隔离运行：独立数据目录、独立端口，不触碰正式数据。
覆盖：
  1. 无确认记录时导出被拒绝（空导出守卫）
  2. 编码表发布（C1 一级 + C1.1/C1.2 二级）并激活到会话
  3. rules 运行 + 复核（双标签 C1.1/C1.2）
  4. xlsx：五张工作表、01 表 21 列、一码一行、双标签两行共用记录编号、
     一级/二级指标列、03 编码体系 3 行、05 项目信息含模型与提示词版本
  5. 导出不含绝对路径
  6. csv（5 个文件打包 zip）与 json 格式
"""
import io
import json
import os
import shutil
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
WORK = Path(tempfile.mkdtemp(prefix="xingji-a11-"))
PORT = 49930

env = dict(os.environ, XINGJI_DATA=str(WORK / "data"), XINGJI_PORT=str(PORT))
proc = subprocess.Popen([str(ROOT / ".venv/bin/python"), str(ROOT / "main.py"), "--no-browser", "--port", str(PORT)],
                        cwd=ROOT, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.STDOUT)
try:
    for _ in range(100):
        try:
            urllib.request.urlopen(f"http://127.0.0.1:{PORT}/api/health", timeout=1)
            break
        except Exception:
            time.sleep(0.15)

    def call(method, path, body=None, raw=None):
        headers = {"X-Xingji": "1", "Accept": "application/json"}
        data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
        if data is not None or method in ("POST", "PUT"):
            headers["X-Request-Id"] = str(time.time_ns())
        if data is not None:
            headers["Content-Type"] = "application/octet-stream" if raw is not None else "application/json"
        req = urllib.request.Request(f"http://127.0.0.1:{PORT}{path}", data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=120) as r:
                payload = r.read()
                try:
                    return r.status, json.loads(payload)
                except Exception:
                    return r.status, payload
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read())

    # ---- 建会话 + 上传虚构材料 ----
    st, v = call("POST", "/api/new", {"project": "A11五表导出测试", "student": "S01", "reviewer_id": "R"})
    assert st == 200, (st, v)
    sid = v["id"]
    project_id = v["project_id"]
    print("session:", sid, "project:", project_id)

    video = WORK / "v.mp4"
    subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=160x90:rate=2:duration=60",
                    "-f", "lavfi", "-i", "sine=frequency=440:duration=60", "-c:v", "libx264", "-preset", "ultrafast",
                    "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(video)], check=True, capture_output=True)
    call("POST", f"/api/v1/sessions/{sid}/media?name=S01.mp4", raw=video.read_bytes())
    srt = """1
00:00:10,000 --> 00:00:14,000
学生：先列出必须实现的功能

2
00:00:20,000 --> 00:00:24,000
学生：我选日历，因为能看到冲突

3
00:00:30,000 --> 00:00:34,000
AI：可以用列表，也可以用日历。
"""
    call("POST", f"/api/v1/sessions/{sid}/media?name=S01.srt", raw=srt.encode())

    # ---- 空导出守卫：无确认记录时 400 ----
    st, v = call("POST", f"/api/v1/sessions/{sid}/coding-exports", {"format": "xlsx"})
    assert st == 400 and "还没有已确认" in v["error"], (st, v)
    print("empty-export-guard OK")

    # ---- 发布编码表：C1 一级 + C1.1/C1.2 二级 ----
    book = [
        {"id": "C1", "label": "信息整理", "definition": "学生对任务信息进行组织与加工",
         "keywords": ["整理", "列出"], "examples": "列出功能清单", "counterexamples": "照抄题目原文"},
        {"id": "C1.1", "parent_id": "C1", "label": "方案比较", "definition": "比较不同方案的优劣并给出选择理由",
         "keywords": ["选", "因为", "对比"], "examples": "我选日历，因为能看到冲突",
         "counterexamples": "直接给出答案未比较"},
        {"id": "C1.2", "parent_id": "C1", "label": "信息筛选", "definition": "从材料中筛选出关键信息",
         "keywords": ["列出", "必须", "关键"], "examples": "先列出必须实现的功能",
         "counterexamples": "复述全部材料"},
    ]
    st, v = call("POST", f"/api/v1/projects/{project_id}/books/preview?name=book.json", raw=json.dumps(book).encode())
    assert st == 200 and v["count"] == 3, (st, v)
    st, v = call("POST", f"/api/v1/projects/{project_id}/books", {"preview_id": v["preview_id"]})
    assert st == 201, (st, v)
    book_version = v["book_version"]
    print("codebook published:", book_version, "codes:", [c["id"] for c in v["codes"]])
    st, v = call("PUT", f"/api/v1/sessions/{sid}/book", {"book_version": book_version, "expected_active_book": None})
    assert st == 200 and v["active_book"] == book_version, (st, v)
    print("codebook activated:", v["active_book"], "affected_events:", v["affected_events"])

    # ---- rules 运行 ----
    st, v = call("POST", f"/api/v1/sessions/{sid}/runs", {"branches": ["rules"], "start_ms": 0, "end_ms": 60000})
    assert st == 202, (st, v)
    st, state = call("GET", "/api/state")
    events = state["events"]
    assert events, "rules 未生成事件"
    print("events:", len(events))

    # ---- 复核第一条：双标签 C1.1 + C1.2（codes 为字符串数组） ----
    first = events[0]
    codes = list(first["codes"]) or ["C1.1"]
    if len(codes) < 2:
        codes = codes + ["C1.2"]
    codes = codes[:2]
    st, v = call("POST", "/api/review", {"id": first["id"], "revision": 0, "status": "confirmed",
                                         "actor": "student", "codes": codes, "note": "已复核双标签"})
    assert st == 200, (st, v)
    print("review OK with codes:", codes)

    # ---- 复核第二条为暂缓 → 进入 04 待复核表 ----
    if len(events) > 1:
        second = events[1]
        st, v = call("POST", "/api/review", {"id": second["id"], "revision": 0, "status": "deferred",
                                             "actor": second["actor"] or "student", "codes": [],
                                             "note": "证据不足暂缓"})
        print("defer second:", st, v.get("error", ""))
        assert st == 200, (st, v)

    # ---- 导出五表（xlsx） ----
    st, v = call("POST", f"/api/v1/sessions/{sid}/coding-exports", {"format": "xlsx"})
    assert st == 201, (st, v)
    print("sheets:", v["sheets"])
    print("rows:", v["rows"])
    assert v["sheets"] == ["01 编码结果", "02 原始证据", "03 编码体系", "04 待复核记录", "05 项目信息"], v["sheets"]
    assert v["rows"]["01 编码结果"] == len(codes), (v["rows"], codes)
    assert v["rows"]["03 编码体系"] == 3, v["rows"]

    # 下载并校验 Excel
    req = urllib.request.Request(f"http://127.0.0.1:{PORT}{v['download']}")
    with urllib.request.urlopen(req, timeout=30) as r:
        content = r.read()
    from openpyxl import load_workbook
    wb = load_workbook(io.BytesIO(content))
    assert wb.sheetnames == ["01 编码结果", "02 原始证据", "03 编码体系", "04 待复核记录", "05 项目信息"], wb.sheetnames
    s1 = list(wb["01 编码结果"].iter_rows(values_only=True))
    assert len(s1[0]) == 21, len(s1[0])
    assert len(s1) == 1 + len(codes), len(s1)
    # 双标签 → 两行共用记录编号（一码一行，Q49）
    if len(codes) == 2:
        assert s1[1][4] == s1[2][4], "双标签两行应共用记录编号"
        assert s1[1][14] == codes[0] and s1[2][14] == codes[1], (s1[1][14], s1[2][14])
        print("multi-label two rows OK:", s1[1][14], s1[2][14])
    # 一级/二级指标列（编码代号为二级码时）
    code_row = next(r for r in s1[1:] if r[14] == "C1.1")
    assert code_row[12] == "信息整理", code_row[12]
    assert code_row[13] == "方案比较", code_row[13]
    print("primary/secondary indicator columns OK:", code_row[12], "/", code_row[13])

    # 03 编码体系：C1.1 行应带父级代号与一级/二级指标
    s3 = list(wb["03 编码体系"].iter_rows(values_only=True))
    c11 = next(r for r in s3[1:] if r[1] == "C1.1")
    assert c11[2] == "C1", c11[2]
    assert c11[3] == "信息整理" and c11[4] == "方案比较", (c11[3], c11[4])
    print("sheet3 hierarchy OK:", c11[1], "parent", c11[2], c11[3], "/", c11[4])

    # 04 待复核：未确认事件进入待复核表
    s4 = list(wb["04 待复核记录"].iter_rows(values_only=True))
    assert len(s4) >= 2, "待复核表应含表头与至少一条记录"
    print("sheet4 pending rows:", len(s4) - 1)

    # 导出不含绝对路径
    all_text = "\n".join(str(c or "") for s in wb for row in s.iter_rows(values_only=True) for c in row)
    assert str(WORK) not in all_text and str(ROOT) not in all_text, "导出含绝对路径"

    # 05 项目信息：模型与提示词版本
    s5 = list(wb["05 项目信息"].iter_rows(values_only=True))
    assert "offline" in str(s5[1][5]) and "v1" in str(s5[1][6]), s5[1]
    print("sheet5 model/prompt recorded OK")

    # ---- CSV 格式（5 个文件打包 zip） ----
    st, v = call("POST", f"/api/v1/sessions/{sid}/coding-exports", {"format": "csv"})
    assert st == 201, (st, v)
    req = urllib.request.Request(f"http://127.0.0.1:{PORT}{v['download']}")
    with urllib.request.urlopen(req, timeout=30) as r:
        z = zipfile.ZipFile(io.BytesIO(r.read()))
    assert len(z.namelist()) == 5, z.namelist()
    print("csv five files OK:", z.namelist())

    # ---- JSON 格式 ----
    st, v = call("POST", f"/api/v1/sessions/{sid}/coding-exports", {"format": "json"})
    assert st == 201, (st, v)
    print("json OK")
    print("ALL A11 CHECKS PASSED")
finally:
    proc.terminate()
    try:
        proc.wait(timeout=10)
    except subprocess.TimeoutExpired:
        proc.kill()
    shutil.rmtree(WORK, ignore_errors=True)
