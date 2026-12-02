const $app = document.getElementById('app');
const $conn = document.getElementById('conn');
const $toast = document.getElementById('toast');
const CATS = [['obgyn', 'OB/GYN'], ['peds', 'Pediatrics'], ['im', 'Internal Medicine'], ['fm', 'Family Medicine'], ['surg', 'Surgery']];
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const L = 'ABCDE';

let ws, state = null, session = null, pending = null, lastRoundKey = null, retry = 0, wantOpen = true, joinPrefill = '';
let notice = null;

const load = () => { try { return JSON.parse(sessionStorage.getItem('cll') || localStorage.getItem('cll') || 'null'); } catch { return null; } };
const save = (s) => { session = s; const j = JSON.stringify(s); sessionStorage.setItem('cll', j); localStorage.setItem('cll', j); };
const clear = () => { session = null; sessionStorage.removeItem('cll'); localStorage.removeItem('cll'); };

function toast(msg) { $toast.textContent = msg; $toast.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => ($toast.hidden = true), 3500); }

function connect() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ws`);
  ws.onopen = () => {
    retry = 0; $conn.hidden = true;
    if (session) send({ t: 'rejoin', code: session.code, token: session.token });
  };
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.t === 'state') { state = m.state; render(); }
    else if (m.t === 'joined') { save({ code: m.code, token: m.token, role: m.role }); }
    else if (m.t === 'locked') { pending = null; }
    else if (m.t === 'kicked') { clear(); state = null; toast('You were removed from the room.'); render(); }
    else if (m.t === 'error') {
      if ((m.code === 'bad_token' || m.code === 'no_room') && session) { clear(); state = null; toast(m.message); render(); }
      else toast(m.message);
    }
  };
  ws.onclose = () => {
    $conn.hidden = false;
    if (!wantOpen) return;
    setTimeout(connect, Math.min(8000, 400 * 2 ** retry++));
  };
}
function send(o) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); else toast('Not connected yet — retrying…'); }
setInterval(() => ws && ws.readyState === 1 && ws.send('{"t":"ping"}'), 20000);

// ---------- views ----------
function render() {
  const keep = document.activeElement && document.activeElement.id;
  if (!state) $app.innerHTML = landing();
  else if (state.phase === 'lobby') $app.innerHTML = lobby();
  else if (state.phase === 'round') $app.innerHTML = roundView(false);
  else if (state.phase === 'reveal') $app.innerHTML = roundView(true);
  else $app.innerHTML = finalView();
  bind();
  if (keep) document.getElementById(keep)?.focus();
}

function landing() {
  const resume = load();
  return `<section class="hero"><h1>Climb the clue ladder.</h1>
  <p class="lead">A live multiplayer shelf-exam game. Clues unlock one at a time. Lock in early for more points, wait and the reward shrinks. Wrong early answers cost you.</p></section>
  ${resume ? `<div class="card row between" style="margin-bottom:16px"><div><b>Game in progress?</b><div class="muted small">Room ${esc(resume.code)} as ${resume.role}</div></div><div class="row"><button id="resume">Rejoin</button><button class="ghost" id="forget">Dismiss</button></div></div>` : ''}
  <div class="grid2">
   <div class="card stack"><h2>Join a game</h2>
    <div><label for="code">6-digit room code</label><input id="code" class="code-in" type="tel" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="off" placeholder="000000" value="${esc(joinPrefill)}"></div>
    <div><label for="name">Your name</label><input id="name" type="text" maxlength="16" autocomplete="nickname" placeholder="e.g. Dr. Rivera"></div>
    <button id="join" class="big" style="width:100%">Join room</button></div>
   <div class="card stack"><h2>Host a game</h2>
    <p class="muted">Create a room, share the code, and run the game from your device. The host controls clue timing and reveals; players answer privately on their own phones.</p>
    <button id="create" class="big" style="width:100%">Create room</button>
    <div class="muted small">Scoring: correct +4 / +3 / +2 / +1 at clue 1-4. Incorrect −2 / −2 / −1 / 0. No answer: 0.</div></div>
  </div>`;
}

function playersList(showLock) {
  return `<div class="players">${state.players.map((p) => `
   <div class="player ${p.id === state.you ? 'me' : ''}"><span class="rank r${p.rank}">${p.rank}</span>
    <span class="dot ${p.connected ? '' : 'off'}" title="${p.connected ? 'online' : 'disconnected'}"></span>
    <span class="nm">${esc(p.name)}${p.isHost ? ' <span class="pill">Host</span>' : ''}${p.id === state.you ? ' (you)' : ''}</span>
    ${showLock ? `<span class="pill ${p.locked ? 'on' : ''}">${p.locked ? 'Locked in' : 'Thinking…'}</span>` : ''}
    <span class="score">${p.score}</span>
    ${state.phase === 'lobby' && state.role === 'host' && !p.isHost ? `<button class="ghost sm" data-kick="${p.id}">Remove</button>` : ''}
   </div>`).join('') || '<div class="muted">No players yet.</div>'}</div>`;
}

function lobby() {
  const host = state.role === 'host';
  const s = state.settings;
  const poolSize = CATS.filter(([id]) => s.categories.includes(id)).length * 13;
  const roundOpts = [5, 10, 15, 20, 30, 65].filter((n) => n <= poolSize || n === s.rounds);
  return `<div class="grid2"><div class="card"><div class="muted small" style="text-align:center">Room code</div><div class="roomcode" aria-label="Room code ${state.code.split('').join(' ')}">${state.code}</div>
   <p class="muted" style="text-align:center;margin:0 0 14px">Players go to this site and enter the code. ${state.players.length}/${state.maxPlayers} joined.</p>
   <button class="ghost sm" id="copy" style="display:block;margin:0 auto">Copy invite link</button></div>
   <div class="card"><h2>Players</h2>${playersList(false)}</div></div>
   ${host ? `<div class="card stack" style="margin-top:16px"><h2>Game settings</h2>
    <div><label>Shelf categories (13 questions each)</label><div class="chips">${CATS.map(([id, n]) => `<button class="chip ${s.categories.includes(id) ? 'on' : ''}" data-cat="${id}" aria-pressed="${s.categories.includes(id)}">${n}</button>`).join('')}</div></div>
    <div><label>Rounds</label><div class="chips">${roundOpts.map((n) => `<button class="chip ${s.rounds === n ? 'on' : ''}" data-rounds="${n}">${n}</button>`).join('')}</div></div>
    <div><label>Difficulty</label><div class="chips"><button class="chip ${!s.hard ? 'on' : ''}" data-hard="0">Standard</button><button class="chip ${s.hard ? 'on' : ''}" data-hard="1">Hard mode</button></div>
     <div class="muted small" style="margin-top:6px">Hard mode hides the five answer choices until clue 3, so you must reason from the clues alone. Early locking is not possible; the best score is +2 at clue 3.</div></div>
    <div><label>Host role</label><div class="chips"><button class="chip ${s.hostPlays ? 'on' : ''}" data-hostplays="1">Host plays too</button><button class="chip ${!s.hostPlays ? 'on' : ''}" data-hostplays="0">Host spectates</button></div>
     ${s.hostPlays ? `<div style="margin-top:8px;max-width:280px"><label for="hostname">Your player name</label><input id="hostname" type="text" maxlength="16" value="${esc(s.hostName)}"></div>` : '<div class="muted small" style="margin-top:6px">Spectating: you control clues and reveals but do not answer or score.</div>'}</div>
    <button id="start" class="big" ${state.players.length < 1 ? 'disabled' : ''}>Start game</button></div>`
   : `<div class="notice" style="margin-top:16px">Waiting for the host to start. ${s.rounds} rounds${s.hard ? ', hard mode' : ''}.${state.hostConnected ? '' : ' (Host is disconnected.)'}</div>`}`;
}

function ladder(cur) {
  const { correct, wrong } = state.scoring;
  return `<div class="ladder" aria-label="Points by clue">${[0, 1, 2, 3].map((i) => `<div class="rung ${cur === i + 1 ? 'cur' : cur > i + 1 ? 'done' : ''}">Clue ${i + 1}<b>+${correct[i]}</b><small>${wrong[i] === 0 ? '0 if wrong' : wrong[i] + ' if wrong'}</small></div>`).join('')}</div>`;
}

function roundView(revealed) {
  const r = state.round, host = state.role === 'host';
  const key = `${state.code}:${r.no}`;
  if (key !== lastRoundKey) { lastRoundKey = key; pending = null; }
  const locked = r.myLock !== null;
  const canAnswer = !!state.you;
  const me = state.players.find((p) => p.id === state.you);
  const rv = r.reveal;
  const clues = revealed ? rv.allClues : r.clues;
  const resByChoice = {};
  if (revealed) for (const x of rv.results) if (x.choice !== null) (resByChoice[x.choice] ||= []).push(x);
  const nameOf = (id) => state.players.find((p) => p.id === id)?.name || '?';

  const choicesHtml = r.choicesHidden ? '<div class="notice warn">Hard mode: the answer choices unlock at clue 3. Think it through from the clues.</div>' : r.choices.map((c, i) => {
    let cls = '', dis = revealed || !canAnswer || locked ? 'disabled' : '';
    if (revealed) cls = i === rv.correct ? 'right' : (resByChoice[i] ? 'wrong' : '');
    else if (locked && r.myLock === i) cls = 'mine-locked';
    else if (pending === i) cls = 'sel';
    const tags = revealed && resByChoice[i] ? `<span class="tags">${resByChoice[i].map((x) => `<span class="tag">${esc(nameOf(x.playerId))} · clue ${x.clue}</span>`).join('')}</span>` : (locked && r.myLock === i ? '<span class="tags"><span class="tag">Your locked answer</span></span>' : '');
    return `<button class="choice ${cls}" data-choice="${i}" ${dis}><span class="L">${L[i]}</span><span>${esc(c)}</span>${tags}</button>`;
  }).join('');

  let action = '';
  if (!revealed) {
    let mine = '';
    if (canAnswer && locked) mine = `<div class="notice" style="margin-top:14px">Answer locked. It can't be changed. Waiting for the reveal…</div>`;
    else if (canAnswer && !r.choicesHidden) {
      const c = state.scoring.correct[r.clue - 1], w = state.scoring.wrong[r.clue - 1];
      mine = `<div class="${host ? '' : 'lockbar'}" style="margin-top:14px"><button class="big" id="lock" style="width:100%" ${pending === null ? 'disabled' : ''}>${pending === null ? 'Select an answer' : `Lock in ${L[pending]} at clue ${r.clue} (+${c} / ${w === 0 ? '0' : w})`}</button></div>`;
    }
    if (host) {
      action = `${mine}<div class="lockbar row"><button class="big grow" id="nextclue" ${r.clue >= 4 ? 'disabled' : ''}>Release clue ${Math.min(4, r.clue + 1)}</button><button class="big ghost" id="reveal">Reveal answer</button></div>
       <div class="muted small">${r.lockedCount} of ${state.players.length} players locked in. Answers stay hidden until you reveal.${canAnswer ? '' : ' You are spectating.'}</div>`;
    } else if (locked) action = mine;
    else action = mine;
  } else if (host) {
    action = `<div class="row" style="margin-top:14px"><button class="big grow" id="next">${state.roundNo >= state.totalRounds ? 'Finish and show leaderboard' : 'Next question'}</button></div>`;
  } else action = `<div class="muted small" style="margin-top:12px">Waiting for the host to continue…</div>`;

  const res = revealed ? `<div class="card" style="margin-top:16px"><h2>Round results</h2><div class="players">${state.players.map((p) => {
    const x = rv.results.find((q) => q.playerId === p.id);
    const txt = !x || x.choice === null ? 'No answer' : `${x.correct ? 'Correct' : 'Incorrect'} at clue ${x.clue}`;
    return `<div class="player ${p.id === state.you ? 'me' : ''}"><span class="rank r${p.rank}">${p.rank}</span><span class="nm">${esc(p.name)}</span><span class="muted small">${txt}</span><span class="delta ${x && x.delta > 0 ? 'pos' : x && x.delta < 0 ? 'neg' : ''}">${x && x.delta > 0 ? '+' : ''}${x ? x.delta : 0}</span><span class="score">${p.score}</span></div>`;
  }).join('')}</div></div>
  <div class="card expl" style="margin-top:16px"><div class="pill on" style="margin-bottom:8px">${esc(rv.topic)}</div><h3>Explanation</h3><p style="margin:0">${esc(rv.explanation)}</p>
  <p class="muted small" style="margin:12px 0 0">Unofficial, independently written educational question. ${esc(rv.questionId)}</p></div>` : '';

  return `<div class="grid2" style="grid-template-columns:minmax(0,1.7fr) minmax(0,1fr)">
   <div><div class="meta"><span>Question ${r.no} of ${state.totalRounds}</span><span>${esc(r.category)}${state.settings.hard ? ' · Hard mode' : ''}</span></div>
   ${revealed ? '' : ladder(r.clue)}
   ${clues.map((c, i) => `<div class="clue ${!revealed && i < r.clue - 1 ? 'old' : ''}"><div class="n">Clue ${i + 1}</div>${esc(c)}</div>`).join('')}
   <div class="ask">${esc(r.ask)}</div><div class="choices">${choicesHtml}</div>${action}${res}</div>
   <aside class="card" style="align-self:start"><h3>Leaderboard</h3>${playersList(!revealed)}
    ${host ? `<button class="ghost sm" id="end" style="margin-top:12px">End game now</button>` : ''}
    ${!state.hostConnected ? '<div class="notice warn" style="margin-top:12px">Host disconnected — waiting for them to return.</div>' : ''}</aside></div>`;
}

