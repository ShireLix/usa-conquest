/* ============================================================================
   USA CONQUEST — realtime multiplayer server (Honfoglaló rules, 1-5 players)
   Server-authoritative: answers, timing and map changes are decided here,
   so every player can play on their own device at the same time.
   ============================================================================ */
const express = require("express");
const http = require("http");
const path = require("path");
const crypto = require("crypto");
const { Server } = require("socket.io");

const QUESTIONS = require("./questions");
const { STATES } = require("./public/states");

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });
const PORT = process.env.PORT || 3000;

app.use(express.static(path.join(__dirname, "public")));
app.get("/health", (req, res) => res.json({ ok: true, rooms: rooms.size }));

/* ----------------------------------------------------------------------------
   BALANCE SETTINGS — tuned so a full match fits into 36-56 questions
   ---------------------------------------------------------------------------- */
const CFG = {
  MAX_PLAYERS: 5,
  CHOICE_TIME: 20000,        // ms to answer a 4-option question
  TEXT_TIME: 30000,          // ms to answer a typed question
  CASTLE_TIME: 20000,        // ms to place a castle
  PICK_TIME: 12000,          // ms per territory pick / attack target
  REVEAL_TIME: 6500,         // ms the result screen stays visible
  EXPANSION_PICKS: [3, 2, 1, 1, 1], // picks for 1st, 2nd, 3rd... fastest CORRECT answer
  MAX_EXPANSION_QUESTIONS: 14,
  MAX_BATTLE_ROUNDS: 6,
  MIN_BATTLE_ROUNDS: 2,
  STATE_VALUE: 200,
  CASTLE_VALUE: 1000,
  DEFENSE_BONUS: 100,        // a successfully defended state gains value
  TOWERS: 3,
  LATENCY_GRACE: 1500        // ms of network latency compensation
};

const COLORS = ["#c8102e", "#1d4ed8", "#15803d", "#d97706", "#7e22ce"];
const BOT_NAMES = ["Uncle Sam Bot", "Liberty Bot", "Eagle Bot", "Cowboy Bot"];
const STATE_BY_ID = Object.fromEntries(STATES.map((s) => [s.id, s]));

const rooms = new Map();

/* ----------------------------------------------------------------------------
   HELPERS
   ---------------------------------------------------------------------------- */
const now = () => Date.now();
const rand = (a, b) => a + Math.random() * (b - a);
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
function genCode() {
  const L = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let c;
  do { c = Array.from({ length: 5 }, () => L[Math.floor(Math.random() * L.length)]).join(""); } while (rooms.has(c));
  return c;
}
function cleanName(n, fallback) {
  const s = String(n || "").replace(/[<>]/g, "").trim().slice(0, 16);
  return s || fallback;
}
function normalize(s) {
  return String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ").trim().replace(/^(a|an|the) /, "");
}
function levenshtein(a, b) {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return dp[a.length][b.length];
}
function textMatches(input, accept) {
  const v = normalize(input);
  if (!v) return false;
  return accept.some((a) => {
    const t = normalize(a);
    if (v === t || v.replace(/ /g, "") === t.replace(/ /g, "")) return true;
    const tol = t.length >= 9 ? 2 : t.length >= 5 ? 1 : 0;
    return tol > 0 && levenshtein(v, t) <= tol;
  });
}

/* ----------------------------------------------------------------------------
   ROOM / PLAYER MANAGEMENT
   ---------------------------------------------------------------------------- */
function createPlayer(room, name, isBot, socketId) {
  const used = room.players.map((p) => p.color);
  const color = COLORS.find((c) => !used.includes(c));
  return {
    id: crypto.randomBytes(4).toString("hex"),
    token: crypto.randomBytes(12).toString("hex"),
    name, isBot, color, socketId: socketId || null,
    connected: !!isBot || !!socketId,
    stats: { answered: 0, correct: 0, fastest: 0, totalCorrectTime: 0 }
  };
}

