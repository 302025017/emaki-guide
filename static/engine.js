/* ブラウザだけで動く回答エンジン（GitHub Pages 版で使用）
 *
 * Flask 版のサーバー処理（emaki/knowledge.py・search.py・guide.py・gemini.py）を
 * JavaScript に移植したもの。処理の流れ・数値はPython版と同じにしてあり、
 * tests/engine_parity.mjs で「両方が同じ答えを返すか」を確かめている。
 *
 * Gemini APIキーは、使う人それぞれが自分のキーを入力し、その人のブラウザ（localStorage）にだけ保存する。
 */
(function (root) {
  "use strict";

  // ======================= knowledge.py =======================
  function buildKnowledge(raw) {
    const k = {
      work: raw.work, scenes: raw.scenes, characters: raw.characters, glossary: raw.glossary,
      layout: raw.layout,
    };
    k.sceneById = Object.fromEntries(k.scenes.map((s) => [s.id, s]));
    k.charById = Object.fromEntries(k.characters.map((c) => [c.id, c]));
    k.volumeTitle = (v) => k.layout[v].title;
    k.sceneForFrame = (volume, frame) =>
      k.scenes.find((s) => s.volume === volume && s.frames[0] <= frame && frame <= s.frames[1]) || null;
    k.frameService = (volume, frame) => {
      const vol = k.layout[volume];
      if (!vol) return null;
      const f = vol.frames.find((f) => f.n === frame);
      return f ? [f.service, vol.width, vol.height] : null;
    };

    const chunks = [];
    for (const s of k.scenes) {
      const place = `第${s.volume}巻「${k.volumeTitle(s.volume)}」第${s.frames[0]}〜${s.frames[1]}コマ`;
      chunks.push({
        kind: "scene", id: s.id, scene_id: s.id, title: s.title,
        match_text: [s.title, s.summary, s.look_points.join(" ")].join(" "),
        body: `【場面】${place}『${s.title}』\n${s.summary}\n${s.detail}\n見どころ: ` + s.look_points.join(" / "),
      });
      s.faq.forEach((qa, i) => chunks.push({
        kind: "faq", id: `${s.id}#q${i}`, scene_id: s.id, title: qa.q, question: qa.q,
        match_text: [qa.q, ...(qa.aliases || [])].join(" "),
        short: qa.a, long: qa.detail,
        body: `【Q&A：${s.title}】Q. ${qa.q}\nA. ${qa.a} ${qa.detail}`,
      }));
    }
    for (const c of k.characters) {
      chunks.push({
        kind: "character", id: c.id, scene_id: null, title: c.name,
        match_text: [c.name, ...c.aliases, c.role].join(" "),
        literals: [c.name.split("（")[0], ...c.aliases],
        short: `**${c.name}**：` + c.role,
        long: `**${c.name}**：${c.role}\n\n${c.detail}\n\n見つけ方：${c.how_to_find}`,
        body: `【人物】${c.name}：${c.role} ${c.detail} 見つけ方: ${c.how_to_find}`,
      });
    }
    for (const g of k.glossary) {
      chunks.push({
        kind: "term", id: g.term, scene_id: null, title: g.term,
        match_text: [g.term, ...g.aliases].join(" "),
        literals: [g.term.split("（")[0].split("・")[0], ...g.aliases],
        short: `**${g.term}**は、` + g.text.split("。")[0] + "。",
        long: `**${g.term}**は、` + g.text,
        example_scene: g.example_scene || null,
        body: `【用語】${g.term}：${g.text}`,
      });
    }
    const w = k.work;
    chunks.push({
      kind: "work", id: "work", scene_id: null, title: w.title,
      match_text: "信貴山縁起絵巻 作品 概要 いつ作られた 誰が描いた 作者 画家 絵師 描いた人 時代 国宝 三巻 全体 あらすじ どんな話",
      literals: ["作者", "誰が描いた", "いつ作られ", "あらすじ", "どんな話", "どんな作品"],
      short: w.summary, long: w.detail + "\n" + w.this_copy,
      body: `【作品】${w.title}：${w.summary} ${w.detail} ${w.this_copy} ${w.how_to_read}`,
    });
    k.chunks = chunks;

    k.publicPayload = () => ({
      work: k.work, layout: k.layout, characters: k.characters, glossary: k.glossary,
      scenes: k.scenes.map((s) => ({
        id: s.id, volume: s.volume, frames: s.frames, title: s.title, summary: s.summary,
        look_points: s.look_points, characters: s.characters, questions: s.faq.map((qa) => qa.q),
      })),
    });
    return k;
  }

  // ======================= search.py =======================
  const STOP_PHRASES = ["ですか", "ますか", "でしょうか", "のでしょう", "教えてください", "教えて", "ください",
    "について", "とは", "これは", "それは", "この", "その", "あの", "って", "なんですか", "なの"];
  const KANJI_KATA = /[\u4e00-\u9fff\u30a0-\u30ff]/;
  const PUNCT = /[\s、。，．,.!?！？「」『』（）()【】・…\-ー〜~：:;；"'“”]+/g;

  function normalize(text) {
    let t = (text || "").normalize("NFKC").toLowerCase();
    for (const p of STOP_PHRASES) t = t.split(p).join(" ");
    return t.replace(PUNCT, "");
  }
  function ngrams(text) {
    const t = [...normalize(text)];
    const grams = [];
    for (let i = 0; i < t.length - 1; i++) grams.push(t[i] + t[i + 1]);
    for (const ch of t) if (KANJI_KATA.test(ch)) grams.push("#" + ch);
    return grams;
  }
  function counter(arr) {
    const m = new Map();
    for (const x of arr) m.set(x, (m.get(x) || 0) + 1);
    return m;
  }

  class Searcher {
    constructor(chunks) {
      this.chunks = chunks;
      const docs = chunks.map((c) => counter(ngrams(c.match_text)));
      const df = new Map();
      for (const d of docs) for (const g of d.keys()) df.set(g, (df.get(g) || 0) + 1);
      const n = docs.length;
      this.idf = new Map([...df].map(([g, cnt]) => [g, Math.log((n + 1) / (cnt + 1)) + 1]));
      this.vecs = docs.map((d) => this.weigh(d));
    }
    weigh(cnt) {
      const vec = new Map();
      for (const [g, c] of cnt) {
        const w = (1 + Math.log(c)) * (this.idf.get(g) ?? 1.0);
        vec.set(g, w * (g.startsWith("#") ? 0.5 : 1.0));
      }
      const norm = Math.sqrt([...vec.values()].reduce((a, v) => a + v * v, 0)) || 1.0;
      for (const [g, v] of vec) vec.set(g, v / norm);
      return vec;
    }
    static literalHit(query, ch) {
      const q = query.normalize("NFKC");
      const shortQuery = [...normalize(query)].length <= 4;
      for (let lit of ch.literals || []) {
        lit = lit.normalize("NFKC");
        if ([...lit].length >= 2 || (shortQuery && KANJI_KATA.test(lit))) {
          if (q.includes(lit)) return true;
        }
      }
      return false;
    }
    search(query, sceneId = null, sceneChars = [], topK = 5) {
      const q = this.weigh(counter(ngrams(query)));
      if (!q.size) return [];
      const results = [];
      this.chunks.forEach((ch, i) => {
        const vec = this.vecs[i];
        let score = 0;
        for (const [g, w] of q) score += w * (vec.get(g) || 0);
        if (score <= 0) return;
        if (sceneId && ch.scene_id === sceneId) score += 0.15;
        if (ch.kind === "character" && sceneChars.includes(ch.id)) score += 0.08;
        if (Searcher.literalHit(query, ch)) score += 0.3;
        results.push([Math.min(score, 1.0), ch]);
      });
      results.sort((a, b) => b[0] - a[0]);
      return results.slice(0, topK);
    }
  }

  // ======================= gemini.py =======================
  const API_BASE = "https://generativelanguage.googleapis.com/v1beta/models";
  const DEFAULT_MODEL = "gemini-3.1-flash-lite";
  const FALLBACK_MODEL = "gemini-flash-latest";

  class GeminiError extends Error {}

  class Gemini {
    constructor(storage) {
      this.storage = storage;   // localStorage（キーをこのブラウザにだけ保存）
      this.cooldownUntil = 0;
    }
    get apiKey() { return this._get("emaki.geminiKey"); }
    get model() { return this._get("emaki.geminiModel") || DEFAULT_MODEL; }
    set model(v) { this._set("emaki.geminiModel", v); }
    _get(k) { try { return (this.storage && this.storage.getItem(k)) || ""; } catch (e) { return ""; } }
    _set(k, v) { try { v ? this.storage.setItem(k, v) : this.storage.removeItem(k); } catch (e) { /* 保存できない環境 */ } }
    saveSettings(key, model) {
      this._set("emaki.geminiKey", (key || "").trim());
      this._set("emaki.geminiModel", (model || "").trim());
      this.cooldownUntil = 0;
    }
    get configured() { return !!this.apiKey; }
    get available() { return this.configured && Date.now() >= this.cooldownUntil; }
    status() {
      if (!this.configured) return { mode: "search", reason: "APIキー未設定のため、データベース検索で回答します。", keyStorage: "browser" };
      if (!this.available) {
        const wait = Math.ceil((this.cooldownUntil - Date.now()) / 1000);
        return { mode: "search", reason: `Geminiの利用上限に達したため、約${wait}秒間は検索で回答します。`, keyStorage: "browser" };
      }
      return { mode: "llm", model: this.model, reason: `Gemini（${this.model}）で回答します。`, keyStorage: "browser" };
    }
    async generate(system, contents, maxTokens = 900) {
      if (!this.available) throw new GeminiError(this.status().reason);
      const body = {
        systemInstruction: { parts: [{ text: system }] },
        contents,
        generationConfig: { temperature: 0.3, maxOutputTokens: maxTokens },
      };
      try {
        return await this._post(this.model, body);
      } catch (e) {
        if (e.code === 404 && this.model !== FALLBACK_MODEL) {
          this.model = FALLBACK_MODEL;
          return await this._post(this.model, body);
        }
        throw e;
      }
    }
    async _post(model, body) {
      let res;
      try {
        res = await fetch(`${API_BASE}/${encodeURIComponent(model)}:generateContent`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": this.apiKey },
          body: JSON.stringify(body),
        });
      } catch (e) {
        throw new GeminiError("Geminiに接続できませんでした（ネットワークを確認してください）。");
      }
      if (!res.ok) {
        const err = new GeminiError(this._explain(res.status, res.headers.get("Retry-After")));
        err.code = res.status;
        throw err;
      }
      const data = await res.json();
      let text = "";
      try { text = data.candidates[0].content.parts.map((p) => p.text || "").join("").trim(); } catch (e) { text = ""; }
      if (!text) throw new GeminiError("Geminiから回答が得られませんでした。");
      return text;
    }
    _explain(code, retryAfter) {
      if (code === 429) {
        const wait = /^\d+$/.test(retryAfter || "") ? parseInt(retryAfter, 10) : 60;
        this.cooldownUntil = Date.now() + wait * 1000;
        return "Geminiの無料枠の上限に達しました。しばらく検索モードで回答します。";
      }
      if ([400, 401, 403].includes(code)) return "Gemini APIキーが無効か、権限がありません（設定のAPIキーを確認してください）。";
      if (code === 404) return `モデル「${this.model}」が見つかりません（設定のモデル名を確認してください）。`;
      return `Geminiでエラーが発生しました（HTTP ${code}）。`;
    }
  }

  // ======================= guide.py =======================
  const THRESHOLD = 0.25;
  const GENERIC_INTENTS = [
    ["situation", /何が起き|なにが起き|どういう場面|どんな場面|何の場面|なんの場面|状況|何してる|何をしている|ここは何|どういう状態/,
      "この場面では何が起きているのですか？"],
    ["highlight", /見どころ|みどころ|注目|ポイント|どこを見れ|見るべき|すごいところ/, "この場面の見どころは何ですか？"],
    ["who", /^(この|ここの|ここに)?(場面の)?(人|人物|人たち|登場人物)(は|って)?(誰|だれ)|誰がいる|だれがいる|登場人物/,
      "この場面に登場するのは誰ですか？"],
  ];
  const SYSTEM_PROMPT = `あなたは美術館で『信貴山縁起絵巻』の鑑賞を手助けするガイドです。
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
`;
  const LENGTH_RULE = {
    short: "回答は2〜3文、120字程度で簡潔に。",
    long: "回答は400字程度で、背景や見どころも含めて詳しく。",
  };

  class Guide {
    constructor(knowledge, searcher, gemini) { this.k = knowledge; this.s = searcher; this.g = gemini; }

    async answer(question, sceneId = null, detail = "short", history = [], region = null) {
      question = (question || "").trim();
      const scene = sceneId ? this.k.sceneById[sceneId] : null;
      const hits = question ? this.s.search(question, sceneId, scene ? scene.characters : [], 6) : [];

      let regionImg = null;
      if (region) {
        region.image_url = this.regionUrl(region);
        if (this.g.available) regionImg = await Guide.download(region.image_url);
      }
      let notice = null;
      if (this.g.available) {
        try {
          const text = await this.askLlm(question, scene, hits, detail, history || [], region, regionImg);
          return { mode: "llm", answer: text, sources: this.sources(scene, hits), followups: this.followups(scene, question) };
        } catch (e) {
          if (!(e instanceof GeminiError)) throw e;
          notice = e.message;
        }
      }
      const result = this.answerBySearch(question, scene, hits, detail, region);
      if (notice) result.notice = notice;
      return result;
    }

    async askLlm(question, scene, hits, detail, history, region, regionImg) {
      const docs = [];
      if (scene) docs.push(this.sceneDocument(scene));
      for (const [score, ch] of hits) {
        if (score >= 0.12 && !docs.includes(ch.body) && ch.scene_id !== (scene && scene.id)) docs.push(ch.body);
      }
      docs.push("【作品について】" + this.k.work.summary + " " + this.k.work.this_copy + " " + this.k.work.how_to_read);
      const where = scene ? this.sceneLabel(scene) : "（場面は未特定。絵巻全体についての質問として扱う）";
      let prompt = `【今見ている場面】${where}\n\n【資料】\n` + docs.join("\n\n");
      if (region) {
        prompt += `\n\n【選択範囲】鑑賞者が第${region.volume}巻 第${region.frame}コマの一部を囲んで質問しています。添付画像がその部分です。`;
      }
      prompt += `\n\n【回答の長さ】${LENGTH_RULE[detail] || LENGTH_RULE.short}`;
      prompt += `\n\n【質問】${question || "この部分には何が描かれていますか？"}`;
      const contents = [];
      for (const h of history.slice(-6)) {
        if (h.text) contents.push({ role: h.role === "user" ? "user" : "model", parts: [{ text: h.text.slice(0, 800) }] });
      }
      const parts = [{ text: prompt }];
      if (regionImg) parts.push({ inlineData: { mimeType: "image/jpeg", data: regionImg } });
      contents.push({ role: "user", parts });
      return this.g.generate(SYSTEM_PROMPT, contents, detail === "short" ? 350 : 900);
    }

    sceneDocument(s) {
      const chars = s.characters.map((c) => this.k.charById[c]).filter(Boolean);
      const lines = [`【今見ている場面の解説】${this.sceneLabel(s)}`, s.summary, s.detail, "見どころ: " + s.look_points.join(" / ")];
      for (const c of chars) lines.push(`登場人物 ${c.name}：${c.role} 見つけ方: ${c.how_to_find}`);
      for (const qa of s.faq) lines.push(`Q. ${qa.q} A. ${qa.a} ${qa.detail}`);
      return lines.join("\n");
    }

    answerBySearch(question, scene, hits, detail, region) {
      const long = detail === "long";
      if (region) return this.regionWithoutLlm(this.k.sceneForFrame(region.volume, region.frame), long);
      const strongHere = hits.length > 0 && hits[0][0] >= 0.5 && scene && hits[0][1].scene_id === scene.id;
      if (scene && !strongHere) {
        for (const [intent, pat, label] of GENERIC_INTENTS) {
          if (pat.test(question)) {
            const own = this.ownFaq(scene, intent);
            if (own) return this.fromChunk(own, label, long, hits, scene);
            return this.fromScene(scene, intent, label, long, hits);
          }
        }
      }
      if (!hits.length || hits[0][0] < THRESHOLD) return this.notFound(scene);
      const best = hits[0][1];
      const label = {
        faq: best.question,
        character: `${best.title.split("（")[0]}とはどんな人物ですか？`,
        term: `${best.title.split("（")[0]}とは何ですか？`,
        work: "信貴山縁起絵巻はどんな作品ですか？",
      }[best.kind] || best.title;
      return this.fromChunk(best, label, long, hits, scene);
    }

    ownFaq(scene, intent) {
      const keys = { situation: ["何が起き", "どこで"], highlight: ["見どころ"], who: ["誰"] }[intent];
      for (const ch of this.k.chunks) {
        if (ch.kind === "faq" && ch.scene_id === scene.id && keys.some((k) => ch.question.includes(k))) {
          if (intent === "who" && !(ch.question.startsWith("座って") || ch.question.startsWith("庵の中"))) continue;
          return ch;
        }
      }
      return null;
    }

    fromScene(scene, intent, label, long, hits) {
      let text;
      if (intent === "highlight") {
        text = "この場面の見どころは、" + scene.look_points.join("、") + "です。";
        if (long) text += "\n\n" + scene.detail;
      } else if (intent === "who") {
        const chars = scene.characters.map((c) => this.k.charById[c]);
        text = chars.length
          ? "この場面に登場する主な人物は次のとおりです。\n" + chars.map((c) =>
            `・**${c.name}**：${c.role}` + (long ? `（${c.how_to_find}）` : "")).join("\n")
          : "この場面は主に風景が描かれていて、特定の登場人物はいません。\n" + scene.summary;
      } else {
        text = scene.summary + (long ? "\n\n" + scene.detail : "");
      }
      return {
        mode: "search", interpreted: label, answer: text,
        sources: [{ type: "scene", id: scene.id, title: scene.title }],
        candidates: this.candidates(hits, null, scene), followups: this.followups(scene, label),
      };
    }

    fromChunk(ch, label, long, hits, scene) {
      let text = long && ch.long ? ch.long : ch.short || ch.body;
      if (long && ch.short && ch.kind === "faq") text = ch.short + "\n\n" + ch.long;
      const res = {
        mode: "search", interpreted: label, answer: text,
        sources: [{ type: ch.kind, id: ch.id, title: ch.title }],
        candidates: this.candidates(hits, ch, scene), followups: this.followups(scene, label),
      };
      const target = ch.scene_id || ch.example_scene;
      if (target && (!scene || target !== scene.id)) {
        const other = this.k.sceneById[target];
        res.jump = { scene_id: other.id, label: this.sceneLabel(other) };
      }
      return res;
    }

    regionWithoutLlm(s, long) {
      if (!s) return this.notFound(null);
      const chars = s.characters.map((c) => this.k.charById[c]);
      let text = `選んだ部分は「${s.title}」の場面です。${s.summary}`;
      if (chars.length) text += "\n\nこの辺りに描かれている主な人物：\n" + chars.map((c) => `・**${c.name}** … ${c.how_to_find}`).join("\n");
      if (long) text += "\n\n" + s.detail;
      text += "\n\n※ 選んだ部分の画像そのものを読み取って答えるには、Gemini APIの設定が必要です。";
      return {
        mode: "search", interpreted: null, answer: text,
        sources: [{ type: "scene", id: s.id, title: s.title }], candidates: [], followups: this.followups(s, ""),
      };
    }

    notFound(scene) {
      let text = "申し訳ありません。その質問には、手元の解説データベースではうまく答えられませんでした。";
      if (scene) text += "\nこの場面については、次のような質問に答えられます。";
      return { mode: "search", interpreted: null, answer: text, sources: [], candidates: [], followups: this.followups(scene, "", 4) };
    }

    candidates(hits, exclude, scene) {
      const out = [], seen = new Set();
      const top = hits.length ? hits[0][0] : 0;
      for (const [score, ch] of hits) {
        if (ch === exclude || score < Math.max(THRESHOLD + 0.05, top * 0.6) || ch.kind !== "faq") continue;
        if (scene && ch.scene_id !== scene.id && GENERIC_INTENTS.some(([, p]) => p.test(ch.question))) continue;
        if (seen.has(ch.question) || (exclude && ch.question === exclude.question)) continue;
        seen.add(ch.question);
        out.push({ q: ch.question, scene_id: ch.scene_id, scene_title: this.k.sceneById[ch.scene_id].title });
        if (out.length >= 2) break;
      }
      return out;
    }

    followups(scene, asked, n = 3) {
      if (!scene) return ["信貴山縁起絵巻はどんな作品ですか？", "絵巻はどちらから読むのですか？"];
      return scene.faq.map((qa) => qa.q).filter((q) => q !== asked).slice(0, n);
    }

    sources(scene, hits) {
      const src = [];
      if (scene) src.push({ type: "scene", id: scene.id, title: scene.title });
      for (const [score, ch] of hits.slice(0, 3)) {
        if (score >= THRESHOLD && ["character", "term", "work"].includes(ch.kind)) src.push({ type: ch.kind, id: ch.id, title: ch.title });
      }
      return src;
    }

    sceneLabel(s) {
      return `第${s.volume}巻「${this.k.volumeTitle(s.volume)}」第${s.frames[0]}〜${s.frames[1]}コマ『${s.title}』`;
    }

    regionUrl(region) {
      const info = this.k.frameService(Number(region.volume), Number(region.frame));
      if (!info) throw new Error("不正なコマ番号です");
      const [service, w, h] = info;
      const clamp = (v) => Math.max(0, Math.min(1, Number(v)));
      const x = Math.trunc(clamp(region.x) * w), y = Math.trunc(clamp(region.y) * h);
      const rw = Math.max(32, Math.min(w - x, Math.trunc(clamp(region.w) * w)));
      const rh = Math.max(32, Math.min(h - y, Math.trunc(clamp(region.h) * h)));
      return `${service}/${x},${y},${rw},${rh}/${Math.min(1024, rw)},/0/default.jpg`;
    }

    // NDLの画像サーバーはどのサイトからの読み込みも許可している（CORS）ので、ブラウザから直接取得できる
    static async download(url) {
      try {
        const res = await fetch(url);
        if (!res.ok) return null;
        const buf = new Uint8Array(await res.arrayBuffer());
        let bin = "";
        for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
        return btoa(bin);
      } catch (e) {
        return null;
      }
    }
  }

  // ======================= app.py に相当する窓口 =======================
  async function createLocalApi(baseUrl, storage) {
    const names = ["work", "scenes", "characters", "glossary", "layout"];
    const raw = {};
    await Promise.all(names.map(async (n) => {
      const r = await fetch(`${baseUrl}knowledge/${n}.json`);
      raw[n] = await r.json();
    }));
    const k = buildKnowledge(raw);
    const gemini = new Gemini(storage);
    const guide = new Guide(k, new Searcher(k.chunks), gemini);
    return {
      kind: "browser",
      gemini,
      async bootstrap() { return { ...k.publicPayload(), status: gemini.status() }; },
      async ask(p) {
        if (!(p.question || "").trim() && !p.region) return { ok: false, data: { error: "質問を入力してください。" } };
        if (p.scene_id && !k.sceneById[p.scene_id]) return { ok: false, data: { error: "不正な場面IDです。" } };
        try {
          const result = await guide.answer(String(p.question || "").slice(0, 300), p.scene_id,
            p.detail === "long" ? "long" : "short", Array.isArray(p.history) ? p.history : [], p.region || null);
          if (p.region) result.region_image = p.region.image_url;
          result.status = gemini.status();
          return { ok: true, data: result };
        } catch (e) {
          return { ok: false, data: { error: e.message || "エラーが発生しました。" } };
        }
      },
    };
  }

  const api = { buildKnowledge, Searcher, Guide, Gemini, GeminiError, createLocalApi, normalize };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.EmakiEngine = api;
})(typeof window !== "undefined" ? window : globalThis);
