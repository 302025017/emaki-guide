"""Gemini API の呼び出し（公式SDKを使わず、標準ライブラリだけでREST APIを叩く）。

- APIキーは環境変数 GEMINI_API_KEY（.env）から読む。コードやGitには書かない。
- 無料枠の上限（429エラー）に達したら、しばらくGeminiを使わずに検索モードへ切り替える。
"""
import base64
import json
import os
import time
import urllib.error
import urllib.request

API_BASE = "https://generativelanguage.googleapis.com/v1beta/models"
DEFAULT_MODEL = "gemini-3.1-flash-lite"   # 無料枠で使えるモデル。.env の GEMINI_MODEL で変更可
FALLBACK_MODEL = "gemini-flash-latest"    # 上のモデルが廃止された場合の予備


class GeminiError(Exception):
    """Geminiが使えなかったときの例外。message はユーザーに見せてよい日本語。"""


class Gemini:
    def __init__(self):
        self.api_key = os.environ.get("GEMINI_API_KEY", "").strip()
        self.model = os.environ.get("GEMINI_MODEL", DEFAULT_MODEL).strip() or DEFAULT_MODEL
        self.cooldown_until = 0.0     # 無料枠切れのとき、この時刻までGeminiを使わない
        self.last_error = None

    # ---------- 状態 ----------
    @property
    def configured(self):
        return bool(self.api_key)

    @property
    def available(self):
        return self.configured and time.time() >= self.cooldown_until

    def status(self):
        if not self.configured:
            return {"mode": "search", "reason": "APIキー未設定のため、データベース検索で回答します。"}
        if not self.available:
            wait = int(self.cooldown_until - time.time())
            return {"mode": "search", "reason": f"Geminiの利用上限に達したため、約{wait}秒間は検索で回答します。"}
        return {"mode": "llm", "model": self.model, "reason": f"Gemini（{self.model}）で回答します。"}

    # ---------- 呼び出し ----------
    def generate(self, system, contents, max_tokens=900):
        """contents は Gemini 形式の会話リスト。回答テキストを返す。"""
        if not self.available:
            raise GeminiError(self.status()["reason"])
        body = {
            "systemInstruction": {"parts": [{"text": system}]},
            "contents": contents,
            "generationConfig": {"temperature": 0.3, "maxOutputTokens": max_tokens},
        }
        try:
            return self._post(self.model, body)
        except GeminiError as e:
            # モデル名が古くなっていたら予備モデルで1回だけ再試行
            if getattr(e, "code", None) == 404 and self.model != FALLBACK_MODEL:
                self.model = FALLBACK_MODEL
                return self._post(self.model, body)
            raise

    def _post(self, model, body):
        req = urllib.request.Request(
            f"{API_BASE}/{model}:generateContent",
            data=json.dumps(body).encode("utf-8"),
            headers={"Content-Type": "application/json", "x-goog-api-key": self.api_key},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=40) as res:
                data = json.loads(res.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            detail = e.read().decode("utf-8", "replace")[:300]
            err = GeminiError(self._explain(e.code, e.headers.get("Retry-After")))
            err.code = e.code
            self.last_error = f"HTTP {e.code}: {detail}"
            raise err
        except (urllib.error.URLError, TimeoutError) as e:
            self.last_error = str(e)
            raise GeminiError("Geminiに接続できませんでした（ネットワークを確認してください）。")

        try:
            parts = data["candidates"][0]["content"]["parts"]
            text = "".join(p.get("text", "") for p in parts).strip()
        except (KeyError, IndexError):
            text = ""
        if not text:
            raise GeminiError("Geminiから回答が得られませんでした。")
        return text

    def _explain(self, code, retry_after):
        if code == 429:
            wait = int(retry_after) if (retry_after or "").isdigit() else 60
            self.cooldown_until = time.time() + wait
            return "Geminiの無料枠の上限に達しました。しばらく検索モードで回答します。"
        if code in (400, 401, 403):
            return "Gemini APIキーが無効か、権限がありません（.env の GEMINI_API_KEY を確認してください）。"
        if code == 404:
            return f"モデル「{self.model}」が見つかりません（.env の GEMINI_MODEL を確認してください）。"
        return f"Geminiでエラーが発生しました（HTTP {code}）。"


def image_part(jpeg_bytes):
    """画像をGeminiに渡す形式に変換する"""
    return {"inlineData": {"mimeType": "image/jpeg", "data": base64.b64encode(jpeg_bytes).decode("ascii")}}
