// Python版と JavaScript版（static/engine.js）が同じ答えを返すか確かめるテスト
// 実行: python tests/engine_parity.py   （内部でこのファイルを node で動かす）
const fs = require("fs");
const path = require("path");
const E = require("../static/engine.js");
const dir = path.join(__dirname, "..", "knowledge");
const raw = {};
for (const n of ["work", "scenes", "characters", "glossary", "layout"]) raw[n] = JSON.parse(fs.readFileSync(path.join(dir, n + ".json"), "utf8"));
const k = E.buildKnowledge(raw);
const guide = new E.Guide(k, new E.Searcher(k.chunks), new E.Gemini(null));
const cases = JSON.parse(fs.readFileSync(0, "utf8"));
(async () => {
  const out = [];
  for (const c of cases) out.push(await guide.answer(c.q, c.scene, c.detail, [], c.region ? { ...c.region } : null));
  process.stdout.write(JSON.stringify(out));
})();
