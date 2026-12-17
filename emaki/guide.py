"""質問に答える中心部分。

回答の流れ:
  1. 質問文で解説データベースを検索する（search.py）
  2a. Geminiが使える → 今の場面の解説と検索結果を「資料」として渡し、資料に基づいて答えてもらう
      （範囲を選んで質問した場合は、その部分の画像もGeminiに見せる）
  2b. Geminiが使えない → 最も近い想定質問を「このように解釈しました」と示して、その回答を返す
"""
import re
import urllib.request

from .gemini import GeminiError, image_part

THRESHOLD = 0.25   # これ未満の類似度なら「対応していない」と判断する

# どの場面でも使える、よくある抽象的な質問の型 → 今見ている場面の情報で答える
GENERIC_INTENTS = [
    ("situation", re.compile(r"何が起き|なにが起き|どういう場面|どんな場面|何の場面|なんの場面|状況|何してる|何をしている|ここは何|どういう状態"),
     "この場面では何が起きているのですか？"),
    ("highlight", re.compile(r"見どころ|みどころ|注目|ポイント|どこを見れ|見るべき|すごいところ"),
     "この場面の見どころは何ですか？"),
    ("who", re.compile(r"^(この|ここの|ここに)?(場面の)?(人|人物|人たち|登場人物)(は|って)?(誰|だれ)|誰がいる|だれがいる|登場人物"),
     "この場面に登場するのは誰ですか？"),
]

SYSTEM_PROMPT = """あなたは美術館で『信貴山縁起絵巻』の鑑賞を手助けするガイドです。
絵巻を初めて見る人に、今見ている場面を前提として、やさしい日本語で答えてください。

ルール:
- 必ず【資料】に書かれた内容を根拠に答える。資料にないことを推測で断定しない。
- 資料に答えがない場合は「手元の解説には載っていません」と正直に伝え、一般的な知識で補うときは「一般的には〜」と区別する。
- 「この人」「ここ」などの指示語は、【今見ている場面】を指していると解釈する。
- 表示している画像は江戸時代中期の写本（NDL所蔵）で、原本（国宝）とは細部が異なることがある。
- 画像が添付された場合は、画像に見えるものを具体的に説明し、資料の登場人物や出来事と結びつける。
  誰なのか確信が持てないときは「〜の可能性が高い」とぼかす。
- 絵巻の鑑賞と関係のない質問には、鑑賞ガイドとして答えられない旨を短く伝える。
- マークダウンの見出しや表は使わない。強調したい語は **太字** にしてよい。
"""

LENGTH_RULE = {
    "short": "回答は2〜3文、120字程度で簡潔に。",
    "long": "回答は400字程度で、背景や見どころも含めて詳しく。",
}


