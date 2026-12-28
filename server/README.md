# MAZEREL Online Room Server

Zero-dependency **Node 22+** RFC 6455 WebSocket server for private friend rooms, custom rules/Map Maker boards, deterministic match seeds, reconnect tokens, action relay, and a future-ready ranked Elo matchmaking queue stub.

Uses only built-in `node:http` and `node:crypto` — no `npm install` required.

## Requirements

- Node.js **22+** (tested on Node `22.20.0`)

## Run Locally

```bash
node server/room_server.mjs
```

Environment variables:

- `PORT` — listening port (default: `8787`)
- `HOST` — bind address (default: `127.0.0.1`; set `0.0.0.0` in containers/cloud)

Example:

```bash
HOST=0.0.0.0 PORT=9000 node server/room_server.mjs
```

Health check:

```bash
curl http://127.0.0.1:8787/health
# {"ok":true,"rooms":0,"ranked_queue":0}
```

## Connect from Godot (Windows Desktop & WebGL2)

Attach or instantiate `OnlineTransport` (`src/net/online_transport.gd`):

- **Local Windows / Local HTTP WebGL2:** `ws://127.0.0.1:8787`
- **Public HTTPS WebGL2:** `wss://rooms.yourdomain.com`

```gdscript
var net := OnlineTransport.new()
add_child(net)
net.connected.connect(func(): net.create_room("Host"))
net.room_created.connect(func(info): print("Room code: ", info.room_code))
net.connect_to_server("ws://127.0.0.1:8787")
```

> Browsers block insecure `ws://` connections from `https://` pages (mixed content). For public WebGL2 builds, always terminate TLS at a reverse proxy and connect over `wss://`.

## Deploy with TLS (`wss://`) for Public WebGL2

Run the Node process bound to loopback (`HOST=127.0.0.1 PORT=8787`) behind a TLS-terminating reverse proxy.

### Caddy Example (Automatic HTTPS)

```caddyfile
rooms.yourdomain.com {
    reverse_proxy 127.0.0.1:8787
}
```

### Nginx Example

```nginx
server {
    listen 443 ssl http2;
    server_name rooms.yourdomain.com;

    ssl_certificate     /etc/letsencrypt/live/rooms.yourdomain.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/rooms.yourdomain.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_read_timeout 3600s;
    }
}
```

## Protocol Summary (JSON Text Frames)

| Client Message | Purpose |
| --- | --- |
| `create_room` | Creates a 6-char room code (no `O`/`0`/`I`/`1`), seat `0` (host), and `reconnect_token`. |
| `join_room` | Joins an open seat or reconnects an existing seat via `reconnect_token` without losing state. |
| `update_settings` | Host-only lobby update (`preset_id`, `board_id`, `custom_board_json`, `wall_stock`, `start_energy`, `max_energy`, `grant_turns`, `first_seat`, `allow_relocate` default `false`, `mode`, `max_players`). |
| `set_ready` | Updates member ready status and broadcasts `room_state`. |
| `start_match` | Host-only; locks settings, assigns deterministic `match_seed`, broadcasts `match_started`. |
| `submit_action` | Validates active turn seat, bumps sequence, broadcasts `action_committed` to the room. |
| `request_rematch` | Flips starter seat, rolls fresh `match_seed`, broadcasts `match_started`. |
| `ranked_queue_join` / `ranked_queue_leave` | In-memory Elo queue stub (`{id, elo, mode}`) ready for future matchmaking. |

All errors return `{ "type": "error", "code": "...", "message": "..." }`. Public `room_state` broadcasts never expose reconnect tokens.

## Automated Tests

```bash
node server/test_room_server.mjs
```
