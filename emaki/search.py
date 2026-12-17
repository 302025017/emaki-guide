"""質問文と解説データベースの類似度検索（外部ライブラリ不要・オフラインで動く）。

仕組み：
1. 文章を正規化（全角/半角をそろえ、記号や空白を除く）
2. 「文字2-gram」（2文字ずつ区切った断片）に分解する
     例）「何が起きて」→「何が」「が起」「起き」「きて」
   日本語は単語の区切りが空白で分からないため、2文字ずつに区切る方法がよく使われる。
3. TF-IDF（よく出る断片ほど重みを下げる）でベクトル化し、コサイン類似度（0〜1）を計算
4. 今見ている場面のデータには少しボーナスを加点する
"""
import math
import re
import unicodedata
from collections import Counter

# 「〜ですか」「教えて」など、どの質問にも出てきて意味を持たない部分は取り除く
STOP_PHRASES = [
    "ですか", "ますか", "でしょうか", "のでしょう", "教えてください", "教えて", "ください",
    "について", "とは", "これは", "それは", "この", "その", "あの", "って", "なんですか", "なの",
]
_KANJI_KATA = re.compile(r"[\u4e00-\u9fff\u30a0-\u30ff]")
_PUNCT = re.compile(r"[\s、。，．,.!?！？「」『』（）()【】・…\-ー〜~：:;；\"'“”]+")


def normalize(text):
    text = unicodedata.normalize("NFKC", text or "").lower()
    for p in STOP_PHRASES:
        text = text.replace(p, " ")
    return _PUNCT.sub("", text)


def ngrams(text):
    """文字2-gramに加え、1文字（漢字・カタカナのみ）も使う。
    「霞」のような1文字の言葉でも検索できるようにするため。"""
    t = normalize(text)
    grams = [t[i:i + 2] for i in range(len(t) - 1)]
    grams += ["#" + ch for ch in t if _KANJI_KATA.match(ch)]  # 1文字は印をつけて区別
    return grams


class Searcher:
    def __init__(self, chunks):
        self.chunks = chunks
        docs = [Counter(ngrams(c["match_text"])) for c in chunks]
        df = Counter()
        for d in docs:
            df.update(d.keys())
        n = len(docs)
        self.idf = {g: math.log((n + 1) / (cnt + 1)) + 1 for g, cnt in df.items()}
        self.vecs = [self._weigh(d) for d in docs]

    def _weigh(self, counter):
        vec = {}
        for g, c in counter.items():
            w = (1 + math.log(c)) * self.idf.get(g, 1.0)
            vec[g] = w * (0.5 if g.startswith("#") else 1.0)  # 1文字は重みを半分に
        norm = math.sqrt(sum(v * v for v in vec.values())) or 1.0
        return {g: v / norm for g, v in vec.items()}

    @staticmethod
    def _literal_hit(query, ch):
        q = unicodedata.normalize("NFKC", query)
        short_query = len(normalize(query)) <= 4
        for lit in ch.get("literals", []):
            lit = unicodedata.normalize("NFKC", lit)
            # 1文字の語（「霞」「倉」など）は「霞って何？」のような短い質問のときだけ使う
            if len(lit) >= 2 or (short_query and _KANJI_KATA.match(lit)):
                if lit in q:
                    return True
        return False

    def search(self, query, scene_id=None, scene_chars=(), kinds=None, top_k=5):
        """類似度の高い順に (score, chunk) を返す。score は 0〜1 程度。"""
        q = self._weigh(Counter(ngrams(query)))
        if not q:
            return []
        results = []
        for vec, ch in zip(self.vecs, self.chunks):
            if kinds and ch["kind"] not in kinds:
                continue
            score = sum(w * vec.get(g, 0.0) for g, w in q.items())
            if score <= 0:
                continue
            # 今見ている場面の情報を優先（同じ質問が複数の場面にあるため）
            if scene_id and ch.get("scene_id") == scene_id:
                score += 0.15
            if ch["kind"] == "character" and ch["id"] in scene_chars:
                score += 0.08
            # 人物名や用語がそのまま質問に含まれていたら大きく加点
            if self._literal_hit(query, ch):
                score += 0.3
            results.append((min(score, 1.0), ch))
        results.sort(key=lambda r: r[0], reverse=True)
        return results[:top_k]
