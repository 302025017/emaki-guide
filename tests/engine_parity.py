"""Python版（emaki/guide.py）と JavaScript版（static/engine.js）の回答が一致するか確かめる。
実行: python tests/engine_parity.py   （Node.js が必要）"""
import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from emaki.gemini import Gemini  # noqa: E402
from emaki.guide import Guide  # noqa: E402
from emaki.knowledge import Knowledge  # noqa: E402
from emaki.search import Searcher  # noqa: E402

k = Knowledge()
g = Gemini()
g.api_key = ""
guide = Guide(k, Searcher(k.chunks), g)

questions = ["なんで倉が飛んでるの", "この丸いのなに", "ここで何が起きてる？", "見どころは？", "誰がいるの？",
             "命蓮って誰", "霞って何？", "これって本物？", "誰が描いたの", "今日の天気は", "ラーメンのおすすめは？",
             "同じ人が何人もいるのはなぜ", "大仏ってなに", "天皇はどこ", "褒美はもらった？", "Ｄｏｇ　ＡＢＣ",
             "この後、尼公はどうやって弟を見つけるの？", "車輪みたいなのは何", "絵巻はどちらから読むのですか？"]
for s in k.scenes:
    for qa in s["faq"]:
        questions.append(qa["q"])
        questions += qa.get("aliases", [])[:2]
for c in k.characters:
    questions.append(c["aliases"][0] + "って誰")
for t in k.glossary:
    questions.append(t["aliases"][0] + "とは")

cases = []
for i, q in enumerate(dict.fromkeys(questions)):
    for scene in [None] + [s["id"] for s in k.scenes]:
        cases.append({"q": q, "scene": scene, "detail": "long" if i % 2 else "short"})
for s in k.scenes:
    cases.append({"q": "", "scene": s["id"], "detail": "short",
                  "region": {"volume": s["volume"], "frame": s["frames"][0], "x": .2, "y": .3, "w": .25, "h": .3}})

py = [guide.answer(c["q"], c["scene"], c["detail"], [], dict(c["region"]) if c.get("region") else None) for c in cases]
js = json.loads(subprocess.run(["node", str(ROOT / "tests" / "engine_parity.cjs")], input=json.dumps(cases),
                               capture_output=True, text=True, encoding="utf-8", check=True).stdout)
bad = 0
for c, a, b in zip(cases, py, js):
    a = json.loads(json.dumps(a, ensure_ascii=False))
    if a != b:
        bad += 1
        if bad <= 5:
            print("不一致:", c, "\n  py:", a, "\n  js:", b)
print(f"{len(cases)} 件中 {len(cases) - bad} 件が一致")
sys.exit(1 if bad else 0)
