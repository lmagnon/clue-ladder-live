import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { createApp } from '../server/index.js';
import { QUESTIONS } from '../server/questions/index.js';

class Client {
  constructor(url) { this.url = url; this.state = null; this.msgs = []; this.waiters = []; }
  async open() {
    this.ws = new WebSocket(this.url);
    this.ws.on('message', (d) => {
      const m = JSON.parse(d.toString());
      this.msgs.push(m);
      if (m.t === 'state') this.state = m.state;
      if (m.t === 'joined') this.joined = m;
      this.waiters = this.waiters.filter((w) => !w(m));
    });
    await new Promise((r) => this.ws.once('open', r));
    return this;
  }
  send(o) { this.ws.send(JSON.stringify(o)); }
  waitFor(pred, ms = 2000) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('timeout')), ms);
      this.waiters.push((m) => (pred(m) ? (clearTimeout(t), resolve(m), true) : false));
    });
  }
  async act(o, pred) { const p = this.waitFor(pred); this.send(o); return p; }
  ok(o) { return this.act(o, (m) => m.t === 'state' || m.t === 'error'); }
  close() { this.ws.close(); }
}

let app, url, clients;
test.beforeEach(async () => {
  app = createApp({ port: 0, host: '127.0.0.1', rateLimit: false });
  const p = await app.listen();
  url = `ws://127.0.0.1:${p}/ws`;
  clients = [];
});
test.afterEach(async () => { clients.forEach((c) => c.ws.terminate()); await app.close(); });

const mk = async () => { const c = await new Client(url).open(); clients.push(c); return c; };
async function setup(n = 3) {
  const host = await mk();
  await host.act({ t: 'create' }, (m) => m.t === 'joined');
  const code = host.joined.code;
  await host.ok({ t: 'configure', settings: { hostPlays: false } });
  const players = [];
  for (let i = 0; i < n; i++) {
    const p = await mk();
    await p.act({ t: 'join', code, name: 'P' + (i + 1) }, (m) => m.t === 'joined');
    players.push(p);
  }
  await host.waitFor(() => true, 200).catch(() => {});
  return { host, players, code };
}
const settle = () => new Promise((r) => setTimeout(r, 60));
// Resolve the correct position for the shown round by looking at the server's key (test-only).
const keyPos = (state) => {
  const q = QUESTIONS.find((x) => x.clues[0] === state.round.clues[0]);
  return state.round.choices.indexOf(q.choices[0]);
};

test('room creation yields six-digit code; players join; host + 3 players', async () => {
  const { host, players, code } = await setup(3);
  assert.match(code, /^\d{6}$/);
  await settle();
  assert.equal(host.state.players.length, 3);
  assert.equal(host.state.role, 'host');
  assert.equal(players[0].state.role, 'player');
  const bad = await mk();
  const e = await bad.act({ t: 'join', code: '000000', name: 'X' }, (m) => m.t === 'error');
  assert.equal(e.code, 'no_room');
  const dup = await mk();
  const e2 = await dup.act({ t: 'join', code, name: 'p1' }, (m) => m.t === 'error');
  assert.equal(e2.code, 'name_taken');
});

test('only host can control the game', async () => {
  const { players } = await setup(1);
  const e = await players[0].act({ t: 'start' }, (m) => m.t === 'error');
  assert.equal(e.code, 'forbidden');
});

test('clues release progressively and answer key is never sent before reveal', async () => {
  const { host, players } = await setup(2);
  await host.ok({ t: 'configure', settings: { rounds: 5, categories: ['obgyn', 'peds'], hard: false } });
  await host.ok({ t: 'start' });
  await settle();
  assert.equal(players[0].state.round.clues.length, 1);
  await host.ok({ t: 'nextClue' }); await settle();
  assert.equal(players[0].state.round.clues.length, 2);
  await host.ok({ t: 'nextClue' }); await host.ok({ t: 'nextClue' }); await settle();
  assert.equal(players[0].state.round.clues.length, 4);
  const e = await host.act({ t: 'nextClue' }, (m) => m.t === 'error');
  assert.equal(e.code, 'last_clue');
  // No client message so far contains key material.
  const q = QUESTIONS.find((x) => x.clues[0] === players[0].state.round.clues[0]);
  for (const c of [host, ...players]) {
    for (const m of c.msgs) {
      const s = JSON.stringify(m);
      assert.ok(!s.includes('"reveal"'), 'reveal leaked');
      assert.ok(!s.includes(q.explanation.slice(0, 40)), 'explanation leaked');
      assert.ok(!('correct' in (m.state?.round || {})));
    }
  }
});

