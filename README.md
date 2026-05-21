# BlenderLink

Live-stream Blender scene changes (transforms, materials, textures, lights) to a webpage in real time using WebSockets and Three.js.

```
Blender Addon  ──HTTP──►  Node Relay  ──WebSocket──►  Browser (Three.js)
                          (one port, /ws path)
```

No login. No API keys. Share a link with a session UUID — anyone with the link joins that room.

---

## Quick Start (local)

### 1. Start the relay server

```bash
cd server
npm install
npm start
```

You should see:

```
BlenderLink relay server running
  HTTP (Blender + web)  http://localhost:8765
  WebSocket (browsers)  ws://localhost:8765/ws
```

The server hosts **everything** on one port: the web viewer, Blender's HTTP endpoints, and the WebSocket upgrade at `/ws`.

### 2. Open the web viewer

Visit **http://localhost:8765**. You'll be redirected to a fresh URL like:

```
http://localhost:8765/6ba7b810-9dad-11d1-80b4-00c04fd430c8
                      └────────── session UUID (room ID) ──────────┘
```

That UUID is your session key. Share the full link with anyone you want to view the same scene.

### 3. Install the Blender addon

1. **Edit → Preferences → Add-ons → Install…**
2. Select the `blender_addon/` folder (Blender 4.x) or zip it first for older versions:
   ```bash
   cd blender_addon
   zip -r ../blenderlink_addon.zip .
   ```
3. Enable **BlenderLink**.

No `pip install` needed — the addon uses Blender's bundled `urllib`.

### 4. Connect Blender

In **Properties → Scene → BlenderLink**:

| Field | Value |
|-------|-------|
| **Server URL** | `http://localhost:8765` (or your deployed `https://…` URL) |
| **Session Key** | Paste the UUID from the browser URL |

Click **Connect**, then **Force Full Sync** to push the current scene.

---

## What gets streamed

| Change in Blender | Web update |
|---|---|
| Move / rotate / scale an object | Position, rotation, scale updated live |
| Change material base color | Mesh color updates |
| Change metallic / roughness | PBR material updated |
| Change emission color/strength | Emissive color + intensity updated |
| Image texture painted / reloaded | Texture re-applied to mesh |
| Add object | New placeholder mesh appears |
| Delete object | Mesh removed from scene |
| Add / move / change a light | Light updates in the viewer |

---

## Stack

- **Server:** Node.js + `ws` (WebSocket). Standard library otherwise. No Express, no framework.
- **Web viewer:** plain HTML + ES modules + Three.js loaded from CDN via `importmap`. No React, no build step.
- **Blender addon:** Python, Blender stdlib only (`bpy`, `urllib`, `json`, `threading`).

---

## Architecture

```
blender_addon/__init__.py        Blender Python addon
  • Hooks bpy.app.handlers.depsgraph_update_post
  • Diffs per-object state (location, rotation, scale, materials, lights)
  • POSTs JSON diffs to /blender?room=<uuid> via urllib
  • Polls /commands?room=<uuid> for browser-issued edits

server/index.js                  Node.js relay (HTTP + WebSocket on one port)
  • GET  /                  → redirect to a new /{uuid}
  • GET  /{uuid}            → serve web/index.html (viewer)
  • GET  /main.js           → serve viewer JS
  • POST /blender           → ingest Blender diffs, broadcast to room
  • GET  /commands          → return queued browser commands for Blender
  • GET  /ping, /health     → connectivity checks
  • WS   /ws?room=<uuid>    → browser live stream
  • In-memory state keyed by room UUID (volatile; cleared on restart)

web/index.html + main.js         Three.js viewer
  • Reads room UUID from URL path
  • Connects to wss://<host>/ws?room=<uuid>
  • Receives diffs, applies to a live Three.js scene
  • Sidebar: object list, live FPS, event log, session key
```

---

## Sessions & sharing

The session UUID **is** the room ID. Whoever has the link joins the same room.

- Browser generates a fresh UUID on first visit and persists it.
- Server redirects `/` → `/{uuid}` for clean URLs.
- Blender users paste that UUID as **Session Key** to stream into the same room.
- Multiple browsers in the same room get the same scene and can issue commands.

There's no authentication. Don't share the link if you don't want strangers in your session.

---

## Deploying to production

You need a host that runs **always-on Node processes with WebSocket support**. **Vercel and Netlify will not work** — they're serverless and don't keep a long-lived WebSocket server.

### Good hosts

| Host | Free tier | Notes |
|------|-----------|-------|
| **Render** | Yes (sleeps after 15 min idle) | Easiest for testing; cold starts break live streams |
| **Fly.io** | 3 small VMs free (card required) | Stays on; best free choice for real use |
| **DigitalOcean App Platform** | $200 / 60-day signup credit | Simple managed deploy |
| **DigitalOcean Droplet** | $4–6/mo | Full VPS control |
| **Railway** | $5/mo trial credit | Always-on, simple UX |

### Deploy steps (App Platform / Render / Railway — all similar)

1. Push the repo to GitHub.
2. Create a new web service from the GitHub repo.
3. **Root directory:** `server`
4. **Build:** `npm install`  **Start:** `npm start`
5. The host sets `PORT`; `server/index.js` already honors `process.env.PORT`.
6. After deploy you get a URL like `https://blenderlink-xxxx.onrender.com`.

HTTPS, `wss://`, and the `/ws` upgrade work without extra config on any of these.

### Using the deployed app

- **Viewers:** open `https://your-app.example.com`, share the redirected `/{uuid}` URL.
- **Blender:** Server URL = base URL (no UUID), Session Key = the UUID from the browser.

### Production caveats

- **State is in-memory.** A restart or redeploy wipes active sessions.
- **No auth.** Anyone with a session link can view that room.
- For persistence (saving materials, scene presets), add a database (SQLite on a Droplet, managed Postgres elsewhere). The current server has no storage layer.

---

## Local development

```bash
cd server
npm run dev        # nodemon — auto-restart on file changes
```

The `web/` files are read off disk on each request, so editing `web/main.js` only needs a browser refresh — no server restart.

---

## Customisation ideas

- **Export real geometry:** `_object_snapshot` currently sends placeholder boxes. Extend it to export glTF via `bpy.ops.export_scene.gltf` and stream the base64 to the browser.
- **Persistence:** add a `data/` JSON store or SQLite to save named scenes/material presets.
- **Multi-user collaboration:** the browser already sends commands back to Blender via `/commands`; build UI for it.
