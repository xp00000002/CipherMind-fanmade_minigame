/* server.js - 静态站点 + 开放房间注册 API + WSS 中继信令
 *
 * 本地：
 *   cd server
 *   npm install
 *   npm start
 *   打开 http://localhost:9000/
 *
 * 生产：可以直接用本服务，也可以让 Nginx 托管静态文件，
 *       只把 /api 和 /ws 反代到本服务（默认 9000）。
 */
'use strict';

const http = require('http');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT || 9000);
const HOST = process.env.HOST || '0.0.0.0';
const WS_PATH = process.env.WS_PATH || '/ws';
const ROOT = path.resolve(__dirname, '..');
const ROOM_TTL_MS = Number(process.env.ROOM_TTL_MS || 180000);
const MAX_ROOMS = Number(process.env.MAX_ROOMS || 1000);
const MAX_MESSAGE = 512 * 1024;
const CORS_ORIGIN = process.env.CORS_ORIGIN || '*';

const GAMES = new Set(['chess', 'zjh', 'battle', 'upgrade', 'freecell', 'klondike', 'spider']);
const apiRooms = new Map(); /* id -> { id, game, hostToken, open, hostName, rules, gameStarted, allowSpec, noChat, ts } */
const relays = new Map();   /* id -> { id, host, members: Map, config, ts } */

function bool(value) {
  return value === true || value === 'true' || value === 1 || value === '1';
}

function validId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id);
}

function cleanText(v, max) {
  return String(v == null ? '' : v).slice(0, max);
}

function publicRoom(room) {
  return {
    id: room.id,
    game: room.game,
    hostName: room.hostName,
    rules: room.rules,
    gameStarted: room.gameStarted,
    allowSpec: room.allowSpec,
    noChat: room.noChat,
    ts: room.ts
  };
}

function send(member, packet) {
  if (!member || !member.socket || member.socket.readyState !== 1) return;
  try { member.socket.send(JSON.stringify(packet)); } catch (e) {}
}

function closeSocket(member, code, reason) {
  if (!member || !member.socket) return;
  try { member.socket.close(code || 1000, reason || ''); } catch (e) {}
}

function closeRoom(room, code, reason) {
  if (room.host) closeSocket(room.host, code, reason);
  for (const member of room.members.values()) closeSocket(member, code, reason);
  room.host = null;
  room.members.clear();
  relays.delete(room.id);
}

function notifyHost(room, peer) {
  if (!room.host) return;
  send(room.host, { from: peer, data: { type: '__peer-left' } });
}

function pruneRooms() {
  const now = Date.now();
  for (const [id, room] of apiRooms) {
    if (now - room.ts <= ROOM_TTL_MS) continue;
    const relay = relays.get(id);
    if (relay && relay.host) {
      room.ts = now;
      continue;
    }
    apiRooms.delete(id);
    if (relay) closeRoom(relay, 4000, 'room expired');
  }
}

function upsertRoom(data) {
  const b = data || {};
  if (!validId(b.id)) return { status: 400, data: { error: 'invalid id' } };
  const previous = apiRooms.get(b.id);
  if (previous && b.hostToken !== previous.hostToken) {
    return { status: 403, data: { error: 'forbidden' } };
  }
  if (!previous && apiRooms.size >= MAX_ROOMS) {
    return { status: 503, data: { error: 'too many rooms' } };
  }
  const game = GAMES.has(b.game) ? b.game : '';
  const requestedToken = typeof b.hostToken === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(b.hostToken)
    ? b.hostToken : '';
  const room = {
    id: b.id,
    game,
    hostToken: previous && previous.hostToken ? previous.hostToken : (requestedToken || crypto.randomBytes(24).toString('hex')),
    open: b.open === undefined ? true : bool(b.open),
    hostName: cleanText(b.hostName || 'Player', 64),
    rules: cleanText(b.rules || '', 256),
    gameStarted: bool(b.gameStarted),
    allowSpec: bool(b.allowSpec),
    noChat: bool(b.noChat),
    ts: Date.now()
  };
  apiRooms.set(room.id, room);
  const relay = relays.get(room.id);
  if (relay) relay.config = room;
  return { status: 200, data: { ok: true, hostToken: room.hostToken } };
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);
app.use(express.json({ limit: '16kb' }));