class Guide:
    def __init__(self, knowledge, searcher, gemini):
        self.k = knowledge
        self.s = searcher
        self.g = gemini

    # ================= 入口 =================
    def answer(self, question, scene_id=None, detail="short", history=None, region=None):
        question = (question or "").strip()
        scene = self.k.scene_by_id.get(scene_id) if scene_id else None
        hits = self.s.search(question, scene_id=scene_id,
                             scene_chars=scene["characters"] if scene else (), top_k=6) if question else []

        region_img = None
        if region:
            region["image_url"] = self._region_url(region)
            if self.g.available:
                region_img = self._download(region["image_url"])

        notice = None
        if self.g.available:
            try:
                text = self._ask_llm(question, scene, hits, detail, history or [], region, region_img)
                return {"mode": "llm", "answer": text, "sources": self._sources(scene, hits),
                        "followups": self._followups(scene, question)}
            except GeminiError as e:
                notice = str(e)   # 失敗したら検索モードで答え、理由を添える

        result = self._answer_by_search(question, scene, hits, detail, region)
        if notice:
            result["notice"] = notice
        return result

    # ================= Gemini モード =================
    def _ask_llm(self, question, scene, hits, detail, history, region, region_img):
        docs = []
        if scene:
            docs.append(self._scene_document(scene))
        for score, ch in hits:
            if score >= 0.12 and ch["body"] not in docs and ch.get("scene_id") != (scene and scene["id"]):
                docs.append(ch["body"])
        docs.append("【作品について】" + self.k.work["summary"] + " " + self.k.work["this_copy"]
                    + " " + self.k.work["how_to_read"])

        where = self._scene_label(scene) if scene else "（場面は未特定。絵巻全体についての質問として扱う）"
        prompt = f"【今見ている場面】{where}\n\n【資料】\n" + "\n\n".join(docs)
        if region:
            prompt += (f"\n\n【選択範囲】鑑賞者が第{region['volume']}巻 第{region['frame']}コマの一部を囲んで質問しています。"
                       "添付画像がその部分です。")
        prompt += f"\n\n【回答の長さ】{LENGTH_RULE.get(detail, LENGTH_RULE['short'])}"
        prompt += f"\n\n【質問】{question or 'この部分には何が描かれていますか？'}"

        contents = []
        for h in history[-6:]:   # 直近3往復だけ会話の流れとして渡す
            role = "user" if h.get("role") == "user" else "model"
            if h.get("text"):
                contents.append({"role": role, "parts": [{"text": h["text"][:800]}]})
        parts = [{"text": prompt}]
        if region_img:
            parts.append(image_part(region_img))
        contents.append({"role": "user", "parts": parts})
        return self.g.generate(SYSTEM_PROMPT, contents, max_tokens=350 if detail == "short" else 900)

    def _scene_document(self, s):
        chars = [self.k.char_by_id[c] for c in s["characters"] if c in self.k.char_by_id]
        lines = [f"【今見ている場面の解説】{self._scene_label(s)}", s["summary"], s["detail"],
                 "見どころ: " + " / ".join(s["look_points"])]
        for c in chars:
            lines.append(f"登場人物 {c['name']}：{c['role']} 見つけ方: {c['how_to_find']}")
        for qa in s["faq"]:
            lines.append(f"Q. {qa['q']} A. {qa['a']} {qa['detail']}")
        return "\n".join(lines)

    # ================= 検索モード（Geminiなし） =================
    def _answer_by_search(self, question, scene, hits, detail, region):
        long = detail == "long"

        # 範囲選択の質問は画像を読めないので、その場所に描かれている主なものを案内する
        if region:
            s = self.k.scene_for_frame(region["volume"], region["frame"])
            return self._region_without_llm(s, long)

        # よくある抽象的な質問（何が起きている？見どころは？）→ 今の場面の情報で答える
        # ただし、今の場面の想定質問に強く一致している場合はそちらを優先する
        strong_here = bool(hits) and hits[0][0] >= 0.5 and scene and hits[0][1].get("scene_id") == scene["id"]
        if scene and not strong_here:
            for intent, pat, label in GENERIC_INTENTS:
                if pat.search(question):
                    own = self._own_faq(scene, intent)
                    if own:
                        return self._from_chunk(own, label, long, hits, scene)
                    return self._from_scene(scene, intent, label, long, hits)

        if not hits or hits[0][0] < THRESHOLD:
            return self._not_found(scene)
        best = hits[0][1]
        label = {"faq": best.get("question"),
                 "character": f"{best['title'].split('（')[0]}とはどんな人物ですか？",
                 "term": f"{best['title'].split('（')[0]}とは何ですか？",
                 "work": "信貴山縁起絵巻はどんな作品ですか？"}.get(best["kind"], best["title"])
        return self._from_chunk(best, label, long, hits, scene)

    def _own_faq(self, scene, intent):
        keys = {"situation": ("何が起き", "どこで"), "highlight": ("見どころ",), "who": ("誰",)}[intent]
        for ch in self.k.chunks:
            if ch["kind"] == "faq" and ch["scene_id"] == scene["id"] and any(k in ch["question"] for k in keys):
                if intent == "who" and not ch["question"].startswith(("座って", "庵の中")):
                    continue
                return ch
        return None

    def _from_scene(self, scene, intent, label, long, hits):
        if intent == "highlight":
            text = "この場面の見どころは、" + "、".join(scene["look_points"]) + "です。"
            if long:
                text += "\n\n" + scene["detail"]
        elif intent == "who":
            chars = [self.k.char_by_id[c] for c in scene["characters"]]
            if chars:
                text = "この場面に登場する主な人物は次のとおりです。\n" + "\n".join(
                    f"・**{c['name']}**：{c['role']}" + (f"（{c['how_to_find']}）" if long else "") for c in chars)
            else:
                text = "この場面は主に風景が描かれていて、特定の登場人物はいません。\n" + scene["summary"]
        else:
            text = scene["summary"] + ("\n\n" + scene["detail"] if long else "")
        return {"mode": "search", "interpreted": label, "answer": text,
                "sources": [{"type": "scene", "id": scene["id"], "title": scene["title"]}],
                "candidates": self._candidates(hits, exclude=None, scene=scene),
                "followups": self._followups(scene, label)}

    def _from_chunk(self, ch, label, long, hits, scene):
        text = ch["long"] if (long and ch.get("long")) else ch.get("short") or ch["body"]
        if long and ch.get("short") and ch["kind"] == "faq":
            text = ch["short"] + "\n\n" + ch["long"]
        res = {"mode": "search", "interpreted": label, "answer": text,
               "sources": [{"type": ch["kind"], "id": ch["id"], "title": ch["title"]}],
               "candidates": self._candidates(hits, exclude=ch, scene=scene),
               "followups": self._followups(scene, label)}
        # 別の場面の想定質問に当たった場合は、その場面へ移動できるようにする
        target = ch.get("scene_id") or ch.get("example_scene")
        if target and (not scene or target != scene["id"]):
            other = self.k.scene_by_id[target]
            res["jump"] = {"scene_id": other["id"], "label": self._scene_label(other)}
        return res

    def _region_without_llm(self, s, long):
        if not s:
            return self._not_found(None)
        chars = [self.k.char_by_id[c] for c in s["characters"]]
        text = (f"選んだ部分は「{s['title']}」の場面です。{s['summary']}")
        if chars:
            text += "\n\nこの辺りに描かれている主な人物：\n" + "\n".join(
                f"・**{c['name']}** … {c['how_to_find']}" for c in chars)
        if long:
            text += "\n\n" + s["detail"]
        text += "\n\n※ 選んだ部分の画像そのものを読み取って答えるには、Gemini APIの設定が必要です。"
        return {"mode": "search", "interpreted": None, "answer": text,
                "sources": [{"type": "scene", "id": s["id"], "title": s["title"]}],
                "candidates": [], "followups": self._followups(s, "")}

    def _not_found(self, scene):
        text = "申し訳ありません。その質問には、手元の解説データベースではうまく答えられませんでした。"
        if scene:
            text += "\nこの場面については、次のような質問に答えられます。"
        return {"mode": "search", "interpreted": None, "answer": text, "sources": [],
                "candidates": [], "followups": self._followups(scene, "", n=4)}

    # ================= 補助 =================
    def _candidates(self, hits, exclude, scene):
        """「もしかしてこちら？」として示す別の解釈"""
        out, seen = [], set()
        top = hits[0][0] if hits else 0
        for score, ch in hits:
            # 一番近い答えと比べて類似度がかなり低いものは候補に出さない
            if ch is exclude or score < max(THRESHOLD + 0.05, top * 0.6) or ch["kind"] != "faq":
                continue
            # 「何が起きている？」のような汎用質問を別の場面から出しても役に立たないので除く
            if scene and ch["scene_id"] != scene["id"] and any(p.search(ch["question"]) for _, p, _ in GENERIC_INTENTS):
                continue
            # いま答えたのと同じ文面の質問（別の場面のもの）は出さない
            if ch["question"] in seen or (exclude and ch["question"] == exclude.get("question")):
                continue
            seen.add(ch["question"])
            out.append({"q": ch["question"], "scene_id": ch["scene_id"],
                        "scene_title": self.k.scene_by_id[ch["scene_id"]]["title"]})
            if len(out) >= 2:
                break
        return out

    def _followups(self, scene, asked, n=3):
        if not scene:
            return ["信貴山縁起絵巻はどんな作品ですか？", "絵巻はどちらから読むのですか？"]
        qs = [qa["q"] for qa in scene["faq"] if qa["q"] != asked]
        return qs[:n]

    def _sources(self, scene, hits):
        src = []
        if scene:
            src.append({"type": "scene", "id": scene["id"], "title": scene["title"]})
        for score, ch in hits[:3]:
            if score >= THRESHOLD and ch["kind"] in ("character", "term", "work"):
                src.append({"type": ch["kind"], "id": ch["id"], "title": ch["title"]})
        return src

    def _scene_label(self, s):
        return (f"第{s['volume']}巻「{self.k.volume_title(s['volume'])}」"
                f"第{s['frames'][0]}〜{s['frames'][1]}コマ『{s['title']}』")

    def _region_url(self, region):
        """選択範囲を切り出すIIIF画像URLを作る（コマはデータベースにあるものだけ許可）"""
        info = self.k.frame_service(int(region["volume"]), int(region["frame"]))
        if not info:
            raise ValueError("不正なコマ番号です")
        service, w, h = info
        clamp = lambda v: max(0.0, min(1.0, float(v)))
        x, y = int(clamp(region["x"]) * w), int(clamp(region["y"]) * h)
        rw = max(32, min(w - x, int(clamp(region["w"]) * w)))
        rh = max(32, min(h - y, int(clamp(region["h"]) * h)))
        return f"{service}/{x},{y},{rw},{rh}/{min(1024, rw)},/0/default.jpg"

    @staticmethod
    def _download(url):
        try:
            with urllib.request.urlopen(url, timeout=30) as res:
                return res.read()
        except Exception:
            return None