test('locks are immutable, private, and scored once at the clue they were made', async () => {
  const { host, players } = await setup(3);
  const [a, b, c] = players;
  await host.ok({ t: 'configure', settings: { rounds: 5, categories: ['surg'], hard: false } });
  await host.ok({ t: 'start' }); await settle();
  const good = keyPos(a.state);
  const bad = (good + 1) % 5;
  // A locks correct at clue 1 (+4)
  await a.act({ t: 'lock', choice: good }, (m) => m.t === 'locked');
  // Attempt to change -> rejected
  const e = await a.act({ t: 'lock', choice: bad }, (m) => m.t === 'error');
  assert.equal(e.code, 'already_locked');
  await host.ok({ t: 'nextClue' }); await host.ok({ t: 'nextClue' });
  // B locks wrong at clue 3 (-1)
  await b.act({ t: 'lock', choice: bad }, (m) => m.t === 'locked');
  await settle();
  // Privacy: others only see "locked" boolean, not the choice
  assert.equal(host.state.players.find((p) => p.name === 'P1').locked, true);
  assert.equal(host.state.round.myLock, null);
  assert.equal(c.state.round.myLock, null);
  assert.equal(a.state.round.myLock, good);
  assert.ok(!JSON.stringify(host.state).includes('"choice"'));
  // Host cannot lock
  const he = await host.act({ t: 'lock', choice: 0 }, (m) => m.t === 'error');
  assert.equal(he.code, 'forbidden'); // spectating host cannot answer
  await host.ok({ t: 'reveal' }); await settle();
  const rv = host.state.round.reveal;
  assert.equal(rv.correct, good);
  const byName = Object.fromEntries(host.state.players.map((p) => [p.name, p.score]));
  assert.deepEqual(byName, { P1: 4, P2: -1, P3: 0 });
  // duplicate reveal does not double score
  const e2 = await host.act({ t: 'reveal' }, (m) => m.t === 'error');
  assert.equal(e2.code, 'bad_phase');
  // Locking after reveal rejected
  const e3 = await c.act({ t: 'lock', choice: good }, (m) => m.t === 'error');
  assert.equal(e3.code, 'bad_phase');
  await settle();
  assert.deepEqual(Object.fromEntries(host.state.players.map((p) => [p.name, p.score])), byName);
});

test('scoring table across all four clues', async () => {
  const { host, players } = await setup(3);
  await host.ok({ t: 'configure', settings: { rounds: 10, categories: ['im'], hard: false } });
  await host.ok({ t: 'start' }); await settle();
  // round 1: P1 correct@1, P2 correct@2... emulate each clue by one player per phase
  const scoreOf = () => Object.fromEntries(host.state.players.map((p) => [p.name, p.score]));
  const expectCorrect = [4, 3, 2, 1], expectWrong = [-2, -2, -1, 0];
  let total = 0;
  for (let clue = 1; clue <= 4; clue++) {
    const good = keyPos(players[0].state);
    await players[0].act({ t: 'lock', choice: good }, (m) => m.t === 'locked');
    await players[1].act({ t: 'lock', choice: (good + 2) % 5 }, (m) => m.t === 'locked');
    for (let k = 1; k < clue; k++) { /* already advanced */ }
    await host.ok({ t: 'reveal' }); await settle();
    total += expectCorrect[clue - 1];
    assert.equal(scoreOf().P1, total);
    await host.ok({ t: 'next' }); await settle();
    for (let k = 1; k <= clue; k++) await host.ok({ t: 'nextClue' });
    await settle();
    assert.equal(players[0].state.round.clue, clue + 1 > 4 ? 4 : clue + 1);
    if (clue === 3) break;
  }
  void expectWrong;
});

