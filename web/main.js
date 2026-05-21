import * as THREE from "three";
import { OrbitControls }     from "three/addons/controls/OrbitControls.js";
import { TransformControls } from "three/addons/controls/TransformControls.js";

const DEG = THREE.MathUtils.radToDeg;
const RAD = THREE.MathUtils.degToRad;

// ─────────────────────────────────────────────────────────────────────────────
//  Three.js renderer + scene
// ─────────────────────────────────────────────────────────────────────────────

const canvas   = document.getElementById("c");
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.shadowMap.enabled   = true;
renderer.shadowMap.type      = THREE.PCFSoftShadowMap;
renderer.toneMapping         = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.0;

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x111118);
scene.fog        = new THREE.FogExp2(0x111118, 0.024);

const camera = new THREE.PerspectiveCamera(50, 1, 0.01, 500);
camera.position.set(5, 4, 8);
camera.lookAt(0, 0, 0);

// Grid
scene.add(new THREE.GridHelper(40, 40, 0x1e1e2a, 0x1e1e2a));

// Default lights — shown when no Blender lights have been synced
const _defaultLights = [];
const _defAmbient = new THREE.AmbientLight(0xffffff, 0.6); scene.add(_defAmbient); _defaultLights.push(_defAmbient);
const _defSun = new THREE.DirectionalLight(0xffffff, 1.4); _defSun.position.set(8,12,6); _defSun.castShadow=true; scene.add(_defSun); _defaultLights.push(_defSun);
const _defFill = new THREE.DirectionalLight(0x8899ff, 0.4); _defFill.position.set(-5,3,-4); scene.add(_defFill); _defaultLights.push(_defFill);

function _setDefaultLights(on) { _defaultLights.forEach(l => { l.visible = on; }); }

// OrbitControls
const orbit = new OrbitControls(camera, renderer.domElement);
orbit.enableDamping = true; orbit.dampingFactor = 0.08;

// TransformControls
const tfCtrl = new TransformControls(camera, renderer.domElement);
tfCtrl.setMode("translate");
scene.add(tfCtrl);

// Resize
function resize() {
  const w = canvas.parentElement.clientWidth;
  const h = canvas.parentElement.clientHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}
window.addEventListener("resize", resize);
resize();

// ─────────────────────────────────────────────────────────────────────────────
//  Coordinate conversion  (Blender Z-up ↔ Three.js Y-up)
// ─────────────────────────────────────────────────────────────────────────────

// Blender → Three.js
const bToTPos  = ([x,y,z]) => new THREE.Vector3(x,  z, -y);
const bToTRot  = ([rx,ry,rz]) => new THREE.Euler(rx, rz, -ry, "XZY");
const bToTScl  = (s) => [s[0], s[2], s[1]];

// Three.js → Blender
const tToBPos  = (p) => [p.x, -p.z,  p.y];
const tToBRot  = (r) => [r.x, -r.z,  r.y];
const tToBScl  = (s) => [s.x,  s.z,  s.y];

// ─────────────────────────────────────────────────────────────────────────────
//  Scene object registry
// ─────────────────────────────────────────────────────────────────────────────

/** @type {Map<string, THREE.Mesh>} */
const objects  = new Map();
/** @type {Map<string, THREE.Texture>} */
const textures = new Map();
/** @type {Map<string, THREE.Light>} */
const blenderLights = new Map();
/** @type {Map<string, THREE.Object3D>} */
const lightHelpers  = new Map();
const _dragging = new Set(); // names being dragged — ignore incoming Blender updates

// ─── Blender energy → Three.js intensity ──────────────────────────────────
// Blender uses watts; Three.js is unitless. Scale factor empirically tuned.
const ENERGY_SCALE = { POINT: 0.01, SUN: 0.1, SPOT: 0.01, AREA: 0.01 };

function _removeLightHelper(name) {
  const h = lightHelpers.get(name);
  if (!h) return;
  scene.remove(h);
  h.dispose?.();
  lightHelpers.delete(name);
}

function _addLightHelper(name, light, lightType) {
  _removeLightHelper(name);
  let helper = null;
  try {
    if (lightType === "POINT") helper = new THREE.PointLightHelper(light, 0.3);
    else if (lightType === "SUN")  helper = new THREE.DirectionalLightHelper(light, 1);
    else if (lightType === "SPOT") helper = new THREE.SpotLightHelper(light);
  } catch(e) { /* helper not critical */ }
  if (helper) {
    scene.add(helper);
    lightHelpers.set(name, helper);
  }
}