function finalView() {
  const host = state.role === 'host';
  const top = state.players[0];
  const tie = state.players.filter((p) => p.rank === 1);
  return `<section class="hero"><div class="pill on">Game over</div><h1>${tie.length > 1 ? 'It\'s a tie' : esc(top?.name || 'No one') + ' wins'}</h1></section>
  <div class="card"><h2>Final leaderboard</h2>${playersList(false)}</div>
  ${state.history.length ? `<div class="card" style="margin-top:16px;overflow-x:auto"><h2>Round by round</h2><table class="hist"><thead><tr><th>#</th><th>Topic</th>${state.players.map((p) => `<th>${esc(p.name)}</th>`).join('')}</tr></thead><tbody>
   ${state.history.map((h) => `<tr><td>${h.roundNo}</td><td>${esc(h.topic)}</td>${state.players.map((p) => { const x = h.results.find((r) => r.playerId === p.id); return `<td class="delta ${x && x.delta > 0 ? 'pos' : x && x.delta < 0 ? 'neg' : ''}">${x && x.choice !== null ? (x.delta > 0 ? '+' : '') + x.delta : '–'}</td>`; }).join('')}</tr>`).join('')}</tbody></table></div>` : ''}
  <div class="row" style="margin-top:16px">${host ? '<button class="big" id="again">Play again with same players</button>' : '<div class="muted">Waiting for the host to start another game.</div>'}<button class="ghost" id="leave">Leave room</button></div>`;
}