function playerById(room, id) { return room.players.find((p) => p.id === id); }

function log(room, text, color) {
  room.game.log.push({ text, color: color || null, t: now() });
  if (room.game.log.length > 60) room.game.log.shift();
}

function freshGame() {
  return {
    phase: "LOBBY", owners: {}, values: {}, castles: {}, towers: {}, alive: {},
    deck: [], deckIdx: 0, turn: null, question: null, reveal: null,
    log: [], pickQueue: [], expansionQ: 0, battle: null, order: [], standings: null
  };
}

function clearTimer(room) {
  if (room.timer) clearTimeout(room.timer);
  room.timer = null;
  (room.botTimers || []).forEach(clearTimeout);
  room.botTimers = [];
}
function later(room, ms, fn) {
  if (room.timer) clearTimeout(room.timer);
  room.timer = setTimeout(() => { room.timer = null; try { fn(); } catch (e) { console.error(e); } }, ms);
}
function botLater(room, ms, fn) {
  room.botTimers = room.botTimers || [];
  room.botTimers.push(setTimeout(() => { try { fn(); } catch (e) { console.error(e); } }, ms));
}

/* ----------------------------------------------------------------------------
   GAME QUERIES
   ---------------------------------------------------------------------------- */
const g = (room) => room.game;
const alivePlayers = (room) => room.players.filter((p) => g(room).alive[p.id]);
const ownedBy = (room, pid) => STATES.filter((s) => g(room).owners[s.id] === pid).map((s) => s.id);
const freeStates = (room) => STATES.filter((s) => !g(room).owners[s.id]).map((s) => s.id);
const deckLeft = (room) => g(room).deck.length - g(room).deckIdx;

function score(room, pid) {
  return ownedBy(room, pid).reduce((sum, sid) => sum + (g(room).values[sid] || 0), 0);
}

function validCastleTargets(room) {
  const owners = g(room).owners;
  const free = freeStates(room);
  // Castles cannot touch another player's territory (fair starting positions)
  const spaced = free.filter((sid) => !STATE_BY_ID[sid].n.some((nb) => owners[nb]));
  return spaced.length ? spaced : free;
}

function validExpansionTargets(room, pid) {
  const owners = g(room).owners;
  const free = freeStates(room);
  const adj = free.filter((sid) => STATE_BY_ID[sid].n.some((nb) => owners[nb] === pid));
  return adj.length ? adj : free;
}

function validAttackTargets(room, pid) {
  const owners = g(room).owners;
  return STATES.filter((s) => owners[s.id] && owners[s.id] !== pid && g(room).alive[owners[s.id]] &&
    s.n.some((nb) => owners[nb] === pid)).map((s) => s.id);
}

/* ----------------------------------------------------------------------------
   SNAPSHOT (sent to every client after each change)
   ---------------------------------------------------------------------------- */
function snapshotFor(room, viewer) {
  const game = g(room);
  const t = now();
  let question = null;
  if (game.question) {
    const q = game.question;
    question = {
      type: q.type, category: q.category, text: q.text, options: q.options,
      participants: q.participants, answeredIds: Object.keys(q.answers),
      remainingMs: Math.max(0, q.deadline - t), durationMs: q.duration,
      myAnswer: viewer && q.answers[viewer.id] ? { value: q.answers[viewer.id].display, time: q.answers[viewer.id].time } : null,
      context: q.context
    };
  }
  let turn = null;
  if (game.turn) {
    turn = { ...game.turn, remainingMs: Math.max(0, (game.turn.deadline || t) - t) };
    delete turn.deadline;
  }
  return {
    code: room.code,
    me: viewer ? viewer.id : null,
    hostId: room.hostId,
    phase: game.phase,
    players: room.players.map((p) => ({
      id: p.id, name: p.name, color: p.color, isBot: p.isBot, connected: p.connected,
      score: score(room, p.id), states: ownedBy(room, p.id).length,
      towers: game.towers[p.id] ?? CFG.TOWERS, alive: game.phase === "LOBBY" ? true : !!game.alive[p.id],
      castle: game.castles[p.id] || null
    })),
    owners: game.owners, values: game.values, castles: game.castles,
    turn, question, reveal: game.reveal,
    battle: game.battle ? { round: game.battle.round, maxRounds: game.battle.maxRounds } : null,
    expansion: { q: game.expansionQ, max: CFG.MAX_EXPANSION_QUESTIONS },
    deck: { used: game.deckIdx, total: game.deck.length },
    log: game.log.slice(-25),
    standings: game.standings,
    maxPlayers: CFG.MAX_PLAYERS
  };
}

