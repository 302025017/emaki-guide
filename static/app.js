/* 信貴山縁起絵巻 鑑賞ガイド ― フロントエンド
 *
 * 主な仕組み
 *  1. 絵巻ビューア：NDLのIIIF画像（コマごとの写真）を、計測したずれ量に合わせて右→左に並べ、
 *     一続きの絵巻として表示する（OpenSeadragon を使用）
 *  2. 場面の自動特定：画面中央がどのコマにあるかを計算し、データベースの場面と対応づける
 *  3. 範囲を選んで質問：囲んだ部分の位置（コマ番号と割合）をサーバーへ送り、画像付きで質問する
 *  4. チャット：会話履歴はブラウザ側で保持し、毎回サーバーへ送る
 */
(() => {
  "use strict";

  const $ = (sel) => document.querySelector(sel);
  const state = {
    data: null,          // /api/bootstrap の内容
    volume: 1,
    geo: [],             // 今の巻の各コマの配置
    sceneGeo: [],        // 今の巻の各場面の範囲
    sceneId: null,
    frame: null,
    history: [],         // [{role, text}]
    region: null,        // 範囲選択中の情報
    regionMark: null,
    busy: false,
    announcedScene: null,
  };

  // ============ 初期化 ============
  const viewer = OpenSeadragon({
    id: "viewer",
    prefixUrl: "static/vendor/openseadragon/images/",
    showRotationControl: false,
    showNavigator: false,
    visibilityRatio: 1,
    minScrollDeltaTime: 0,   // スクロール入力を間引かない（間引きは canvas-scroll 側で必要な分だけ行う）
    constrainDuringPan: true,
    animationTime: 0.7,
    gestureSettingsMouse: { scrollToZoom: false, clickToZoom: false, dblClickToZoom: true },
    gestureSettingsTouch: { pinchToZoom: true },
  });

  // ---- 回答の窓口（API）を選ぶ ----
  // Flask で起動しているときはサーバー（app.py）に問い合わせ、
  // GitHub Pages のようにサーバーがない場所では、ブラウザ内の回答エンジン（engine.js）を使う。
  const serverApi = {
    kind: "server",
    async bootstrap() {
      const r = await fetch("api/bootstrap");
      if (!r.ok || !(r.headers.get("content-type") || "").includes("json")) throw new Error("no server");
      return r.json();
    },
    async ask(payload) {
      const r = await fetch("api/ask", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
      });
      return { ok: r.ok, data: await r.json() };
    },
  };
  let api = serverApi;

  async function start() {
    let data;
    try {
      data = await serverApi.bootstrap();
    } catch (e) {
      let storage = null;
      try { storage = window.localStorage; } catch (err) { /* 保存できない環境 */ }
      api = await EmakiEngine.createLocalApi("", storage);
      data = await api.bootstrap();
    }
    return data;
  }

  start().then((data) => {
    state.data = data;
    data.sceneById = Object.fromEntries(data.scenes.map((s) => [s.id, s]));
    data.charById = Object.fromEntries(data.characters.map((c) => [c.id, c]));
    setMode(data.status);
    renderVolumeTabs();
    renderTerms();
    renderAbout();
    loadVolume(1);
    addMessage("bot", {
      answer: "ようこそ。絵巻は**右から左へ**読み進めます。マウスホイールや「◀ 先へ」で絵巻を進め、" +
        "気になったことを下の欄から質問してください。\n今見ている場面は自動で判定されるので、「この人は誰？」のような聞き方で大丈夫です。" +
        "気になる部分を「範囲を選んで質問」で囲んで聞くこともできます。",
      mode: "intro",
    });
  });

  // ============ 絵巻ビューア ============
  function loadVolume(vol, then) {
    state.volume = vol;
    const L = state.data.layout[vol];
    const W = L.width, H = L.height, ar = H / W;
    const [b0, b1] = L.band;
    const frames = L.frames;
    const maxPos = frames[frames.length - 1].pos;

    // 各コマの配置：1コマの幅を1として、物語の始まり（1枚目）を右端に置く
    state.geo = frames.map((f, i) => {
      const x = maxPos - f.pos;
      const clipL = i < frames.length - 1 ? (1 - f.step) / 2 : 0;          // 左隣と重なる分の半分を切る
      const clipR = i > 0 ? (1 - frames[i - 1].step) / 2 : 0;              // 右隣と重なる分の半分を切る
      return { n: f.n, service: f.service, x, clipL, clipR, visL: x + clipL, visR: x + 1 - clipR };
    });
    state.band = { y0: b0 * ar, y1: b1 * ar, ar, W, H };
    state.minX = state.geo[state.geo.length - 1].visL;
    state.maxX = state.geo[0].visR;

    state.sceneGeo = state.data.scenes.filter((s) => s.volume === vol).map((s) => {
      const fs = state.geo.filter((g) => g.n >= s.frames[0] && g.n <= s.frames[1]);
      return { id: s.id, visL: Math.min(...fs.map((g) => g.visL)), visR: Math.max(...fs.map((g) => g.visR)) };
    });

    viewer.world.removeAll();
    clearRegion();
    state.loading = true;
    state.pendingFly = null;
    let loaded = 0;
    state.geo.forEach((g) => {
      viewer.addTiledImage({
        tileSource: {
          "@context": "http://iiif.io/api/image/2/context.json",
          "@id": g.service, protocol: "http://iiif.io/api/image",
          width: W, height: H,
          profile: ["http://iiif.io/api/image/2/level1.json"],
          tiles: [{ width: 1024, height: 1024, scaleFactors: [1, 2, 4, 8, 16, 32] }],
        },
        x: g.x, y: 0, width: 1,
        // 物差し・カラーチャートと、隣のコマとの重なりを切り落とす
        clip: new OpenSeadragon.Rect(g.clipL * W, b0 * H, (1 - g.clipL - g.clipR) * W, (b1 - b0) * H),
        success: () => {
          if (++loaded === state.geo.length) {
            state.loading = false;
            fitHeight();
            showStart();
            if (then) then();
            else if (state.pendingFly) flyToScene(state.pendingFly);   // 読み込み中に押された移動
          }
        },
      });
    });

    document.querySelectorAll(".vol-tabs button").forEach((b) => b.classList.toggle("active", +b.dataset.vol === vol));
    renderTimeline();
  }

  function containerAspect() {
    const c = viewer.container;
    return c.clientHeight / c.clientWidth;
  }

  function fitHeight() {
    // 縦方向に絵巻の帯がちょうど収まる倍率を最小倍率にする
    const bh = state.band.y1 - state.band.y0;
    viewer.viewport.minZoomLevel = (containerAspect() / bh) * 0.8;
  }

  function showStart() {
    const bh = state.band.y1 - state.band.y0;
    const w = bh / containerAspect();
    // 1枚目の右半分は巻物の裏打ち紙（白紙）なので、題箋（タイトル）が右端に来る位置から始める
    const right = Math.min(state.maxX, state.geo[0].x + 0.45);
    viewer.viewport.fitBounds(new OpenSeadragon.Rect(right - w, state.band.y0, w, bh), true);
    updatePosition(true);
  }

  // ホイールで横に進む（下に回す＝物語の先＝左へ）。Ctrl+ホイールで拡大縮小
  viewer.addHandler("canvas-scroll", (e) => {
    const ev = e.originalEvent;
    e.preventDefaultAction = true;
    e.preventDefault = true;
    if (!ev.ctrlKey && Math.abs(ev.deltaX) > Math.abs(ev.deltaY)) {
      // タッチパッドの横スワイプ：ブラウザ標準どおり deltaX>0 で右へ。指の動きの量に比例して動かす。
      // 入力は細かく大量に来るので、移動量を貯めて描画1回ごとにまとめて動かす
      const unit = ev.deltaMode === 1 ? 16 : ev.deltaMode === 2 ? viewer.container.clientWidth : 1;
      swipeDx += ev.deltaX * unit;
      if (!swipeRaf) swipeRaf = requestAnimationFrame(flushSwipe);
      return;
    }
    // 拡大縮小と縦ホイールは1回ごとに大きく動くので、従来どおり50ミリ秒に1回だけ受け付ける
    const now = Date.now();
    if (now - lastStepTime < 50) return;
    lastStepTime = now;
    if (ev.ctrlKey) {
      viewer.viewport.zoomBy(e.scroll > 0 ? 1.2 : 1 / 1.2, viewer.viewport.pointFromPixel(e.position));
      return;
    }
    // 縦ホイール：下に回す＝物語の先（左）へ
    panStory(Math.sign(ev.deltaY) * 0.12);
  });

  let swipeDx = 0, swipeRaf = 0, lastStepTime = 0;
  function flushSwipe() {
    swipeRaf = 0;
    const d = viewer.viewport.deltaPointsFromPixels(new OpenSeadragon.Point(swipeDx, 0));
    swipeDx = 0;
    viewer.viewport.panBy(new OpenSeadragon.Point(d.x, 0), true);
    viewer.viewport.applyConstraints(true);   // 絵巻の端より先へ行き過ぎないようにする
  }

  function panStory(ratio) {
    // ratio > 0 で物語の先（左）へ。画面幅に対する割合で移動
    const b = viewer.viewport.getBounds();
    viewer.viewport.panBy(new OpenSeadragon.Point(-ratio * b.width, 0));
  }

  $("#btnNext").onclick = () => panStory(0.7);
  $("#btnPrev").onclick = () => panStory(-0.7);
  document.addEventListener("keydown", (e) => {
    if (e.target.tagName === "INPUT") return;
    if (e.key === "ArrowLeft") panStory(0.25);
    if (e.key === "ArrowRight") panStory(-0.25);
    if (e.key === "Escape") stopSelecting();
  });

  let posTimer = null;
  viewer.addHandler("viewport-change", () => {
    if (posTimer) return;
    posTimer = setTimeout(() => { posTimer = null; updatePosition(false); }, 120);
  });
  window.addEventListener("resize", () => state.data && fitHeight());

  // ---- 画面中央の位置から、今見ているコマと場面を特定する ----
  function updatePosition(force) {
    if (!state.geo.length) return;
    const b = viewer.viewport.getBounds();
    const cx = b.x + b.width / 2;
    const g = state.geo.find((g) => cx >= g.visL && cx < g.visR)
      || (cx < state.minX ? state.geo[state.geo.length - 1] : state.geo[0]);
    state.frame = g.n;
    const scene = state.data.scenes.find((s) => s.volume === state.volume && g.n >= s.frames[0] && g.n <= s.frames[1]);

    const total = state.maxX - state.minX;
    const win = $("#tlWindow");
    const left = Math.max(0, (b.x - state.minX) / total);
    const right = Math.min(1, (b.x + b.width - state.minX) / total);
    win.style.left = left * 100 + "%";
    win.style.width = Math.max(0.5, (right - left) * 100) + "%";
    $("#posLabel").textContent = `第${state.volume}巻 第${g.n}コマ`;

    if (scene && (force || scene.id !== state.sceneId)) {
      state.sceneId = scene.id;
      renderScene(scene);
      clearTimeout(state.announceTimer);
      state.announceTimer = setTimeout(() => announceScene(scene), 900);
    }
  }

  function flyToScene(sceneId) {
    const s = state.data.sceneById[sceneId];
    if (!s) return;
    if (s.volume !== state.volume) {
      loadVolume(s.volume, () => setTimeout(() => flyToScene(sceneId), 50));
      return;
    }
    if (state.loading) { state.pendingFly = sceneId; return; }
    const sg = state.sceneGeo.find((x) => x.id === sceneId);
    const b = viewer.viewport.getBounds();
    const cx = (sg.visL + sg.visR) / 2;   // 場面の中央を表示する
    viewer.viewport.panTo(new OpenSeadragon.Point(cx, b.y + b.height / 2));
  }

  // ============ タイムライン・場面カード ============
  function renderVolumeTabs() {
    const narrow = window.matchMedia("(max-width: 900px)").matches;
    const names = narrow ? { 1: "第1巻", 2: "第2巻", 3: "第3巻" }
                         : { 1: "第1巻 山崎長者", 2: "第2巻 延喜加持", 3: "第3巻 尼公" };
    $("#volTabs").innerHTML = "";
    [1, 2, 3].forEach((v) => {
      const b = document.createElement("button");
      b.textContent = names[v];
      b.dataset.vol = v;
      b.title = state.data.layout[v].title;
      b.onclick = () => v !== state.volume && loadVolume(v);
      $("#volTabs").appendChild(b);
    });
  }

  function renderTimeline() {
    const track = $("#tlTrack");
    track.innerHTML = "";
    const total = state.maxX - state.minX;
    state.sceneGeo.forEach((sg) => {
      const s = state.data.sceneById[sg.id];
      const el = document.createElement("button");
      el.className = "tl-seg";
      el.dataset.id = sg.id;
      el.style.left = ((sg.visL - state.minX) / total) * 100 + "%";
      el.style.width = `calc(${((sg.visR - sg.visL) / total) * 100}% - 2px)`;
      el.textContent = s.title;
      el.title = s.title;
      el.onclick = () => flyToScene(sg.id);
      track.appendChild(el);
    });
  }

  function renderScene(s) {
    document.querySelectorAll(".tl-seg").forEach((el) => el.classList.toggle("current", el.dataset.id === s.id));
    const chars = s.characters.map((id) => state.data.charById[id]).filter(Boolean);
    const card = $("#sceneCard");
    card.innerHTML = `
      <p class="where">第${s.volume}巻「${esc(state.data.layout[s.volume].title)}」・第${s.frames[0]}〜${s.frames[1]}コマ</p>
      <h2>${esc(s.title)}</h2>
      <p class="summary">${esc(s.summary)}</p>
      <h3>見どころ</h3>
      <ul>${s.look_points.map((p) => `<li>${esc(p)}</li>`).join("")}</ul>
      ${chars.length ? `<h3>この場面の登場人物</h3><div class="person-chips">${chars.map((c) =>
        `<button class="person-chip" data-char="${c.id}">${esc(c.name)}</button>`).join("")}</div>` : ""}`;
    card.querySelectorAll(".person-chip").forEach((b) => {
      b.onclick = () => ask(`${state.data.charById[b.dataset.char].name.split("（")[0]}はどこにいて、何をしている人ですか？`);
    });
    renderSuggestions(s.questions);
    renderPeople();
  }

  function announceScene(s) {
    if (state.announcedScene === s.id) return;
    const first = state.announcedScene === null;
    state.announcedScene = s.id;
    if (!first) addMessage("system", { text: `場面：${s.title}（第${s.volume}巻 第${s.frames[0]}〜${s.frames[1]}コマ）` });
  }

  // ============ 範囲を選んで質問 ============
  const layer = $("#selectLayer"), box = $("#selectBox");
  let dragStart = null;
  $("#btnRegion").onclick = () => (layer.hidden ? startSelecting() : stopSelecting());

  function startSelecting() {
    layer.hidden = false;
    $("#btnRegion").classList.add("on");
    $("#btnRegion").textContent = "選択をやめる";
  }
  function stopSelecting() {
    layer.hidden = true;
    box.hidden = true;
    dragStart = null;
    $("#btnRegion").classList.remove("on");
    $("#btnRegion").textContent = "⬚ 範囲を選んで質問";
  }
  layer.addEventListener("pointerdown", (e) => {
    const r = layer.getBoundingClientRect();
    dragStart = { x: e.clientX - r.left, y: e.clientY - r.top };
    layer.setPointerCapture(e.pointerId);
    Object.assign(box.style, { left: dragStart.x + "px", top: dragStart.y + "px", width: 0, height: 0 });
    box.hidden = false;
  });
  layer.addEventListener("pointermove", (e) => {
    if (!dragStart) return;
    const r = layer.getBoundingClientRect();
    const x = e.clientX - r.left, y = e.clientY - r.top;
    Object.assign(box.style, {
      left: Math.min(x, dragStart.x) + "px", top: Math.min(y, dragStart.y) + "px",
      width: Math.abs(x - dragStart.x) + "px", height: Math.abs(y - dragStart.y) + "px",
    });
  });
  layer.addEventListener("pointerup", (e) => {
    if (!dragStart) return;
    const r = layer.getBoundingClientRect();
    const p1 = dragStart, p2 = { x: e.clientX - r.left, y: e.clientY - r.top };
    stopSelecting();
    if (Math.abs(p2.x - p1.x) < 12 || Math.abs(p2.y - p1.y) < 12) return;   // 小さすぎる選択は無視
    const toWorld = (p) => viewer.viewport.viewerElementToViewportCoordinates(new OpenSeadragon.Point(p.x, p.y));
    const a = toWorld({ x: Math.min(p1.x, p2.x), y: Math.min(p1.y, p2.y) });
    const b = toWorld({ x: Math.max(p1.x, p2.x), y: Math.max(p1.y, p2.y) });
    setRegion(a, b);
  });

  function setRegion(a, b) {
    // 選択範囲の中心があるコマを基準に、コマ内での位置（0〜1の割合）を求める
    const cx = (a.x + b.x) / 2;
    const g = state.geo.find((g) => cx >= g.visL && cx < g.visR) || state.geo[0];
    const ar = state.band.ar;
    const clamp = (v) => Math.max(0, Math.min(1, v));
    const x0 = clamp(a.x - g.x), x1 = clamp(b.x - g.x);
    const y0 = clamp(Math.max(a.y, state.band.y0) / ar), y1 = clamp(Math.min(b.y, state.band.y1) / ar);
    if (x1 - x0 < 0.01 || y1 - y0 < 0.01) return;
    state.region = { volume: state.volume, frame: g.n, x: x0, y: y0, w: x1 - x0, h: y1 - y0 };

    clearRegionMark();
    const el = document.createElement("div");
    el.className = "region-mark";
    viewer.addOverlay({ element: el, location: new OpenSeadragon.Rect(g.x + x0, y0 * ar, x1 - x0, (y1 - y0) * ar) });
    state.regionMark = el;

    const pct = (v) => (v * 100).toFixed(2);
    $("#attachImg").src = `${g.service}/pct:${pct(x0)},${pct(y0)},${pct(x1 - x0)},${pct(y1 - y0)}/240,/0/default.jpg`;
    $("#attach").hidden = false;
    const q = $("#q");
    if (!q.value) q.placeholder = "例：この部分には何が描かれていますか？（空欄のまま送信してもOK）";
    q.focus();
    showTab("chat");
  }
  function clearRegionMark() {
    if (state.regionMark) { viewer.removeOverlay(state.regionMark); state.regionMark = null; }
  }
  function clearRegion() {
    state.region = null;
    clearRegionMark();
    $("#attach").hidden = true;
    $("#q").placeholder = "例：この人は誰？ ここでは何が起きている？";
  }
  $("#attachClear").onclick = clearRegion;

  // ============ チャット ============
  $("#composer").addEventListener("submit", (e) => {
    e.preventDefault();
    const q = $("#q").value.trim();
    if (!q && !state.region) return;
    ask(q);
  });

  function detailLevel() {
    return document.querySelector('input[name="detail"]:checked').value;
  }

  async function ask(question, opts = {}) {
    if (state.busy) return;
    const region = opts.region !== undefined ? opts.region : state.region;
    const sceneId = opts.sceneId || state.sceneId;
    const detail = opts.detail || detailLevel();
    const shown = question || "この部分には何が描かれていますか？";

    if (!opts.silent) {
      addMessage("user", { text: shown, image: region ? $("#attachImg").src : null });
    } else {
      addMessage("user", { text: opts.label || shown });
    }
    $("#q").value = "";
    if (region && !opts.keepRegion) {
      $("#attach").hidden = true;
      state.region = null;
      $("#q").placeholder = "例：この人は誰？ ここでは何が起きている？";
    }

    state.busy = true;
    $("#send").disabled = true;
    const typing = addMessage("typing", {});
    try {
      const res = await api.ask({ question, scene_id: sceneId, detail, history: state.history.slice(-6),
        region: region ? { ...region } : null });
      const data = res.data;
      typing.remove();
      if (!res.ok) {
        addMessage("bot", { answer: data.error || "エラーが発生しました。", mode: "error" });
        return;
      }
      if (data.status) setMode(data.status);
      state.history.push({ role: "user", text: shown }, { role: "assistant", text: data.answer });
      addMessage("bot", { ...data, question, sceneId, region, detail });
    } catch (err) {
      typing.remove();
      addMessage("bot", { answer: api.kind === "server"
        ? "サーバーに接続できませんでした。app.py が起動しているか確認してください。"
        : "回答の処理中にエラーが発生しました。ページを再読み込みしてください。", mode: "error" });
    } finally {
      state.busy = false;
      $("#send").disabled = false;
    }
  }

  function addMessage(kind, d) {
    const chat = $("#chat");
    const el = document.createElement("div");
    if (kind === "typing") {
      el.className = "msg bot typing";
      el.textContent = "考えています";
    } else if (kind === "system") {
      el.className = "msg system";
      el.textContent = d.text;
    } else if (kind === "user") {
      el.className = "msg user";
      el.innerHTML = (d.image ? `<img src="${esc(d.image)}" alt="選択した範囲">` : "") + esc(d.text);
    } else {
      el.className = "msg bot";
      let html = "";
      if (d.mode === "llm") html += `<span class="badge llm">AIの回答（Gemini）</span>`;
      if (d.mode === "search") html += `<span class="badge search">解説データベースより</span>`;
      if (d.notice) html += `<p class="notice">${esc(d.notice)}</p>`;
      if (d.interpreted) html += `<div class="interp">あなたの質問を<b>「${esc(d.interpreted)}」</b>と解釈しました。</div>`;
      html += `<div class="body">${richText(d.answer)}</div>`;
      if (d.mode === "llm") html += `<p class="note">※AIによる回答です。解説データベースをもとにしていますが、誤りを含む可能性があります。</p>`;
      el.innerHTML = html;

      const actions = document.createElement("div");
      actions.className = "actions";
      if ((d.mode === "llm" || d.mode === "search") && d.detail === "short") {
        actions.appendChild(button("もっと詳しく", "more", () =>
          ask(d.question, { detail: "long", region: d.region || null, sceneId: d.sceneId, silent: true, label: "もっと詳しく", keepRegion: true })));
      }
      if (d.jump) {
        actions.appendChild(button(`この話の場面へ移動：${d.jump.label}`, "", () => flyToScene(d.jump.scene_id)));
      }
      (d.candidates || []).forEach((c) => {
        actions.appendChild(button(`もしかして：${c.q}（${c.scene_title}）`, "", () => {
          if (c.scene_id !== state.sceneId) flyToScene(c.scene_id);
          ask(c.q, { sceneId: c.scene_id, region: null });
        }));
      });
      if (actions.children.length) el.appendChild(actions);
      if (d.followups && d.followups.length) renderSuggestions(d.followups);
    }
    chat.appendChild(el);
    chat.scrollTop = chat.scrollHeight;
    return el;
  }

  function renderSuggestions(qs) {
    const box = $("#suggest");
    box.innerHTML = "";
    (qs || []).slice(0, 4).forEach((q) => box.appendChild(button(q, "", () => ask(q, { region: null }))));
  }

  // ============ 人物・用語・作品タブ ============
  document.querySelectorAll(".ptab").forEach((b) => (b.onclick = () => showTab(b.dataset.tab)));
  function showTab(name) {
    document.querySelectorAll(".ptab").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
    document.querySelectorAll(".tab-body").forEach((t) => t.classList.toggle("active", t.id === "tab-" + name));
  }

  function renderPeople() {
    const scene = state.data.sceneById[state.sceneId];
    const here = new Set(scene ? scene.characters : []);
    const list = [...state.data.characters].sort((a, b) => here.has(b.id) - here.has(a.id));
    const root = $("#tab-people");
    root.innerHTML = `<p class="note" style="margin:0 0 10px">同じ人物が何度も登場するのが絵巻の特徴です。「登場する場面」から、その人物が出てくる場面へ移動できます。</p>`;
    list.forEach((c) => {
      const div = document.createElement("div");
      div.className = "list-item" + (here.has(c.id) ? " here" : "");
      div.innerHTML = `<h4>${esc(c.name)}${here.has(c.id) ? '<span class="here-tag">● この場面にいます</span>' : ""}</h4>
        <p>${esc(c.role)}</p><p class="find">見つけ方：${esc(c.how_to_find)}</p>`;
      const acts = document.createElement("div");
      acts.className = "actions";
      c.appears_in.forEach((sid) => {
        const s = state.data.sceneById[sid];
        acts.appendChild(button(`第${s.volume}巻 ${s.title}`, "", () => flyToScene(sid)));
      });
      div.appendChild(acts);
      root.appendChild(div);
    });
  }

  function renderTerms() {
    const root = $("#tab-terms");
    root.innerHTML = "";
    state.data.glossary.forEach((g) => {
      const d = document.createElement("details");
      d.className = "list-item";
      d.innerHTML = `<summary>${esc(g.term)}</summary><p>${esc(g.text)}</p>`;
      root.appendChild(d);
    });
  }

  function renderAbout() {
    const w = state.data.work;
    const links = [1, 2, 3].map((v) => {
      const L = state.data.layout[v];
      return `<li><a href="${L.ndl_url}" target="_blank" rel="noopener">${esc(L.ndl_label)}（${esc(L.title)}）</a></li>`;
    }).join("");
    $("#tab-about").innerHTML = `<div class="about">
      <h3>${esc(w.title)}</h3><p>${esc(w.summary)}</p><p>${esc(w.detail)}</p>
      <h3>表示している画像について</h3><p>${esc(w.this_copy)}</p>
      <h3>絵巻の見方</h3><p>${esc(w.how_to_read)}</p>
      <h3>国立国会図書館デジタルコレクション</h3><ul>${links}</ul>
      <h3>回答のしくみ</h3><p id="modeReason"></p>
      ${api.kind === "browser" ? settingsHtml() : ""}
      <p class="note">${esc(w.sources_note)}</p></div>`;
    if (api.kind === "browser") bindSettings();
    setMode(state.data.status);
  }

  // ---- AI回答の設定（GitHub Pages 版のみ）。キーはこのブラウザにだけ保存する ----
  function settingsHtml() {
    return `<section class="settings" id="settings">
      <h3>AI回答を使う（任意）</h3>
      <p>自分の Gemini API キーを入れると、自由な質問や「範囲を選んで質問」にAIが答えます。
        キーは <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener">Google AI Studio</a> で無料で作れます。</p>
      <p class="note">※ 大学・学校・会社のGoogleアカウントでは、管理者の設定でキーを作れないことがあります（「Project creation is disabled for your organization」と表示されます）。その場合は個人のGmailアカウントで作ってください。</p>
      <label>APIキー<input id="setKey" type="password" autocomplete="off" spellcheck="false" placeholder="未設定（検索モードで回答）"></label>
      <label>モデル<input id="setModel" type="text" spellcheck="false" placeholder="gemini-3.1-flash-lite"></label>
      <div class="actions"><button type="button" class="more" id="setSave">保存</button>
        <button type="button" id="setClear">キーを削除</button></div>
      <p class="note" id="setMsg"></p>
      <p class="note">・キーはこのブラウザの中（localStorage）にだけ保存され、このサイトの管理者には送られません。質問するときに、ブラウザから直接 Google に送られます。<br>
        ・無料枠では、送った内容が Google のサービス改善に使われることがあります。<br>
        ・共用のパソコンでは、使い終わったら「キーを削除」を押してください。</p>
    </section>`;
  }
  function bindSettings() {
    const g = api.gemini;
    $("#setKey").value = g.apiKey;
    $("#setModel").value = g.model === "gemini-3.1-flash-lite" ? "" : g.model;
    const done = (msg) => {
      $("#setMsg").textContent = msg;
      state.data.status = g.status();
      setMode(state.data.status);
    };
    $("#setSave").onclick = () => { g.saveSettings($("#setKey").value, $("#setModel").value); done("保存しました。"); };
    $("#setClear").onclick = () => {
      g.saveSettings("", "");
      $("#setKey").value = ""; $("#setModel").value = "";
      done("キーを削除しました。検索モードで回答します。");
    };
  }

  $("#modeBadge").onclick = () => {
    showTab("about");
    const st = $("#settings");
    if (st) st.scrollIntoView({ behavior: "smooth" });
  };

  function setMode(st) {
    const el = $("#modeBadge");
    el.className = "mode " + st.mode;
    el.textContent = st.mode === "llm" ? "AI回答モード" : "解説DB検索モード";
    el.title = st.reason + (api.kind === "browser" ? "（クリックでAIの設定）" : "");
    const r = $("#modeReason");
    if (r) r.textContent = st.reason + (st.mode === "llm"
      ? " 今見ている場面の解説と、質問に近い解説をAIに資料として渡し、それに基づいて答えます。"
      : " 質問文と想定質問の文字の似ている度合い（類似度）を計算し、最も近い想定質問の回答を「このように解釈しました」と示して返します。");
  }

  // ============ 小物 ============
  function button(label, cls, onclick) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    if (cls) b.className = cls;
    b.onclick = onclick;
    return b;
  }
  function esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
  function richText(s) {
    // HTMLを無効化したうえで、**太字** と改行だけを反映する
    return esc(s).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>").replace(/\n/g, "<br>");
  }
})();
