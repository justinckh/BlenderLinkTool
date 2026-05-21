# BlenderLink

Live-stream Blender scene changes (transforms, rotations, materials, textures) to a webpage in real time using WebSockets and Three.js.

```
Blender Addon  ──ws:8765──►  Node Relay Server  ──ws:8766──►  Browser (Three.js)
```

---

## Quick Start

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

### 2. Install the Blender addon

1. Open Blender → **Edit → Preferences → Add-ons → Install…**
2. Select the `blender_addon/` **folder** (Blender 4.x) or zip it first (Blender 3.x):
   ```bash
   cd blender_addon
   zip -r ../blenderlink_addon.zip .
   ```
3. Install `blenderlink_addon.zip`, then **enable** the add-on.
4. You also need `websocket-client` in Blender's Python:
   ```bash
   # Find Blender's Python, e.g.:
   /Applications/Blender.app/Contents/Resources/4.1/python/bin/python3 -m pip install websocket-client
   ```

### 3. Connect from Blender

1. Go to **Properties → Scene → BlenderLink** panel.
2. **Server URL** defaults to `http://localhost:8765` — use your production `https://…` URL when deployed.
3. Click **Connect**.
4. Click **Force Full Sync** to push the current scene immediately.

### 4. Open the webpage

Open `web/index.html` in a browser **or** serve it with any static server:

```bash
cd web
npx serve .          # or: python3 -m http.server 3000
```

Visit `http://localhost:8765` (the relay serves the viewer). WebSocket auto-connects to `/ws` on the same host.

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

---

## Architecture

```
blender_addon/__init__.py   Blender Python addon
  - Hooks bpy.app.handlers.depsgraph_update_post
  - Diffs per-object state each frame (location, rotation, scale, materials)
  - Sends JSON diffs via websocket-client to the relay server

server/index.js             Node.js relay (HTTP + WebSocket on one port)
  - HTTP: Blender addon, static web viewer
  - WebSocket /ws: browser live stream
  - Maintains scene state; sends full snapshot to new browsers
  - Fan-out: relays every diff to all connected browsers

web/index.html + main.js    Three.js viewer
  - Connects to ws://localhost:8766
  - Receives diffs and applies them to a live Three.js scene
  - Sidebar shows object list, live FPS, event log
  - Click any object in the sidebar to focus camera on it
```

---

## Customisation

- **Remote server**: change the URL in both the Blender panel and the browser's server input.
- **HTTPS / WSS**: put the Node server behind nginx with SSL and use `wss://`.
- **Export geometry**: the addon currently sends placeholder box meshes; you can extend `_object_snapshot` to export glTF via `bpy.ops.export_scene.gltf` and send the base64 to the browser.