function broadcast(room) {
  room.players.forEach((p) => {
    if (!p.isBot && p.socketId) io.to(p.socketId).emit("state", snapshotFor(room, p));
  });
}

/* ----------------------------------------------------------------------------
   PHASE 1 — CASTLE PLACEMENT
   ---------------------------------------------------------------------------- */
function startGame(room) {
  clearTimer(room);
  const prevLog = [];
  room.game = freshGame();
  room.game.log = prevLog;
  const game = g(room);
  game.phase = "CASTLES";
  game.deck = shuffle(QUESTIONS).map((q) => prepareQuestion(q));
  game.order = shuffle(room.players.map((p) => p.id));
  room.players.forEach((p) => {
    game.alive[p.id] = true;
    game.towers[p.id] = CFG.TOWERS;
    p.stats = { answered: 0, correct: 0, fastest: 0, totalCorrectTime: 0 };
  });
  game.castleIdx = 0;
  log(room, `The campaign begins! ${room.players.length} leaders fight for 50 states.`);
  promptCastle(room);
}

function prepareQuestion(q) {
  if (q.type === "choice") {
    const idx = shuffle([0, 1, 2, 3]);
    return { ...q, options: idx.map((i) => q.options[i]), answer: idx.indexOf(q.answer) };
  }
  return { ...q };
}

function promptCastle(room) {
  const game = g(room);
  if (game.castleIdx >= game.order.length) {
    game.turn = null;
    log(room, "All castles are built. Expansion begins!");
    broadcast(room);
    later(room, 1500, () => startExpansion(room));
    return;
  }
  const pid = game.order[game.castleIdx];
  game.turn = { kind: "castle", pid, targets: validCastleTargets(room), deadline: now() + CFG.CASTLE_TIME };
  broadcast(room);
  const p = playerById(room, pid);
  if (p.isBot || !p.connected) botLater(room, rand(900, 1800), () => placeCastle(room, pid, pick(game.turn.targets)));
  later(room, CFG.CASTLE_TIME, () => placeCastle(room, pid, pick(game.turn.targets)));
}

function placeCastle(room, pid, sid) {
  const game = g(room);
  if (game.phase !== "CASTLES" || !game.turn || game.turn.kind !== "castle" || game.turn.pid !== pid) return;
  if (!game.turn.targets.includes(sid)) return;
  clearTimer(room);
  game.owners[sid] = pid;
  game.values[sid] = CFG.CASTLE_VALUE;
  game.castles[pid] = sid;
  const p = playerById(room, pid);
  log(room, `${p.name} built a castle in ${STATE_BY_ID[sid].name}.`, p.color);
  game.castleIdx++;
  game.turn = null;
  broadcast(room);
  later(room, 700, () => promptCastle(room));
}

/* ----------------------------------------------------------------------------
   PHASE 2 — EXPANSION (everyone answers at once, fastest correct picks most)
   ---------------------------------------------------------------------------- */
function startExpansion(room) {
  const game = g(room);
  game.phase = "EXPANSION";
  game.expansionQ = 0;
  nextExpansionQuestion(room);
}

