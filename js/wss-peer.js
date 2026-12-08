/* wss-peer.js - PeerJS-compatible transport over a WebSocket relay.
 *
 * The upstream games use a small subset of the PeerJS API:
 *   Peer: on('open'|'connection'|'disconnected'|'error'), connect, reconnect, destroy
 *   DataConnection: on('open'|'data'|'close'|'error'), send, close, peer, open
 *
 * This file implements that subset on top of the room relay.  Game code is not
 * modified; the relay is a host/member star and every message is JSON.
 *
 * Default relay URL resolution (override with window.WSS_PEER_URL /
 * window.WSS_PEER_PORT / window.WSS_PEER_PATH):
 *   file://              -> ws://localhost:9000/ws
 *   http(s) port 80/443  -> ws(s)://<host>/ws (same-origin reverse proxy)
 *   other local ports    -> ws(s)://<hostname>:9000/ws
 */
(function (global) {
  'use strict';

  var isHttps = global.location.protocol === 'https:';
  var isFile = global.location.protocol === 'file:';
  var wsProto = isHttps ? 'wss://' : 'ws://';
  var host = global.location.hostname || 'localhost';
  var pagePort = global.location.port ? Number(global.location.port) : (isHttps ? 443 : 80);
  var wsPort = global.WSS_PEER_PORT ||
    (isFile ? 9000 : ((pagePort === 80 || pagePort === 443) ? pagePort : 9000));
  var wsPath = global.WSS_PEER_PATH || '/ws';
  var SIGNAL_URL = global.WSS_PEER_URL;
  if (!SIGNAL_URL) {
    if (isFile) SIGNAL_URL = 'ws://localhost:9000' + wsPath;
    else if (wsPort === pagePort) SIGNAL_URL = wsProto + global.location.host + wsPath;
    else SIGNAL_URL = wsProto + host + ':' + wsPort + wsPath;
  }
  var MAX_MESSAGE = 512 * 1024;
  var GAME_BY_PAGE = {
    'game.html': 'chess',
    'battle.html': 'battle',
    'zjh.html': 'zjh',
    'upgrade.html': 'upgrade',
    'freecell.html': 'freecell',
    'klondike.html': 'klondike',
    'spider.html': 'spider'
  };

  function gameFromPath() {
    var name = (global.location.pathname || '').split('/').pop() || '';
    return GAME_BY_PAGE[name] || '';
  }

  function uuid() {
    if (global.crypto && typeof global.crypto.randomUUID === 'function') {
      return global.crypto.randomUUID();
    }
    return 'p-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 14);
  }

  function makeError(type, message) {
    var err = new Error(message || type || 'connection error');
    err.type = type || 'network';
    return err;
  }

  function Emitter() {
    this._events = {};
  }
  Emitter.prototype.on = function (type, fn) {
    if (typeof fn !== 'function') return this;
    (this._events[type] || (this._events[type] = [])).push(fn);
    return this;
  };
  Emitter.prototype.off = function (type, fn) {
    var list = this._events[type];
    if (!list) return this;
    if (!fn) this._events[type] = [];
    else {
      var i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    }
    return this;
  };
  Emitter.prototype.listenerCount = function (type) {
    return (this._events[type] || []).length;
  };
  Emitter.prototype.emit = function (type) {
    var list = this._events[type];
    if (!list || !list.length) return false;
    var args = Array.prototype.slice.call(arguments, 1);
    list = list.slice();
    for (var i = 0; i < list.length; i++) {
      try {
        list[i].apply(this, args);
      } catch (err) {
        if (global.console) global.console.error('[wss-peer] listener error', err);
      }
    }
    return true;
  };

  function payloadSize(str) {
    if (global.TextEncoder) return new global.TextEncoder().encode(str).length;
    return str.length;
  }

  function WssConnection(owner, remote, hostSide) {
    Emitter.call(this);
    this._owner = owner;
    this.peer = remote;
    this.open = !!hostSide;
    this._hostSide = !!hostSide;
    this._closed = false;
    this._closedByUser = false;
    this._outQueue = [];
    this._incoming = null;
    this._hostOpening = false;
  }
  WssConnection.prototype = Object.create(Emitter.prototype);
  WssConnection.prototype.constructor = WssConnection;

  WssConnection.prototype.send = function (data) {
    if (this._closed) return;
    if (!this.open) {
      this._outQueue.push(data);
      return;
    }
    this._sendNow(data);
  };

  WssConnection.prototype._sendNow = function (data) {
    var owner = this._owner;
    var socket = owner._socket;
    if (!socket || socket.readyState !== 1) {
      this._outQueue.push(data);
      return;
    }
    var packet = this._hostSide ? { to: this.peer, data: data } : { data: data };
    var text;
    try {
      text = JSON.stringify(packet);
    } catch (err) {
      this.emit('error', makeError('serialization-error', '消息序列化失败'));
      return;
    }
    if (payloadSize(text) > MAX_MESSAGE) {
      this.emit('error', makeError('data-too-large', '消息超过大小限制'));
      return;
    }
    try {
      socket.send(text);
    } catch (err) {
      this.emit('error', makeError('network', '消息发送失败'));
    }
  };

  WssConnection.prototype._flushOut = function () {
    var queue = this._outQueue;
    this._outQueue = [];
    for (var i = 0; i < queue.length; i++) this._sendNow(queue[i]);
  };

  WssConnection.prototype._hostAttach = function (firstData) {
    var self = this;
    this.open = true;
    this._hostOpening = true;
    this._incoming = [firstData];
    this._owner.emit('connection', this);
    global.setTimeout(function () {
      if (self._closed) return;
      self._hostOpening = false;
      self.emit('open');
      var incoming = self._incoming || [];
      self._incoming = null;
      for (var i = 0; i < incoming.length; i++) self.emit('data', incoming[i]);
    }, 0);
  };

  WssConnection.prototype._receive = function (data) {
    if (this._closed) return;
    if (this._hostOpening) {
      this._incoming.push(data);
      return;
    }
    this.emit('data', data);
  };

  WssConnection.prototype._markOpen = function () {
    if (this._closed || this.open) return;
    this.open = true;
    this.emit('open');
    this._flushOut();
  };

  WssConnection.prototype._markClosed = function () {
    if (this._closed) return;
    this._closed = true;
    this.open = false;
    this._outQueue = [];
    this.emit('close');
  };

  WssConnection.prototype.close = function () {
    if (this._closed) return;
    this._closedByUser = true;
    if (this._hostSide) {
      var owner = this._owner;
      var socket = owner._socket;
      if (socket && socket.readyState === 1) {
        try { socket.send(JSON.stringify({ to: this.peer, data: { type: '__kick' } })); } catch (e) {}
      }
      owner._removeConnection(this.peer, this);
      this._markClosed();
      return;
    }
    this._owner._closeJoinTransport(this);
    this._markClosed();
  };

  function WssPeer(options) {
    Emitter.call(this);
    if (typeof options === 'string') this.id = options;
    else this.id = uuid();
    this.open = false;
    this.destroyed = false;
    this.disconnected = false;
    this._mode = null;
    this._joining = false;
    this._hostStarted = false;
    this._socket = null;
    this._transportOpen = false;
    this._joinConn = null;
    this._connections = {};
    this._hostToken = '';
    this._hostReconnectPending = false;
    this._authRetried = false;
    this._reconnectTimer = null;
    this._reconnectAttempts = 0;
    this._reconnecting = false;
    this._openTimer = null;
    var self = this;
    this._openTimer = global.setTimeout(function () {
      self._openTimer = null;
      if (self.destroyed) return;
      self.open = true;
      self.emit('open', self.id);
    }, 0);
  }
  WssPeer.prototype = Object.create(Emitter.prototype);
  WssPeer.prototype.constructor = WssPeer;

  WssPeer.prototype.on = function (type, fn) {
    Emitter.prototype.on.call(this, type, fn);
    if (type === 'connection' && !this._joining && !this._hostStarted) this._startHost();
    return this;
  };

  WssPeer.prototype._startHost = function () {
    if (this.destroyed || this._hostStarted || this._joining) return;
    this._hostStarted = true;
    this._mode = 'host';
    this._connectHost(0);
  };

  WssPeer.prototype._ensureToken = function () {
    var id = this.id;
    var game = gameFromPath();
    if (global.Rooms && typeof global.Rooms.ensure === 'function') {
      return Promise.resolve(global.Rooms.ensure(id, game));
    }
    return Promise.reject(makeError('room-service', '房间服务未加载'));
  };

  WssPeer.prototype._connectHost = function (attempt) {
    var self = this;
    if (this.destroyed || this._reconnecting) return;
    this._reconnecting = true;
    this._ensureToken().then(function (token) {
      self._reconnecting = false;
      if (self.destroyed) return;
      self._hostToken = token || '';
      self._openTransport('host', self.id, self._hostToken, attempt || 0);
    }).catch(function (err) {
      self._reconnecting = false;
      self._scheduleHostReconnect(true);
      if (self._reconnectAttempts >= 5) self.emit('error', makeError(err.type || 'network', err.message || '房间创建失败'));
    });
  };

  WssPeer.prototype._scheduleHostReconnect = function (immediate) {
    var self = this;
    if (this.destroyed || this._mode !== 'host') return;
    if (this._reconnectTimer) return;
    if (this._reconnectAttempts >= 5) {
      this.emit('error', makeError('network', '连接已断开'));
      return;
    }
    var delay = immediate ? 0 : Math.min(5000, 800 * (this._reconnectAttempts + 1));
    this._reconnectAttempts++;
    this._reconnectTimer = global.setTimeout(function () {
      self._reconnectTimer = null;
      self._connectHost(self._reconnectAttempts);
    }, delay);
  };

  WssPeer.prototype._openTransport = function (mode, roomId, token, attempt) {
    var self = this;
    if (this.destroyed) return;
    if (this._socket) {
      try {
        this._socket.onopen = null;
        this._socket.onmessage = null;
        this._socket.onerror = null;
        this._socket.onclose = null;
        this._socket.close();
      } catch (e) {}
      this._socket = null;
    }
    var query = 'room=' + encodeURIComponent(roomId) +
      '&peer=' + encodeURIComponent(this.id) +
      '&mode=' + encodeURIComponent(mode) +
      '&_ts=' + Date.now().toString(36);
    if (mode === 'host') query += '&token=' + encodeURIComponent(token || '');
    var socket;
    try {
      socket = new WebSocket(SIGNAL_URL + '?' + query);
    } catch (err) {
      this._preOpenFailed(makeError('network', '无法建立连接'), mode, attempt);
      return;
    }
    this._socket = socket;
    this._transportOpen = false;
    var opened = false;
    var settled = false;
    var timer = global.setTimeout(function () {
      if (settled || opened) return;
      settled = true;
      try { socket.close(); } catch (e) {}
      self._preOpenFailed(makeError('timeout', '连接超时'), mode, attempt);
    }, 10000);

    socket.onopen = function () {
      if (self._socket !== socket || self.destroyed) return;
      opened = true;
      self._transportOpen = true;
      self.disconnected = false;
      self._reconnectAttempts = 0;
      global.clearTimeout(timer);
      self._authRetried = false;
      if (mode === 'host' && self._hostReconnectPending) {
        self._hostReconnectPending = false;
        self.emit('open', self.id);
      }
    };
    socket.onmessage = function (event) {
      if (self._socket !== socket || self.destroyed) return;
      self._handleMessage(event.data, mode);
    };
    socket.onerror = function () {};
    socket.onclose = function (event) {
      if (self._socket !== socket || self.destroyed) return;
      global.clearTimeout(timer);
      self._transportOpen = false;
      self._socket = null;
      if (!opened) {
        var code = event && event.code;
        var terminal = code === 4001 || code === 4003 || code === 4004 || code === 1008;
        if (terminal || attempt >= 5) {
          var message = code === 4004 ? '房间不存在或已关闭' :
            (code === 4003 ? '房间创建失败' : (code === 4001 ? '房间连接冲突' : '连接失败'));
          var type = code === 4004 ? 'peer-unavailable' :
            (code === 4003 ? 'auth' : (code === 4001 ? 'conflict' : 'network'));
          self._preOpenFailed(makeError(type, message), mode, attempt);
        } else {
          global.setTimeout(function () {
            if (!self.destroyed) self._openTransport(mode, roomId, token, attempt + 1);
          }, Math.min(2000, 400 * (attempt + 1)));
        }
        return;
      }
      if (mode === 'host') self._onHostDisconnect();
      else self._onJoinDisconnect();
    };
  };

  WssPeer.prototype._handleMessage = function (raw, mode) {
    var packet;
    try { packet = JSON.parse(raw); } catch (e) { return; }
    if (!packet) return;
    if (mode === 'join') {
      if (packet.data && packet.data.type === 'host-ready') {
        if (this._joinConn) this._joinConn._markOpen();
        return;
      }
      if (this._joinConn && packet.data !== undefined) this._joinConn._receive(packet.data);
      return;
    }
    var from = packet.from;
    var data = packet.data;
    if (!from || data === undefined) return;
    if (data && data.type === '__peer-left') {
      this._removeConnection(from);
      return;
    }
    var conn = this._connections[from];
    if (!conn) {
      conn = new WssConnection(this, from, true);
      this._connections[from] = conn;
      conn._hostAttach(data);
    } else {
      conn._receive(data);
    }
  };

  WssPeer.prototype._removeConnection = function (peerId, only) {
    var conn = this._connections[peerId];
    if (!conn) return;
    if (only && conn !== only) return;
    delete this._connections[peerId];
    conn._markClosed();
  };

  WssPeer.prototype._onHostDisconnect = function () {
    this.disconnected = true;
    this._hostReconnectPending = true;
    var peers = Object.keys(this._connections);
    for (var i = 0; i < peers.length; i++) this._removeConnection(peers[i]);
    this.emit('disconnected');
    this._scheduleHostReconnect(false);
  };

  WssPeer.prototype._onJoinDisconnect = function () {
    var conn = this._joinConn;
    if (!conn) return;
    if (!conn.open) {
      this._preOpenFailed(makeError('network', '连接已断开'), 'join', 5);
      return;
    }
    conn._markClosed();
  };

  WssPeer.prototype._preOpenFailed = function (err, mode, attempt) {
    if (this.destroyed) return;
    if (mode === 'host') {
      if ((err.type === 'auth' || err.type === 'peer-unavailable') && !this._authRetried) {
        this._authRetried = true;
        if (global.Rooms && typeof global.Rooms.forget === 'function') global.Rooms.forget(this.id);
        this._hostReconnectPending = true;
        this._scheduleHostReconnect(true);
        return;
      }
      this.emit('error', err);
      if (err.type === 'auth' || err.type === 'conflict') return;
      this._hostReconnectPending = true;
      this._scheduleHostReconnect(false);
      return;
    }
    var conn = this._joinConn;
    if (conn && conn.listenerCount('error') > 0) conn.emit('error', err);
    else this.emit('error', err);
  };

  WssPeer.prototype.connect = function (hostId) {
    if (this.destroyed) return new WssConnection(this, hostId, false);
    this._joining = true;
    this._mode = 'join';
    if (this._socket) {
      try {
        this._socket.onopen = null;
        this._socket.onmessage = null;
        this._socket.onerror = null;
        this._socket.onclose = null;
        this._socket.close();
      } catch (e) {}
      this._socket = null;
    }
    var conn = new WssConnection(this, hostId, false);
    this._joinConn = conn;
    this._openTransport('join', hostId, '', 0);
    return conn;
  };

  WssPeer.prototype._closeJoinTransport = function (conn) {
    if (this._joinConn === conn) this._joinConn = null;
    if (this._socket) {
      try {
        this._socket.onopen = null;
        this._socket.onmessage = null;
        this._socket.onerror = null;
        this._socket.onclose = null;
        this._socket.close();
      } catch (e) {}
      this._socket = null;
    }
  };

  WssPeer.prototype.reconnect = function () {
    if (this.destroyed) return;
    if (this._mode === 'host' && !this._transportOpen) {
      if (this._reconnectTimer) {
        global.clearTimeout(this._reconnectTimer);
        this._reconnectTimer = null;
      }
      this._connectHost(this._reconnectAttempts);
    }
  };

  WssPeer.prototype.destroy = function () {
    if (this.destroyed) return;
    this.destroyed = true;
    this.open = false;
    if (this._openTimer) global.clearTimeout(this._openTimer);
    if (this._reconnectTimer) global.clearTimeout(this._reconnectTimer);
    var peers = Object.keys(this._connections);
    for (var i = 0; i < peers.length; i++) {
      var c = this._connections[peers[i]];
      if (c) {
        c._closed = true;
        c.open = false;
      }
    }
    this._connections = {};
    if (this._socket) {
      try {
        this._socket.onopen = null;
        this._socket.onmessage = null;
        this._socket.onerror = null;
        this._socket.onclose = null;
        this._socket.close();
      } catch (e) {}
      this._socket = null;
    }
    this._joinConn = null;
  };

  global.Peer = WssPeer;
  if (global.console) global.console.log('[wss-peer] transport ready', SIGNAL_URL);
})(window);
