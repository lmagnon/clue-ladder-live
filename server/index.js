import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { Room, GameError, generateCode } from './game.js';
import { QUESTIONS } from './questions/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(__dirname, '..', 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
};
const ROOM_IDLE_MS = 3 * 60 * 60 * 1000;

export function createApp({ port = 8080, host = '0.0.0.0', now = () => Date.now(), rnd = Math.random, rateLimit = true } = {}) {
  const rooms = new Map();
  const sockets = new Map(); // ws -> ctx
  const ipHits = new Map(); // ip -> { create: [], join: [] }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:; img-src 'self' data:; frame-ancestors 'none'");
    if (url.pathname === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, rooms: rooms.size, questions: QUESTIONS.length }));
    }
    let p = decodeURIComponent(url.pathname);
    if (p === '/') p = '/index.html';
    const file = path.normalize(path.join(PUBLIC, p));
    if (!file.startsWith(PUBLIC) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      // SPA-ish fallback for unknown non-asset paths
      if (path.extname(p)) { res.writeHead(404); return res.end('Not found'); }
      return serve(res, path.join(PUBLIC, 'index.html'));
    }
    serve(res, file);
  });

  function serve(res, file) {
    const ext = path.extname(file);
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.svg' ? 'public, max-age=86400' : 'no-cache',
    });
    fs.createReadStream(file).pipe(res);
  }

  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4096 });

  function hit(ip, kind, limit, windowMs) {
    if (!rateLimit) return true;
    const rec = ipHits.get(ip) || {};
    const arr = (rec[kind] || []).filter((t) => now() - t < windowMs);
    if (arr.length >= limit) { rec[kind] = arr; ipHits.set(ip, rec); return false; }
    arr.push(now()); rec[kind] = arr; ipHits.set(ip, rec);
    return true;
  }

  const send = (ws, msg) => { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); };
  const err = (ws, e, id) => send(ws, { t: 'error', code: e.code || 'error', message: e.message, id });

  function broadcast(room) {
    for (const [ws, ctx] of sockets) {
      if (ctx.room !== room) continue;
      send(ws, { t: 'state', state: room.viewFor(ctx.viewer) });
    }
  }

  function attach(ws, ctx, room, viewer) {
    ctx.room = room; ctx.viewer = viewer;
    if (viewer.role === 'host') room.hostConnected = true;
    else room.players.get(viewer.id).connected = true;
  }

  function detach(ws) {
    const ctx = sockets.get(ws);
    sockets.delete(ws);
    if (!ctx || !ctx.room) return;
    const room = ctx.room;
    const still = [...sockets.values()].some((c) => c.room === room && c.viewer.role === ctx.viewer.role && c.viewer.id === ctx.viewer.id);
    if (!still) {
      if (ctx.viewer.role === 'host') room.hostConnected = false;
      else { const p = room.players.get(ctx.viewer.id); if (p) p.connected = false; }
    }
    room.version++;
    broadcast(room);
  }

  function handle(ws, ctx, msg) {
    const room = ctx.room;
    switch (msg.t) {
      case 'create': {
        if (room) throw new GameError('already', 'Already in a room.');
        if (!hit(ctx.ip, 'create', 10, 10 * 60 * 1000)) throw new GameError('rate', 'Too many rooms created. Try again later.');
        if (rooms.size >= 2000) throw new GameError('busy', 'Server is busy.');
        const r = new Room(generateCode(rooms, rnd), { rnd, now });
        rooms.set(r.code, r);
        attach(ws, ctx, r, { role: 'host' });
        send(ws, { t: 'joined', code: r.code, role: 'host', token: r.hostToken });
        return broadcast(r);
      }
      case 'join': {
        if (room) throw new GameError('already', 'Already in a room.');
        if (!hit(ctx.ip, 'join', 30, 60 * 1000)) throw new GameError('rate', 'Too many attempts. Wait a minute.');
        const r = rooms.get(String(msg.code ?? '').trim());
        if (!r) throw new GameError('no_room', 'No room with that code.');
        const p = r.addPlayer(msg.name);
        attach(ws, ctx, r, { role: 'player', id: p.id });
        send(ws, { t: 'joined', code: r.code, role: 'player', token: p.token, id: p.id });
        return broadcast(r);
      }
      case 'rejoin': {
        if (room) throw new GameError('already', 'Already in a room.');
        if (!hit(ctx.ip, 'join', 30, 60 * 1000)) throw new GameError('rate', 'Too many attempts. Wait a minute.');
        const r = rooms.get(String(msg.code ?? '').trim());
        if (!r) throw new GameError('no_room', 'That room no longer exists.');
        if (r.isHostToken(msg.token)) {
          attach(ws, ctx, r, { role: 'host' });
          send(ws, { t: 'joined', code: r.code, role: 'host', token: r.hostToken, resumed: true });
        } else {
          const p = r.playerByToken(msg.token);
          if (!p) throw new GameError('bad_token', 'Could not restore your seat.');
          attach(ws, ctx, r, { role: 'player', id: p.id });
          send(ws, { t: 'joined', code: r.code, role: 'player', token: p.token, id: p.id, resumed: true });
        }
        r.touch();
        return broadcast(r);
      }
      case 'ping': return send(ws, { t: 'pong' });
    }
    if (!room) throw new GameError('no_room', 'Join a room first.');
    const host = ctx.viewer.role === 'host';
    const needHost = () => { if (!host) throw new GameError('forbidden', 'Only the host can do that.'); };
    switch (msg.t) {
      case 'configure': needHost(); room.configure(msg.settings || {}); break;
      case 'kick': needHost(); room.removePlayer(String(msg.id)); for (const [w, c] of sockets) if (c.room === room && c.viewer.id === msg.id) { send(w, { t: 'kicked' }); c.room = null; } break;
      case 'start': needHost(); room.start(); break;
      case 'nextClue': needHost(); room.nextClue(); break;
      case 'reveal': needHost(); room.reveal(); break;
      case 'next': needHost(); room.next(); break;
      case 'end': needHost(); room.endGame(); break;
      case 'again': needHost(); room.playAgain(); break;
      case 'lock': {
        const pid = host ? room.hostPlayerId : ctx.viewer.id;
        if (!pid) throw new GameError('forbidden', 'The host is spectating. Enable "Host plays" in the lobby to answer.');
        const { clue } = room.lock(pid, msg.choice, msg.seenClue);
        send(ws, { t: 'locked', choice: msg.choice, clue });
        break;
      }
      default: throw new GameError('bad_msg', 'Unknown action.');
    }
    broadcast(room);
  }

  wss.on('connection', (ws, req) => {
    const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    const ctx = { room: null, viewer: null, ip, bucket: 30, last: Date.now() };
    sockets.set(ws, ctx);
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('message', (data) => {
      const t = Date.now();
      ctx.bucket = Math.min(30, ctx.bucket + (t - ctx.last) / 1000 * 10); ctx.last = t;
      if (--ctx.bucket < 0) return err(ws, new GameError('rate', 'Slow down.'));
      let msg;
      try { msg = JSON.parse(data.toString()); } catch { return err(ws, new GameError('bad_msg', 'Bad message.')); }
      if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') return err(ws, new GameError('bad_msg', 'Bad message.'));
      try { handle(ws, ctx, msg); }
      catch (e) {
        if (e instanceof GameError) err(ws, e, msg.rid);
        else { console.error(e); err(ws, new GameError('server', 'Server error.')); }
      }
    });
    ws.on('close', () => detach(ws));
    ws.on('error', () => {});
  });

  const hb = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) { ws.terminate(); continue; }
      ws.isAlive = false; ws.ping();
    }
    for (const [code, r] of rooms) {
      const live = [...sockets.values()].some((c) => c.room === r);
      if (!live && now() - r.lastActivity > ROOM_IDLE_MS) rooms.delete(code);
    }
  }, 25000);
  hb.unref();

  return {
    rooms, server,
    listen: () => new Promise((resolve) => server.listen(port, host, () => resolve(server.address().port))),
    close: () => new Promise((resolve) => {
      clearInterval(hb);
      for (const ws of wss.clients) ws.terminate();
      wss.close(() => server.close(() => resolve()));
    }),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const app = createApp({ port: Number(process.env.PORT) || 8080 });
  app.listen().then((p) => console.log(`Clue Ladder Live listening on ${p}`));
  const stop = () => app.close().then(() => process.exit(0));
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}