function nextExpansionQuestion(room) {
  const game = g(room);
  const free = freeStates(room);
  const reserve = Math.max(1, alivePlayers(room).length) * CFG.MIN_BATTLE_ROUNDS;
  if (free.length === 0) return startBattle(room);
  if (game.expansionQ >= CFG.MAX_EXPANSION_QUESTIONS || deckLeft(room) <= reserve) {
    autoFill(room);
    return startBattle(room);
  }
  game.expansionQ++;
  askQuestion(room, alivePlayers(room).map((p) => p.id), "expansion", {
    apply: (ranking) => {
      const winners = ranking.filter((r) => r.correct);
      let remaining = freeStates(room).length;
      game.pickQueue = [];
      winners.forEach((r, i) => {
        const n = Math.min(CFG.EXPANSION_PICKS[i] || 1, remaining);
        if (n > 0) { game.pickQueue.push({ pid: r.pid, picks: n }); remaining -= n; }
      });
      if (!game.pickQueue.length) return "Nobody answered correctly — no states claimed this round.";
      return game.pickQueue.map((q) => `${playerById(room, q.pid).name} +${q.picks}`).join(" · ");
    },
    next: () => processPickQueue(room)
  });
}

function processPickQueue(room) {
  const game = g(room);
  if (!freeStates(room).length || !game.pickQueue.length) {
    game.turn = null;
    game.pickQueue = [];
    broadcast(room);
    later(room, 600, () => nextExpansionQuestion(room));
    return;
  }
  const head = game.pickQueue[0];
  const targets = validExpansionTargets(room, head.pid);
  game.turn = { kind: "pick", pid: head.pid, picksLeft: head.picks, targets, deadline: now() + CFG.PICK_TIME };
  broadcast(room);
  const p = playerById(room, head.pid);
  const autoPick = () => claimState(room, head.pid, bestTarget(room, targets));
  if (p.isBot || !p.connected) botLater(room, rand(700, 1300), autoPick);
  later(room, CFG.PICK_TIME, autoPick);
}

function bestTarget(room, targets) {
  // Prefer states with many free neighbours (room to grow)
  const owners = g(room).owners;
  const scored = targets.map((sid) => ({ sid, s: STATE_BY_ID[sid].n.filter((nb) => !owners[nb]).length + Math.random() }));
  scored.sort((a, b) => b.s - a.s);
  return scored[0].sid;
}

function claimState(room, pid, sid) {
  const game = g(room);
  if (game.phase !== "EXPANSION" || !game.turn || game.turn.kind !== "pick" || game.turn.pid !== pid) return;
  if (!game.turn.targets.includes(sid)) return;
  clearTimer(room);
  game.owners[sid] = pid;
  game.values[sid] = CFG.STATE_VALUE;
  const p = playerById(room, pid);
  log(room, `${p.name} claimed ${STATE_BY_ID[sid].name}.`, p.color);
  const head = game.pickQueue[0];
  head.picks--;
  if (head.picks <= 0) game.pickQueue.shift();
  game.turn = null;
  processPickQueue(room);
}

function autoFill(room) {
  const game = g(room);
  let free = freeStates(room);
  if (!free.length) return;
  log(room, `Remaining ${free.length} states are split among neighbours.`);
  let guard = 0;
  while (free.length && guard++ < 200) {
    for (const sid of shuffle(free)) {
      const nbOwners = STATE_BY_ID[sid].n.map((nb) => game.owners[nb]).filter(Boolean);
      const candidates = nbOwners.length ? [...new Set(nbOwners)] : alivePlayers(room).map((p) => p.id);
      candidates.sort((a, b) => ownedBy(room, a).length - ownedBy(room, b).length);
      game.owners[sid] = candidates[0];
      game.values[sid] = CFG.STATE_VALUE;
    }
    free = freeStates(room);
  }
}

/* ----------------------------------------------------------------------------
   PHASE 3 — BATTLES (attacker vs defender, correct + faster wins)
   ---------------------------------------------------------------------------- */
