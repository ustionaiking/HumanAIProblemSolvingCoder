"""行迹 V3 后端端到端接口测试（仅使用临时数据目录与虚构/合成材料）。

运行：.venv/bin/python -m unittest discover -s tests -v
"""
from __future__ import annotations

import io
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request
import zipfile
from pathlib import Path
from unittest import mock

from openpyxl import load_workbook

ROOT = Path(__file__).resolve().parent.parent
FIXTURES = ROOT / "backend" / "fixtures"


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


class ServerProcess:
    def __init__(self, data_dir: str, stub: str = "1"):
        self.data_dir = data_dir
        self.stub = stub
        self.port = _free_port()
        self.base = f"http://127.0.0.1:{self.port}"
        self.proc: subprocess.Popen | None = None

    def start(self) -> None:
        env = dict(os.environ)
        env["XINGJI_DATA"] = self.data_dir
        env["XINGJI_PORT"] = str(self.port)
        # 本机识别用固定桩结果，避免单测依赖真实模型；真实链路由人工实测记录在 docs/reports/workbuddy.md
        env["XINGJI_RECOGNIZE_STUB"] = self.stub
        # 本文件保留旧行迹兼容层的原始验收断言，明确启动旧应用；
        # 统一 schema-v12 应用由 test_v3_acceptance.py 独立验收。
        self.proc = subprocess.Popen(
            [sys.executable, "-m", "uvicorn", "backend.compat:app", "--host", "127.0.0.1", "--port", str(self.port)],
            cwd=str(ROOT),
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        deadline = time.time() + 15
        while time.time() < deadline:
            try:
                with urllib.request.urlopen(self.base + "/api/health", timeout=1) as r:
                    if r.status == 200:
                        return
            except Exception:
                time.sleep(0.15)
        raise RuntimeError("服务未能在 15 秒内启动")

    def stop(self) -> None:
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=8)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(timeout=5)
        self.proc = None

    def call(
        self,
        method: str,
        path: str,
        body=None,
        raw: bytes | None = None,
        hdr: bool = True,
        headers: dict | None = None,
    ):
        data = None
        hdrs = dict(headers or {})
        if hdr:
            hdrs["X-Xingji"] = "1"
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            hdrs["Content-Type"] = "application/json"
        if raw is not None:
            data = raw
            hdrs["Content-Type"] = "application/octet-stream"
        req = urllib.request.Request(self.base + path, data=data, headers=hdrs, method=method)
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                ct = r.headers.get("Content-Type", "")
                payload = r.read()
                if "json" in ct:
                    return r.status, json.loads(payload), {k.lower(): v for k, v in r.headers.items()}
                return r.status, payload, {k.lower(): v for k, v in r.headers.items()}
        except urllib.error.HTTPError as e:
            payload = e.read()
            try:
                parsed = json.loads(payload)
            except Exception:
                parsed = payload
            return e.code, parsed, {k.lower(): v for k, v in e.headers.items()}


def _xlsx_rows(data: bytes) -> dict[str, list[tuple]]:
    wb = load_workbook(io.BytesIO(data))
    try:
        return {ws.title: list(ws.iter_rows(values_only=True)) for ws in wb.worksheets}
    finally:
        wb.close()


class XingjiApiTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.tmp = tempfile.mkdtemp(prefix="xingji-test-")
        cls.server = ServerProcess(cls.tmp)
        cls.server.start()
        cls.media_path = Path(cls.tmp) / "synth.mp4"
        try:
            subprocess.run(
                [
                    shutil.which("ffmpeg") or "/opt/homebrew/bin/ffmpeg",
                    "-nostdin",
                    "-v",
                    "error",
                    "-y",
                    "-f",
                    "lavfi",
                    "-i",
                    "testsrc=size=160x90:rate=10:duration=20",
                    "-f",
                    "lavfi",
                    "-i",
                    "sine=frequency=440:duration=20",
                    "-c:v",
                    "libx264",
                    "-preset",
                    "ultrafast",
                    "-pix_fmt",
                    "yuv420p",
                    "-c:a",
                    "aac",
                    "-shortest",
                    str(cls.media_path),
                ],
                check=True,
                capture_output=True,
                timeout=120,
            )
        except Exception:
            cls.media_path = Path("")

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.stop()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def setUp(self) -> None:
        # 每个用例从全新演示会话开始
        status, state, _ = self.server.call("POST", "/api/demo", {})
        self.assertEqual(status, 200)
        self.demo = state

    def _new_real(self, student: str = "S01", project: str | None = None) -> dict:
        project = project or f"测试项目-{time.time_ns()}"
        status, state, _ = self.server.call("POST", "/api/new", {"project": project, "student": student})
        self.assertEqual(status, 200, state)
        return state

    def _upload_txt(self, name: str, text: str) -> dict:
        status, state, _ = self.server.call("POST", f"/api/upload?name={name}", raw=text.encode("utf-8"))
        self.assertEqual(status, 200, state)
        return state

    def _upload_book(self, name: str, text: str) -> dict:
        status, state, _ = self.server.call("POST", f"/api/book?name={name}", raw=text.encode("utf-8"))
        self.assertEqual(status, 200, state)
        return state

    # ------------------------------------------------------------------
    # 演示样例与导出
    # ------------------------------------------------------------------

    def test_demo_initial_state(self) -> None:
        s = self.demo
        self.assertEqual(s["id"], "demo-s01")
        self.assertTrue(s["demo"])
        self.assertFalse(s["media"])
        self.assertEqual((s["start"], s["end"], s["duration"]), (300.0, 600.0, 1800.0))
        self.assertTrue(s["ready"])
        self.assertEqual([e["id"] for e in s["events"]], ["E01", "E02", "E03"])
        self.assertTrue(all(e["status"] == "pending" and e["revision"] == 0 for e in s["events"]))
        self.assertEqual([b["id"] for b in s["book"]], ["C01", "C02", "C03", "C04"])
        self.assertEqual(len(s["files"]), 3)
        self.assertTrue(all(set(f.keys()) == {"name", "kind", "size"} for f in s["files"]))
        self.assertTrue(any(x["id"] == "demo-s01" for x in s["sessions"]))

    def test_demo_review_and_export_flow(self) -> None:
        # 导出前无已确认记录
        status, err, _ = self.server.call("GET", "/api/export?format=xlsx", hdr=False)
        self.assertEqual(status, 400)
        self.assertIn("还没有已确认", err["error"])

        # 确认 E02、E03
        status, st, _ = self.server.call(
            "POST", "/api/review", {"id": "E02", "actor": "student", "status": "confirmed", "codes": ["C02"], "note": "", "revision": 0}
        )
        self.assertEqual(status, 200, st)
        status, st, _ = self.server.call(
            "POST", "/api/review", {"id": "E03", "actor": "student", "status": "confirmed", "codes": ["C03"], "note": "", "revision": 0}
        )
        self.assertEqual(status, 200, st)
        e2 = next(e for e in st["events"] if e["id"] == "E02")
        self.assertEqual((e2["status"], e2["revision"], e2["final_actor"], e2["final_codes"]), ("confirmed", 1, "student", ["C02"]))

        # Excel 导出：主表 2 行，编码明细 2 行，证据索引 5 行
        status, data, headers = self.server.call("GET", "/api/export?format=xlsx", hdr=False)
        self.assertEqual(status, 200)
        self.assertIn("attachment", headers["content-disposition"])
        sheets = _xlsx_rows(data)
        self.assertEqual(sheets["学生事件表"][1][:7], ("E02", "S01", 372000, 380000, "student", "C02", 3))
        self.assertEqual(sheets["学生事件表"][2][:7], ("E03", "S01", 455000, 474000, "student", "C03", 2))
        self.assertEqual(len(sheets["学生事件表"]), 3)
        self.assertEqual(len(sheets["编码明细"]), 3)
        self.assertEqual(len(sheets["证据索引"]), 6)

        # CSV 压缩包导出
        status, zdata, headers = self.server.call("GET", "/api/export?format=csv", hdr=False)
        self.assertEqual(status, 200)
        zf = zipfile.ZipFile(io.BytesIO(zdata))
        self.assertEqual(set(zf.namelist()), {"学生事件表.csv", "编码明细.csv", "证据索引.csv"})
        text = zf.read("学生事件表.csv").decode("utf-8-sig")
        self.assertIn("E02,S01,372000,380000,student,C02,3", text)
        self.assertIn("E03,S01,455000,474000,student,C03,2", text)

        # E01 只有 AI 证据：排除必须填原因
        status, err, _ = self.server.call(
            "POST", "/api/review", {"id": "E01", "actor": "ai", "status": "excluded", "codes": [], "note": "", "revision": 0}
        )
        self.assertEqual(status, 400)
        self.assertIn("排除", err["error"])
        status, st, _ = self.server.call(
            "POST", "/api/review", {"id": "E01", "actor": "ai", "status": "excluded", "codes": [], "note": "AI 提案，不是学生行为", "revision": 0}
        )
        self.assertEqual(status, 200, st)

        # E02 改为双码：主表仍 2 行，编码明细 3 行；无理由被拒绝
        status, err, _ = self.server.call(
            "POST", "/api/review", {"id": "E02", "actor": "student", "status": "confirmed", "codes": ["C02", "C03"], "note": "", "revision": 1}
        )
        self.assertEqual(status, 400)
        self.assertIn("理由", err["error"])
        status, st, _ = self.server.call(
            "POST", "/api/review", {"id": "E02", "actor": "student", "status": "confirmed", "codes": ["C02", "C03"], "note": "补充测试验证", "revision": 1}
        )
        self.assertEqual(status, 200, st)
        status, data, _ = self.server.call("GET", "/api/export?format=xlsx", hdr=False)
        sheets = _xlsx_rows(data)
        self.assertEqual(len(sheets["学生事件表"]), 3)
        self.assertEqual(len(sheets["编码明细"]), 4)

        # E02 最新修订改为排除后，主表只剩 E03
        status, st, _ = self.server.call(
            "POST", "/api/review", {"id": "E02", "actor": "student", "status": "excluded", "codes": [], "note": "复核后排除", "revision": 2}
        )
        self.assertEqual(status, 200, st)
        status, data, _ = self.server.call("GET", "/api/export?format=xlsx", hdr=False)
        sheets = _xlsx_rows(data)
        self.assertEqual([r[0] for r in sheets["学生事件表"][1:]], ["E03"])

    def test_review_conflicts_and_validation(self) -> None:
        # 旧修订写入 409，且不覆盖
        status, st, _ = self.server.call(
            "POST", "/api/review", {"id": "E02", "actor": "student", "status": "confirmed", "codes": ["C02"], "note": "", "revision": 0}
        )
        self.assertEqual(status, 200)
        status, err, _ = self.server.call(
            "POST", "/api/review", {"id": "E02", "actor": "student", "status": "deferred", "codes": [], "note": "改暂缓", "revision": 0}
        )
        self.assertEqual(status, 409)
        self.assertIn("修订冲突", err["error"])

        # 未定码不能确认
        status, err, _ = self.server.call(
            "POST", "/api/review", {"id": "E03", "actor": "student", "status": "confirmed", "codes": [], "note": "", "revision": 0}
        )
        self.assertEqual(status, 400)
        # 未知编码不能确认
        status, err, _ = self.server.call(
            "POST", "/api/review", {"id": "E03", "actor": "student", "status": "confirmed", "codes": ["C99"], "note": "", "revision": 0}
        )
        self.assertEqual(status, 400)
        # 改主体但无理由被拒绝；改主体为 AI 不能确认
        status, err, _ = self.server.call(
            "POST", "/api/review", {"id": "E03", "actor": "ai", "status": "confirmed", "codes": ["C03"], "note": "", "revision": 0}
        )
        self.assertEqual(status, 400)
        # AI 证据的事件不能确认为学生行为
        status, err, _ = self.server.call(
            "POST", "/api/review", {"id": "E01", "actor": "student", "status": "confirmed", "codes": ["C02"], "note": "试图确认为学生", "revision": 0}
        )
        self.assertEqual(status, 400)
        self.assertIn("AI", err["error"])
        # 暂缓可无最终码
        status, st, _ = self.server.call(
            "POST", "/api/review", {"id": "E03", "actor": "student", "status": "deferred", "codes": [], "note": "", "revision": 0}
        )
        self.assertEqual(status, 200, st)
        e3 = next(e for e in st["events"] if e["id"] == "E03")
        self.assertEqual((e3["status"], e3["final_codes"], e3["revision"]), ("deferred", [], 1))

    def test_demo_blocks_material_writes(self) -> None:
        status, err, _ = self.server.call("POST", "/api/upload?name=real.txt", raw=b"hello")
        self.assertEqual(status, 400)
        self.assertIn("演示", err["error"])
        csv_text = (FIXTURES / "book.csv").read_bytes()
        status, err, _ = self.server.call("POST", "/api/book?name=book.csv", raw=csv_text)
        self.assertEqual(status, 400)
        # 选段改变后演示候选清空；改回 05:00–10:00 恢复固定候选
        status, st, _ = self.server.call("POST", "/api/clip", {"start": 0, "end": 300})
        self.assertEqual(status, 200, st)
        self.assertEqual(st["events"], [])
        status, err, _ = self.server.call("POST", "/api/run", {})
        self.assertEqual(status, 400)
        status, st, _ = self.server.call("POST", "/api/clip", {"start": 300, "end": 600})
        self.assertEqual(status, 200, st)
        self.assertEqual([e["id"] for e in st["events"]], ["E01", "E02", "E03"])

    def test_demo_manual_add_and_template(self) -> None:
        # 选段外补录被拒绝
        status, err, _ = self.server.call(
            "POST", "/api/add", {"start": 100, "end": 110, "text": "选段外的补录", "actor": "student"}
        )
        self.assertEqual(status, 400)
        # 选段内补录
        status, st, _ = self.server.call(
            "POST", "/api/add", {"start": 420, "end": 428, "text": "学生主动复述了取舍理由。", "actor": "student"}
        )
        self.assertEqual(status, 200, st)
        self.assertEqual(len(st["events"]), 4)
        new_event = st["events"][-1]
        self.assertEqual(new_event["id"], "E04")
        self.assertEqual((new_event["start"], new_event["end"], new_event["actor"], new_event["status"]), (420000, 428000, "student", "pending"))
        self.assertEqual(len(new_event["refs"]), 1)
        ref = next(e for e in st["evidence"] if e["id"] == new_event["refs"][0])
        self.assertEqual(ref["text"], "学生主动复述了取舍理由。")
        # 补录事件人工定码后可确认并导出
        status, st, _ = self.server.call(
            "POST", "/api/review", {"id": "E04", "actor": "student", "status": "confirmed", "codes": ["C04"], "note": "人工补录定码", "revision": 0}
        )
        self.assertEqual(status, 200, st)
        status, data, _ = self.server.call("GET", "/api/export?format=xlsx", hdr=False)
        sheets = _xlsx_rows(data)
        self.assertEqual([r[0] for r in sheets["学生事件表"][1:]], ["E04"])

        # 模板可下载且为有效 xlsx
        status, data, headers = self.server.call("GET", "/api/template", hdr=False)
        self.assertEqual(status, 200)
        sheets = _xlsx_rows(data)
        self.assertIn("编码表", sheets)

    # ------------------------------------------------------------------
    # 真实会话：材料、选段、初筛、复核、导出、重启保留
    # ------------------------------------------------------------------

    def test_real_session_full_flow(self) -> None:
        st = self._new_real()
        self.assertFalse(st["demo"])
        self.assertFalse(st["media"])
        self.assertEqual(st["duration"], 0)
        self.assertEqual(st["book"], [])
        self.assertFalse(st["ready"])

        # 未导入编码表时运行被拒绝
        status, err, _ = self.server.call("POST", "/api/run", {})
        self.assertEqual(status, 400)

        st = self._upload_txt(
            "S01_chat.txt",
            "[00:02] 学生：列表要逐条翻，我想一眼看出考试冲突。\n"
            "[00:05] AI：可以用列表，也可以放进日历。\n"
            "[00:08] 学生：用日历吧，同一天有两门就标红。\n",
        )
        self.assertEqual(
            [(e["id"], e["actor"], e["t"]) for e in st["evidence"]],
            [("D01", "student", 2000), ("D02", "ai", 5000), ("D03", "student", 8000)],
        )
        st = self._upload_txt(
            "S01_sub.srt",
            "1\n00:00:12,000 --> 00:00:15,000\n学生：已经录入两科，确实标红了。\n\n"
            "2\n00:00:16,500 --> 00:00:18,000\n我准备测试一下。\n",
        )
        kinds = [(e["id"], e["kind"], e["actor"], e["t"]) for e in st["evidence"][3:]]
        self.assertEqual(kinds, [("A01", "audio", "student", 12000), ("A02", "audio", "unknown", 16500)])

        # 不支持的扩展名 / 空文件
        status, err, _ = self.server.call("POST", "/api/upload?name=evil.exe", raw=b"x")
        self.assertEqual(status, 400)
        status, err, _ = self.server.call("POST", "/api/upload?name=empty.txt", raw=b"")
        self.assertEqual(status, 400)

        if not self.media_path or not self.media_path.is_file():
            self.skipTest("本机 ffmpeg 不可用，跳过媒体上传用例")
        raw = self.media_path.read_bytes()
        # 路径穿越文件名会被规范化为纯文件名
        status, st, _ = self.server.call("POST", "/api/upload?name=..%2F..%2FS01_screen.mp4", raw=raw)
        self.assertEqual(status, 200, st)
        self.assertEqual(st["files"][-1]["name"], "S01_screen.mp4")
        self.assertTrue(st["media"])
        self.assertAlmostEqual(st["duration"], 20.0, delta=0.5)
        # 同一会话第二个录屏被拒绝
        status, err, _ = self.server.call("POST", "/api/upload?name=second.mp4", raw=raw)
        self.assertEqual(status, 400)
        # 同名文件被拒绝
        status, err, _ = self.server.call("POST", "/api/upload?name=S01_chat.txt", raw=b"a")
        self.assertEqual(status, 400)

        # 选段校验
        for body in ({"start": -1, "end": 5}, {"start": 5, "end": 5}, {"start": 0, "end": 25}, {"start": 0, "end": 601}):
            status, err, _ = self.server.call("POST", "/api/clip", body)
            self.assertEqual(status, 400, body)
        status, st, _ = self.server.call("POST", "/api/clip", {"start": 0, "end": 10})
        self.assertEqual(status, 200, st)
        self.assertEqual((st["start"], st["end"]), (0.0, 10.0))
        self.assertFalse(st["ready"])

        # 导入带关键词的编码表（CSV）
        book_csv = (
            "id,label,definition,inclusion_guidance,exclusion_guidance,examples,counterexamples,keywords,exclude,priority,mode\n"
            "C01,需求规划,明确目标并安排操作次序,明确目标和步骤,只复述题目,先整理课程再设计日历,做个工具,整理|规划,随便,1,任一\n"
            "C02,方案比较,比较两种方案并说明依据,明确差异且解释取舍,只有AI列出选项,列表要逐条翻所以用日历,就选第一个,列表|日历|方案,就选第一个,2,任一\n"
            "C03,测试验证,执行测试并检查结果,有操作与检查结果,只提出测试意向,已录入两科并确认标红,我准备测试,标红|测试|录入两科,我准备测试,2,任一\n"
        )
        st = self._upload_book("book.csv", book_csv)
        self.assertEqual([b["id"] for b in st["book"]], ["C01", "C02", "C03"])
        self.assertTrue(st["ready"])

        # 重复编号的编码表被拒绝，且不影响当前编码表
        bad_book = "id,label,definition\nC01,A,定义\nC01,B,定义\n"
        status, err, _ = self.server.call("POST", "/api/book?name=bad.csv", raw=bad_book.encode("utf-8"))
        self.assertEqual(status, 400)
        self.assertIn("重复", err["error"])
        status, st_after, _ = self.server.call("GET", "/api/state", hdr=False)
        self.assertEqual([b["id"] for b in st_after["book"]], ["C01", "C02", "C03"])

        # 运行本段文字规则初筛
        status, st, _ = self.server.call("POST", "/api/run", {})
        self.assertEqual(status, 200, st)
        events = {e["id"]: e for e in st["events"]}
        self.assertEqual(len(events), 3)
        e1 = events["E01"]
        self.assertEqual((e1["actor"], e1["codes"], e1["refs"], e1["start"], e1["end"]), ("student", ["C02"], ["D01"], 2000, 7000))
        e2 = events["E02"]
        self.assertEqual((e2["actor"], e2["codes"], e2["refs"]), ("ai", ["C02"], ["D02"]))
        # D03 同时命中同优先级 C02 / C03 → 冲突待复核，不自动定码
        e3 = events["E03"]
        self.assertEqual((e3["codes"], e3["refs"]), ([], ["D03"]))
        # A01/A02 在选段 10 秒之外，不进入候选
        self.assertNotIn("A01", {r for e in st["events"] for r in e["refs"]})
        # 本机裁片已生成
        clip_files = list((Path(self.tmp) / "sessions" / st["id"] / "clips").glob("clip_0_10000.mp4"))
        self.assertEqual(len(clip_files), 1)
        self.assertGreater(clip_files[0].stat().st_size, 0)

        # 确认 E01
        status, st, _ = self.server.call(
            "POST", "/api/review", {"id": "E01", "actor": "student", "status": "confirmed", "codes": ["C02"], "note": "", "revision": 0}
        )
        self.assertEqual(status, 200, st)
        # E03 冲突事件：先暂缓
        status, st, _ = self.server.call(
            "POST", "/api/review", {"id": "E03", "actor": "student", "status": "deferred", "codes": [], "note": "同优先级冲突，待人工核对", "revision": 0}
        )
        self.assertEqual(status, 200, st)

        # 媒体 Range 读取
        req = urllib.request.Request(self.server.base + f"/api/media?session={st['id']}", headers={"Range": "bytes=0-1023"})
        with urllib.request.urlopen(req, timeout=15) as r:
            body = r.read()
            self.assertEqual(r.status, 206)
            self.assertEqual(len(body), 1024)
            self.assertEqual(r.headers.get("Content-Range"), f"bytes 0-1023/{len(raw)}")
            self.assertEqual(r.headers.get("Content-Type"), "video/mp4")
        req = urllib.request.Request(self.server.base + f"/api/media?session={st['id']}", headers={"Range": "bytes=999999999-"})
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            urllib.request.urlopen(req, timeout=15)
        self.assertEqual(ctx.exception.code, 416)
        status, err, _ = self.server.call("GET", "/api/media?session=demo-s01", hdr=False)
        self.assertEqual(status, 404)

        # 导出只含已确认学生事件
        status, data, _ = self.server.call("GET", "/api/export?format=xlsx", hdr=False)
        sheets = _xlsx_rows(data)
        self.assertEqual([r[0] for r in sheets["学生事件表"][1:]], ["E01"])
        self.assertEqual(sheets["学生事件表"][1][:7], ("E01", "S01", 2000, 7000, "student", "C02", 1))
        self.assertEqual(sheets["学生事件表"][1][8], "v1")

        # 重启服务后状态保留
        self.server.stop()
        self.server.start()
        status, st2, _ = self.server.call("GET", "/api/state", hdr=False)
        self.assertEqual(status, 200)
        self.assertEqual(st2["id"], st["id"])
        self.assertEqual([b["id"] for b in st2["book"]], ["C01", "C02", "C03"])
        e1b = next(e for e in st2["events"] if e["id"] == "E01")
        self.assertEqual((e1b["status"], e1b["final_codes"], e1b["revision"]), ("confirmed", ["C02"], 1))
        self.assertTrue(st2["media"])
        status, data, _ = self.server.call("GET", "/api/export?format=xlsx", hdr=False)
        self.assertEqual([r[0] for r in _xlsx_rows(data)["学生事件表"][1:]], ["E01"])

    def test_untimed_text_only_flow(self) -> None:
        st = self._new_real(student="S02")
        self.assertEqual(st["duration"], 0)
        st = self._upload_txt(
            "S02_chat.txt",
            "学生：列表要逐条翻，我想一眼看出考试冲突。\nAI：可以用列表，也可以放进日历。\n学生：用日历吧，同一天有两门就标红。\n",
        )
        self.assertEqual([(e["id"], e["actor"], e["t"]) for e in st["evidence"]], [("D01", "student", 0), ("D02", "ai", 0), ("D03", "student", 0)])
        # 导入无关键词的示例编码表（与 fixtures/book.csv 一致）
        st = self._upload_book("book.csv", (FIXTURES / "book.csv").read_text(encoding="utf-8"))
        self.assertEqual(len(st["book"]), 4)
        self.assertTrue(st["ready"])
        # 无关键词：为每条文字证据生成待人工定码的候选（不伪造时间戳）
        status, st, _ = self.server.call("POST", "/api/run", {})
        self.assertEqual(status, 200, st)
        self.assertEqual(len(st["events"]), 3)
        self.assertTrue(all(e["start"] == 0 and e["end"] == 0 and e["codes"] == [] for e in st["events"]))
        # AI 证据事件不能直接确认
        status, err, _ = self.server.call(
            "POST", "/api/review", {"id": "E02", "actor": "student", "status": "confirmed", "codes": ["C02"], "note": "理由", "revision": 0}
        )
        self.assertEqual(status, 400)
        # 学生证据事件：定码并确认
        status, st, _ = self.server.call(
            "POST", "/api/review", {"id": "E01", "actor": "student", "status": "confirmed", "codes": ["C02"], "note": "人工定码", "revision": 0}
        )
        self.assertEqual(status, 200, st)
        e1 = next(e for e in st["events"] if e["id"] == "E01")
        self.assertEqual((e1["status"], e1["final_codes"]), ("confirmed", ["C02"]))
        # 导出中无时间事件的 start_ms / end_ms 为空，不生成虚假时间戳
        status, zdata, _ = self.server.call("GET", "/api/export?format=csv", hdr=False)
        self.assertEqual(status, 200)
        zf = zipfile.ZipFile(io.BytesIO(zdata))
        lines = zf.read("学生事件表.csv").decode("utf-8-sig").strip().splitlines()
        self.assertEqual(len(lines), 2)
        self.assertIn("E01,S02,,,student,C02,1", lines[1])

    def test_untimed_unknown_actor_can_be_reassigned_with_reason(self) -> None:
        st = self._new_real(student="S03")
        st = self._upload_txt("S03_chat.txt", "列表要逐条翻，我想一眼看出考试冲突。\n")
        self.assertEqual(st["evidence"][0]["actor"], "unknown")
        st = self._upload_book("book.csv", (FIXTURES / "book.csv").read_text(encoding="utf-8"))
        status, st, _ = self.server.call("POST", "/api/run", {})
        self.assertEqual(status, 200, st)
        eid = st["events"][0]["id"]
        # 不写理由改主体被拒绝
        status, err, _ = self.server.call(
            "POST", "/api/review", {"id": eid, "actor": "student", "status": "confirmed", "codes": ["C02"], "note": "", "revision": 0}
        )
        self.assertEqual(status, 400)
        # 写理由后可确认
        status, st, _ = self.server.call(
            "POST", "/api/review", {"id": eid, "actor": "student", "status": "confirmed", "codes": ["C02"], "note": "结合材料上下文判断为学生发言", "revision": 0}
        )
        self.assertEqual(status, 200, st)
        ev = next(e for e in st["events"] if e["id"] == eid)
        self.assertEqual((ev["final_actor"], ev["final_codes"]), ("student", ["C02"]))

    # ------------------------------------------------------------------
    # 验收反馈 02：零秒定位、跨选段字幕边界、AI 归因、本机识别
    # ------------------------------------------------------------------

    BOOK_KW = "id,label,definition,keywords,priority\nC01,方案比较,学生对照方案并说明理由,日历|列表,1\n"

    def _wait_recognize(self) -> dict:
        deadline = time.time() + 20
        while time.time() < deadline:
            status, rec, _ = self.server.call("GET", "/api/recognize", hdr=False)
            self.assertEqual(status, 200, rec)
            if not rec["running"]:
                return rec
            time.sleep(0.15)
        self.fail("本机识别未在 20 秒内结束")

    def test_srt_zero_second_is_valid_position(self) -> None:
        self._new_real(student="S20")
        st = self._upload_book("book.csv", self.BOOK_KW)
        st = self._upload_txt(
            "only.srt",
            "1\n00:00:00,000 --> 00:00:02,000\n学生：选日历。\n\n2\n00:00:05,000 --> 00:00:08,000\n我想用日历看冲突。\n",
        )
        self.assertEqual([(e["kind"], e["actor"], e["t"], e["dur"]) for e in st["evidence"]], [("audio", "student", 0, 2000), ("audio", "unknown", 5000, 3000)])
        status, st, _ = self.server.call("POST", "/api/run", {})
        self.assertEqual(status, 200, st)
        self.assertEqual([(e["id"], e["start"], e["end"], e["actor"]) for e in st["events"]], [("E01", 0, 2000, "student"), ("E02", 5000, 8000, "unknown")])
        # 零秒事件可以确认，导出保留 0 / 2000 而不是空白
        status, st, _ = self.server.call("POST", "/api/review", {"id": "E01", "actor": "student", "status": "confirmed", "codes": ["C01"], "note": "", "revision": 0})
        self.assertEqual(status, 200, st)
        status, data, _ = self.server.call("GET", "/api/export?format=xlsx", hdr=False)
        self.assertEqual(status, 200)
        rows = _xlsx_rows(data)["学生事件表"]
        self.assertEqual([r[0] for r in rows[1:]], ["E01"])
        self.assertEqual((rows[1][2], rows[1][3]), (0, 2000))
        # 纯文本无时间仍然是无时间事件（start=end=0），与零秒定位区分
        st = self._upload_txt("plain.txt", "学生：我想选日历，但这句话没有时间戳\n")
        status, st, _ = self.server.call("POST", "/api/run", {})
        self.assertEqual(status, 200, st)
        plain = next(e for e in st["events"] if e["refs"] == ["D01"])
        self.assertEqual((plain["start"], plain["end"]), (0, 0))

    def test_subtitle_clip_boundary_and_ai_attribution(self) -> None:
        if not self.media_path or not self.media_path.is_file():
            self.skipTest("本机 ffmpeg 不可用，跳过媒体用例")
        self._new_real(student="S21")
        self._upload_book("book.csv", self.BOOK_KW)
        status, st, _ = self.server.call("POST", "/api/upload?name=screen.mp4", raw=self.media_path.read_bytes())
        self.assertEqual(status, 200, st)
        st = self._upload_txt(
            "sub.srt",
            "1\n00:00:03,000 --> 00:00:06,000\n学生：我想用日历看冲突\n\n"
            "2\n00:00:06,000 --> 00:00:08,000\n学生：就选日历\n\n"
            "3\n00:00:14,000 --> 00:00:16,000\nAI：好的，已切换到日历\n\n"
            "4\n00:00:16,000 --> 00:00:18,000\n学生：日历\n",
        )
        status, st, _ = self.server.call("POST", "/api/clip", {"start": 5, "end": 15})
        self.assertEqual(status, 200, st)
        status, st, _ = self.server.call("POST", "/api/run", {})
        self.assertEqual(status, 200, st)
        got = [(e["id"], e["start"], e["end"], e["actor"], e["refs"]) for e in st["events"]]
        # 跨入选段的字幕（3–6s）保留并裁到选段内；选段结束前的 AI 字幕保留；选段外（16–18s）不生成
        self.assertEqual(
            got,
            [("E01", 5000, 6000, "student", ["A01"]), ("E02", 6000, 8000, "student", ["A02"]), ("E03", 14000, 15000, "ai", ["A03"])],
        )
        # 跨边界证据（起点 3000 在事件外）可以确认
        status, st, _ = self.server.call("POST", "/api/review", {"id": "E01", "actor": "student", "status": "confirmed", "codes": ["C01"], "note": "", "revision": 0})
        self.assertEqual(status, 200, st)
        # AI 归因的事件不能确认为学生（即使附理由也不行）：只能排除（需原因）或暂缓
        for note in ("", "回看画面确认是学生在说话"):
            status, err, _ = self.server.call("POST", "/api/review", {"id": "E03", "actor": "student", "status": "confirmed", "codes": ["C01"], "note": note, "revision": 0})
            self.assertEqual(status, 400)
            self.assertIn("AI", err["error"])
        status, err, _ = self.server.call("POST", "/api/review", {"id": "E03", "actor": "ai", "status": "excluded", "codes": [], "note": "", "revision": 0})
        self.assertEqual(status, 400)
        status, st, _ = self.server.call("POST", "/api/review", {"id": "E03", "actor": "ai", "status": "excluded", "codes": [], "note": "AI 回复不是学生行为", "revision": 0})
        self.assertEqual(status, 200, st)
        # 重新运行：已复核记录保留，不重复生成候选
        status, st, _ = self.server.call("POST", "/api/run", {})
        self.assertEqual(status, 200, st)
        self.assertEqual([(e["id"], e["status"]) for e in st["events"] if e["status"] != "pending"], [("E01", "confirmed"), ("E03", "excluded")])
        self.assertEqual([e["refs"] for e in st["events"] if e["status"] == "pending"], [["A02"]])
        self.assertEqual(len(st["evidence"]), 4)

    def test_recognize_clip_only_and_unknown_actor(self) -> None:
        if not self.media_path or not self.media_path.is_file():
            self.skipTest("本机 ffmpeg 不可用，跳过媒体用例")
        # 演示会话不允许识别
        status, err, _ = self.server.call("POST", "/api/recognize", {"kinds": ["transcribe"]})
        self.assertEqual(status, 400)
        # 未选段不允许识别
        self._new_real(student="S22")
        status, err, _ = self.server.call("POST", "/api/recognize", {"kinds": ["transcribe"]})
        self.assertEqual(status, 400)
        self.assertIn("选段", err["error"])
        self._upload_book("book.csv", self.BOOK_KW)
        status, st, _ = self.server.call("POST", "/api/upload?name=screen.mp4", raw=self.media_path.read_bytes())
        self.assertEqual(status, 200, st)
        status, st, _ = self.server.call("POST", "/api/clip", {"start": 5, "end": 15})
        self.assertEqual(status, 200, st)
        status, rec, _ = self.server.call("POST", "/api/recognize", {"kinds": ["transcribe", "ocr"]})
        self.assertEqual(status, 200, rec)
        self.assertTrue(rec["running"])
        rec = self._wait_recognize()
        self.assertEqual(rec["error"], "", rec)
        self.assertEqual(rec["added"], 3)
        status, st, _ = self.server.call("GET", "/api/state", hdr=False)
        machine = [(e["origin"], e["kind"], e["actor"], e["t"], e["dur"]) for e in st["evidence"]]
        # 时间已换算为原片毫秒（裁片 5s 起）；机器证据主体一律 unknown
        self.assertEqual(machine, [("whisper", "audio", "unknown", 5000, 2000), ("whisper", "audio", "unknown", 7000, 2000), ("ocr", "screen", "unknown", 5000, 4000)])
        self.assertEqual([(e["id"], e["actor"], e["start"]) for e in st["events"]], [("E01", "unknown", 5000), ("E02", "unknown", 7000), ("E03", "unknown", 5000)])
        self.assertIn("机器识别", st["events"][0]["reason"])
        # 机器建议不能直接确认为学生
        status, err, _ = self.server.call("POST", "/api/review", {"id": "E01", "actor": "student", "status": "confirmed", "codes": ["C01"], "note": "", "revision": 0})
        self.assertEqual(status, 400)
        self.assertIn("理由", err["error"])
        status, st, _ = self.server.call("POST", "/api/review", {"id": "E01", "actor": "student", "status": "confirmed", "codes": ["C01"], "note": "回看 00:05 画面与语音，确认是学生本人", "revision": 0})
        self.assertEqual(status, 200, st)
        # 重复识别：已复核记录保留，未复核候选被替换
        status, rec, _ = self.server.call("POST", "/api/recognize", {"kinds": ["transcribe"]})
        self.assertEqual(status, 200, rec)
        rec = self._wait_recognize()
        self.assertEqual(rec["error"], "")
        status, st, _ = self.server.call("GET", "/api/state", hdr=False)
        self.assertEqual([(e["id"], e["status"]) for e in st["events"] if e["status"] != "pending"], [("E01", "confirmed")])
        self.assertEqual(len([e for e in st["events"] if e["status"] == "pending"]), 3)
        self.assertEqual(len([e for e in st["evidence"] if e["origin"] == "whisper"]), 3)  # 旧 1 条被已复核事件引用 + 新 2 条

        # 只有录音：OCR 明确提示不可用，转写仍可执行
        self._new_real(student="S23")
        wav = Path(self.tmp) / "tone.wav"
        subprocess.run(
            [shutil.which("ffmpeg") or "/opt/homebrew/bin/ffmpeg", "-nostdin", "-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=12", str(wav)],
            check=True,
            capture_output=True,
            timeout=60,
        )
        status, st, _ = self.server.call("POST", "/api/upload?name=voice.wav", raw=wav.read_bytes())
        self.assertEqual(status, 200, st)
        status, st, _ = self.server.call("POST", "/api/clip", {"start": 0, "end": 10})
        self.assertEqual(status, 200, st)
        status, err, _ = self.server.call("POST", "/api/recognize", {"kinds": ["ocr"]})
        self.assertEqual(status, 400)
        self.assertIn("没有画面", err["error"])
        status, rec, _ = self.server.call("POST", "/api/recognize", {"kinds": ["transcribe"]})
        self.assertEqual(status, 200, rec)
        rec = self._wait_recognize()
        self.assertEqual(rec["error"], "", rec)
        status, st, _ = self.server.call("GET", "/api/state", hdr=False)
        self.assertEqual([(e["origin"], e["t"]) for e in st["evidence"]], [("whisper", 0), ("whisper", 2000)])

    def test_protocol_errors(self) -> None:
        # 缺少 X-Xingji 请求头
        status, err, _ = self.server.call("POST", "/api/clip", {"start": 0, "end": 10}, hdr=False)
        self.assertEqual(status, 400)
        self.assertIn("X-Xingji", err["error"])
        # 未知会话
        status, err, _ = self.server.call("POST", "/api/switch", {"id": "nope"})
        self.assertEqual(status, 404)
        # 非法 JSON
        status, err, _ = self.server.call(
            "POST", "/api/new", raw=b"{not json", headers={"Content-Type": "application/json", "X-Xingji": "1"}
        )
        self.assertEqual(status, 400)
        # 重名会话
        st = self._new_real(student="S09", project="重名项目")
        status, err, _ = self.server.call("POST", "/api/new", {"project": "重名项目", "student": "S09"})
        self.assertEqual(status, 400)
        self.assertIn("已存在", err["error"])
        # 空值新建
        status, err, _ = self.server.call("POST", "/api/new", {"project": "", "student": "S10"})
        self.assertEqual(status, 400)
        # 未知导出格式
        status, err, _ = self.server.call("GET", "/api/export?format=pdf", hdr=False)
        self.assertEqual(status, 400)
        # 未知接口返回 JSON 错误
        status, err, _ = self.server.call("GET", "/api/does-not-exist", hdr=False)
        self.assertEqual(status, 404)
        self.assertIn("error", err)
        # 切换回会话
        status, st, _ = self.server.call("POST", "/api/switch", {"id": st["id"]})
        self.assertEqual(status, 200)
        # 首页静态文件可访问
        req = urllib.request.Request(self.server.base + "/", headers={"Accept": "text/html"})
        with urllib.request.urlopen(req, timeout=10) as r:
            html = r.read().decode("utf-8")
            self.assertIn('<div id="root">', html)


