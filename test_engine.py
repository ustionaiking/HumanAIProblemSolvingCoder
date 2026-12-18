"""analysis_engine 的虚构单元测试：全部 mock 子进程，不打开真实视频或模型。"""

import json
import os
import tempfile
import unittest
from unittest import mock

import analysis_engine as E


def fake_run_factory(probe=None, decode_error="", decode_code=0, black_log="", silence_log="", srt=""):
    """构造一个替换 E._run 的假函数，按命令关键字返回虚构输出。"""
    if probe is None:
        probe = {
            "format": {"duration": "12.5"},
            "streams": [
                {"codec_type": "video", "width": 1280, "height": 720, "duration": "12.5"},
                {"codec_type": "audio", "duration": "12.5"},
            ],
        }

    def fake_run(cmd, timeout=300):
        tool = os.path.basename(cmd[0])
        if tool == "ffprobe":
            return mock.Mock(returncode=0, stdout=json.dumps(probe), stderr="")
        if tool == "whisper-cli":
            # 找到 -of 指定的输出前缀，写出虚构 SRT。
            out_prefix = cmd[cmd.index("-of") + 1]
            with open(out_prefix + ".srt", "w", encoding="utf-8") as handle:
                handle.write(srt)
            return mock.Mock(returncode=0, stdout="", stderr="")
        if tool == "ffmpeg":
            joined = " ".join(cmd)
            if "blackdetect" in joined:
                return mock.Mock(returncode=0, stdout="", stderr=black_log)
            if "silencedetect" in joined:
                return mock.Mock(returncode=0, stdout="", stderr=silence_log)
            # 纯解码检查
            return mock.Mock(returncode=decode_code, stdout="", stderr=decode_error)
        raise AssertionError("意外命令：" + joined)

    return fake_run


class SuggestTests(unittest.TestCase):
    def test_all_eleven_codes_have_keywords(self):
        samples = {
            "问题分析": "我们先明确问题，比较两种方案的差异。",
            "认知整合": "把两组的结论合起来看，再联系起来解释。",
            "批判评价": "但是这个结论还缺一组对照数据。",
            "任务分配": "你负责整理数据，我负责写解释。",
            "共同理解": "你的意思是只改一个变量，对吗？",
            "协作适应": "那我们改成先列提纲再讨论。",
            "创意组合": "可以把卡片排序和思维导图结合起来。",
            "创意改进": "给这个标题加一个反例，更有说服力。",
            "认知计划": "先估范围，再决定查哪些资料。",
            "认知监测": "我发现第二步的假设还没验证。",
            "策略调节": "这条路走不通，改用反例来检验。",
        }
        for expected, text in samples.items():
            with self.subTest(code=expected):
                code, evidence = E.suggest(text)
                self.assertEqual(code, expected)
                self.assertTrue(evidence)
                self.assertIn(evidence, text)  # 证据是原文连续子串

    def test_unsure_returns_empty(self):
        self.assertEqual(E.suggest("好的。"), ("", ""))
        self.assertEqual(E.suggest(""), ("", ""))
        self.assertEqual(E.suggest(None), ("", ""))

    def test_behavior_codes_count_is_eleven(self):
        self.assertEqual(len(E.BEHAVIOR_CODES), 11)
        self.assertEqual(len(set(E.BEHAVIOR_CODES)), 11)


class ParseSrtTests(unittest.TestCase):
    def test_parse_srt_milliseconds(self):
        srt = (
            "1\n00:00:01,250 --> 00:00:03,500 align:start\n先试，先试\n\n"
            "2\n00:01:02.000 --> 00:01:04.000\n我发现假设还没验证"
        )
        rows = E.parse_srt(srt)
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[0][0], 1250)
        self.assertEqual(rows[0][1], 3500)
        self.assertEqual(rows[1][0], 62000)