function startBattle(room) {
  const game = g(room);
  game.phase = "BATTLE";
  game.pickQueue = [];
  const alive = alivePlayers(room).length;
  const rounds = Math.max(1, Math.min(CFG.MAX_BATTLE_ROUNDS, Math.floor(deckLeft(room) / Math.max(1, alive))));
  game.battle = { round: 1, maxRounds: rounds, turnIdx: 0, order: battleOrder(room) };
  log(room, `Battle phase: ${rounds} rounds. Weakest leader attacks first!`);
  broadcast(room);
  later(room, 1500, () => nextAttack(room));
}

function battleOrder(room) {
  // Balance: lowest score attacks first each round
  return alivePlayers(room).map((p) => p.id).sort((a, b) => score(room, a) - score(room, b));
}

function nextAttack(room) {
  const game = g(room);
  const b = game.battle;
  if (alivePlayers(room).length <= 1 || b.round > b.maxRounds || deckLeft(room) <= 0) return endGame(room);
  if (b.turnIdx >= b.order.length) {
    b.round++; b.turnIdx = 0; b.order = battleOrder(room);
    return nextAttack(room);
  }
  const pid = b.order[b.turnIdx];
  const targets = game.alive[pid] ? validAttackTargets(room, pid) : [];
  if (!targets.length) { b.turnIdx++; return nextAttack(room); }
  game.turn = { kind: "attack", pid, targets, deadline: now() + CFG.PICK_TIME };
  broadcast(room);
  const p = playerById(room, pid);
  const auto = () => launchAttack(room, pid, botAttackTarget(room, pid, targets));
  if (p.isBot || !p.connected) botLater(room, rand(1000, 1800), auto);
  later(room, CFG.PICK_TIME, auto);
}

function botAttackTarget(room, pid, targets) {
  const game = g(room);
  const castleHit = targets.find((sid) => Object.entries(game.castles).some(([op, cs]) => cs === sid && game.towers[op] === 1));
  if (castleHit) return castleHit;
  const normal = targets.filter((sid) => !Object.values(game.castles).includes(sid));
  return pick(normal.length && Math.random() < 0.8 ? normal : targets);
}

function launchAttack(room, pid, sid) {
  const game = g(room);
  if (game.phase !== "BATTLE" || !game.turn || game.turn.kind !== "attack" || game.turn.pid !== pid) return;
  if (!game.turn.targets.includes(sid)) return;
  clearTimer(room);
  const defId = game.owners[sid];
  const attacker = playerById(room, pid);
  const defender = playerById(room, defId);
  const isCastle = game.castles[defId] === sid;
  game.turn = null;
  log(room, `${attacker.name} attacks ${defender.name}${isCastle ? "'s CASTLE" : ""} in ${STATE_BY_ID[sid].name}!`, attacker.color);
  askQuestion(room, [pid, defId], "battle", {
    meta: { attacker: pid, defender: defId, target: sid, isCastle },
    apply: (ranking) => resolveBattle(room, pid, defId, sid, isCastle, ranking),
    next: () => { game.battle.turnIdx++; nextAttack(room); }
  });
}