// ─── Correct direction for Sun/Spot ────────────────────────────────────────
// Blender sun/spot shines along local -Z.
// bToTPos([0,0,-1]) = (0,-1,0), so the Three.js base direction is (0,-1,0).
// We store the logical rotation in light.rotation (order "XZY") so tToBRot
// can read it back correctly when sending commands to Blender.
function _updateLightTarget(light) {
  const type = light.userData.blenderType;
  if ((type !== "SUN" && type !== "SPOT") || !light.target) return;
  const dir = new THREE.Vector3(0, -1, 0).applyEuler(light.rotation);
  light.target.position.copy(light.position).addScaledVector(dir, 10);
  light.target.updateMatrixWorld();
}

function applyLightUpdate(data) {
  try {
    const { name, lightType, color, energy, location, rotation } = data;

    if (!lightType || !color) {
      console.warn(`[BlenderLink] light_update missing required fields`, data);
      return;
    }

    let light = blenderLights.get(name);
    const threeColor = new THREE.Color(color[0], color[1], color[2]);
    const intensity  = (energy ?? 1) * (ENERGY_SCALE[lightType] ?? 0.01);

    // Recreate light if type changed
    if (light && light.userData.blenderType !== lightType) {
      _removeLightHelper(name);
      if (light.target?.parent) scene.remove(light.target);
      scene.remove(light);
      light.dispose?.();
      blenderLights.delete(name);
      light = null;
    }

    if (!light) {
      switch (lightType) {
        case "POINT": light = new THREE.PointLight(threeColor, intensity, 0); break;
        case "SUN":   light = new THREE.DirectionalLight(threeColor, intensity); light.castShadow = true; break;
        case "SPOT":  light = new THREE.SpotLight(threeColor, intensity); light.castShadow = true; break;
        case "AREA":  light = new THREE.RectAreaLight(threeColor, intensity, data.size ?? 1, data.sizeY ?? 1); break;
        default:      light = new THREE.PointLight(threeColor, intensity, 0);
      }
      // Use XZY order to match bToTRot/tToBRot conventions
      light.rotation.order = "XZY";
      light.userData.blenderType = lightType;
      scene.add(light);
      blenderLights.set(name, light);
    }

    // Update color + intensity
    light.color.copy(threeColor);
    light.intensity = intensity;

    // Position
    if (location) light.position.copy(bToTPos(location));

    // Store rotation so tToBRot can read it back correctly
    if (rotation) light.rotation.copy(bToTRot(rotation));

    // Recompute target for directional/spot from stored rotation
    if (lightType === "SUN" || lightType === "SPOT") {
      if (light.target && !light.target.parent) scene.add(light.target);
      _updateLightTarget(light);
    }

    if (lightType === "SPOT") {
      light.angle    = (data.spotSize  ?? 0.785) / 2;
      light.penumbra = data.spotBlend  ?? 0.1;
    }
    if (lightType === "AREA") {
      light.width  = data.size  ?? 1;
      light.height = data.sizeY ?? 1;
    }

    _addLightHelper(name, light, lightType);
    lightHelpers.get(name)?.update?.();

    if (blenderLights.size > 0) _setDefaultLights(false);
    rebuildObjList();
  } catch(err) {
    console.error(`[BlenderLink] applyLightUpdate error:`, err, data);
  }
}

function removeLightByName(name) {
  const light = blenderLights.get(name);
  if (!light) return;
  _removeLightHelper(name);
  if (light.target?.parent) scene.remove(light.target);
  scene.remove(light);
  light.dispose?.();
  blenderLights.delete(name);
  if (blenderLights.size === 0) _setDefaultLights(true);
  rebuildObjList();
}

function buildGeometry(md) {
  const geo  = new THREE.BufferGeometry();
  const raw  = md.vertices;
  const v    = new Float32Array(raw.length);
  for (let i = 0; i < raw.length; i += 3) {
    v[i] = raw[i]; v[i+1] = raw[i+2]; v[i+2] = -raw[i+1];
  }
  geo.setAttribute("position", new THREE.BufferAttribute(v, 3));
  if (md.indices?.length) geo.setIndex(md.indices);
  geo.computeVertexNormals();
  return geo;
}

function getOrCreate(name, meshData) {
  if (objects.has(name)) {
    const m = objects.get(name);
    if (meshData) { m.geometry.dispose(); m.geometry = buildGeometry(meshData); }
    return m;
  }
  const geo  = meshData ? buildGeometry(meshData) : new THREE.SphereGeometry(0.4, 12, 8);
  const mat  = new THREE.MeshStandardMaterial({ color: 0xcccccc, roughness: 0.5, metalness: 0 });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.castShadow = mesh.receiveShadow = true;
  mesh.name = name;
  scene.add(mesh);
  objects.set(name, mesh);
  return mesh;
}