const corsOptions = {
  origin: CORS_ORIGIN === '*' ? '*' : CORS_ORIGIN.split(',').map((s) => s.trim()),
  methods: ['GET', 'POST', 'DELETE', 'OPTIONS']
};
app.use('/api', cors(corsOptions));
app.use('/api', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

/* ---------- 开放房间 API ---------- */
app.get('/api/rooms', (req, res) => {
  pruneRooms();
  const game = String(req.query.game || '');
  let list = Array.from(apiRooms.values()).filter((r) => r.open);
  if (game && GAMES.has(game)) list = list.filter((r) => r.game === game);
  list.sort((a, b) => b.ts - a.ts);
  res.json({ rooms: list.map(publicRoom) });
});

app.get('/api/rooms/create', (req, res) => {
  pruneRooms();
  const result = upsertRoom(req.query);
  res.status(result.status).json(result.data);
});

app.post('/api/rooms', (req, res) => {
  pruneRooms();
  const result = upsertRoom(req.body);
  res.status(result.status).json(result.data);
});

app.delete('/api/rooms/:id', (req, res) => {
  pruneRooms();
  const id = req.params.id;
  const room = apiRooms.get(id);
  const token = String(req.query.token || '');
  if (room && token !== room.hostToken) {
    return res.status(403).json({ error: 'forbidden' });
  }
  apiRooms.delete(id);
  const relay = relays.get(id);
  if (relay) closeRoom(relay, 1000, 'room deleted');
  res.json({ ok: true });
});

app.get('/api/health', (req, res) => {
  pruneRooms();
  res.json({ ok: true, rooms: apiRooms.size, relays: relays.size });
});

/* 保持 API 的错误响应为 JSON，不返回 HTML 堆栈 */
app.use('/api', (err, req, res, next) => {
  if (!err) return next();
  res.status(err.status || 400).json({ error: 'bad request' });
});

/* ---------- 静态站点 ---------- */
app.use((req, res, next) => {
  if (/^\/(?:server|\.git)(?:\/|$)/.test(req.path)) return res.status(404).end();
  next();
});
app.use(express.static(ROOT, {
  index: 'index.html',
  setHeaders(res, filePath) {
    if (/\.html?$/i.test(filePath)) res.setHeader('Cache-Control', 'no-cache');
  }
}));

/* ---------- WSS 中继信令 ---------- */
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE });

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname !== WS_PATH) {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

wss.on('connection', (socket, req) => {
  const url = new URL(req.url, 'http://localhost');
  const roomId = url.searchParams.get('room');
  const peer = url.searchParams.get('peer');
  const mode = url.searchParams.get('mode');
  const token = url.searchParams.get('token') || '';

  if (!validId(roomId) || !validId(peer) || !['host', 'join'].includes(mode)) {
    closeSocket({ socket }, 1008, 'invalid parameters');
    return;
  }
  const apiRoom = apiRooms.get(roomId);
  if (!apiRoom) {
    closeSocket({ socket }, 4004, 'room not found');
    return;
  }
  if (mode === 'host' && token !== apiRoom.hostToken) {
    closeSocket({ socket }, 4003, 'invalid host token');
    return;
  }

  let room = relays.get(roomId);
  if (!room) {
    room = { id: roomId, host: null, members: new Map(), config: apiRoom, ts: Date.now() };
    relays.set(roomId, room);
  }

  if (mode === 'host') {
    if (room.host) {
      closeSocket({ socket }, 4001, 'host exists');
      return;
    }
    room.host = { peer, socket, role: 'host' };
    room.ts = Date.now();
    for (const member of room.members.values()) send(member, { data: { type: 'host-ready' } });
  } else {
    const old = room.members.get(peer);
    if (old) {
      room.members.delete(peer);
      notifyHost(room, peer);
      closeSocket(old, 4001, 'duplicate peer');
    }
    const member = { peer, socket, role: 'member' };
    room.members.set(peer, member);
    room.ts = Date.now();
    if (room.host) send(member, { data: { type: 'host-ready' } });
  }

  socket.on('message', (raw) => {
    if (raw.length > MAX_MESSAGE) return closeSocket({ socket }, 1009, 'message too large');
    let packet;
    try { packet = JSON.parse(raw.toString()); } catch (e) {
      return closeSocket({ socket }, 1003, 'invalid json');
    }
    if (!packet || typeof packet !== 'object') return;
    const data = packet.data !== undefined ? packet.data : packet;
    if (data === undefined || data === null) return;
    room.ts = Date.now();
    apiRoom.ts = Date.now();

    if (mode === 'host') {
      if (data && data.type === 'close-room') {
        apiRooms.delete(roomId);
        return closeRoom(room, 1000, 'host closed');
      }
      if (!packet.to) return;
      const target = room.members.get(packet.to);
      if (!target) return;
      if (data && (data.type === '__kick' || data.type === 'kicked')) {
        send(target, { from: peer, data });
        closeSocket(target, 4000, 'kicked');
        return;
      }
      send(target, { from: peer, data });
      return;
    }

    if (!room.host) return;
    if (room.config.noChat && data && (data.type === 'chat' || data.t === 'chat')) return;
    send(room.host, { from: peer, data });
  });

  socket.on('close', () => {
    if (mode === 'host') {
      if (room.host && room.host.socket !== socket) return;
      for (const member of room.members.values()) closeSocket(member, 4000, 'host left');
      room.members.clear();
      room.host = null;
      relays.delete(roomId);
      apiRooms.delete(roomId);
      return;
    }
    const member = room.members.get(peer);
    if (!member || member.socket !== socket) return;
    room.members.delete(peer);
    notifyHost(room, peer);
  });

  socket.on('error', () => {});
});

setInterval(pruneRooms, 30000).unref();

server.listen(PORT, HOST, () => {
  console.log(`[server] http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}/`);
  console.log(`[server] WSS relay: ${WS_PATH}, rooms API: /api/rooms, TTL: ${ROOM_TTL_MS}ms`);
});

function shutdown() {
  server.close(() => process.exit(0));
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
