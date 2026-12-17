"""解説データベース（knowledge/*.json）の読み込みと、検索用チャンクの作成。

データはすべて JSON ファイルで管理しているので、解説を追加・修正したいときは
knowledge/ フォルダの JSON を編集するだけでよい（コードの変更は不要）。
"""
import json
from pathlib import Path

KNOWLEDGE_DIR = Path(__file__).resolve().parent.parent / "knowledge"


def _load(name):
    with open(KNOWLEDGE_DIR / name, encoding="utf-8") as f:
        return json.load(f)


class Knowledge:
    def __init__(self):
        self.work = _load("work.json")
        self.scenes = _load("scenes.json")
        self.characters = _load("characters.json")
        self.glossary = _load("glossary.json")
        # JSONのキーは文字列なので int に直す
        self.layout = {int(k): v for k, v in _load("layout.json").items()}

        self.scene_by_id = {s["id"]: s for s in self.scenes}
        self.char_by_id = {c["id"]: c for c in self.characters}
        self.chunks = self._build_chunks()

    # ---------- 場面の特定 ----------
    def scene_for_frame(self, volume, frame):
        """巻とコマ番号から場面を返す（ビューアの表示位置→場面の特定に使う）"""
        for s in self.scenes:
            if s["volume"] == volume and s["frames"][0] <= frame <= s["frames"][1]:
                return s
        return None

    def frame_service(self, volume, frame):
        """IIIF画像サービスURLを返す。存在しないコマなら None（任意URLへのアクセスを防ぐ）"""
        vol = self.layout.get(volume)
        if not vol:
            return None
        for f in vol["frames"]:
            if f["n"] == frame:
                return f["service"], vol["width"], vol["height"]
        return None

    def volume_title(self, volume):
        return self.layout[volume]["title"]

    # ---------- 検索用チャンク ----------
    def _build_chunks(self):
        """検索対象の小さな単位（チャンク）を作る。

        - kind="faq"       : 想定質問と回答（検索モードではこれを答えとして返す）
        - kind="scene"     : 場面の説明
        - kind="character" : 人物の説明
        - kind="term"      : 用語の説明
        - kind="work"      : 作品全体の説明
        match_text は質問文と照合する文字列、body は回答・LLMへの資料として使う文字列。
        """
        chunks = []
        for s in self.scenes:
            vol_title = self.volume_title(s["volume"])
            place = f"第{s['volume']}巻「{vol_title}」第{s['frames'][0]}〜{s['frames'][1]}コマ"
            chunks.append({
                "kind": "scene", "id": s["id"], "scene_id": s["id"],
                "title": s["title"],
                "match_text": " ".join([s["title"], s["summary"], " ".join(s["look_points"])]),
                "body": f"【場面】{place}『{s['title']}』\n{s['summary']}\n{s['detail']}\n見どころ: " + " / ".join(s["look_points"]),
            })
            for i, qa in enumerate(s["faq"]):
                chunks.append({
                    "kind": "faq", "id": f"{s['id']}#q{i}", "scene_id": s["id"],
                    "title": qa["q"],
                    "question": qa["q"],
                    "match_text": " ".join([qa["q"], *qa.get("aliases", [])]),
                    "short": qa["a"], "long": qa["detail"],
                    "body": f"【Q&A：{s['title']}】Q. {qa['q']}\nA. {qa['a']} {qa['detail']}",
                })
        for c in self.characters:
            chunks.append({
                "kind": "character", "id": c["id"], "scene_id": None,
                "title": c["name"],
                "match_text": " ".join([c["name"], *c["aliases"], c["role"]]),
                "literals": [c["name"].split("（")[0], *c["aliases"]],
                "short": f"**{c['name']}**：" + c["role"],
                "long": f"**{c['name']}**：{c['role']}\n\n{c['detail']}\n\n見つけ方：{c['how_to_find']}",
                "body": f"【人物】{c['name']}：{c['role']} {c['detail']} 見つけ方: {c['how_to_find']}",
            })
        for g in self.glossary:
            chunks.append({
                "kind": "term", "id": g["term"], "scene_id": None,
                "title": g["term"],
                "match_text": " ".join([g["term"], *g["aliases"]]),
                "literals": [g["term"].split("（")[0].split("・")[0], *g["aliases"]],
                "short": f"**{g['term']}**は、" + g["text"].split("。")[0] + "。",
                "long": f"**{g['term']}**は、" + g["text"],
                "example_scene": g.get("example_scene"),   # この用語の代表的な場面
                "body": f"【用語】{g['term']}：{g['text']}",
            })
        w = self.work
        chunks.append({
            "kind": "work", "id": "work", "scene_id": None, "title": w["title"],
            "match_text": "信貴山縁起絵巻 作品 概要 いつ作られた 誰が描いた 作者 画家 絵師 描いた人 時代 国宝 三巻 全体 あらすじ どんな話",
            "literals": ["作者", "誰が描いた", "いつ作られ", "あらすじ", "どんな話", "どんな作品"],
            "short": w["summary"], "long": w["detail"] + "\n" + w["this_copy"],
            "body": f"【作品】{w['title']}：{w['summary']} {w['detail']} {w['this_copy']} {w['how_to_read']}",
        })
        return chunks

    # ---------- フロントエンドへ渡すデータ ----------
    def public_payload(self):
        return {
            "work": self.work,
            "layout": self.layout,
            "scenes": [
                {k: s[k] for k in ("id", "volume", "frames", "title", "summary", "look_points", "characters")}
                | {"questions": [qa["q"] for qa in s["faq"]]}
                for s in self.scenes
            ],
            "characters": self.characters,
            "glossary": self.glossary,
        }