function applyTransform(name, data) {
  if (_dragging.has(name)) return;
  const mesh = getOrCreate(name, data.meshData ?? null);
  if (data.location) mesh.position.copy(bToTPos(data.location));
  if (data.rotation) mesh.rotation.copy(bToTRot(data.rotation));
  if (data.scale)    { const s = bToTScl(data.scale); mesh.scale.set(s[0], s[1], s[2]); }
  if (data.materials) {
    for (const [slot, mat] of Object.entries(data.materials)) applyMaterial(name, slot, mat);
  }
  if (name === selectedObj) syncPanel(name);
}

function applyMaterial(name, slot, matData) {
  const mesh = getOrCreate(name);
  if (!matData) return;
  const arr = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  const idx  = parseInt(slot, 10) || 0;
  while (arr.length <= idx) arr.push(new THREE.MeshStandardMaterial({ color: 0xcccccc, roughness: 0.5 }));
  const m = arr[idx];
  if (matData.color)    { m.color.setRGB(matData.color[0], matData.color[1], matData.color[2]); m.opacity = matData.color[3]??1; m.transparent = m.opacity<1; }
  if (matData.metallic  != null) m.metalness        = matData.metallic;
  if (matData.roughness != null) m.roughness        = matData.roughness;
  if (matData.metalness != null) m.metalness        = matData.metalness;
  if (matData.emission)          { m.emissive.setRGB(matData.emission[0], matData.emission[1], matData.emission[2]); m.emissiveIntensity = matData.emissionStrength??1; }
  m.needsUpdate = true;
  mesh.material = arr.length === 1 ? arr[0] : arr;
  if (name === selectedObj) syncPanel(name);
}

function applyTexture(textureName, dataUrl) {
  new THREE.TextureLoader().load(dataUrl, (tex) => {
    tex.colorSpace = THREE.SRGBColorSpace;
    textures.set(textureName, tex);
    scene.traverse((o) => {
      if (!o.isMesh) return;
      const ms = Array.isArray(o.material) ? o.material : [o.material];
      ms.forEach(m => { if (m.name === textureName || !m.map) { m.map = tex; m.needsUpdate = true; } });
    });
  });
}

function removeObject(name) {
  const mesh = objects.get(name);
  if (!mesh) return;
  if (selectedObj === name) deselect();
  scene.remove(mesh);
  mesh.geometry?.dispose();
  (Array.isArray(mesh.material) ? mesh.material : [mesh.material]).forEach(m => m.dispose());
  objects.delete(name);
}

