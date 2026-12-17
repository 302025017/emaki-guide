"""絵巻のコマ写真のつなぎ目を画像照合で計測し、knowledge/layout.json を作り直すツール。

NDLの『志貴山縁起』は、巻物を少しずつずらしながら撮影した写真（コマ）の集まりで、
となり合うコマは2割ほど重なっている。そのままでは一続きの絵巻にならないので、
となり合うコマの「同じ部分」を画像の特徴点（SIFT）で見つけ、どれだけずれているかを測る。

必要なもの（アプリ本体には不要。このツールを動かすときだけ）:
    pip install opencv-python numpy
実行:
    python tools/build_layout.py
"""
import json
import statistics
import urllib.request
from pathlib import Path

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parent.parent
CACHE = ROOT / "tools" / "_thumbs"
THUMB_W = 600

# 巻ごとの設定：NDLの資料ID、表示するコマの範囲（表紙・軸を除く）、紙の上下端（写真の高さに対する割合）
VOLUMES = {
    1: dict(pid="2574276", title="山崎長者の巻（飛倉の巻）", ndl_label="志貴山縁起. [1]", first=3, last=25, band=(0.11, 0.82)),
    2: dict(pid="2574277", title="延喜加持の巻", ndl_label="志貴山縁起. [2]", first=3, last=34, band=(0.075, 0.805)),
    3: dict(pid="2574278", title="尼公の巻", ndl_label="志貴山縁起. [3]", first=3, last=38, band=(0.105, 0.81)),
}


def fetch_json(url):
    with urllib.request.urlopen(url, timeout=30) as r:
        return json.loads(r.read())


def thumb(volume, n, service):
    path = CACHE / f"v{volume}_{n:02d}.jpg"
    if not path.exists():
        CACHE.mkdir(parents=True, exist_ok=True)
        urllib.request.urlretrieve(f"{service}/full/{THUMB_W},/0/default.jpg", path)
    return cv2.imread(str(path), cv2.IMREAD_GRAYSCALE)


def measure_step(img_a, img_b, band):
    """コマA（右）とコマB（左）の横方向のずれを、コマ幅に対する割合で返す。測れなければ None"""
    sift = cv2.SIFT_create(5000)

    def mask(img):
        # 物差しやカラーチャート（毎回同じ位置に写っている）で照合しないよう、紙の部分だけを使う
        m = np.zeros_like(img)
        h = img.shape[0]
        m[int(h * (band[0] + 0.02)):int(h * (band[1] - 0.02)), :] = 255
        return m

    ka, da = sift.detectAndCompute(img_a, mask(img_a))
    kb, db = sift.detectAndCompute(img_b, mask(img_b))
    if da is None or db is None:
        return None
    pairs = cv2.BFMatcher().knnMatch(db, da, k=2)
    good = [p[0] for p in pairs if len(p) == 2 and p[0].distance < 0.7 * p[1].distance]   # 比率テスト
    if len(good) < 8:
        return None
    pb = np.float32([kb[g.queryIdx].pt for g in good])
    pa = np.float32([ka[g.trainIdx].pt for g in good])
    M, inliers = cv2.estimateAffinePartial2D(pb, pa, ransacReprojThreshold=3)   # 外れ値に強い推定
    if M is None or inliers.sum() < 15 or abs(M[1, 2]) > 8:
        return None
    step = -M[0, 2] / THUMB_W
    return step if 0.55 < step < 0.92 else None


def main():
    layout = {}
    for v, c in VOLUMES.items():
        manifest = fetch_json(f"https://dl.ndl.go.jp/api/iiif/{c['pid']}/manifest.json")
        canvases = manifest["sequences"][0]["canvases"]
        W, H = canvases[0]["width"], canvases[0]["height"]
        nums = list(range(c["first"], c["last"] + 1))
        services = {n: canvases[n - 1]["images"][0]["resource"]["service"]["@id"] for n in nums}

        steps = {}
        for a, b in zip(nums, nums[1:]):
            steps[a] = measure_step(thumb(v, a, services[a]), thumb(v, b, services[b]), c["band"])
        ok = [s for s in steps.values() if s]
        median = statistics.median(ok)
        print(f"第{v}巻: {len(ok)}/{len(steps)} か所を計測、中央値 {median:.3f}")

        frames, pos = [], 0.0
        for n in nums:
            f = {"n": n, "service": services[n], "pos": round(pos, 4)}
            if n in steps:
                f["step"] = round(steps[n] or median, 4)   # 測れなかった所は中央値で補う
                pos += f["step"]
            frames.append(f)
        layout[v] = dict(volume=v, pid=c["pid"], title=c["title"], ndl_label=c["ndl_label"],
                         width=W, height=H, band=list(c["band"]), median_step=round(median, 4), frames=frames,
                         ndl_url=f"https://dl.ndl.go.jp/pid/{c['pid']}",
                         manifest=f"https://dl.ndl.go.jp/api/iiif/{c['pid']}/manifest.json")

    out = ROOT / "knowledge" / "layout.json"
    out.write_text(json.dumps(layout, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"{out} を書き出しました")


if __name__ == "__main__":
    main()
