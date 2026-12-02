import crypto from 'node:crypto';
import { QUESTIONS, CATEGORIES } from './questions/index.js';

export const CORRECT_POINTS = [4, 3, 2, 1];
export const WRONG_POINTS = [-2, -2, -1, 0];
export const MAX_PLAYERS = 8;
export const MIN_PLAYERS_TO_START = 1;
export const ROUND_CHOICES = [5, 10, 15, 20, 30, 65];
export const CLUE_GRACE_MS = 1200;

export class GameError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

const rid = (n = 16) => crypto.randomBytes(n).toString('hex');

export function shuffle(arr, rnd = Math.random) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

export function cleanName(raw) {
  const n = String(raw ?? '').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 16);
  return n;
}

export class Room {
  constructor(code, { rnd = Math.random, now = () => Date.now() } = {}) {
    this.code = code;
    this.rnd = rnd;
    this.now = now;
    this.hostToken = rid();
    this.hostConnected = false;
    this.players = new Map(); // id -> player
    this.phase = 'lobby'; // lobby | round | reveal | final
    this.settings = { rounds: 10, categories: CATEGORIES.map((c) => c.id), hard: false, hostPlays: true, hostName: 'Host' };
    this.hostPlayerId = null;
    this.syncHostPlayer();
    this.queue = [];
    this.roundNo = 0;
    this.round = null;
    this.history = [];
    this.createdAt = now();
    this.lastActivity = now();
    this.version = 0;
  }

  touch() { this.lastActivity = this.now(); this.version++; }

  // ---- identity ----
  addPlayer(name) {
    name = cleanName(name);
    if (!name) throw new GameError('bad_name', 'Enter a name (1-16 characters).');
    const existing = [...this.players.values()].find((p) => p.name.toLowerCase() === name.toLowerCase());
    if (existing) {
      if (!existing.connected && !existing.isHost) { this.touch(); return existing; } // reclaim a dropped seat by name
      throw new GameError('name_taken', 'That name is already in this room.');
    }
    if (this.phase !== 'lobby') throw new GameError('in_progress', 'This game already started. Only existing players can rejoin.');
    if (this.players.size >= MAX_PLAYERS) throw new GameError('room_full', `Room is full (${MAX_PLAYERS} players).`);
    const p = { id: rid(6), token: rid(), name, score: 0, connected: false, joinedAt: this.now() };
    this.players.set(p.id, p);
    this.touch();
    return p;
  }

  playerByToken(token) {
    if (typeof token !== 'string') return null;
    for (const p of this.players.values()) if (safeEq(p.token, token)) return p;
    return null;
  }

  isHostToken(token) { return typeof token === 'string' && safeEq(token, this.hostToken); }

  removePlayer(id) {
    if (this.phase !== 'lobby') throw new GameError('bad_phase', 'Players can only be removed in the lobby.');
    if (this.players.get(id)?.isHost) throw new GameError('bad_player', 'Turn off "Host plays" to remove the host seat.');
    if (!this.players.delete(id)) throw new GameError('no_player', 'No such player.');
    this.touch();
  }

  // ---- host actions ----
  configure(s = {}) {
    this.requirePhase('lobby');
    const valid = new Set(CATEGORIES.map((c) => c.id));
    const cats = Array.isArray(s.categories) ? [...new Set(s.categories.filter((c) => valid.has(c)))] : this.settings.categories;
    if (cats.length === 0) throw new GameError('bad_settings', 'Pick at least one category.');
    const pool = QUESTIONS.filter((q) => cats.includes(q.category)).length;
    let rounds = Number.isInteger(s.rounds) ? s.rounds : this.settings.rounds;
    rounds = Math.max(1, Math.min(rounds, pool));
    const hostName = cleanName(s.hostName ?? this.settings.hostName) || 'Host';
    const hostPlays = s.hostPlays === undefined ? this.settings.hostPlays : !!s.hostPlays;
    if (hostPlays && [...this.players.values()].some((p) => !p.isHost && p.name.toLowerCase() === hostName.toLowerCase()))
      throw new GameError('name_taken', 'A player already uses that name.');
    this.settings = { rounds, categories: cats, hard: !!s.hard, hostPlays, hostName };
    this.syncHostPlayer();
    this.touch();
  }

