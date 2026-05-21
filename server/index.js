require("dotenv").config();          // loads server/.env if present
const http = require("http");
const fs   = require("fs");
const path = require("path");
const { WebSocketServer, WebSocket } = require("ws");
const { URL } = require("url");
const crypto = require("crypto");

const WEB_DIR = path.join(__dirname, "..", "web");

const PORT = Number(process.env.PORT) || 8765;

function getWsRoom(req) {
  try {
    const u = new URL(req.url, "http://x");
    return u.searchParams.get("room") || "default";
  } catch { return "default"; }
}

// ─────────────────────────────────────────────────────────────────────────────
//  Scene state (keyed by room ID for future multi-room support)
//  Currently single-room; room scoping is wired so upgrading to Redis is a
//  drop-in replacement.
// ─────────────────────────────────────────────────────────────────────────────

const rooms = new Map(); // roomId → { objects, textures, lights }

function getRoom(roomId) {
  if (!rooms.has(roomId)) {
    rooms.set(roomId, { objects: {}, textures: {}, lights: {} });
  }
  return rooms.get(roomId);
}

function applyDiff(roomId, diff) {
  const state = getRoom(roomId);
  if (diff.type === "transform") {
    const obj = state.objects[diff.name] ?? {};
    if (diff.location) obj.location = diff.location;
    if (diff.rotation) obj.rotation = diff.rotation;
    if (diff.scale)    obj.scale    = diff.scale;
    state.objects[diff.name] = obj;
  }
  if (diff.type === "material") {
    const obj = state.objects[diff.name] ?? {};
    obj.materials = obj.materials ?? {};
    obj.materials[diff.slot] = diff.material;
    state.objects[diff.name] = obj;
  }
  if (diff.type === "texture") {
    state.textures[diff.textureName] = { dataUrl: diff.dataUrl };
  }
  if (diff.type === "object_added") {
    state.objects[diff.name] = {
      location:  diff.location,
      rotation:  diff.rotation,
      scale:     diff.scale,
      meshData:  diff.meshData ?? null,
      materials: diff.materials ?? {},
    };
  }
  if (diff.type === "object_removed") { delete state.objects[diff.name]; }
  if (diff.type === "light_update")   { state.lights[diff.name] = { ...diff }; }
  if (diff.type === "light_removed")  { delete state.lights[diff.name]; }
  if (diff.type === "full_sync") {
    state.objects  = diff.objects  ?? {};
    state.textures = diff.textures ?? {};
    state.lights   = diff.lights   ?? {};
  }
}

// ─────────────────────────────────────────────────────────────────────────────
//  Command queues (per room, for Blender to poll)
// ─────────────────────────────────────────────────────────────────────────────

const commandQueues = new Map(); // roomId → cmd[]

function getRoomQueue(roomId) {
  if (!commandQueues.has(roomId)) commandQueues.set(roomId, []);
  return commandQueues.get(roomId);
}

// roomId → Set<ws>
const roomClients = new Map();

function getRoomClients(roomId) {
  if (!roomClients.has(roomId)) roomClients.set(roomId, new Set());
  return roomClients.get(roomId);
}

function broadcastToRoom(roomId, payload, except = null) {
  const raw = JSON.stringify(payload);
  for (const client of getRoomClients(roomId)) {
    if (client !== except && client.readyState === WebSocket.OPEN) client.send(raw);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
//  HTTP server — Blender addon, static web, and WebSocket upgrade on /ws
// ─────────────────────────────────────────────────────────────────────────────

// UUID path pattern: /xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
const UUID_PATH_RE = /^\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

// Static assets served from ../web/
const STATIC_MAP = {
  "/main.js": ["application/javascript", "main.js"],
};

function serveFile(res, filePath, contentType) {
  try {
    const content = fs.readFileSync(filePath);
    res.writeHead(200, { "Content-Type": contentType + "; charset=utf-8" });
    res.end(content);
  } catch {
    res.writeHead(404); res.end("not found");
  }
}

const httpServer = http.createServer((req, res) => {
  res.setHeader("Access-Control-Allow-Origin",  "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }

  // ── Static web serving ──────────────────────────────────────────────────

  // GET / → redirect to a freshly-generated UUID session
  if (req.method === "GET" && req.url === "/") {
    const id = crypto.randomUUID();
    res.writeHead(302, { Location: `/${id}` });
    res.end();
    return;
  }

  // GET /{uuid} → serve the viewer (UUID becomes the room ID in the browser)
  if (req.method === "GET" && UUID_PATH_RE.test(req.url)) {
    serveFile(res, path.join(WEB_DIR, "index.html"), "text/html");
    return;
  }

  // GET /main.js, etc. → serve static assets
  if (req.method === "GET" && STATIC_MAP[req.url]) {
    const [ct, file] = STATIC_MAP[req.url];
    serveFile(res, path.join(WEB_DIR, file), ct);
    return;
  }

  if (req.method === "GET" && req.url === "/ping") {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("pong");
    return;
  }

  if (req.method === "GET" && req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", rooms: rooms.size }));
    return;
  }

  // Extract roomId from query param (Blender addon appends ?room=XYZ)
  let roomId = "default";
  try { roomId = new URL(req.url, "http://x").searchParams.get("room") || "default"; } catch {}

  // Blender polls for browser commands
  if (req.method === "GET" && req.url.startsWith("/commands")) {
    const cmds = getRoomQueue(roomId).splice(0);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(cmds));
    return;
  }

  // Blender diff payload
  if (req.method === "POST" && req.url.startsWith("/blender")) {
    let body = "";
    req.on("data", chunk => (body += chunk));
    req.on("end", () => {
      try {
        const diff = JSON.parse(body);
        applyDiff(roomId, diff);
        broadcastToRoom(roomId, diff);

        if (diff.type !== "texture") {
          console.log(`[blender] room=${roomId} ${diff.type} → ${diff.name ?? diff.textureName ?? ""}`);
        } else {
          console.log(`[blender] room=${roomId} texture → ${diff.textureName} (${(body.length / 1024).toFixed(1)} KB)`);
        }

        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("ok");
      } catch (err) {
        res.writeHead(400); res.end("bad json");
      }
    });
    return;
  }

  res.writeHead(404); res.end("not found");
});

const browserWss = new WebSocketServer({ server: httpServer, path: "/ws" });

browserWss.on("connection", (ws, req) => {
  const roomId = getWsRoom(req);
  const clients = getRoomClients(roomId);
  clients.add(ws);
  console.log(`[browser] connected  room=${roomId} (total in room: ${clients.size})`);

  const state = getRoom(roomId);
  ws.send(JSON.stringify({ type: "full_sync", ...state }));

  ws.on("message", (raw) => {
    let cmd;
    try { cmd = JSON.parse(raw); } catch { return; }
    getRoomQueue(roomId).push(cmd);
    broadcastToRoom(roomId, cmd, ws);
    console.log(`[browser→cmd] room=${roomId} ${cmd.type} → ${cmd.name ?? ""}`);
  });

  ws.on("close", () => {
    clients.delete(ws);
    console.log(`[browser] disconnected room=${roomId} (total in room: ${clients.size})`);
  });
});

httpServer.listen(PORT, () => {
  console.log("BlenderLink relay server running");
  console.log(`  HTTP (Blender + web)  http://localhost:${PORT}`);
  console.log(`  WebSocket (browsers)  ws://localhost:${PORT}/ws`);
});
