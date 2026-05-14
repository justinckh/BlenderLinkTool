const http = require("http");
const { WebSocketServer, WebSocket } = require("ws");

const HTTP_PORT  = 8765;  // Blender addon POSTs/GETs here
const WS_PORT    = 8766;  // Browser WebSocket clients connect here

// ─────────────────────────────────────────────────────────────────────────────
//  Scene state (persisted so late-joining browsers get a full snapshot)
// ─────────────────────────────────────────────────────────────────────────────

const sceneState = {
  objects:  {},
  textures: {},
  lights:   {},
};

function applyDiff(diff) {
  if (diff.type === "transform") {
    const obj = sceneState.objects[diff.name] ?? {};
    if (diff.location) obj.location = diff.location;
    if (diff.rotation) obj.rotation = diff.rotation;
    if (diff.scale)    obj.scale    = diff.scale;
    sceneState.objects[diff.name] = obj;
  }
  if (diff.type === "material") {
    const obj = sceneState.objects[diff.name] ?? {};
    obj.materials = obj.materials ?? {};
    obj.materials[diff.slot] = diff.material;
    sceneState.objects[diff.name] = obj;
  }
  if (diff.type === "texture") {
    sceneState.textures[diff.textureName] = { dataUrl: diff.dataUrl };
  }
  if (diff.type === "object_added") {
    sceneState.objects[diff.name] = {
      location:  diff.location,
      rotation:  diff.rotation,
      scale:     diff.scale,
      meshData:  diff.meshData ?? null,
      materials: diff.materials ?? {},
    };
  }
  if (diff.type === "object_removed") {
    delete sceneState.objects[diff.name];
  }
  if (diff.type === "light_update") {
    sceneState.lights[diff.name] = { ...diff };
  }
  if (diff.type === "light_removed") {
    delete sceneState.lights[diff.name];
  }
  if (diff.type === "full_sync") {
    sceneState.objects  = diff.objects  ?? {};
    sceneState.textures = diff.textures ?? {};
    sceneState.lights   = diff.lights   ?? {};
  }
}

// ─────────────────────────────────────────────────────────────────────────────
//  Browser WebSocket server (port 8766)
// ─────────────────────────────────────────────────────────────────────────────

const browserWss     = new WebSocketServer({ port: WS_PORT });
const browserClients = new Set();

// Commands sent from browsers, queued for Blender to poll
const commandQueue = [];

browserWss.on("connection", (ws) => {
  browserClients.add(ws);
  console.log(`[browser] connected  (total: ${browserClients.size})`);

  // Send full scene snapshot so browser can bootstrap its Three.js scene
  ws.send(JSON.stringify({ type: "full_sync", ...sceneState }));

  // Receive commands from this browser (transform_cmd, material_cmd)
  ws.on("message", (raw) => {
    let cmd;
    try { cmd = JSON.parse(raw); } catch { return; }
    commandQueue.push(cmd);
    // Mirror to all OTHER browsers so multi-client views stay in sync
    const str = raw.toString();
    for (const client of browserClients) {
      if (client !== ws && client.readyState === WebSocket.OPEN) client.send(str);
    }
    console.log(`[browser→cmd] ${cmd.type} → ${cmd.name ?? ""}`);
  });

  ws.on("close", () => {
    browserClients.delete(ws);
    console.log(`[browser] disconnected (total: ${browserClients.size})`);
  });
});

function broadcast(payload) {
  const raw = JSON.stringify(payload);
  for (const client of browserClients) {
    if (client.readyState === WebSocket.OPEN) client.send(raw);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
//  HTTP server (port 8765) — Blender addon POSTs diffs, GETs commands
// ─────────────────────────────────────────────────────────────────────────────

const httpServer = http.createServer((req, res) => {
  res.setHeader("Access-Control-Allow-Origin",  "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    res.writeHead(204); res.end(); return;
  }

  // Health-check / ping
  if (req.method === "GET" && req.url === "/ping") {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("pong");
    return;
  }

  // Blender polls this to receive commands from the browser
  if (req.method === "GET" && req.url === "/commands") {
    const cmds = commandQueue.splice(0); // drain queue atomically
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(cmds));
    return;
  }

  // Blender diff payload
  if (req.method === "POST" && req.url === "/blender") {
    let body = "";
    req.on("data", chunk => (body += chunk));
    req.on("end", () => {
      try {
        const diff = JSON.parse(body);
        applyDiff(diff);
        broadcast(diff);

        if (diff.type !== "texture") {
          console.log(`[blender] ${diff.type} → ${diff.name ?? diff.textureName ?? ""}`);
        } else {
          console.log(`[blender] texture → ${diff.textureName} (${(body.length / 1024).toFixed(1)} KB)`);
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

httpServer.listen(HTTP_PORT, () => {
  console.log("BlenderLink relay server running");
  console.log(`  Blender addon  →  http://localhost:${HTTP_PORT}  (POST diffs / GET commands)`);
  console.log(`  Browser clients→  ws://localhost:${WS_PORT}`);
});
