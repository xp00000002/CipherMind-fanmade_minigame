# 服务器端（`ciphermind-games-relay`：Room API + WSS 中继）

`ciphermind.wiki` 线上使用的双端口 Node 服务（对应服务端进程 `ciphermind-games-relay`）：

- **开放房间 API**：`127.0.0.1:9001`（由 Nginx 反代 `/games/api/` -> `http://127.0.0.1:9001/`）
- **WSS 房间中继**：`127.0.0.1:9002`，WebSocket 路径 `/games/ws`（由 Nginx 反代 `/games/ws` -> `http://127.0.0.1:9002`）
- 前端静态资源直接由 Nginx 托管站点根目录 `/games/`。

## 启动服务

```bash
cd server
npm install
npm start
```

## Nginx 反代配置要点

```nginx
location ^~ /games/api/ {
    proxy_pass http://127.0.0.1:9001/;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    add_header Cache-Control "no-store";
}

location = /games/ws {
    proxy_pass http://127.0.0.1:9002;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_buffering off;
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
}
```

## 说明

- `GET /rooms/create` 与 `POST /rooms` 均由 `upsertRoom` 处理，会签发并校验 `hostToken`（用于兼容部分屏蔽 `POST` 的 CDN/WAF）。
- 房间默认 180 秒无心跳清理；房主 WSS 在线期间自动续期，`DELETE /rooms/:id?token=...` 或房主断开时会同步关闭中继并清理房间。
