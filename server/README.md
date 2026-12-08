# 服务器端（静态站 + WSS 中继 + 开放房间 API）

一个 Node 进程同时提供：

- 静态游戏文件
- WSS 房间中继：`/ws`（可通过 `WS_PATH` 环境变量覆盖）
- 开放房间注册：`/api/rooms`（支持 `GET /api/rooms/create`、Token 校验与防碰撞）

所有联机消息经由服务端 WSS 星形中继转发（房主与成员各自连接同一个 WebSocket 端点），不再依赖 WebRTC / TURN 穿透。

## 本地测试

```bash
cd server
npm install
npm start
```

默认监听 `9000`，打开：

```text
http://localhost:9000/
```

此时 `js/wss-peer.js` 和 `js/rooms.js` 会自动使用同源的 `/ws` 和 `/api`。
如果静态页与后端分端口或分域名部署，可在引入脚本前设置全局覆盖变量：

- `window.WSS_PEER_URL` / `window.WSS_PEER_PORT` / `window.WSS_PEER_PATH`
- `window.ROOMS_API_BASE` / `window.ROOMS_API_PORT`

环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `9000` | 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址；反代时可设为 `127.0.0.1` |
| `WS_PATH` | `/ws` | WebSocket 中继路径 |
| `ROOM_TTL_MS` | `180000` | 房间无心跳过期时间（房主 WSS 在线时自动续期） |
| `MAX_ROOMS` | `1000` | 房间数上限 |
| `CORS_ORIGIN` | `*` | 允许的跨域来源；同源部署可不管 |

```bash
PORT=9000 HOST=127.0.0.1 WS_PATH=/ws ROOM_TTL_MS=180000 npm start
```

## 生产部署

### 方式 A：Nginx 托管静态文件，只反代 API 和 WSS 中继（推荐）

```nginx
server {
    listen 443 ssl http2;
    server_name game.example.com;

    root /var/www/ciphermind;   # 仓库根目录内容
    index index.html;

    location / {
        try_files $uri $uri/ =404;
    }

    location /api/ {
        proxy_pass http://127.0.0.1:9000;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        add_header Cache-Control "no-store";
    }

    location = /ws {
        proxy_pass http://127.0.0.1:9000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_buffering off;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }

    location ^~ /server/ { return 404; }
    location ~ /\. { deny all; }
}
```

服务端用 systemd 或 pm2 常驻：

```ini
[Unit]
Description=CipherMind minigame server
After=network.target

[Service]
WorkingDirectory=/opt/ciphermind/server
ExecStart=/usr/bin/node server.js
Restart=always
Environment=PORT=9000
Environment=HOST=127.0.0.1
User=www-data

[Install]
WantedBy=multi-user.target
```

### 方式 B：全部由 Node 服务托管

Nginx 只做 TLS 和整体反代：

```nginx
location / {
    proxy_pass http://127.0.0.1:9000;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
}
```

## 说明

- 房间注册 API 只保存房主 Peer ID、游戏类型、房主名、规则摘要及防越权 `hostToken`，不保存对局状态。
- 房间由客户端每 10 秒心跳续期（同时在房主 WSS 在线期间保活），180 秒无心跳自动过期；房主关闭页面时也会通过 `keepalive` 请求尽量立即删除。
- 单实例即可：房间表与 WSS 中继连接表在内存中，多实例部署需要粘性路由或共享存储。