class AnalyzeTests(unittest.TestCase):
    def test_analyze_with_srt_returns_serializable_dict(self):
        srt = "1\n00:00:01,250 --> 00:00:03,500\n我们先明确问题，比较两种方案。"
        progress_calls = []
        fake = fake_run_factory()
        with mock.patch.object(E, "_run", side_effect=fake):
            result = E.analyze("/虚构/视频.mp4", srt_text=srt, progress=progress_calls.append)
        json.dumps(result)  # 必须可序列化
        self.assertIsInstance(result["duration"], float)
        self.assertEqual(result["duration"], 12.5)
        self.assertEqual(result["width"], 1280)
        self.assertEqual(result["height"], 720)
        self.assertTrue(result["has_audio"])
        self.assertTrue(progress_calls)
        self.assertIn("分析完成", progress_calls)
        self.assertEqual(len(result["segments"]), 1)
        seg = result["segments"][0]
        self.assertEqual(seg["start"], 1250)
        self.assertEqual(seg["end"], 3500)
        self.assertEqual(seg["role"], "未知")
        self.assertIn(seg["evidence"], seg["text"])

    def test_segments_code_blank_when_unsure(self):
        srt = "1\n00:00:00,000 --> 00:00:01,000\n好的。"
        with mock.patch.object(E, "_run", side_effect=fake_run_factory()):
            result = E.analyze("/虚构/视频.mp4", srt_text=srt)
        self.assertEqual(result["segments"][0]["code"], "")
        self.assertEqual(result["segments"][0]["evidence"], "")

    def test_warnings_for_low_resolution_no_audio_blackout_silence(self):
        probe = {
            "format": {"duration": "5"},
            "streams": [{"codec_type": "video", "width": 320, "height": 240}],
        }
        black_log = "black_start:0.5 black_end:1.5\n"
        silence_log = "silence_start:2.0 silence_end:3.0\n"
        fake = fake_run_factory(probe=probe, black_log=black_log, silence_log=silence_log)
        with mock.patch.object(E, "_run", side_effect=fake):
            result = E.analyze("/虚构/视频.mp4", srt_text="")
        self.assertFalse(result["has_audio"])
        self.assertTrue(any("低分辨率" in w for w in result["warnings"]))
        self.assertTrue(any("音轨" in w for w in result["warnings"]))
        self.assertTrue(any("黑屏" in w for w in result["warnings"]))
        self.assertTrue(any("静音" in w for w in result["warnings"]))
        self.assertEqual(result["blackouts"], [{"start": 0.5, "end": 1.5}])
        self.assertEqual(result["silences"], [{"start": 2.0, "end": 3.0}])

    def test_decode_corruption_raises(self):
        fake = fake_run_factory(decode_error="Invalid data found", decode_code=1)
        with mock.patch.object(E, "_run", side_effect=fake):
            with self.assertRaisesRegex(ValueError, "解码损坏"):
                E.analyze("/虚构/损坏.mp4", srt_text="1\n00:00:00,000 --> 00:00:01,000\n虚构")

    def test_no_video_stream_raises(self):
        probe = {"format": {"duration": "5"}, "streams": [{"codec_type": "audio"}]}
        with mock.patch.object(E, "_run", side_effect=fake_run_factory(probe=probe)):
            with self.assertRaisesRegex(ValueError, "视频流"):
                E.analyze("/虚构/纯音频.mp4", srt_text="")

    def test_whisper_fallback_with_model_and_cleanup(self):
        srt = "1\n00:00:02,000 --> 00:00:04,000\n你负责记录，我来验证。"
        fake = fake_run_factory(srt=srt)
        with mock.patch.object(E, "_run", side_effect=fake):
            result = E.analyze("/虚构/视频.mp4", srt_text="", model="/虚构/model.bin")
        self.assertEqual(len(result["segments"]), 1)
        self.assertEqual(result["segments"][0]["code"], "任务分配")
        # 临时目录已清理（无残留 video-lab-py-* 目录）。
        self.assertFalse(
            any(name.startswith("video-lab-py-") for name in os.listdir(tempfile.gettempdir()))
        )

    def test_whisper_command_flags(self):
        seen = {}
        base_fake = fake_run_factory()  # 负责 ffprobe/ffmpeg 的正常回应

        def capture(cmd, timeout=300):
            tool = os.path.basename(cmd[0])
            if tool == "whisper-cli":
                seen["cmd"] = cmd
                out_prefix = cmd[cmd.index("-of") + 1]
                with open(out_prefix + ".srt", "w", encoding="utf-8") as handle:
                    handle.write("")
                return mock.Mock(returncode=0, stdout="", stderr="")
            return base_fake(cmd, timeout=timeout)

        with mock.patch.object(E, "_run", side_effect=capture):
            E.analyze("/虚构/视频.mp4", srt_text="", model="/虚构/model.bin")
        cmd = seen["cmd"]
        self.assertIn("-ng", cmd)
        self.assertIn("-t", cmd)
        self.assertEqual(cmd[cmd.index("-t") + 1], "4")
        self.assertIn("-l", cmd)
        self.assertEqual(cmd[cmd.index("-l") + 1], "auto")


if __name__ == "__main__":
    unittest.main()