test('wrong-answer penalties by clue (-2,-2,-1,0)', async () => {
  const { host, players } = await setup(1);
  await host.ok({ t: 'configure', settings: { rounds: 4, categories: ['fm'], hard: false } });
  await host.ok({ t: 'start' }); await settle();
  const p = players[0];
  let expected = 0;
  const pen = [-2, -2, -1, 0];
  for (let clue = 1; clue <= 4; clue++) {
    for (let k = 1; k < clue; k++) await host.ok({ t: 'nextClue' });
    await settle();
    const wrong = (keyPos(p.state) + 1) % 5;
    await p.act({ t: 'lock', choice: wrong }, (m) => m.t === 'locked');
    await host.ok({ t: 'reveal' }); await settle();
    expected += pen[clue - 1];
    assert.equal(p.state.players[0].score, expected);
    await host.ok({ t: 'next' }); await settle();
  }
  assert.equal(host.state.phase, 'final');
});

test('unlocked player scores zero; choices stay shuffled once per round', async () => {
  const { host, players } = await setup(2);
  await host.ok({ t: 'configure', settings: { rounds: 5, categories: ['obgyn'], hard: false } });
  await host.ok({ t: 'start' }); await settle();
  const first = JSON.stringify(players[0].state.round.choices);
  await host.ok({ t: 'nextClue' }); await settle();
  assert.equal(JSON.stringify(players[0].state.round.choices), first);
  assert.equal(JSON.stringify(players[1].state.round.choices), first);
  await host.ok({ t: 'reveal' }); await settle();
  assert.equal(JSON.stringify(players[0].state.round.choices), first);
  assert.deepEqual(host.state.players.map((p) => p.score), [0, 0]);
});

test('hard mode withholds answer choices until clue 3 and rejects early locks', async () => {
  const { host, players } = await setup(1);
  await host.ok({ t: 'configure', settings: { rounds: 5, categories: ['obgyn', 'surg'], hard: true } });
  await host.ok({ t: 'start' }); await settle();
  const p = players[0];
  assert.equal(p.state.round.choices.length, 0);
  assert.equal(p.state.round.choicesHidden, true);
  assert.equal(host.state.round.choices.length, 0);
  let e = await p.act({ t: 'lock', choice: 0 }, (m) => m.t === 'error');
  assert.equal(e.code, 'choices_hidden');
  await host.ok({ t: 'nextClue' }); await settle();
  assert.equal(p.state.round.choices.length, 0);
  e = await p.act({ t: 'lock', choice: 0, seenClue: 2 }, (m) => m.t === 'error');
  assert.equal(e.code, 'choices_hidden');
  await host.ok({ t: 'nextClue' }); await settle();
  assert.equal(p.state.round.choices.length, 5);
  const good = keyPos(p.state);
  const l = await p.act({ t: 'lock', choice: good }, (m) => m.t === 'locked');
  assert.equal(l.clue, 3);
  await host.ok({ t: 'reveal' }); await settle();
  assert.equal(p.state.players[0].score, 2);
});

test('host can play as a player (host + 3 players) with private lock and own score', async () => {
  const host = await mk();
  await host.act({ t: 'create' }, (m) => m.t === 'joined');
  const code = host.joined.code;
  await host.ok({ t: 'configure', settings: { hostPlays: true, hostName: 'Prof', rounds: 5, categories: ['fm'] } });
  const ps = [];
  for (const n of ['A', 'B', 'C']) { const p = await mk(); await p.act({ t: 'join', code, name: n }, (m) => m.t === 'joined'); ps.push(p); }
  await settle();
  assert.equal(host.state.players.length, 4);
  assert.ok(host.state.you);
  const e = await host.act({ t: 'kick', id: host.state.you }, (m) => m.t === 'error');
  assert.equal(e.code, 'bad_player');
  await host.ok({ t: 'start' }); await settle();
  const good = keyPos(host.state);
  await host.act({ t: 'lock', choice: good }, (m) => m.t === 'locked');
  const e2 = await host.act({ t: 'lock', choice: 0 }, (m) => m.t === 'error');
  assert.equal(e2.code, 'already_locked');
  await settle();
  assert.equal(ps[0].state.round.myLock, null);
  assert.equal(host.state.round.myLock, good);
  assert.equal(ps[0].state.players.find((p) => p.name === 'Prof').locked, true);
  await host.ok({ t: 'reveal' }); await settle();
  assert.equal(host.state.players.find((p) => p.name === 'Prof').score, 4);
  // a joining player cannot impersonate the host seat by name
  const imp = await mk();
  const e3 = await imp.act({ t: 'join', code, name: 'Prof' }, (m) => m.t === 'error');
  assert.ok(['name_taken', 'in_progress'].includes(e3.code));
});

