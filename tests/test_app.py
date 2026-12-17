"""動作テスト（Gemini APIキーがなくても実行できる）

実行:  python -m unittest discover tests
Gemini の部分は、本物のAPIの代わりに「偽物の応答」を返すようにして確かめている。
"""
import io
import json
import os
import sys
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
os.environ.pop("GEMINI_API_KEY", None)

import app as webapp  # noqa: E402


class FakeResponse(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def gemini_ok(text):
    body = {"candidates": [{"content": {"parts": [{"text": text}]}}]}
    return FakeResponse(json.dumps(body).encode())


class SearchModeTest(unittest.TestCase):
    """APIキーなし（検索モード）"""

    def setUp(self):
        webapp.gemini.api_key = ""
        self.c = webapp.app.test_client()

    def ask(self, q, scene, **kw):
        return self.c.post("/api/ask", json={"question": q, "scene_id": scene, **kw}).get_json()

    def test_bootstrap(self):
        d = self.c.get("/api/bootstrap").get_json()
        self.assertEqual(d["status"]["mode"], "search")
        self.assertEqual(len(d["layout"]), 3)
        self.assertGreaterEqual(len(d["scenes"]), 28)

    def test_interprets_free_question(self):
        d = self.ask("なんで倉が飛んでるの", "v1-s3")
        self.assertEqual(d["interpreted"], "なぜ蔵が空を飛んでいるのですか？")
        self.assertIn("法力", d["answer"])

    def test_generic_question_uses_current_scene(self):
        d = self.ask("ここで何が起きてる？", "v1-s8")
        self.assertIn("米俵", d["answer"])

    def test_detail_level(self):
        short = self.ask("大仏ってなに", "v3-s6")["answer"]
        long = self.ask("大仏ってなに", "v3-s6", detail="long")["answer"]
        self.assertGreater(len(long), len(short))

    def test_other_scene_offers_jump(self):
        d = self.ask("同じ人が何人もいるのはなぜ", "v1-s3")
        self.assertIn("異時同図", d["answer"])
        self.assertEqual(d["jump"]["scene_id"], "v3-s6")   # 代表例の場面へ移動できる

    def test_unrelated_question(self):
        d = self.ask("ラーメンのおすすめは？", "v2-s2")
        self.assertIsNone(d["interpreted"])
        self.assertIn("答えられません", d["answer"])

    def test_region_without_llm(self):
        d = self.ask("", "v1-s3", region={"volume": 1, "frame": 7, "x": .3, "y": .2, "w": .3, "h": .4})
        self.assertIn("空を飛ぶ倉", d["answer"])
        self.assertTrue(d["region_image"].startswith("https://dl.ndl.go.jp/api/iiif/2574276/R0000007/"))

    def test_bad_input(self):
        self.assertEqual(self.c.post("/api/ask", json={"question": "a", "scene_id": "zzz"}).status_code, 400)
        r = self.c.post("/api/ask", json={"question": "", "region": {"volume": 1, "frame": 99, "x": 0, "y": 0, "w": .1, "h": .1}})
        self.assertEqual(r.status_code, 400)


class GeminiModeTest(unittest.TestCase):
    """APIキーあり（Geminiモード）。本物のAPIは呼ばない"""

    def setUp(self):
        webapp.gemini.api_key = "dummy-key"
        webapp.gemini.cooldown_until = 0
        self.c = webapp.app.test_client()
        self.sent = []

    def tearDown(self):
        webapp.gemini.api_key = ""

    def fake_urlopen(self, responses):
        def _open(req, timeout=None):
            url = req if isinstance(req, str) else req.full_url
            if "dl.ndl.go.jp" in url:                      # 選択範囲の画像
                return FakeResponse(b"\xff\xd8fakejpeg")
            self.sent.append(json.loads(req.data))
            r = responses.pop(0)
            if isinstance(r, Exception):
                raise r
            return r
        return _open

    def test_llm_answer_with_scene_context(self):
        with mock.patch("urllib.request.urlopen", self.fake_urlopen([gemini_ok("長者の倉が飛んでいく場面です。")])):
            d = self.c.post("/api/ask", json={"question": "この人は誰？", "scene_id": "v1-s3"}).get_json()
        self.assertEqual(d["mode"], "llm")
        prompt = self.sent[0]["contents"][-1]["parts"][0]["text"]
        self.assertIn("空を飛ぶ倉と追いかける人々", prompt)      # 今の場面の解説が資料として渡っている
        self.assertIn("この人は誰？", prompt)

    def test_region_sends_image(self):
        with mock.patch("urllib.request.urlopen", self.fake_urlopen([gemini_ok("尼公が描かれています。")])):
            d = self.c.post("/api/ask", json={"question": "", "scene_id": "v3-s6",
                                              "region": {"volume": 3, "frame": 20, "x": .1, "y": .3, "w": .2, "h": .3}}).get_json()
        self.assertEqual(d["mode"], "llm")
        parts = self.sent[0]["contents"][-1]["parts"]
        self.assertEqual(parts[1]["inlineData"]["mimeType"], "image/jpeg")

    def test_rate_limit_falls_back_to_search(self):
        err = urllib.error.HTTPError("u", 429, "Too Many Requests", {"Retry-After": "30"}, io.BytesIO(b"{}"))
        with mock.patch("urllib.request.urlopen", self.fake_urlopen([err])):
            d = self.c.post("/api/ask", json={"question": "なんで倉が飛んでるの", "scene_id": "v1-s3"}).get_json()
        self.assertEqual(d["mode"], "search")
        self.assertIn("無料枠", d["notice"])
        self.assertEqual(d["status"]["mode"], "search")         # しばらく検索モードのまま
        # 待ち時間中はGeminiを呼ばない
        with mock.patch("urllib.request.urlopen", self.fake_urlopen([])):
            d2 = self.c.post("/api/ask", json={"question": "見どころは？", "scene_id": "v1-s3"}).get_json()
        self.assertEqual(d2["mode"], "search")

    def test_bad_key_message(self):
        err = urllib.error.HTTPError("u", 400, "Bad Request", {}, io.BytesIO(b"{}"))
        with mock.patch("urllib.request.urlopen", self.fake_urlopen([err])):
            d = self.c.post("/api/ask", json={"question": "見どころは？", "scene_id": "v1-s3"}).get_json()
        self.assertIn("APIキー", d["notice"])
        self.assertEqual(d["mode"], "search")


if __name__ == "__main__":
    unittest.main()
