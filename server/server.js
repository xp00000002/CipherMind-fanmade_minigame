"use strict";

const http = require("http");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");

const HOST = "127.0.0.1";
const ROOM_PORT = 9001;
const WSS_PORT = 9002;
const WS_PATH = "/games/ws";
const ROOM_TTL = 180000;
const MAX_MESSAGE = 512 * 1024;
const MAX_BODY = 16 * 1024;
const MAX_ROOMS = 1000;
const GAMES = new Set(["chess", "zjh", "battle", "upgrade", "freecell", "klondike", "spider"]);

const apiRooms = new Map();
const relays = new Map();

function json(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS"
  });
  res.end(JSON.stringify(data));
}

function bool(value) {
  return value === true || value === "true" || value === 1 || value === "1";
}

function validId(id) {
  return typeof id === "string" && /^[0-9a-zA-Z_-]{8,100}$/.test(id);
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

function upsertRoom(data) {
  if (!validId(data.id)) return { status: 400, data: { error: "invalid_id" } };
  const previous = apiRooms.get(data.id);
  if (previous && data.hostToken !== previous.hostToken) {
    return { status: 403, data: { error: "forbidden" } };
  }
  if (!previous && apiRooms.size >= MAX_ROOMS) {
    return { status: 503, data: { error: "too_many_rooms" } };
  }
  const game = GAMES.has(data.game) ? data.game : "";
  const requestedToken = typeof data.hostToken === "string" && /^[a-zA-Z0-9_-]{16,128}$/.test(data.hostToken)
    ? data.hostToken : "";
  const room = {
    id: data.id,
    game,
    hostToken: previous && previous.hostToken ? previous.hostToken : (requestedToken || crypto.randomBytes(24).toString("hex")),
    open: data.open === undefined ? true : bool(data.open),
    hostName: String(data.hostName || "Player").slice(0, 64),
    rules: String(data.rules || "").slice(0, 256),
    gameStarted: bool(data.gameStarted),
    allowSpec: bool(data.allowSpec),
    noChat: bool(data.noChat),
    ts: Date.now()
  };
  apiRooms.set(room.id, room);
  const relay = relays.get(room.id);
  if (relay) relay.config = room;
  return { status: 200, data: { ok: true, hostToken: room.hostToken } };
}

function pruneRooms() {
  const now = Date.now();
  for (const [id, room] of apiRooms) {
    if (now - room.ts <= ROOM_TTL) continue;
    const relay = relays.get(id);
    if (relay && relay.host) {
      room.ts = now;
      continue;
    }
    apiRooms.delete(id);
    if (relay) closeRoom(relay, 4000, "room expired");
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > MAX_BODY) {
        reject(new Error("body too large"));
        req.destroy();
      }
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

const roomApi = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS"
    });
    return res.end();
  }
  pruneRooms();
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  try {
    if (req.method === "GET" && url.pathname === "/rooms") {
      const game = String(url.searchParams.get("game") || "");
      let list = Array.from(apiRooms.values()).filter((room) => room.open);
      if (game && GAMES.has(game)) list = list.filter((room) => room.game === game);
      list.sort((a, b) => b.ts - a.ts);
      return json(res, 200, list.map(publicRoom));
    }
    if (req.method === "GET" && url.pathname === "/rooms/create") {
      const result = upsertRoom(Object.fromEntries(url.searchParams));
      return json(res, result.status, result.data);
    }
    if (req.method === "POST" && url.pathname === "/rooms") {
      const body = await readBody(req);
      let data;
      try { data = JSON.parse(body || "{}"); } catch (e) {
        return json(res, 400, { error: "invalid_json" });
      }
      const result = upsertRoom(data);
      return json(res, result.status, result.data);
    }
    const del = url.pathname.match(/^\/rooms\/([0-9a-zA-Z_-]+)$/);
    if (req.method === "DELETE" && del) {
      const id = del[1];
      const room = apiRooms.get(id);
      const token = url.searchParams.get("token") || "";
      if (room && token !== room.hostToken) return json(res, 403, { error: "forbidden" });
      apiRooms.delete(id);
      const relay = relays.get(id);
      if (relay) closeRoom(relay, 1000, "room deleted");
      return json(res, 200, { ok: true });
    }
    return json(res, 404, { error: "not_found" });
  } catch (err) {
    return json(res, 400, { error: "bad_request" });
  }
});
roomApi.listen(ROOM_PORT, HOST, () => console.log(`Room API listening on ${HOST}:${ROOM_PORT}`));