function applyFullSync(data) {
  // Meshes
  for (const name of [...objects.keys()]) { if (!data.objects?.[name]) removeObject(name); }
  for (const [name, snap] of Object.entries(data.objects ?? {})) {
    applyTransform(name, snap);
    for (const [slot, mat] of Object.entries(snap.materials ?? {})) applyMaterial(name, slot, mat);
  }
  for (const [name, tex] of Object.entries(data.textures ?? {})) {
    if (tex.dataUrl) applyTexture(name, tex.dataUrl);
  }
  // Lights
  for (const name of [...blenderLights.keys()]) { if (!data.lights?.[name]) removeLightByName(name); }
  for (const [name, snap] of Object.entries(data.lights ?? {})) {
    applyLightUpdate({ name, ...snap });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
//  Commands → Blender
// ─────────────────────────────────────────────────────────────────────────────

function wsSend(obj) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

function sendTransformCmd(name) {
  const m = objects.get(name);
  if (!m) return;
  wsSend({ type: "transform_cmd", name,
    location: tToBPos(m.position),
    rotation: tToBRot(m.rotation),
    scale:    tToBScl(m.scale),
  });
}

function sendMaterialCmd(name) {
  const mesh = objects.get(name);
  if (!mesh) return;
  const m = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
  if (!m) return;
  wsSend({ type: "material_cmd", name, slot: "0",
    color:     [m.color.r, m.color.g, m.color.b],
    roughness: m.roughness,
    metalness: m.metalness,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
//  Selection
// ─────────────────────────────────────────────────────────────────────────────

let selectedObj   = null;
let selectedLight = null;

const raycaster  = new THREE.Raycaster();
const mouse      = new THREE.Vector2();
let _mouseDown   = { x: 0, y: 0 };

renderer.domElement.addEventListener("pointerdown", e => { _mouseDown = { x: e.clientX, y: e.clientY }; });
renderer.domElement.addEventListener("pointerup", e => {
  if (Math.hypot(e.clientX - _mouseDown.x, e.clientY - _mouseDown.y) > 5) return;
  const rect = renderer.domElement.getBoundingClientRect();
  mouse.x = ((e.clientX - rect.left) / rect.width)  *  2 - 1;
  mouse.y = ((e.clientY - rect.top)  / rect.height) * -2 + 1;
  raycaster.setFromCamera(mouse, camera);
  const hits = raycaster.intersectObjects([...objects.values()]);
  if (hits.length > 0) selectObject(hits[0].object.name);
  else if (!tfCtrl.dragging) deselect();
});

function selectObject(name) {
  selectedLight = null;
  selectedObj   = name;
  const mesh = objects.get(name);
  if (mesh) { tfCtrl.attach(mesh); syncPanel(name); }
  rebuildObjList();
}

function selectLight(name) {
  selectedObj   = null;
  selectedLight = name;
  tfCtrl.detach();
  const light = blenderLights.get(name);
  if (light) { tfCtrl.attach(light); syncLightPanel(name); }
  rebuildObjList();
}

function deselect() {
  selectedObj   = null;
  selectedLight = null;
  tfCtrl.detach();
  document.getElementById("props-empty").style.display   = "";
  document.getElementById("props-content").classList.remove("visible");
  rebuildObjList();
}

// ─────────────────────────────────────────────────────────────────────────────
//  Properties panel sync
// ─────────────────────────────────────────────────────────────────────────────

function _showPanelSections(isLight) {
  document.getElementById("section-scale").style.display    = isLight ? "none" : "";
  document.getElementById("section-material").style.display = isLight ? "none" : "";
  document.getElementById("section-light").style.display    = isLight ? ""     : "none";
}

// Blender-space values shown in panel (so numbers match Blender's properties)
function syncPanel(name) {
  const mesh = objects.get(name);
  if (!mesh) return;

  document.getElementById("props-empty").style.display = "none";
  document.getElementById("props-content").classList.add("visible");
  document.getElementById("props-obj-name").textContent = name;
  document.getElementById("props-obj-type").textContent = "Mesh";
  _showPanelSections(false);

  const bp = tToBPos(mesh.position);
  const br = tToBRot(mesh.rotation);
  const bs = tToBScl(mesh.scale);

  _setPanelValue("loc-x", bp[0]);
  _setPanelValue("loc-y", bp[1]);
  _setPanelValue("loc-z", bp[2]);
  _setPanelValue("rot-x", DEG(br[0]));
  _setPanelValue("rot-y", DEG(br[1]));
  _setPanelValue("rot-z", DEG(br[2]));
  _setPanelValue("scl-x", bs[0]);
  _setPanelValue("scl-y", bs[1]);
  _setPanelValue("scl-z", bs[2]);

  const m = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
  if (m) {
    document.getElementById("mat-color").value       = "#" + m.color.getHexString();
    const r = m.roughness?.toFixed(2) ?? "0.50";
    const me = m.metalness?.toFixed(2) ?? "0.00";
    document.getElementById("mat-roughness").value   = m.roughness ?? 0.5;
    document.getElementById("mat-metalness").value   = m.metalness ?? 0;
    document.getElementById("mat-roughness-val").textContent = r;
    document.getElementById("mat-metalness-val").textContent = me;
  }
}

function syncLightPanel(name) {
  const light = blenderLights.get(name);
  if (!light) return;

  document.getElementById("props-empty").style.display = "none";
  document.getElementById("props-content").classList.add("visible");
  document.getElementById("props-obj-name").textContent = name;
  document.getElementById("props-obj-type").textContent = LIGHT_LABEL[light.userData.blenderType] ?? "Light";
  _showPanelSections(true);

  const bp = tToBPos(light.position);
  const br = tToBRot(light.rotation);

  _setPanelValue("loc-x", bp[0]);
  _setPanelValue("loc-y", bp[1]);
  _setPanelValue("loc-z", bp[2]);
  _setPanelValue("rot-x", DEG(br[0]));
  _setPanelValue("rot-y", DEG(br[1]));
  _setPanelValue("rot-z", DEG(br[2]));

  const scale     = ENERGY_SCALE[light.userData.blenderType] ?? 0.01;
  const energy    = light.intensity / scale;
  const intensity = light.intensity;
  _setPanelValue("light-energy",    parseFloat(energy.toFixed(4)));
  _setPanelValue("light-intensity", parseFloat(intensity.toFixed(4)));
  document.getElementById("light-color").value = "#" + light.color.getHexString();
}

let _panelSuppressSync = false; // avoid recursive input→sync loops

function _setPanelValue(id, val) {
  const el = document.getElementById(id);
  if (document.activeElement !== el) {
    el.value = parseFloat(val.toFixed(4));
  }
}

// Read Blender-space values from panel and apply to scene + send to Blender
function _readPanelLoc() {
  return [
    parseFloat(document.getElementById("loc-x").value) || 0,
    parseFloat(document.getElementById("loc-y").value) || 0,
    parseFloat(document.getElementById("loc-z").value) || 0,
  ];
}
function _readPanelRot() {
  return [
    RAD(parseFloat(document.getElementById("rot-x").value) || 0),
    RAD(parseFloat(document.getElementById("rot-y").value) || 0),
    RAD(parseFloat(document.getElementById("rot-z").value) || 0),
  ];
}

function applyPanelTransform() {
  if (selectedLight) { applyPanelLight("light-energy"); return; }
  if (!selectedObj) return;
  const mesh = objects.get(selectedObj);
  if (!mesh) return;

  const bLoc = _readPanelLoc();
  const bRot = _readPanelRot();
  const bScl = [
    parseFloat(document.getElementById("scl-x").value) || 1,
    parseFloat(document.getElementById("scl-y").value) || 1,
    parseFloat(document.getElementById("scl-z").value) || 1,
  ];

  mesh.position.copy(bToTPos(bLoc));
  mesh.rotation.copy(bToTRot(bRot));
  const ts = bToTScl(bScl); mesh.scale.set(ts[0], ts[1], ts[2]);

  sendTransformCmd(selectedObj);
}

// Track which light field was last edited so we can compute the other
let _lightEnergyLastEdited = true; // true = Power (W) was last, false = Intensity was last

function applyPanelLight(sourceId) {
  if (!selectedLight) return;
  const light = blenderLights.get(selectedLight);
  if (!light) return;

  const bLoc = _readPanelLoc();
  const bRot = _readPanelRot();
  light.position.copy(bToTPos(bLoc));
  light.rotation.copy(bToTRot(bRot));
  _updateLightTarget(light);

  const scale = ENERGY_SCALE[light.userData.blenderType] ?? 0.01;

  if (sourceId === "light-intensity") {
    // Intensity changed → derive Power
    const intensity = parseFloat(document.getElementById("light-intensity").value);
    if (!isNaN(intensity)) {
      light.intensity = intensity;
      const energy = intensity / scale;
      _setPanelValue("light-energy", parseFloat(energy.toFixed(4)));
    }
  } else {
    // Power changed (or color/position/rotation) → derive Intensity
    const energy = parseFloat(document.getElementById("light-energy").value);
    if (!isNaN(energy)) {
      light.intensity = energy * scale;
      _setPanelValue("light-intensity", parseFloat(light.intensity.toFixed(4)));
    }
  }

  light.color.set(document.getElementById("light-color").value);

  lightHelpers.get(selectedLight)?.update?.();
  sendLightCmd(selectedLight);
}

function sendLightCmd(name) {
  const light = blenderLights.get(name);
  if (!light) return;
  const scale  = ENERGY_SCALE[light.userData.blenderType] ?? 0.01;
  const energy = light.intensity / scale;
  wsSend({
    type:     "light_cmd",
    name,
    location: tToBPos(light.position),
    rotation: tToBRot(light.rotation),
    energy,
    color:    [light.color.r, light.color.g, light.color.b],
  });
}

function applyPanelMaterial() {
  if (!selectedObj) return;
  const mesh = objects.get(selectedObj);
  if (!mesh) return;
  const m = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
  if (!m) return;

  m.color.set(document.getElementById("mat-color").value);
  m.roughness  = parseFloat(document.getElementById("mat-roughness").value);
  m.metalness  = parseFloat(document.getElementById("mat-metalness").value);
  m.needsUpdate = true;

  document.getElementById("mat-roughness-val").textContent = m.roughness.toFixed(2);
  document.getElementById("mat-metalness-val").textContent = m.metalness.toFixed(2);

  sendMaterialCmd(selectedObj);
}

// ── Drag-scrub on number inputs (Blender-style) ──────────────────────────────
// Click+drag left/right to scrub value; plain click focuses for typing.

function makeScrubber(el, onChange) {
  const isRot   = el.id.startsWith("rot-");
  const isScale = el.id.startsWith("scl-");
  // Sensitivity: px of drag per 1 unit change (smaller = faster)
  const sensitivity = isRot ? 0.4 : (isScale ? 0.005 : 0.005);

  let dragging  = false;
  let startX    = 0;
  let startVal  = 0;
  let totalDrag = 0;

  el.addEventListener("pointerdown", e => {
    // Only initiate scrub if not already focused for text editing
    if (document.activeElement === el) return;
    e.preventDefault();
    dragging  = true;
    totalDrag = 0;
    startX    = e.clientX;
    startVal  = parseFloat(el.value) || 0;
    el.classList.add("scrubbing");
    el.setPointerCapture(e.pointerId);
  });

  el.addEventListener("pointermove", e => {
    if (!dragging) return;
    const dx  = e.clientX - startX;
    totalDrag = Math.abs(dx);
    // Shift held → fine mode (10× slower)
    const fine = e.shiftKey ? 0.1 : 1;
    let newVal = startVal + dx * sensitivity * fine;
    // Snap to integers for rotation, 2dp otherwise
    newVal = isRot ? Math.round(newVal) : parseFloat(newVal.toFixed(3));
    el.value = newVal;
    onChange();
  });

  el.addEventListener("pointerup", e => {
    if (!dragging) return;
    el.classList.remove("scrubbing");
    dragging = false;
    if (totalDrag < 4) {
      // Tiny movement = treated as a click → focus for typing
      el.focus();
      el.select();
    }
    onChange();
  });
}

// Wire up transform inputs (apply on input + Enter + scrub)
for (const id of ["loc-x","loc-y","loc-z","rot-x","rot-y","rot-z","scl-x","scl-y","scl-z"]) {
  const el = document.getElementById(id);
  el.addEventListener("input",   applyPanelTransform);
  el.addEventListener("keydown", e => { if (e.key === "Enter") { applyPanelTransform(); el.blur(); } });
  makeScrubber(el, applyPanelTransform);
}

// Wire up material inputs
document.getElementById("mat-color").addEventListener("input",     applyPanelMaterial);
document.getElementById("mat-roughness").addEventListener("input", applyPanelMaterial);
document.getElementById("mat-metalness").addEventListener("input", applyPanelMaterial);

// Light panel inputs
document.getElementById("light-color").addEventListener("input", () => applyPanelLight("light-color"));

const _lightEnergyEl    = document.getElementById("light-energy");
const _lightIntensityEl = document.getElementById("light-intensity");

_lightEnergyEl.addEventListener("input",   () => applyPanelLight("light-energy"));
_lightEnergyEl.addEventListener("keydown", e => { if (e.key === "Enter") { applyPanelLight("light-energy"); _lightEnergyEl.blur(); } });
makeScrubber(_lightEnergyEl, () => applyPanelLight("light-energy"));

_lightIntensityEl.addEventListener("input",   () => applyPanelLight("light-intensity"));
_lightIntensityEl.addEventListener("keydown", e => { if (e.key === "Enter") { applyPanelLight("light-intensity"); _lightIntensityEl.blur(); } });
makeScrubber(_lightIntensityEl, () => applyPanelLight("light-intensity"));

// Focus camera button
document.getElementById("btn-focus").addEventListener("click", () => {
  const mesh = objects.get(selectedObj);
  if (mesh) { orbit.target.copy(mesh.position); orbit.update(); }
});

// ─────────────────────────────────────────────────────────────────────────────
//  TransformControls ↔ Panel sync
// ─────────────────────────────────────────────────────────────────────────────

tfCtrl.addEventListener("dragging-changed", (e) => {
  orbit.enabled = !e.value;
  if (selectedObj) {
    if (e.value) _dragging.add(selectedObj);
    else {
      _dragging.delete(selectedObj);
      sendTransformCmd(selectedObj);
    }
  }
  if (selectedLight && !e.value) sendLightCmd(selectedLight);
});

let _tfThrottle = null;
tfCtrl.addEventListener("objectChange", () => {
  if (selectedObj) {
    syncPanel(selectedObj);
    if (_tfThrottle) return;
    _tfThrottle = setTimeout(() => { _tfThrottle = null; sendTransformCmd(selectedObj); }, 33);
  }
  if (selectedLight) {
    const light = blenderLights.get(selectedLight);
    if (light) {
      // Keep target in sync after any translate or rotate via gizmo
      _updateLightTarget(light);
      lightHelpers.get(selectedLight)?.update?.();
    }
    syncLightPanel(selectedLight);
    if (_tfThrottle) return;
    _tfThrottle = setTimeout(() => { _tfThrottle = null; sendLightCmd(selectedLight); }, 33);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
//  Toolbar
// ─────────────────────────────────────────────────────────────────────────────

const toolBtns = {
  "btn-sel":   null,
  "btn-move":  "translate",
  "btn-rot":   "rotate",
  "btn-scale": "scale",
};

function setMode(btnId) {
  for (const id of Object.keys(toolBtns)) document.getElementById(id).classList.toggle("active", id === btnId);
  const mode = toolBtns[btnId];
  if (mode) { tfCtrl.setMode(mode); tfCtrl.visible = true; tfCtrl.enabled = true; }
  else       { tfCtrl.visible = false; tfCtrl.enabled = false; }
}

for (const id of Object.keys(toolBtns)) document.getElementById(id).addEventListener("click", () => setMode(id));
setMode("btn-move");

window.addEventListener("keydown", e => {
  if (["INPUT","TEXTAREA"].includes(e.target.tagName)) return;
  if (e.key === "g" || e.key === "G") setMode("btn-move");
  if (e.key === "r" || e.key === "R") setMode("btn-rot");
  if (e.key === "s" || e.key === "S") setMode("btn-scale");
  if (e.key === "Escape") { deselect(); setMode("btn-sel"); }
  if (e.key === "f" || e.key === "F") { const m = objects.get(selectedObj); if (m) { orbit.target.copy(m.position); orbit.update(); } }
});

// ─────────────────────────────────────────────────────────────────────────────
//  WebSocket
// ─────────────────────────────────────────────────────────────────────────────

let ws = null, _retryTimer = null, _activeUrl = null;

function setStatus(state, text) {
  document.getElementById("status-badge").className = state;
  document.getElementById("status-text").textContent = text;
}

function logEvent(type, name) {
  const log = document.getElementById("log");
  const e   = document.createElement("div"); e.className = "entry";
  const t   = new Date().toLocaleTimeString([], { hour12:false, hour:"2-digit", minute:"2-digit", second:"2-digit" });
  e.innerHTML = `${t} <span>${type}</span> ${name ?? ""}`;
  log.appendChild(e);
  while (log.children.length > 60) log.removeChild(log.firstChild);
  log.scrollTop = log.scrollHeight;
}

function connect(url) {
  if (_retryTimer) { clearTimeout(_retryTimer); _retryTimer = null; }
  if (ws) { ws.onclose = null; ws.onerror = null; ws.close(); ws = null; }
  _activeUrl = url;
  setStatus("connecting", "Connecting…");
  ws = new WebSocket(url);
  ws.onopen  = ()  => { setStatus("connected", "Connected"); logEvent("connected", url); };
  ws.onclose = ()  => { if (url !== _activeUrl) return; setStatus("disconnected", "Disconnected"); logEvent("disconnected", ""); };
  ws.onerror = ()  => {
    if (url !== _activeUrl) return;
    setStatus("disconnected", "Error – retrying in 3s"); logEvent("error", "");
    _retryTimer = setTimeout(() => { _retryTimer = null; connect(url); }, 3000);
  };
  ws.onmessage = ev => {
    let m;
    try { m = JSON.parse(ev.data); } catch { return; }
    handleMessage(m);
  };
}

function handleMessage(msg) {
  switch (msg.type) {
    case "full_sync":     applyFullSync(msg); logEvent("sync", `${Object.keys(msg.objects??{}).length} objects`); break;
    case "transform":     applyTransform(msg.name, msg); logEvent("move", msg.name); break;
    case "material":      applyMaterial(msg.name, msg.slot, msg.material); logEvent("mat", msg.name); break;
    case "texture":       applyTexture(msg.textureName, msg.dataUrl); logEvent("tex", msg.textureName); break;
    case "object_removed": removeObject(msg.name); logEvent("del", msg.name); break;
    case "light_update":   applyLightUpdate(msg);  logEvent("light", msg.name); break;
    case "light_removed":  removeLightByName(msg.name); logEvent("light del", msg.name); break;
    // Mirror from other browsers
    case "transform_cmd": {
      const l = msg.location, r = msg.rotation, s = msg.scale;
      applyTransform(msg.name, {
        location: l ? [l[0],-l[2],l[1]] : null,
        rotation: r ? [r[0],-r[2],r[1]] : null,
        scale:    s ? [s[0], s[2],s[1]] : null,
      }); break;
    }
    case "material_cmd":
      applyMaterial(msg.name, msg.slot, { color: msg.color ? [...msg.color, 1] : null, roughness: msg.roughness, metalness: msg.metalness });
      break;
  }
  rebuildObjList();
}

// ─────────────────────────────────────────────────────────────────────────────
//  Session — UUID-based room identifier
//  The UUID is the room ID.  Browser generates it, Blender user pastes it.
// ─────────────────────────────────────────────────────────────────────────────

function _generateUUID() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function")
    return crypto.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, c => {
    const r = Math.random() * 16 | 0;
    return (c === "x" ? r : (r & 0x3 | 0x8)).toString(16);
  });
}

function _getOrCreateSession() {
  // 1. UUID embedded in the URL path: /xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
  const pathMatch = window.location.pathname.match(
    /\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/.*)?$/i
  );
  if (pathMatch) {
    localStorage.setItem("bl_session", pathMatch[1]);
    return pathMatch[1];
  }
  // 2. Persisted in localStorage (e.g. when served as a plain static file)
  const stored = localStorage.getItem("bl_session");
  if (stored && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(stored))
    return stored;
  // 3. Generate fresh UUID, persist it, and update the URL
  const fresh = _generateUUID();
  localStorage.setItem("bl_session", fresh);
  history.replaceState(null, "", `/${fresh}`);
  return fresh;
}

const SESSION_ID = _getOrCreateSession();

// Surface session key in the sidebar
const _keyEl = document.getElementById("session-key");
if (_keyEl) _keyEl.textContent = SESSION_ID;
document.title = `BlenderLink — ${SESSION_ID.slice(0, 8)}`;

// Copy button
document.getElementById("btn-copy-key")?.addEventListener("click", () => {
  navigator.clipboard.writeText(SESSION_ID).then(() => {
    const btn = document.getElementById("btn-copy-key");
    const orig = btn.textContent;
    btn.textContent = "Copied!";
    btn.classList.add("copied");
    setTimeout(() => { btn.textContent = orig; btn.classList.remove("copied"); }, 1500);
  }).catch(() => {
    // Fallback: select text so user can copy manually
    _keyEl?.focus();
  });
});

// New session button — generates a fresh UUID and reloads
document.getElementById("btn-new-session")?.addEventListener("click", () => {
  if (!confirm("Start a new session? This will disconnect Blender and generate a new key.")) return;
  const newId = _generateUUID();
  localStorage.setItem("bl_session", newId);
  window.location.href = `/${newId}`;
});

// Advanced: manual WS server URL override (hidden by default)
const _defaultWsUrl = (() => {
  const proto = window.location.protocol === "https:" ? "wss" : "ws";
  return `${proto}://${window.location.host}/ws`;
})();

const _savedWsUrl = localStorage.getItem("bl_server") || _defaultWsUrl;
const _serverInput = document.getElementById("server-url");
if (_serverInput) _serverInput.value = _savedWsUrl;

document.getElementById("btn-show-advanced")?.addEventListener("click", () => {
  const row = document.getElementById("server-row");
  const btn = document.getElementById("btn-show-advanced");
  const visible = row.style.display === "flex";
  row.style.display = visible ? "none" : "flex";
  btn.textContent   = visible ? "⚙ Advanced" : "⚙ Hide";
});

function _buildWsUrl(baseUrl) {
  try {
    const u = new URL(baseUrl);
    u.searchParams.set("room", SESSION_ID);
    return u.toString();
  } catch {
    const sep = baseUrl.includes("?") ? "&" : "?";
    return `${baseUrl}${sep}room=${encodeURIComponent(SESSION_ID)}`;
  }
}

document.getElementById("btn-connect")?.addEventListener("click", () => {
  const raw = (document.getElementById("server-url")?.value ?? "").trim();
  if (raw) localStorage.setItem("bl_server", raw);
  connect(_buildWsUrl(raw || _savedWsUrl));
});

// Auto-connect on load using the persisted or derived WS URL
connect(_buildWsUrl(_savedWsUrl));

// ─────────────────────────────────────────────────────────────────────────────
//  Object list (sidebar)
// ─────────────────────────────────────────────────────────────────────────────

const LIGHT_LABEL = { POINT: "Point", SUN: "Sun", SPOT: "Spot", AREA: "Area" };

function rebuildObjList() {
  const list = document.getElementById("obj-list");
  list.innerHTML = "";

  for (const [name, mesh] of objects) {
    const item = document.createElement("div");
    item.className = "obj-item" + (name === selectedObj ? " active" : "");
    const p = mesh.position;
    item.innerHTML = `<div class="obj-name">${name}</div><div class="obj-meta">Mesh  ${p.x.toFixed(2)}, ${p.y.toFixed(2)}, ${p.z.toFixed(2)}</div>`;
    item.addEventListener("click", () => selectObject(name));
    list.appendChild(item);
  }

  for (const [name, light] of blenderLights) {
    const item = document.createElement("div");
    item.className = "obj-item light-item" + (name === selectedLight ? " active" : "");
    const p = light.position;
    const label = LIGHT_LABEL[light.userData.blenderType] ?? "Light";
    item.innerHTML = `<div class="obj-name">${name}</div><div class="obj-meta">${label}  ${p.x.toFixed(2)}, ${p.y.toFixed(2)}, ${p.z.toFixed(2)}</div>`;
    item.addEventListener("click", () => selectLight(name));
    list.appendChild(item);
  }

  document.getElementById("obj-count").textContent = `${objects.size} obj · ${blenderLights.size} light${blenderLights.size !== 1 ? "s" : ""}`;
}

// ─────────────────────────────────────────────────────────────────────────────
//  Render loop
// ─────────────────────────────────────────────────────────────────────────────

let lastTime = performance.now(), frames = 0, fpsTimer = 0;

(function animate(now) {
  requestAnimationFrame(animate);
  const d = now - lastTime; lastTime = now; frames++; fpsTimer += d;
  if (fpsTimer >= 500) {
    document.getElementById("fps").textContent = `${Math.round(frames * 1000 / fpsTimer)} fps`;
    frames = 0; fpsTimer = 0;
  }
  orbit.update();
  for (const h of lightHelpers.values()) h.update?.();
  renderer.render(scene, camera);
})(performance.now());