function resolveBattle(room, aId, dId, sid, isCastle, ranking) {
  const game = g(room);
  const A = playerById(room, aId), D = playerById(room, dId);
  const ra = ranking.find((r) => r.pid === aId), rd = ranking.find((r) => r.pid === dId);
  const attackerWins = ra.correct && (!rd.correct || ra.time < rd.time);
  const st = STATE_BY_ID[sid].name;
  if (!attackerWins) {
    game.values[sid] = (game.values[sid] || 0) + CFG.DEFENSE_BONUS;
    const why = ra.correct && rd.correct ? " (faster answer)" : "";
    log(room, `${D.name} defended ${st}${why}. +${CFG.DEFENSE_BONUS} fortification.`, D.color);
    return `🛡 ${D.name} defended ${st}${why}!`;
  }
  if (isCastle) {
    game.towers[dId]--;
    if (game.towers[dId] <= 0) {
      game.alive[dId] = false;
      ownedBy(room, dId).forEach((s) => { game.owners[s] = aId; });
      log(room, `👑 ${D.name}'s castle has fallen! ${A.name} takes the whole empire.`, A.color);
      return `👑 ${D.name}'s castle has fallen! ${A.name} takes all of their states!`;
    }
    log(room, `💥 ${A.name} destroyed a tower of ${D.name}'s castle (${game.towers[dId]} left).`, A.color);
    return `💥 Tower destroyed! ${D.name} has ${game.towers[dId]} tower(s) left.`;
  }
  game.owners[sid] = aId;
  log(room, `⚔ ${A.name} captured ${st} from ${D.name}.`, A.color);
  return `⚔ ${A.name} captured ${st}!`;
}

/* ----------------------------------------------------------------------------
   QUESTION ENGINE (simultaneous answers, saved server-side with timing)
   ---------------------------------------------------------------------------- */
function askQuestion(room, participants, context, handlers) {
  const game = g(room);
  if (deckLeft(room) <= 0) {
    if (game.phase === "EXPANSION") { autoFill(room); return startBattle(room); }
    return endGame(room);
  }
  const q = game.deck[game.deckIdx++];
  const duration = q.type === "choice" ? CFG.CHOICE_TIME : CFG.TEXT_TIME;
  const startedAt = now();
  game.reveal = null;
  game.turn = { kind: "question", ...(handlers.meta || {}) };
  game.question = {
    src: q, type: q.type, category: q.category, text: q.q,
    options: q.type === "choice" ? q.options : null,
    participants, answers: {}, startedAt, deadline: startedAt + duration, duration, context, handlers
  };
  broadcast(room);

  participants.forEach((pid) => {
    const p = playerById(room, pid);
    if (!p.isBot) return;
    const acc = q.type === "choice" ? 0.62 : 0.5;
    const t = q.type === "choice" ? rand(3500, 15000) : rand(6000, 24000);
    botLater(room, t, () => {
      if (game.question && game.question.src === q) {
        const ok = Math.random() < acc;
        const value = q.type === "choice"
          ? (ok ? q.answer : pick([0, 1, 2, 3].filter((i) => i !== q.answer)))
          : (ok ? q.accept[0] : "no idea");
        submitAnswer(room, pid, value, t / 1000);
      }
    });
  });
  later(room, duration + 300, () => resolveQuestion(room));
}

function submitAnswer(room, pid, value, clientSeconds) {
  const game = g(room);
  const q = game.question;
  if (!q || !q.participants.includes(pid) || q.answers[pid]) return;
  const serverElapsed = now() - q.startedAt;
  if (serverElapsed > q.duration + 1000) return;
  const client = Number(clientSeconds) * 1000;
  let time = Number.isFinite(client) ? Math.min(serverElapsed, Math.max(client, serverElapsed - CFG.LATENCY_GRACE)) : serverElapsed;
  time = Math.max(0, Math.round(time) / 1000);

  let correct = false, display = "";
  if (q.type === "choice") {
    const idx = Number(value);
    if (!(idx >= 0 && idx <= 3)) return;
    correct = idx === q.src.answer;
    display = q.options[idx];
    q.answers[pid] = { idx, correct, time, display };
  } else {
    display = String(value || "").slice(0, 60).trim();
    if (!display) return;
    correct = textMatches(display, q.src.accept);
    q.answers[pid] = { correct, time, display };
  }
  broadcast(room);
  const waiting = q.participants.filter((id) => !q.answers[id] && (playerById(room, id).isBot || playerById(room, id).connected));
  if (!waiting.length) later(room, 700, () => resolveQuestion(room));
}