function bind() {
  const $ = (id) => document.getElementById(id);
  $('create')?.addEventListener('click', () => send({ t: 'create' }));
  $('join')?.addEventListener('click', () => { send({ t: 'join', code: $('code').value.trim(), name: $('name').value }); });
  $('code')?.addEventListener('input', (e) => { e.target.value = e.target.value.replace(/\D/g, '').slice(0, 6); joinPrefill = e.target.value; });
  $('name')?.addEventListener('keydown', (e) => e.key === 'Enter' && $('join').click());
  $('resume')?.addEventListener('click', () => { const s = load(); if (s) { session = s; send({ t: 'rejoin', code: s.code, token: s.token }); } });
  $('forget')?.addEventListener('click', () => { clear(); render(); });
  $('start')?.addEventListener('click', () => send({ t: 'start' }));
  $('nextclue')?.addEventListener('click', () => send({ t: 'nextClue' }));
  $('reveal')?.addEventListener('click', () => { if (state.round.lockedCount < state.players.length && !confirm('Not everyone has locked in. Reveal anyway?')) return; send({ t: 'reveal' }); });
  $('next')?.addEventListener('click', () => send({ t: 'next' }));
  $('end')?.addEventListener('click', () => confirm('End the game and show the final leaderboard?') && send({ t: 'end' }));
  $('again')?.addEventListener('click', () => send({ t: 'again' }));
  $('leave')?.addEventListener('click', () => { clear(); wantOpen = false; ws.close(); state = null; wantOpen = true; retry = 0; connect(); render(); });
  $('copy')?.addEventListener('click', async () => { const u = `${location.origin}/?code=${state.code}`; try { await navigator.clipboard.writeText(u); toast('Invite link copied'); } catch { toast(u); } });
  $('lock')?.addEventListener('click', () => { if (pending !== null) send({ t: 'lock', choice: pending, seenClue: state.round.clue }); });
  document.querySelectorAll('[data-choice]').forEach((b) => b.addEventListener('click', () => { pending = Number(b.dataset.choice); render(); }));
  document.querySelectorAll('[data-kick]').forEach((b) => b.addEventListener('click', () => send({ t: 'kick', id: b.dataset.kick })));
  const cfg = (patch) => send({ t: 'configure', settings: { ...state.settings, ...patch } });
  document.querySelectorAll('[data-cat]').forEach((b) => b.addEventListener('click', () => {
    const id = b.dataset.cat, cur = state.settings.categories;
    const next = cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id];
    if (!next.length) return toast('Pick at least one category.');
    cfg({ categories: next });
  }));
  document.querySelectorAll('[data-rounds]').forEach((b) => b.addEventListener('click', () => cfg({ rounds: Number(b.dataset.rounds) })));
  document.querySelectorAll('[data-hostplays]').forEach((b) => b.addEventListener('click', () => cfg({ hostPlays: b.dataset.hostplays === '1' })));
  $('hostname')?.addEventListener('change', (e) => cfg({ hostName: e.target.value }));
  document.querySelectorAll('[data-hard]').forEach((b) => b.addEventListener('click', () => cfg({ hard: b.dataset.hard === '1' })));
}

const qc = new URLSearchParams(location.search).get('code');
if (qc && /^\d{6}$/.test(qc)) joinPrefill = qc;
session = (() => { try { return JSON.parse(sessionStorage.getItem('cll') || 'null'); } catch { return null; } })();
render();
connect();