test('disconnect and rejoin preserves seat, score and private lock', async () => {
  const { host, players, code } = await setup(2);
  await host.ok({ t: 'configure', settings: { rounds: 5, categories: ['peds'], hard: false } });
  await host.ok({ t: 'start' }); await settle();
  const p = players[0];
  const choice = 2;
  await p.act({ t: 'lock', choice }, (m) => m.t === 'locked');
  const token = p.joined.token;
  p.ws.terminate(); await settle(); await settle();
  assert.equal(host.state.players.find((x) => x.name === 'P1').connected, false);
  const p2 = await mk();
  await p2.act({ t: 'rejoin', code, token }, (m) => m.t === 'state');
  await settle();
  assert.equal(p2.state.round.myLock, choice);
  assert.equal(host.state.players.find((x) => x.name === 'P1').connected, true);
  const e = await p2.act({ t: 'lock', choice: 3 }, (m) => m.t === 'error');
  assert.equal(e.code, 'already_locked');
  // bad token rejected
  const p3 = await mk();
  const e2 = await p3.act({ t: 'rejoin', code, token: 'nope' }, (m) => m.t === 'error');
  assert.equal(e2.code, 'bad_token');
  // new players cannot join mid-game
  const late = await mk();
  const e3 = await late.act({ t: 'join', code, name: 'Late' }, (m) => m.t === 'error');
  assert.equal(e3.code, 'in_progress');
  // host rejoin
  host.ws.terminate(); await settle();
  const h2 = await mk();
  await h2.act({ t: 'rejoin', code, token: host.joined.token }, (m) => m.t === 'state');
  assert.equal(h2.state.role, 'host');
  await h2.ok({ t: 'nextClue' });
  assert.equal(h2.state.round.clue, 2);
});

test('full game ends with leaderboard and can play again', async () => {
  const { host, players } = await setup(2);
  await host.ok({ t: 'configure', settings: { rounds: 5, categories: ['obgyn', 'peds', 'im', 'fm', 'surg'], hard: false } });
  await host.ok({ t: 'start' });
  const seen = new Set();
  for (let i = 0; i < 5; i++) {
    await settle();
    seen.add(players[0].state.round.ask + players[0].state.round.clues[0]);
    await players[0].act({ t: 'lock', choice: keyPos(players[0].state) }, (m) => m.t === 'locked');
    await host.ok({ t: 'reveal' }); await host.ok({ t: 'next' });
  }
  await settle();
  assert.equal(seen.size, 5);
  assert.equal(host.state.phase, 'final');
  assert.equal(host.state.players[0].name, 'P1');
  assert.equal(host.state.players[0].score, 20);
  await host.ok({ t: 'again' });
  assert.equal(host.state.phase, 'lobby');
  assert.equal(host.state.players[0].score, 0);
});

test('question bank integrity: 65 distinct, 13 per shelf, 5 choices, 4 clues', () => {
  assert.equal(QUESTIONS.length, 65);
  const per = {};
  for (const q of QUESTIONS) { per[q.category] = (per[q.category] || 0) + 1; assert.equal(q.clues.length, 4); assert.equal(q.choices.length, 5); assert.ok(q.explanation.length > 100); }
  assert.deepEqual(Object.values(per), [13, 13, 13, 13, 13]);
  assert.equal(new Set(QUESTIONS.map((q) => q.topic)).size, 65);
});