  // The host may also take a seat as a player (id derived server-side; never trusted from clients).
  syncHostPlayer() {
    const { hostPlays, hostName } = this.settings;
    if (hostPlays) {
      if (!this.hostPlayerId) {
        if (this.players.size >= MAX_PLAYERS) { this.settings.hostPlays = false; return; }
        this.hostPlayerId = 'host-' + rid(4);
        this.players.set(this.hostPlayerId, { id: this.hostPlayerId, token: rid(), name: hostName, score: 0, connected: false, isHost: true, joinedAt: 0 });
      } else this.players.get(this.hostPlayerId).name = hostName;
    } else if (this.hostPlayerId) {
      this.players.delete(this.hostPlayerId);
      this.hostPlayerId = null;
    }
  }

  start() {
    this.requirePhase('lobby');
    if (this.players.size < MIN_PLAYERS_TO_START) throw new GameError('no_players', 'Wait for at least one player to join.');
    this.queue = buildQueue(this.settings, this.rnd);
    this.roundNo = 0;
    this.history = [];
    for (const p of this.players.values()) p.score = 0;
    this.beginRound();
  }

  beginRound() {
    const q = this.queue[this.roundNo];
    this.roundNo += 1;
    // Shuffle ONCE per round: order[i] = index in source choices shown at position i.
    const order = shuffle([0, 1, 2, 3, 4], this.rnd);
    this.round = {
      q, order,
      correctPos: order.indexOf(0),
      clue: 1,
      clueAt: this.now(),
      locks: new Map(), // playerId -> { choice, clue, at }
      scored: false,
      results: null,
    };
    this.phase = 'round';
    this.touch();
  }

  nextClue() {
    this.requirePhase('round');
    if (this.round.clue >= 4) throw new GameError('last_clue', 'All four clues are already released.');
    this.round.clue += 1;
    this.round.clueAt = this.now();
    this.touch();
  }

  reveal() {
    this.requirePhase('round');
    const r = this.round;
    if (r.scored) throw new GameError('already_scored', 'Round already scored.'); // idempotence guard
    r.scored = true;
    r.results = [];
    for (const p of this.players.values()) {
      const lock = r.locks.get(p.id);
      let delta = 0;
      let correct = null;
      if (lock) {
        correct = lock.choice === r.correctPos;
        delta = correct ? CORRECT_POINTS[lock.clue - 1] : WRONG_POINTS[lock.clue - 1];
        p.score += delta;
      }
      r.results.push({ playerId: p.id, choice: lock ? lock.choice : null, clue: lock ? lock.clue : null, correct, delta });
    }
    this.history.push({ roundNo: this.roundNo, qid: r.q.id, topic: r.q.topic, results: r.results });
    this.phase = 'reveal';
    this.touch();
  }

  next() {
    this.requirePhase('reveal');
    if (this.roundNo >= this.queue.length) { this.phase = 'final'; this.touch(); return; }
    this.beginRound();
  }

  endGame() {
    if (this.phase === 'lobby' || this.phase === 'final') throw new GameError('bad_phase', 'No game in progress.');
    if (this.phase === 'round' && !this.round.scored) {
      // Unrevealed round is discarded without scoring.
      this.round = null;
    }
    this.phase = 'final';
    this.touch();
  }

  playAgain() {
    this.requirePhase('final');
    this.phase = 'lobby';
    this.round = null;
    this.queue = [];
    this.roundNo = 0;
    this.history = [];
    for (const p of this.players.values()) p.score = 0;
    this.touch();
  }

  // ---- player actions ----
  lock(playerId, choice, seenClue) {
    this.requirePhase('round');
    const r = this.round;
    if (!this.players.has(playerId)) throw new GameError('no_player', 'Unknown player.');
    if (this.settings.hard && r.clue < 3) throw new GameError('choices_hidden', 'Hard mode: answer choices unlock at clue 3.');
    if (!Number.isInteger(choice) || choice < 0 || choice > 4) throw new GameError('bad_choice', 'Invalid answer choice.');
    if (r.locks.has(playerId)) throw new GameError('already_locked', 'Your answer is already locked and cannot be changed.');
    let clue = r.clue;
    // Fairness: if the host released a new clue moments ago, honor the clue the player was actually looking at.
    if (Number.isInteger(seenClue) && seenClue === r.clue - 1 && !(this.settings.hard && seenClue < 3) && this.now() - r.clueAt <= CLUE_GRACE_MS) clue = seenClue;
    r.locks.set(playerId, { choice, clue, at: this.now() });
    this.touch();
    return { clue };
  }

