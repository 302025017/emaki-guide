"""信貴山縁起絵巻 鑑賞支援システム（Webサーバー）

起動:  python app.py   →  ブラウザで http://127.0.0.1:5000 を開く
"""
import os
from pathlib import Path

from flask import Flask, jsonify, request, send_from_directory

from emaki.gemini import Gemini
from emaki.guide import Guide
from emaki.knowledge import Knowledge
from emaki.search import Searcher


def load_dotenv(path=Path(__file__).with_name(".env")):
    """.env ファイル（KEY=VALUE 形式）を環境変数に読み込む"""
    if not path.exists():
        return
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            key, value = line.split("=", 1)
            os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))


load_dotenv()

app = Flask(__name__)
knowledge = Knowledge()
gemini = Gemini()
guide = Guide(knowledge, Searcher(knowledge.chunks), gemini)


@app.route("/")
def index():
    # 画面は static/index.html（GitHub Pages 版と同じファイル）
    return send_from_directory(app.static_folder, "index.html")


@app.get("/api/bootstrap")
def bootstrap():
    """ページを開いたときに一度だけ呼ばれ、絵巻の配置・場面・人物・用語・回答モードを返す"""
    return jsonify(knowledge.public_payload() | {"status": gemini.status()})


@app.get("/api/status")
def status():
    return jsonify(gemini.status())


@app.post("/api/ask")
def ask():
    """質問に答える。会話履歴はブラウザ側で保持して送ってもらう（サーバーは状態を持たない）

    受け取るJSON:
      question : 質問文
      scene_id : 今見ている場面のID（ビューアの表示位置から自動で決まる）
      detail   : "short"（かんたん） / "long"（くわしく）
      history  : [{role: "user"|"assistant", text: "..."}]
      region   : 範囲を選んで質問したとき {volume, frame, x, y, w, h}（x〜hはコマ内の割合 0〜1）
    """
    data = request.get_json(silent=True) or {}
    question = str(data.get("question", ""))[:300]
    region = data.get("region")
    if not question.strip() and not region:
        return jsonify({"error": "質問を入力してください。"}), 400
    if data.get("scene_id") and data["scene_id"] not in knowledge.scene_by_id:
        return jsonify({"error": "不正な場面IDです。"}), 400
    if region is not None:
        try:
            region = {k: float(region[k]) for k in ("x", "y", "w", "h")} | {
                "volume": int(region["volume"]), "frame": int(region["frame"])}
        except (KeyError, TypeError, ValueError):
            return jsonify({"error": "選択範囲の指定が正しくありません。"}), 400
    detail = "long" if data.get("detail") == "long" else "short"
    history = data.get("history") if isinstance(data.get("history"), list) else []

    try:
        result = guide.answer(question, data.get("scene_id"), detail, history, region)
    except ValueError as e:
        return jsonify({"error": str(e)}), 400
    if region:
        result["region_image"] = region.get("image_url")
    result["status"] = gemini.status()
    return jsonify(result)


if __name__ == "__main__":
    print("\n  信貴山縁起絵巻 鑑賞支援システム")
    print("  " + gemini.status()["reason"])
    print("  ブラウザで http://127.0.0.1:5000 を開いてください（終了は Ctrl+C）\n")
    app.run(host="127.0.0.1", port=int(os.environ.get("PORT", 5000)), debug=False)