function resolveQuestion(room) {
  const game = g(room);
  const q = game.question;
  if (!q) return;
  clearTimer(room);
  const ranking = q.participants.map((pid) => {
    const a = q.answers[pid];
    return { pid, correct: !!(a && a.correct), time: a ? a.time : null, answer: a ? a.display : null };
  }).sort((x, y) => (x.correct !== y.correct ? (x.correct ? -1 : 1) : (x.time ?? 999) - (y.time ?? 999)));

  ranking.forEach((r, i) => {
    const p = playerById(room, r.pid);
    p.stats.answered++;
    if (r.correct) {
      p.stats.correct++;
      p.stats.totalCorrectTime += r.time;
      if (i === 0) p.stats.fastest++;
    }
  });

  const outcome = q.handlers.apply(ranking);
  game.reveal = {
    text: q.text, type: q.type, category: q.category, options: q.options,
    correctIndex: q.type === "choice" ? q.src.answer : null,
    correctText: q.type === "choice" ? q.options[q.src.answer] : q.src.display,
    ranking, outcome, context: q.context,
    meta: game.turn && game.turn.kind === "question" ? { ...game.turn } : null
  };
  game.question = null;
  game.turn = { kind: "reveal", deadline: now() + CFG.REVEAL_TIME, ...(game.reveal.meta || {}) };
  broadcast(room);
  later(room, CFG.REVEAL_TIME, () => { game.reveal = null; q.handlers.next(); });
}

/* ----------------------------------------------------------------------------
   GAME OVER
   ---------------------------------------------------------------------------- */
function endGame(room) {
  const game = g(room);
  clearTimer(room);
  game.phase = "GAMEOVER";
  game.turn = null;
  game.question = null;
  game.reveal = null;
  game.standings = room.players.map((p) => ({
    id: p.id, name: p.name, color: p.color, alive: !!game.alive[p.id],
    score: score(room, p.id), states: ownedBy(room, p.id).length, towers: game.towers[p.id],
    answered: p.stats.answered, correct: p.stats.correct, fastest: p.stats.fastest,
    avgTime: p.stats.correct ? +(p.stats.totalCorrectTime / p.stats.correct).toFixed(2) : null
  })).sort((a, b) => b.score - a.score || b.correct - a.correct);
  log(room, `🏆 ${game.standings[0].name} conquered America!`, game.standings[0].color);
  broadcast(room);
}

/* ----------------------------------------------------------------------------
   SOCKET EVENTS
   ---------------------------------------------------------------------------- */
function roomOf(socket) { return socket.data.code ? rooms.get(socket.data.code) : null; }
function meOf(socket, room) { return room ? room.players.find((p) => p.id === socket.data.pid) : null; }

function attach(socket, room, player) {
  socket.data.code = room.code;
  socket.data.pid = player.id;
  player.socketId = socket.id;
  player.connected = true;
  socket.join(room.code);
  socket.emit("joined", { code: room.code, token: player.token, pid: player.id });
}