  requirePhase(p) {
    if (this.phase !== p) throw new GameError('bad_phase', `Not allowed during ${this.phase}.`);
  }

  // ---- views (the ONLY thing ever sent to clients) ----
  viewFor(viewer) {
    // viewer: { role: 'host' | 'player', id? }
    const ranked = [...this.players.values()].sort((a, b) => b.score - a.score || a.joinedAt - b.joinedAt);
    const rankOf = new Map();
    ranked.forEach((p, i) => rankOf.set(p.id, i > 0 && ranked[i - 1].score === p.score ? rankOf.get(ranked[i - 1].id) : i + 1));
    const r = this.round;
    const me = viewer.role === 'host' ? this.hostPlayerId : viewer.id;
    const inRound = this.phase === 'round';
    const players = ranked.map((p) => ({
      id: p.id, name: p.name, score: p.score, connected: p.isHost ? this.hostConnected : p.connected, isHost: !!p.isHost, rank: rankOf.get(p.id),
      locked: r && (inRound || this.phase === 'reveal') ? r.locks.has(p.id) : false,
    }));
    const v = {
      code: this.code,
      phase: this.phase,
      role: viewer.role,
      you: viewer.role === 'host' ? this.hostPlayerId : viewer.id || null,
      hostConnected: this.hostConnected,
      settings: this.settings,
      players,
      roundNo: this.roundNo,
      totalRounds: this.queue.length || this.settings.rounds,
      maxPlayers: MAX_PLAYERS,
      scoring: { correct: CORRECT_POINTS, wrong: WRONG_POINTS },
      round: null,
    };
    if (r && (this.phase === 'round' || this.phase === 'reveal')) {
      const revealed = this.phase === 'reveal';
      v.round = {
        no: this.roundNo,
        ask: r.q.ask,
        category: r.q.categoryName,
        clue: r.clue,
        clues: r.q.clues.slice(0, r.clue),
        // Hard mode: answer choices stay on the server until clue 3.
        choicesHidden: this.settings.hard && !revealed && r.clue < 3,
        choices: this.settings.hard && !revealed && r.clue < 3 ? [] : r.order.map((i) => r.q.choices[i]),
        myLock: me && r.locks.has(me) ? r.locks.get(me).choice : null,
        lockedCount: r.locks.size,
      };
      if (revealed) {
        // Only now does the answer key leave the server.
        v.round.reveal = {
          correct: r.correctPos,
          topic: r.q.topic,
          explanation: r.q.explanation,
          allClues: r.q.clues,
          results: r.results,
          questionId: r.q.id,
        };
      }
    }
    if (this.phase === 'final') {
      v.history = this.history.map((h) => ({ roundNo: h.roundNo, topic: h.topic, results: h.results }));
    }
    return v;
  }
}

function safeEq(a, b) {
  const x = Buffer.from(a); const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// Balanced round-robin across chosen categories, shuffled within each.
export function buildQueue(settings, rnd = Math.random) {
  const pools = settings.categories.map((id) => shuffle(QUESTIONS.filter((q) => q.category === id), rnd));
  const catOrder = shuffle(pools.map((_, i) => i), rnd);
  const out = [];
  let i = 0;
  while (out.length < settings.rounds && pools.some((p) => p.length)) {
    const pool = pools[catOrder[i % catOrder.length]];
    if (pool.length) out.push(pool.pop());
    i++;
  }
  return out;
}

export function generateCode(existing, rnd = Math.random) {
  for (let i = 0; i < 1000; i++) {
    const c = String(100000 + Math.floor(rnd() * 900000));
    if (!existing.has(c)) return c;
  }
  throw new GameError('busy', 'Server is busy, try again.');
}
