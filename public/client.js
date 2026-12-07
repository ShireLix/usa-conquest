/* ============================================================================
   USA CONQUEST — browser client
   Renders the server snapshot. All game decisions happen on the server.
   ============================================================================ */
(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const socket = io();
  const STATES = window.USA_MAP.STATES;
  const BY_ID = Object.fromEntries(STATES.map((s) => [s.id, s]));
  const STORE_KEY = "usaConquestSession";
  const coarse = window.matchMedia("(pointer: coarse)").matches;

  let S = null;              // latest snapshot
  let qKey = null;           // identifies the current question
  let qStart = 0;            // local performance.now() when the question started
  let qDeadline = 0, qDuration = 1;
  let turnDeadline = 0, turnDuration = 1, turnKey = null;
  let revealDeadline = 0, revealDuration = 1;
  let localAnswer = null;    // answer submitted on this device
  let selected = null;       // two-step select on touch devices
  let sound = true;
  let lastOwners = {};

  /* ---------------- Sound (tiny Web Audio synth, no files) ---------------- */
  let actx = null;
  function beep(freqs, dur = 0.12, type = "triangle", vol = 0.08) {
    if (!sound) return;
    try {
      actx = actx || new (window.AudioContext || window.webkitAudioContext)();
      const t = actx.currentTime;
      freqs.forEach((f, i) => {
        const o = actx.createOscillator(), gn = actx.createGain();
        o.type = type; o.frequency.value = f;
        gn.gain.setValueAtTime(vol, t + i * dur);
        gn.gain.exponentialRampToValueAtTime(0.0001, t + (i + 1) * dur);
        o.connect(gn); gn.connect(actx.destination);
        o.start(t + i * dur); o.stop(t + (i + 1) * dur);
      });
    } catch (_) {}
  }
  const sfx = {
    turn: () => beep([660, 880], 0.1),
    ok: () => beep([523, 659, 784], 0.1),
    bad: () => beep([220, 165], 0.16, "sawtooth", 0.05),
    capture: () => beep([440, 587], 0.08),
    win: () => beep([523, 659, 784, 1046], 0.13)
  };

  /* ---------------- Helpers ---------------- */
  function toast(msg) {
    const t = $("toast");
    t.textContent = msg;
    t.classList.remove("hidden");
    clearTimeout(toast._t);
    toast._t = setTimeout(() => t.classList.add("hidden"), 2600);
  }
  function esc(s) { return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
  const player = (id) => S && S.players.find((p) => p.id === id);
  const me = () => player(S && S.me);
  const isHost = () => S && S.hostId === S.me;
  function showScreen(name) {
    ["home", "lobby", "game"].forEach((n) => $("screen-" + n).classList.toggle("hidden", n !== name));
  }
  function shield(p, size) {
    return `<span class="shield" style="background:${p.color}${size ? `;width:${size}px;height:${size + 4}px` : ""}">${esc(p.name.charAt(0).toUpperCase())}</span>`;
  }
  const towers = (n) => "♜".repeat(Math.max(0, n)) + "<span style='opacity:.25'>" + "♜".repeat(Math.max(0, 3 - n)) + "</span>";

  /* ---------------- Home ---------------- */
  const params = new URLSearchParams(location.search);
  if (params.get("room")) $("input-code").value = params.get("room").toUpperCase();
  $("input-name").value = localStorage.getItem("usaConquestName") || "";

  function getName() {
    const n = $("input-name").value.trim();
    if (!n) { toast("Please enter your name first."); $("input-name").focus(); return null; }
    localStorage.setItem("usaConquestName", n);
    return n;
  }
  $("btn-create").onclick = () => { const name = getName(); if (name) socket.emit("create_room", { name }); };
  $("btn-join").onclick = () => {
    const name = getName();
    const code = $("input-code").value.trim().toUpperCase();
    if (!name) return;
    if (code.length < 4) return toast("Enter the room code.");
    socket.emit("join_room", { code, name });
  };
  $("input-code").addEventListener("keydown", (e) => { if (e.key === "Enter") $("btn-join").click(); });

  /* ---------------- Lobby actions ---------------- */
  $("btn-copy-link").onclick = async () => {
    const url = `${location.origin}${location.pathname}?room=${S.code}`;
    try { await navigator.clipboard.writeText(url); toast("Invite link copied!"); }
    catch (_) { prompt("Copy this link:", url); }
  };
  $("btn-add-bot").onclick = () => socket.emit("add_bot");
  $("btn-start").onclick = () => socket.emit("start_game");
  $("btn-leave").onclick = exitToMenu;
  $("btn-exit").onclick = exitToMenu;
  $("btn-again").onclick = () => socket.emit("back_to_lobby");
  $("btn-sound").onclick = () => { sound = !sound; $("btn-sound").textContent = sound ? "🔊" : "🔇"; };

  function exitToMenu() {
    socket.emit("leave");
    localStorage.removeItem(STORE_KEY);
    S = null;
    ["overlay-question", "overlay-reveal", "overlay-over"].forEach((id) => $(id).classList.add("hidden"));
    history.replaceState(null, "", location.pathname);
    showScreen("home");
  }

  /* ---------------- Socket events ---------------- */
  socket.on("connect", () => {
    const saved = JSON.parse(localStorage.getItem(STORE_KEY) || "null");
    if (saved) socket.emit("rejoin", saved);
  });
  socket.on("joined", ({ code, token }) => {
    localStorage.setItem(STORE_KEY, JSON.stringify({ code, token }));
    history.replaceState(null, "", `${location.pathname}?room=${code}`);
  });
  socket.on("rejoin_failed", () => localStorage.removeItem(STORE_KEY));
  socket.on("error_msg", (m) => toast(m));
  socket.on("kicked", () => { toast("You were removed from the room."); localStorage.removeItem(STORE_KEY); S = null; showScreen("home"); });
  socket.on("disconnect", () => toast("Connection lost — reconnecting…"));
  socket.on("state", (snap) => { S = snap; render(); });

  /* ---------------- Map (built once) ---------------- */
  const mapEl = $("map");
  STATES.forEach((s) => {
    const b = document.createElement("button");
    b.className = "tile";
    b.id = "tile-" + s.id;
    b.style.gridColumn = s.col + 1;
    b.style.gridRow = s.row + 1;
    b.setAttribute("aria-label", s.name);
    b.innerHTML = `<span class="t-castle"></span><span class="t-abbr">${s.id}</span><span class="t-val"></span>`;
    b.addEventListener("click", () => onTileClick(s.id));
    b.addEventListener("mouseenter", () => showInfo(s.id));
    mapEl.appendChild(b);
  });

  function showInfo(sid) {
    if (!S) return;
    const s = BY_ID[sid];
    const owner = player(S.owners[sid]);
    const castleOf = S.players.find((p) => p.castle === sid);
    $("state-info").innerHTML = `<b>${esc(s.name)}</b> (${sid}) · ${owner ? `<span style="color:${owner.color};font-weight:800">${esc(owner.name)}</span>` : "free"}`
      + `${S.values[sid] ? ` · ${S.values[sid]} pts` : ""}${castleOf ? " · 🏰 castle" : ""} · borders: ${s.n.join(", ")}`;
  }

  function myTargets() {
    const t = S && S.turn;
    if (!t || !t.targets || t.pid !== S.me) return null;
    return t.targets;
  }

  function onTileClick(sid) {
    showInfo(sid);
    const targets = myTargets();
    if (!targets || !targets.includes(sid)) return;
    if (coarse && selected !== sid) {
      selected = sid;
      const verb = S.turn.kind === "castle" ? "Build castle in" : S.turn.kind === "attack" ? "Attack" : "Claim";
      $("confirm-text").textContent = `${verb} ${BY_ID[sid].name}?`;
      $("confirm-bar").classList.remove("hidden");
      paintMap();
      return;
    }
    sendSelect(sid);
  }
  $("btn-confirm").onclick = () => { if (selected) sendSelect(selected); };
  function sendSelect(sid) {
    socket.emit("select_state", { sid });
    selected = null;
    $("confirm-bar").classList.add("hidden");
  }

  function paintMap() {
    const targets = (S.turn && S.turn.targets) || null;
    const mine = myTargets();
    const castleOwner = {};
    S.players.forEach((p) => { if (p.castle) castleOwner[p.castle] = p; });
    const battleTarget = S.turn && S.turn.target;
    STATES.forEach((s) => {
      const el = $("tile-" + s.id);
      const ownerId = S.owners[s.id];
      const owner = player(ownerId);
      const cp = castleOwner[s.id];
      el.style.background = owner ? owner.color : "";
      el.classList.toggle("owned", !!owner);
      el.classList.toggle("castle", !!cp);
      el.classList.toggle("target", !!(targets && targets.includes(s.id)) && (!!mine || S.turn.kind !== "question"));
      el.classList.toggle("dim", !!(mine && !mine.includes(s.id)));
      el.classList.toggle("selected", selected === s.id);
      el.classList.toggle("battle", battleTarget === s.id && (S.turn.kind === "question" || S.turn.kind === "reveal"));
      el.querySelector(".t-castle").innerHTML = cp ? (cp.alive ? "♜".repeat(cp.towers) : "✝") : "";
      el.querySelector(".t-val").textContent = S.values[s.id] ? S.values[s.id] : "";
      if (lastOwners[s.id] !== ownerId && ownerId && Object.keys(lastOwners).length) {
        el.classList.remove("flash"); void el.offsetWidth; el.classList.add("flash");
      }
    });
    lastOwners = { ...S.owners };
  }

  /* ---------------- Main render ---------------- */
  function render() {
    if (!S) return;
    if (S.phase === "LOBBY") { renderLobby(); return; }
    showScreen("game");
    renderTop();
    renderPlayers();
    paintMap();
    renderAction();
    renderLog();
    renderQuestion();
    renderReveal();
    renderOver();
  }

  function renderLobby() {
    showScreen("lobby");
    ["overlay-question", "overlay-reveal", "overlay-over"].forEach((id) => $(id).classList.add("hidden"));
    $("lobby-code").textContent = S.code;
    $("lobby-count").textContent = `${S.players.length}/${S.maxPlayers}`;
    const ul = $("lobby-players");
    ul.innerHTML = "";
    S.players.forEach((p) => {
      const li = document.createElement("li");
      li.innerHTML = `${shield(p)}<span class="lp-name">${esc(p.name)}${p.id === S.me ? " (you)" : ""}</span>
        ${p.id === S.hostId ? '<span class="tag host">HOST</span>' : ""}
        ${p.isBot ? '<span class="tag">BOT</span>' : ""}
        ${!p.connected ? '<span class="tag off">OFFLINE</span>' : ""}
        ${isHost() && p.id !== S.me ? `<button class="kick" data-pid="${p.id}" aria-label="Remove">✕</button>` : ""}`;
      ul.appendChild(li);
    });
    for (let i = S.players.length; i < S.maxPlayers; i++) {
      const li = document.createElement("li");
      li.className = "empty";
      li.textContent = "Open slot — share the code";
      ul.appendChild(li);
    }
    ul.querySelectorAll(".kick").forEach((b) => (b.onclick = () => socket.emit("kick", { pid: b.dataset.pid })));
    $("lobby-host-actions").classList.toggle("hidden", !isHost());
    $("lobby-wait").classList.toggle("hidden", isHost());
    $("btn-add-bot").disabled = S.players.length >= S.maxPlayers;
    $("btn-start").disabled = S.players.length < 2;
    $("btn-start").textContent = S.players.length < 2 ? "Need 2+ players" : `⚔ Start campaign (${S.players.length})`;
  }

  function renderTop() {
    const names = { CASTLES: "Castles", EXPANSION: "Expansion", BATTLE: "Battles", GAMEOVER: "Finished" };
    $("phase-pill").textContent = names[S.phase] || S.phase;
    let sub = "";
    const free = STATES.filter((s) => !S.owners[s.id]).length;
    if (S.phase === "EXPANSION") sub = `Round ${S.expansion.q} · ${free} free states`;
    if (S.phase === "BATTLE" && S.battle) sub = `Round ${Math.min(S.battle.round, S.battle.maxRounds)} / ${S.battle.maxRounds}`;
    if (S.phase === "CASTLES") sub = "Place your castle";
    $("phase-sub").textContent = sub;
    $("deck-counter").textContent = `Q ${S.deck.used}/${S.deck.total}`;
  }

  function renderPlayers() {
    const bar = $("players-bar");
    const activeId = S.turn && S.turn.pid;
    const q = S.question;
    bar.innerHTML = S.players.map((p) => {
      const answered = q && q.answeredIds.includes(p.id);
      const inBattle = S.turn && (S.turn.attacker === p.id || S.turn.defender === p.id);
      return `<div class="pcard ${p.id === activeId || inBattle ? "active" : ""} ${!p.alive ? "dead" : ""} ${p.id === S.me ? "me" : ""}">
        ${shield(p)}
        <div class="pc-body">
          <div class="pc-name">${esc(p.name)}${p.isBot ? " 🤖" : ""}</div>
          <div class="pc-meta"><span class="pc-towers" style="color:${p.color}">${p.alive ? towers(p.towers) : "fallen"}</span><span>${p.states} st.</span></div>
        </div>
        <div class="pc-score">${p.score}</div>
        ${!p.isBot ? `<span class="pc-status ${p.connected ? "" : "off"}" title="${p.connected ? "online" : "offline"}"></span>` : ""}
        ${answered ? '<span class="pc-check">✓</span>' : ""}
      </div>`;
    }).join("");
  }

  function renderAction() {
    const t = S.turn;
    const el = $("action-text");
    let text = "", mine = false;
    if (S.phase === "GAMEOVER") text = "🏆 The campaign is over!";
    else if (!t) text = "Preparing the next move…";
    else {
      const p = player(t.pid);
      mine = t.pid === S.me;
      if (t.kind === "castle") text = mine ? "🏰 Your turn: build your castle on a glowing state" : `🏰 ${p.name} is building a castle…`;
      else if (t.kind === "pick") text = mine ? `🚩 You won! Claim ${t.picksLeft} state${t.picksLeft > 1 ? "s" : ""} (neighbouring first)` : `🚩 ${p.name} is claiming ${t.picksLeft} state${t.picksLeft > 1 ? "s" : ""}…`;
      else if (t.kind === "attack") text = mine ? "⚔ Your turn: choose an enemy state to attack" : `⚔ ${p.name} is choosing a target…`;
      else if (t.kind === "question" || t.kind === "reveal") {
        if (t.attacker) text = `⚔ ${player(t.attacker).name} attacks ${player(t.defender).name} — ${BY_ID[t.target].name}${t.isCastle ? " (castle)" : ""}`;
        else text = "❓ Question for everyone — fastest correct answers win land";
        mine = false;
      }
    }
    el.textContent = text;
    el.classList.toggle("mine", mine);

    const key = t ? `${t.kind}-${t.pid || ""}-${t.picksLeft || ""}-${S.deck.used}` : null;
    if (key !== turnKey) {
      turnKey = key;
      if (t && t.remainingMs != null && t.kind !== "question") {
        turnDuration = Math.max(1, t.remainingMs);
        turnDeadline = performance.now() + t.remainingMs;
      } else turnDeadline = 0;
      if (mine) sfx.turn();
      if (!mine) { selected = null; $("confirm-bar").classList.add("hidden"); }
    }
    if (!myTargets()) { selected = null; $("confirm-bar").classList.add("hidden"); }
  }

  function renderLog() {
    $("log").innerHTML = S.log.slice().reverse().map((l) => `<li style="border-left-color:${l.color || "#d4a017"}">${esc(l.text)}</li>`).join("");
  }

  /* ---------------- Question overlay ---------------- */
  function renderQuestion() {
    const q = S.question;
    const ov = $("overlay-question");
    if (!q) { ov.classList.add("hidden"); qKey = null; return; }
    const key = `${S.deck.used}`;
    const amIn = q.participants.includes(S.me);
    if (key !== qKey) {
      qKey = key;
      localAnswer = q.myAnswer ? q.myAnswer.value : null;
      qDuration = q.durationMs;
      qStart = performance.now() - (q.durationMs - q.remainingMs);
      qDeadline = performance.now() + q.remainingMs;
      buildQuestion(q, amIn);
      ov.classList.remove("hidden");
      if (amIn) sfx.turn();
    }
    if (q.myAnswer && !localAnswer) localAnswer = q.myAnswer.value;
    updateQuestionState(q, amIn);
  }

  function buildQuestion(q, amIn) {
    $("q-category").textContent = q.category;
    const t = S.turn || {};
    $("q-context").textContent = t.attacker
      ? `${player(t.attacker).name} ⚔ ${player(t.defender).name}`
      : "Everyone answers";
    $("q-text").textContent = q.text;
    const opts = $("q-options");
    opts.innerHTML = "";
    $("q-text-form").classList.add("hidden");
    if (q.type === "choice") {
      q.options.forEach((o, i) => {
        const b = document.createElement("button");
        b.className = "q-opt";
        b.dataset.i = i;
        b.innerHTML = `<span class="k">${"ABCD"[i]}</span><span>${esc(o)}</span>`;
        b.onclick = () => submit(i, o);
        opts.appendChild(b);
      });
    } else if (amIn) {
      $("q-text-form").classList.remove("hidden");
      $("q-text-input").value = "";
      setTimeout(() => { if (!localAnswer) $("q-text-input").focus(); }, 60);
    }
  }

  function updateQuestionState(q, amIn) {
    const locked = !!localAnswer || !amIn;
    document.querySelectorAll(".q-opt").forEach((b) => {
      b.disabled = locked;
      const chosen = localAnswer != null && q.options && q.options[b.dataset.i] === localAnswer;
      b.classList.toggle("chosen", chosen);
      b.classList.toggle("faded", locked && !chosen && amIn);
    });
    $("q-text-input").disabled = locked;
    $("q-text-form").querySelector("button").disabled = locked;
    if (localAnswer && q.type === "text") $("q-text-form").classList.add("hidden");

    const saved = $("q-saved");
    saved.classList.remove("spectate");
    if (!amIn) {
      saved.classList.remove("hidden");
      saved.classList.add("spectate");
      saved.textContent = "👀 You are watching this duel.";
    } else if (localAnswer) {
      saved.classList.remove("hidden");
      const tm = q.myAnswer ? ` in ${q.myAnswer.time.toFixed(2)}s` : "";
      saved.textContent = `✓ Answer saved${tm}: “${localAnswer}” — waiting for the others…`;
    } else saved.classList.add("hidden");

    $("q-progress").innerHTML = q.participants.map((pid) => {
      const p = player(pid);
      const done = q.answeredIds.includes(pid);
      return `<span class="who"><span class="dot" style="background:${p.color}">${done ? "✓" : "…"}</span>${esc(p.name)}</span>`;
    }).join("");
  }

  function submit(value, display) {
    if (localAnswer || !S.question) return;
    const elapsed = (performance.now() - qStart) / 1000;
    localAnswer = display;
    socket.emit("answer", { value, elapsed });
    updateQuestionState(S.question, true);
  }
  $("q-text-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const v = $("q-text-input").value.trim();
    if (!v) return;
    submit(v, v);
  });
  document.addEventListener("keydown", (e) => {
    if (!S || !S.question || S.question.type !== "choice" || localAnswer) return;
    if (document.activeElement && document.activeElement.tagName === "INPUT") return;
    const map = { 1: 0, 2: 1, 3: 2, 4: 3, a: 0, b: 1, c: 2, d: 3 };
    const i = map[e.key.toLowerCase()];
    if (i !== undefined && S.question.participants.includes(S.me)) submit(i, S.question.options[i]);
  });

  /* ---------------- Reveal overlay ---------------- */
  let lastRevealKey = null;
  function renderReveal() {
    const r = S.reveal;
    const ov = $("overlay-reveal");
    if (!r) { ov.classList.add("hidden"); lastRevealKey = null; return; }
    const key = `${S.deck.used}`;
    if (key !== lastRevealKey) {
      lastRevealKey = key;
      revealDuration = Math.max(1, S.turn ? S.turn.remainingMs : 6000);
      revealDeadline = performance.now() + revealDuration;
      const mine = r.ranking.find((x) => x.pid === S.me);
      if (mine) (mine.correct ? sfx.ok : sfx.bad)();
    }
    ov.classList.remove("hidden");
    $("r-category").textContent = r.category;
    $("r-question").textContent = r.text;
    $("r-correct").textContent = r.correctText;
    $("r-ranking").innerHTML = r.ranking.map((x, i) => {
      const p = player(x.pid);
      return `<li class="${x.correct ? "ok" : "bad"}">
        <span class="rk">${x.correct ? i + 1 + "." : "✗"}</span>
        <span class="nm"><span style="color:${p.color}">●</span> ${esc(p.name)}<span class="ans">${x.answer != null ? esc(x.answer) : "no answer"}</span></span>
        <span class="tm">${x.time != null ? x.time.toFixed(2) + "s" : "—"}</span>
      </li>`;
    }).join("");
    $("r-outcome").textContent = r.outcome;
  }

  /* ---------------- Game over ---------------- */
  let overShown = false;
  function renderOver() {
    const ov = $("overlay-over");
    if (S.phase !== "GAMEOVER" || !S.standings) { ov.classList.add("hidden"); overShown = false; return; }
    ov.classList.remove("hidden");
    if (!overShown) { overShown = true; sfx.win(); }
    const top = S.standings[0];
    $("over-title").textContent = `${top.name} conquered America!`;
    $("over-list").innerHTML = S.standings.map((p, i) => {
      const acc = p.answered ? Math.round((p.correct / p.answered) * 100) : 0;
      return `<li class="${i === 0 ? "win" : ""}">
        <b>${i === 0 ? "🥇" : i === 1 ? "🥈" : i === 2 ? "🥉" : i + 1 + "."}</b>
        ${shield(p)}
        <div class="ol-body">
          <div class="ol-name">${esc(p.name)}${p.alive ? "" : " · fallen"}</div>
          <div class="ol-stats">${p.states} states · ${p.correct}/${p.answered} correct (${acc}%) · ${p.fastest}× fastest${p.avgTime != null ? ` · avg ${p.avgTime}s` : ""}</div>
        </div>
        <div class="ol-score">${p.score}</div>
      </li>`;
    }).join("");
    $("btn-again").classList.toggle("hidden", !isHost());
    $("over-wait").classList.toggle("hidden", isHost());
  }

  /* ---------------- Timers (smooth countdown bars) ---------------- */
  function tick() {
    const t = performance.now();
    if (S && S.question && qDeadline) {
      const left = Math.max(0, qDeadline - t);
      $("q-timer").textContent = Math.ceil(left / 1000);
      $("q-timer").classList.toggle("low", left < 5000);
      $("q-timebar-fill").style.width = (left / qDuration) * 100 + "%";
    }
    if (S && S.reveal && revealDeadline) {
      $("r-timebar-fill").style.width = (Math.max(0, revealDeadline - t) / revealDuration) * 100 + "%";
    }
    const fill = $("action-timer-fill");
    if (turnDeadline) fill.style.width = (Math.max(0, turnDeadline - t) / turnDuration) * 100 + "%";
    else fill.style.width = "0%";
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
})();