if __name__ == "__main__":
    unittest.main(verbosity=2)


class RecognizePartialFailureTests(unittest.TestCase):
    """模拟测试：用测试桩让屏幕识别第二次失败，验证部分成功时保留成功来源、不动失败来源的既有证据。

    这里不调用真实 Whisper / Vision；真实链路见 tests/integration/real_run_check.py 与 docs/reports/workbuddy.md 的实测记录。
    """

    @classmethod
    def setUpClass(cls) -> None:
        cls.tmp = tempfile.mkdtemp(prefix="xingji-partial-")
        cls.server = ServerProcess(cls.tmp, stub="ocr-fail-second")
        cls.server.start()
        cls.media_path = Path(cls.tmp) / "synth.mp4"
        subprocess.run(
            [shutil.which("ffmpeg") or "/opt/homebrew/bin/ffmpeg", "-nostdin", "-v", "error", "-y",
             "-f", "lavfi", "-i", "testsrc=size=160x90:rate=10:duration=20",
             "-f", "lavfi", "-i", "sine=frequency=440:duration=20",
             "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(cls.media_path)],
            check=True, capture_output=True, timeout=120,
        )

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.stop()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def _wait_recognize(self) -> dict:
        deadline = time.time() + 20
        while time.time() < deadline:
            status, rec, _ = self.server.call("GET", "/api/recognize", hdr=False)
            self.assertEqual(status, 200, rec)
            if not rec["running"]:
                return rec
            time.sleep(0.15)
        self.fail("本机识别未在 20 秒内结束")

    def test_transcribe_kept_when_ocr_fails(self) -> None:
        status, st, _ = self.server.call("POST", "/api/new", {"project": "虚构-部分失败", "student": "P01"})
        self.assertEqual(status, 200, st)
        status, st, _ = self.server.call("POST", "/api/upload?name=screen.mp4", raw=self.media_path.read_bytes())
        self.assertEqual(status, 200, st)
        status, st, _ = self.server.call("POST", "/api/clip", {"start": 2, "end": 12})
        self.assertEqual(status, 200, st)

        # 第一轮：屏幕识别成功，留下既有画面证据
        status, rec, _ = self.server.call("POST", "/api/recognize", {"kinds": ["ocr"]})
        self.assertEqual(status, 200, rec)
        rec = self._wait_recognize()
        self.assertEqual(rec["error"], "", rec)
        self.assertTrue(rec["results"]["ocr"]["ok"], rec)
        status, st, _ = self.server.call("GET", "/api/state", hdr=False)
        ocr_before = [e for e in st["evidence"] if e["origin"] == "ocr"]
        self.assertEqual(len(ocr_before), 1)

        # 第二轮：同时勾选两类，屏幕识别失败、口述转写成功
        status, rec, _ = self.server.call("POST", "/api/recognize", {"kinds": ["transcribe", "ocr"]})
        self.assertEqual(status, 200, rec)
        rec = self._wait_recognize()
        self.assertTrue(rec["results"]["transcribe"]["ok"], rec)
        self.assertEqual(rec["results"]["transcribe"]["added"], 2)
        self.assertFalse(rec["results"]["ocr"]["ok"], rec)
        self.assertIn("屏幕文字识别", rec["error"])
        self.assertIn("手工补录", rec["error"])
        self.assertEqual(rec["added"], 2)
        self.assertEqual(rec["stage"], "本机识别部分完成")

        status, st, _ = self.server.call("GET", "/api/state", hdr=False)
        origins = sorted(e["origin"] for e in st["evidence"])
        # 转写结果已保留；失败来源的既有画面证据原样保留
        self.assertEqual(origins, ["ocr", "whisper", "whisper"])
        ocr_after = [e for e in st["evidence"] if e["origin"] == "ocr"]
        self.assertEqual(ocr_after, ocr_before)
        whisper = [(e["actor"], e["t"]) for e in st["evidence"] if e["origin"] == "whisper"]
        self.assertEqual(whisper, [("unknown", 2000), ("unknown", 4000)])

        # 全部失败时：不新增、不覆盖，说明失败原因
        status, rec, _ = self.server.call("POST", "/api/recognize", {"kinds": ["ocr"]})
        self.assertEqual(status, 200, rec)
        rec = self._wait_recognize()
        self.assertEqual(rec["added"], 0)
        self.assertIn("屏幕文字识别失败", rec["error"])
        status, st, _ = self.server.call("GET", "/api/state", hdr=False)
        self.assertEqual(sorted(e["origin"] for e in st["evidence"]), ["ocr", "whisper", "whisper"])


class WhisperCpuFallbackTests(unittest.TestCase):
    """回归 05：GPU 失败回退 CPU 时，-ng 不能插在 -m 与模型路径之间（否则模型路径被解析成 -ng）。

    纯模拟：替换子进程调用点，不运行真实的 ffmpeg / whisper-cli。
    """

    def test_cpu_fallback_keeps_model_path_next_to_m(self) -> None:
        sys.path.insert(0, str(ROOT))
        from backend.integrations import local_media

        model = "/fake/models/ggml-test.bin"
        calls: list[list[str]] = []

        def fake_run(cmd, timeout=7200):
            cmd = list(cmd)
            calls.append(cmd)
            if cmd[0] == local_media.WHISPER:
                base = cmd[cmd.index("-of") + 1]
                Path(base + ".srt").write_text("1\n00:00:00,000 --> 00:00:01,000\n测试\n", encoding="utf-8")
                # 不带 -ng 的 GPU 模式模拟失败，逼出 CPU 回退
                return subprocess.CompletedProcess(cmd, 1 if "-ng" not in cmd else 0, "", "")
            return subprocess.CompletedProcess(cmd, 0, "", "")

        with mock.patch.object(local_media, "_run", fake_run), mock.patch.object(local_media, "model_path", return_value=model):
            srt = local_media._whisper_srt("/fake/clip.mp4", model)

        self.assertIn("测试", srt)
        self.assertEqual(len(calls), 3, calls)
        gpu, cpu = calls[1], calls[2]
        self.assertEqual(gpu[0], local_media.WHISPER)
        self.assertEqual(gpu[1:3], ["-m", model])
        self.assertNotIn("-ng", gpu)
        # 回退命令：-ng 在前，-m 仍与模型路径相邻，其余参数与 GPU 模式一致
        self.assertEqual(cpu, [local_media.WHISPER, "-ng"] + gpu[1:])
        self.assertEqual(cpu[cpu.index("-m") + 1], model)
        self.assertLess(cpu.index("-ng"), cpu.index("-m"))