io.on("connection", (socket) => {
  socket.on("create_room", ({ name } = {}) => {
    const room = { code: genCode(), players: [], hostId: null, game: freshGame(), timer: null, botTimers: [] };
    const p = createPlayer(room, cleanName(name, "Player 1"), false, socket.id);
    room.players.push(p);
    room.hostId = p.id;
    rooms.set(room.code, room);
    attach(socket, room, p);
    broadcast(room);
  });

  socket.on("join_room", ({ code, name } = {}) => {
    const room = rooms.get(String(code || "").trim().toUpperCase());
    if (!room) return socket.emit("error_msg", "Room not found. Check the code.");
    if (room.game.phase !== "LOBBY") return socket.emit("error_msg", "This match has already started.");
    if (room.players.length >= CFG.MAX_PLAYERS) return socket.emit("error_msg", "Room is full (max 5 players).");
    const p = createPlayer(room, cleanName(name, `Player ${room.players.length + 1}`), false, socket.id);
    room.players.push(p);
    attach(socket, room, p);
    broadcast(room);
  });

  socket.on("rejoin", ({ code, token } = {}) => {
    const room = rooms.get(String(code || "").toUpperCase());
    const p = room && room.players.find((x) => x.token === token);
    if (!p) return socket.emit("rejoin_failed");
    attach(socket, room, p);
    broadcast(room);
  });

  socket.on("add_bot", () => {
    const room = roomOf(socket);
    if (!room || room.hostId !== socket.data.pid || room.game.phase !== "LOBBY") return;
    if (room.players.length >= CFG.MAX_PLAYERS) return;
    const used = room.players.map((p) => p.name);
    room.players.push(createPlayer(room, BOT_NAMES.find((n) => !used.includes(n)) || "Bot", true));
    broadcast(room);
  });

  socket.on("kick", ({ pid } = {}) => {
    const room = roomOf(socket);
    if (!room || room.hostId !== socket.data.pid || room.game.phase !== "LOBBY" || pid === room.hostId) return;
    const p = playerById(room, pid);
    if (!p) return;
    room.players = room.players.filter((x) => x.id !== pid);
    if (p.socketId) io.to(p.socketId).emit("kicked");
    broadcast(room);
  });

  socket.on("start_game", () => {
    const room = roomOf(socket);
    if (!room || room.hostId !== socket.data.pid || room.game.phase !== "LOBBY") return;
    if (room.players.length < 2) return socket.emit("error_msg", "At least 2 players needed (add a bot to play solo).");
    startGame(room);
  });

  socket.on("back_to_lobby", () => {
    const room = roomOf(socket);
    if (!room || room.hostId !== socket.data.pid || room.game.phase !== "GAMEOVER") return;
    clearTimer(room);
    room.game = freshGame();
    room.players = room.players.filter((p) => p.isBot || p.connected);
    broadcast(room);
  });

  socket.on("select_state", ({ sid } = {}) => {
    const room = roomOf(socket);
    const me = meOf(socket, room);
    if (!room || !me || !STATE_BY_ID[sid]) return;
    const kind = room.game.turn && room.game.turn.kind;
    if (kind === "castle") placeCastle(room, me.id, sid);
    else if (kind === "pick") claimState(room, me.id, sid);
    else if (kind === "attack") launchAttack(room, me.id, sid);
  });

  socket.on("answer", ({ value, elapsed } = {}) => {
    const room = roomOf(socket);
    const me = meOf(socket, room);
    if (room && me) submitAnswer(room, me.id, value, elapsed);
  });

  socket.on("leave", () => leaveRoom(socket, true));
  socket.on("disconnect", () => leaveRoom(socket, false));
});

function leaveRoom(socket, explicit) {
  const room = roomOf(socket);
  const me = meOf(socket, room);
  if (!room || !me || me.socketId !== socket.id) return;
  me.connected = false;
  me.socketId = null;
  if (explicit) socket.leave(room.code);
  socket.data.code = null;
  if (room.game.phase === "LOBBY" && explicit) {
    room.players = room.players.filter((p) => p.id !== me.id);
  }
  const humans = room.players.filter((p) => !p.isBot);
  if (!humans.length) { clearTimer(room); rooms.delete(room.code); return; }
  if (room.hostId === me.id) {
    const next = humans.find((p) => p.connected);
    if (next) room.hostId = next.id;
  }
  broadcast(room);
}

// Remove rooms where nobody has been connected for 30 minutes
setInterval(() => {
  for (const [code, room] of rooms) {
    const online = room.players.some((p) => !p.isBot && p.connected);
    if (online) room.idleSince = null;
    else if (!room.idleSince) room.idleSince = now();
    else if (now() - room.idleSince > 30 * 60 * 1000) { clearTimer(room); rooms.delete(code); }
  }
}, 60 * 1000);

server.listen(PORT, () => console.log(`USA Conquest running on http://localhost:${PORT}`));

module.exports = { textMatches, CFG };