function send(member, packet) {
  if (!member || !member.socket || member.socket.readyState !== 1) return;
  try { member.socket.send(JSON.stringify(packet)); } catch (e) {}
}

function closeSocket(member, code, reason) {
  if (!member || !member.socket) return;
  try { member.socket.close(code || 1000, reason || ""); } catch (e) {}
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
  send(room.host, { from: peer, data: { type: "__peer-left" } });
}

const wssServer = http.createServer((req, res) => {
  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("not found");
});
const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE });

wssServer.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname !== WS_PATH) {
    socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
});
wssServer.listen(WSS_PORT, HOST, () => console.log(`WSS relay listening on ${HOST}:${WSS_PORT} path='${WS_PATH}'`));

wss.on("connection", (socket, req) => {
  const url = new URL(req.url, "http://localhost");
  const roomId = url.searchParams.get("room");
  const peer = url.searchParams.get("peer");
  const mode = url.searchParams.get("mode");
  const token = url.searchParams.get("token") || "";

  if (!validId(roomId) || !validId(peer) || !["host", "join"].includes(mode)) {
    closeSocket({ socket }, 1008, "invalid parameters");
    return;
  }
  const apiRoom = apiRooms.get(roomId);
  if (!apiRoom) {
    closeSocket({ socket }, 4004, "room not found");
    return;
  }
  if (mode === "host" && token !== apiRoom.hostToken) {
    closeSocket({ socket }, 4003, "invalid host token");
    return;
  }

  let room = relays.get(roomId);
  if (!room) {
    room = { id: roomId, host: null, members: new Map(), config: apiRoom, ts: Date.now() };
    relays.set(roomId, room);
  }

  if (mode === "host") {
    if (room.host) {
      closeSocket({ socket }, 4001, "host exists");
      return;
    }
    room.host = { peer, socket, role: "host" };
    room.ts = Date.now();
    for (const member of room.members.values()) send(member, { data: { type: "host-ready" } });
  } else {
    const old = room.members.get(peer);
    if (old) {
      room.members.delete(peer);
      notifyHost(room, peer);
      closeSocket(old, 4001, "duplicate peer");
    }
    const member = { peer, socket, role: "member" };
    room.members.set(peer, member);
    room.ts = Date.now();
    if (room.host) send(member, { data: { type: "host-ready" } });
  }

  socket.on("message", (raw) => {
    if (raw.length > MAX_MESSAGE) return closeSocket({ socket }, 1009, "message too large");
    let packet;
    try { packet = JSON.parse(raw.toString()); } catch (e) {
      return closeSocket({ socket }, 1003, "invalid json");
    }
    if (!packet || typeof packet !== "object") return;
    const data = packet.data !== undefined ? packet.data : packet;
    if (data === undefined || data === null) return;
    room.ts = Date.now();
    apiRoom.ts = Date.now();

    if (mode === "host") {
      if (data && data.type === "close-room") {
        apiRooms.delete(roomId);
        return closeRoom(room, 1000, "host closed");
      }
      if (!packet.to) return;
      const target = room.members.get(packet.to);
      if (!target) return;
      if (data && (data.type === "__kick" || data.type === "kicked")) {
        send(target, { from: peer, data });
        closeSocket(target, 4000, "kicked");
        return;
      }
      send(target, { from: peer, data });
      return;
    }

    if (!room.host) return;
    if (room.config.noChat && data && (data.type === "chat" || data.t === "chat")) return;
    send(room.host, { from: peer, data });
  });

  socket.on("close", () => {
    if (mode === "host") {
      if (room.host && room.host.socket !== socket) return;
      for (const member of room.members.values()) closeSocket(member, 4000, "host left");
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

  socket.on("error", () => {});
});
