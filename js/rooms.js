/* rooms.js - 开放房间注册表与房主 Token 生命周期管理（服务器 /api/rooms，所有联机游戏共用）
 *
 * 默认地址：
 *   同源部署            -> /api
 *   本机 8000 + API 9000 -> http://<host>:9000/api
 *   全部由 server/server.js 托管（9000）-> 同源 /api
 * 可用 window.ROOMS_API_BASE 或 window.ROOMS_API_PORT 覆盖。
 *
 * 使用 GET /api/rooms/create 建房/续期以兼容部分屏蔽 POST 的 CDN/WAF；
 * 房间通过 10 秒心跳保活，大厅关闭开放状态时置 open=false，页面卸载时销毁。
 */
(function (global) {
  'use strict';

  var https = global.location.protocol === 'https:';
  var isFile = global.location.protocol === 'file:';
  var pagePort = global.location.port ? Number(global.location.port) : (https ? 443 : 80);
  var apiPort = global.ROOMS_API_PORT ||
    (isFile ? 9000 : ((pagePort === 80 || pagePort === 443) ? pagePort : 9000));
  var API_BASE = global.ROOMS_API_BASE;
  if (!API_BASE) {
    if (isFile) API_BASE = 'http://localhost:9000/api';
    else if (apiPort === pagePort) API_BASE = '/api';
    else API_BASE = global.location.protocol + '//' + (global.location.hostname || 'localhost') + ':' + apiPort + '/api';
  }

  var HEARTBEAT_MS = 10000;
  var states = {};
  var GAME_BY_PAGE = {
    'game.html': 'chess',
    'battle.html': 'battle',
    'zjh.html': 'zjh',
    'upgrade.html': 'upgrade',
    'freecell.html': 'freecell',
    'klondike.html': 'klondike',
    'spider.html': 'spider'
  };

  function noop() { return null; }
  function gameFromPath() {
    var name = (global.location.pathname || '').split('/').pop() || '';
    return GAME_BY_PAGE[name] || '';
  }
  function profileName() {
    try {
      var p = global.Profile && global.Profile.get();
      return (p && p.name) || 'Player';
    } catch (e) { return 'Player'; }
  }
  function timestamp() { return Date.now().toString(36); }
  function randomToken() {
    if (global.crypto && typeof global.crypto.randomUUID === 'function') {
      return global.crypto.randomUUID().replace(/-/g, '');
    }
    return 't-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 14);
  }

  function request(method, path, body, keepalive) {
    var opts = {
      method: method,
      cache: 'no-store',
      credentials: 'omit',
      headers: {}
    };
    if (keepalive) opts.keepalive = true;
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    function once() {
      return fetch(API_BASE + path + (path.indexOf('?') >= 0 ? '&' : '?') + '_ts=' + timestamp(), opts)
        .then(function (res) {
          if (!res.ok) {
            var err = new Error('HTTP ' + res.status);
            err.status = res.status;
            throw err;
          }
          var ct = res.headers.get('content-type') || '';
          if (ct.indexOf('application/json') >= 0) return res.json();
          return res.text().then(function () { return null; });
        });
    }
    function attempt(n) {
      return once().catch(function (err) {
        var retryable = err && (err.status === 550 || err.status === 502 || err.status === 503 || err.status === 504 || !err.status);
        if (retryable && n < 6) {
          return new Promise(function (resolve) { global.setTimeout(resolve, 350 * (n + 1)); })
            .then(function () { return attempt(n + 1); });
        }
        throw err;
      });
    }
    return attempt(0);
  }

  function defaultPayload(id, game) {
    return {
      id: String(id),
      game: String(game || gameFromPath()),
      hostName: profileName().slice(0, 64),
      rules: '',
      gameStarted: false,
      allowSpec: false,
      noChat: false,
      open: false
    };
  }

  function normalize(info, open) {
    return {
      id: String(info.id),
      game: String(info.game || gameFromPath()),
      hostName: String(info.hostName || profileName()).slice(0, 64),
      rules: String(info.rules || '').slice(0, 256),
      gameStarted: !!info.gameStarted,
      allowSpec: !!info.allowSpec,
      noChat: !!info.noChat,
      open: open !== false
    };
  }

  function stateFor(id) {
    id = String(id);
    if (!states[id]) states[id] = { id: id, token: '', ready: false, clientToken: randomToken(), payload: null, timer: null, pending: null };
    return states[id];
  }

  function upsert(payload, token) {
    var params = new URLSearchParams();
    Object.keys(payload).forEach(function (key) {
      if (payload[key] !== undefined && payload[key] !== null) params.set(key, String(payload[key]));
    });
    if (token) params.set('hostToken', token);
    return request('GET', '/rooms/create?' + params.toString()).then(function (data) {
      return (data && data.hostToken) || token || '';
    });
  }

  function startHeartbeat(st) {
    if (st.timer) return;
    st.timer = global.setInterval(function () {
      if (!st.payload) return;
      upsert(st.payload, st.token || st.clientToken).then(function (token) {
        if (token) st.token = token;
      }).catch(noop);
    }, HEARTBEAT_MS);
  }

  function ensure(id, game) {
    var st = stateFor(id);
    if (st.ready) return Promise.resolve(st.token);
    if (st.pending) return st.pending;
    var payload = st.payload || defaultPayload(id, game);
    st.pending = upsert(payload, st.token || st.clientToken).then(function (token) {
      st.pending = null;
      st.token = token;
      st.ready = true;
      st.payload = payload;
      startHeartbeat(st);
      return token;
    }, function (err) {
      st.pending = null;
      throw err;
    });
    return st.pending;
  }

  function register(info) {
    if (!info || !info.id) return Promise.resolve(null);
    var st = stateFor(info.id);
    var payload = normalize(info, true);
    /* 先记录期望的开放状态，若建房请求遇临时网络错误中断，后续心跳可自动补齐 */
    st.payload = payload;
    startHeartbeat(st);
    return ensure(info.id, payload.game).then(function () {
      st.payload = payload;
      return upsert(payload, st.token);
    }).then(function (token) {
      if (token) st.token = token;
      startHeartbeat(st);
      return token;
    }).catch(function (err) {
      if (err && err.status === 403) {
        st.token = '';
        st.ready = false;
        return ensure(info.id, payload.game).then(function () {
          st.payload = payload;
          return upsert(payload, st.token);
        });
      }
      throw err;
    }).catch(noop);
  }

  function unregister(id) {
    if (!id) return Promise.resolve(null);
    var st = states[String(id)];
    if (!st) return Promise.resolve(null);
    var payload = st.payload || defaultPayload(id, gameFromPath());
    payload.open = false;
    st.payload = payload;
    return upsert(payload, st.token || st.clientToken).then(function (token) {
      if (token) st.token = token;
      startHeartbeat(st);
    }).catch(noop);
  }

  function destroy(id, keepalive) {
    if (!id) return Promise.resolve(null);
    id = String(id);
    var st = states[id];
    if (!st) return Promise.resolve(null);
    if (st.pending) {
      return st.pending.catch(noop).then(function () { return destroy(id, keepalive); });
    }
    if (st.timer) {
      global.clearInterval(st.timer);
      st.timer = null;
    }
    var token = st.token;
    delete states[id];
    if (!token) return Promise.resolve(null);
    var url = API_BASE + '/rooms/' + encodeURIComponent(id) +
      '?token=' + encodeURIComponent(token) + '&_ts=' + timestamp();
    if (keepalive) {
      try {
        return Promise.resolve(fetch(url, { method: 'DELETE', keepalive: true, cache: 'no-store', credentials: 'omit' })).catch(noop);
      } catch (e) { return Promise.resolve(null); }
    }
    return request('DELETE', '/rooms/' + encodeURIComponent(id) + '?token=' + encodeURIComponent(token)).catch(noop);
  }

  function list(game) {
    var path = '/rooms';
    if (game) path += '?game=' + encodeURIComponent(game);
    return request('GET', path).then(function (data) {
      if (Array.isArray(data)) return data;
      if (data && Array.isArray(data.rooms)) return data.rooms;
      return [];
    }).catch(function () { return []; });
  }

  /* 页面关闭时尽量立即删除；失败也没关系，服务器会在 TTL 后清理 */
  global.addEventListener('pagehide', function (event) {
    if (event && event.persisted) return;
    Object.keys(states).forEach(function (id) {
      destroy(id, true);
    });
  });

  global.Rooms = {
    apiBase: API_BASE,
    register: register,
    unregister: unregister,
    destroy: destroy,
    ensure: ensure,
    list: list,
    token: function (id) {
      var st = states[String(id)];
      return st ? st.token : '';
    },
    forget: function (id) {
      var st = states[String(id)];
      if (st) { st.token = ''; st.ready = false; }
    }
  };
})(window);
