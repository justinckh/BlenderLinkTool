bl_info = {
    "name": "BlenderLink",
    "author": "BlenderLink",
    "version": (1, 1, 0),
    "blender": (3, 6, 0),
    "location": "Properties > Scene > BlenderLink",
    "description": "Live-stream scene changes to a webpage via HTTP (no external deps)",
    "category": "Interface",
}

# ── Standard-library only — no pip install required ──────────────────────────
import bpy
import threading
import json
import base64
import os
import urllib.request
import urllib.error
import urllib.parse


# ─────────────────────────────────────────────────────────────────────────────
#  Global state
# ─────────────────────────────────────────────────────────────────────────────

_connected       = False   # user toggled on
_server_url      = ""      # e.g. http://localhost:8765
_room_id         = ""      # Room identifier (scopes state on server)
_prev_state: dict = {}     # last-sent per-object snapshot
_applying_remote = False   # suppress depsgraph while applying browser commands

_debug = {
    "state":                  "DISCONNECTED",
    "last_error":             "-",
    "messages_sent":          0,
    "last_message_type":      "-",
    "last_full_sync_objects":  0,
}


# ─────────────────────────────────────────────────────────────────────────────
#  Helpers
# ─────────────────────────────────────────────────────────────────────────────

def _v3(v):
    return [round(v.x, 6), round(v.y, 6), round(v.z, 6)]


def _mat_color(mat):
    if mat is None:
        return None
    if mat.use_nodes:
        for node in mat.node_tree.nodes:
            if node.type == "BSDF_PRINCIPLED":
                c = node.inputs["Base Color"].default_value
                return [round(c[i], 4) for i in range(4)]
            if node.type == "EMISSION":
                c = node.inputs["Color"].default_value
                return [round(c[i], 4) for i in range(4)]
    if mat.diffuse_color:
        return [round(c, 4) for c in mat.diffuse_color]
    return None


def _mat_props(mat):
    if mat is None:
        return None
    result = {"name": mat.name, "color": _mat_color(mat)}
    if mat.use_nodes:
        for node in mat.node_tree.nodes:
            if node.type == "BSDF_PRINCIPLED":
                result["metallic"]  = round(node.inputs["Metallic"].default_value,  4)
                result["roughness"] = round(node.inputs["Roughness"].default_value, 4)
                result["emission"]  = (
                    [round(node.inputs["Emission Color"].default_value[i], 4) for i in range(4)]
                    if "Emission Color" in node.inputs else [0, 0, 0, 1]
                )
                result["emissionStrength"] = (
                    round(node.inputs["Emission Strength"].default_value, 4)
                    if "Emission Strength" in node.inputs else 0.0
                )
                break
    return result


def _texture_dataurl(image):
    if image is None or image.size[0] == 0:
        return None
    try:
        import tempfile
        tmp = tempfile.mktemp(suffix=".png")
        orig_path = image.filepath_raw
        image.filepath_raw = tmp
        image.file_format = "PNG"
        image.save()
        image.filepath_raw = orig_path
        with open(tmp, "rb") as f:
            b64 = base64.b64encode(f.read()).decode()
        os.remove(tmp)
        return "data:image/png;base64," + b64
    except Exception as e:
        print(f"[BlenderLink] texture export error: {e}")
        return None


def _mesh_data(obj, depsgraph=None):
    """Export triangulated vertex positions and face indices in local space."""
    try:
        import bmesh
        # Use evaluated mesh so modifiers are applied
        if depsgraph is not None:
            eval_obj  = obj.evaluated_get(depsgraph)
            mesh_data = eval_obj.to_mesh()
        else:
            mesh_data = obj.to_mesh()

        bm = bmesh.new()
        bm.from_mesh(mesh_data)
        bmesh.ops.triangulate(bm, faces=bm.faces[:])
        bm.verts.ensure_lookup_table()

        vertices = []
        for v in bm.verts:
            vertices.extend([round(v.co.x, 5), round(v.co.y, 5), round(v.co.z, 5)])

        indices = []
        for f in bm.faces:
            for loop in f.loops:
                indices.append(loop.vert.index)

        bm.free()
        if depsgraph is not None:
            eval_obj.to_mesh_clear()
        else:
            obj.to_mesh_clear()

        return {"vertices": vertices, "indices": indices}
    except Exception as e:
        print(f"[BlenderLink] mesh export error for {obj.name}: {e}")
        return None


def _mesh_hash(mesh_data: dict) -> int:
    """Quick hash to detect geometry changes without comparing full arrays."""
    if mesh_data is None:
        return 0
    verts = mesh_data["vertices"]
    sample = verts[:30] + verts[-30:] if len(verts) > 60 else verts
    return hash((len(verts), len(mesh_data["indices"]), tuple(sample)))


def _object_snapshot(obj, depsgraph=None):
    mats = {}
    for i, slot in enumerate(obj.material_slots):
        mats[str(i)] = _mat_props(slot.material)
    mesh_data = _mesh_data(obj, depsgraph)
    return {
        "location":  _v3(obj.location),
        "rotation":  _v3(obj.rotation_euler),
        "scale":     _v3(obj.scale),
        "materials": mats,
        "meshData":  mesh_data,
        "meshHash":  _mesh_hash(mesh_data),
    }


# ─────────────────────────────────────────────────────────────────────────────
#  HTTP send (fire-and-forget in a daemon thread)
# ─────────────────────────────────────────────────────────────────────────────

def _json_headers():
    return {"Content-Type": "application/json"}

def _endpoint(path):
    """Build a URL with room query param appended."""
    sep = "&" if "?" in path else "?"
    if _room_id:
        return f"{_server_url}{path}{sep}room={urllib.parse.quote(_room_id)}"
    return f"{_server_url}{path}"

def _send(payload: dict):
    if not _connected or not _server_url:
        return

    def _post():
        try:
            data = json.dumps(payload).encode()
            req  = urllib.request.Request(
                _endpoint("/blender"),
                data=data,
                headers=_json_headers(),
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=2):
                pass
            _debug["messages_sent"]     += 1
            _debug["last_message_type"]  = payload.get("type", "?")
            _debug["last_error"]         = "-"
        except Exception as e:
            _debug["last_error"] = str(e)
            print(f"[BlenderLink] send error: {e}")

    threading.Thread(target=_post, daemon=True).start()


# ─────────────────────────────────────────────────────────────────────────────
#  Command polling (browser → Blender)
# ─────────────────────────────────────────────────────────────────────────────

def _poll_commands():
    """Called by bpy.app.timers every 0.1 s to fetch and apply browser commands."""
    if not _connected or not _server_url:
        return None  # stop timer

    def _fetch():
        try:
            req = urllib.request.Request(
                _endpoint("/commands"),
                headers=_json_headers(),
                method="GET",
            )
            with urllib.request.urlopen(req, timeout=2) as r:
                cmds = json.loads(r.read().decode())
            if cmds:
                bpy.app.timers.register(lambda: _apply_commands(cmds), first_interval=0.0)
        except Exception:
            pass

    threading.Thread(target=_fetch, daemon=True).start()
    return 0.1  # reschedule


def _apply_commands(cmds):
    global _applying_remote
    _applying_remote = True
    try:
        for cmd in cmds:
            _apply_command(cmd)
    finally:
        bpy.app.timers.register(_clear_applying_remote, first_interval=0.05)
    return None


def _clear_applying_remote():
    global _applying_remote
    _applying_remote = False
    return None


def _apply_command(cmd):
    obj_name = cmd.get("name")
    obj = bpy.context.scene.objects.get(obj_name)
    if obj is None:
        return

    cmd_type = cmd.get("type")

    if cmd_type == "transform_cmd":
        # The browser already converts Three.js → Blender via tToBPos/tToBRot/tToBScl
        # before sending, so the payload is already in Blender coordinates — apply directly.
        loc = cmd.get("location")
        rot = cmd.get("rotation")
        scl = cmd.get("scale")
        if loc:
            obj.location = tuple(loc)
        if rot:
            obj.rotation_euler = tuple(rot)
        if scl:
            obj.scale = tuple(scl)

    elif cmd_type == "light_cmd":
        if obj.type != "LIGHT":
            return
        loc    = cmd.get("location")
        rot    = cmd.get("rotation")
        energy = cmd.get("energy")
        color  = cmd.get("color")
        if loc:
            obj.location = tuple(loc)
        if rot:
            obj.rotation_euler = tuple(rot)
        if energy is not None:
            obj.data.energy = float(energy)
        if color:
            obj.data.color = (color[0], color[1], color[2])

    elif cmd_type == "material_cmd":
        slot_idx = int(cmd.get("slot", 0))
        # Auto-create material slots up to the requested index
        while len(obj.material_slots) <= slot_idx:
            obj.data.materials.append(None)

        mat = obj.material_slots[slot_idx].material

        # Auto-create and assign a Principled BSDF material if slot is empty
        if mat is None:
            mat = bpy.data.materials.new(name=f"{obj.name}_Mat")
            mat.use_nodes = True
            obj.material_slots[slot_idx].material = mat

        # Ensure nodes are enabled
        if not mat.use_nodes:
            mat.use_nodes = True

        color     = cmd.get("color")
        roughness = cmd.get("roughness")
        metalness = cmd.get("metalness")

        # Find or create a Principled BSDF node
        principled = None
        for node in mat.node_tree.nodes:
            if node.type == "BSDF_PRINCIPLED":
                principled = node
                break
        if principled is None:
            principled = mat.node_tree.nodes.new("ShaderNodeBsdfPrincipled")
            # Link to Material Output if present
            for node in mat.node_tree.nodes:
                if node.type == "OUTPUT_MATERIAL":
                    mat.node_tree.links.new(principled.outputs["BSDF"], node.inputs["Surface"])
                    break

        if color:
            principled.inputs["Base Color"].default_value = (color[0], color[1], color[2], 1.0)
        if roughness is not None:
            principled.inputs["Roughness"].default_value = roughness
        if metalness is not None and "Metallic" in principled.inputs:
            principled.inputs["Metallic"].default_value = metalness


# ─────────────────────────────────────────────────────────────────────────────
#  Depsgraph handler
# ─────────────────────────────────────────────────────────────────────────────

_MESH_TYPES  = {"MESH", "CURVE", "SURFACE", "FONT", "META", "GPENCIL"}
_LIGHT_TYPES = {"LIGHT"}
_prev_lights: dict = {}   # name → last-sent light snapshot


def _light_snapshot(obj):
    """Export light properties for a LIGHT object."""
    try:
        ld = obj.data
        # 'radius' was added in Blender 4.0 alongside the older shadow_soft_size
        soft = getattr(ld, "radius", getattr(ld, "shadow_soft_size", 0.1))
        snap = {
            "lightType": ld.type,          # POINT | SUN | SPOT | AREA
            "color":     [round(c, 4) for c in ld.color],
            "energy":    round(ld.energy, 4),
            "location":  _v3(obj.location),
            "rotation":  _v3(obj.rotation_euler),
        }
        if ld.type == "POINT":
            snap["radius"] = round(soft, 4)
        if ld.type == "SUN":
            snap["angle"] = round(getattr(ld, "angle", 0.009), 4)
        if ld.type == "SPOT":
            snap["spotSize"]  = round(getattr(ld, "spot_size",  0.785), 4)
            snap["spotBlend"] = round(getattr(ld, "spot_blend", 0.15),  4)
            snap["radius"]    = round(soft, 4)
        if ld.type == "AREA":
            snap["size"]  = round(getattr(ld, "size",   1.0), 4)
            snap["sizeY"] = round(getattr(ld, "size_y", 1.0), 4)
        return snap
    except Exception as e:
        print(f"[BlenderLink] _light_snapshot error on '{obj.name}': {e}")
        return None


def _on_depsgraph_update(scene, depsgraph):
    global _prev_state

    if _applying_remote:
        return   # don't echo back commands we just applied from the browser

    for update in depsgraph.updates:
        if not hasattr(update, "id"):
            continue
        id_data = update.id

        if isinstance(id_data, bpy.types.Object):
            obj = id_data

            # ── Light changes ─────────────────────────────────────────────
            if obj.type == "LIGHT":
                snap = _light_snapshot(obj)
                if snap and snap != _prev_lights.get(obj.name):
                    _send({"type": "light_update", "name": obj.name, **snap})
                    _prev_lights[obj.name] = snap
                continue

            if obj.type not in _MESH_TYPES:
                continue

            snap = _object_snapshot(obj, depsgraph)
            prev = _prev_state.get(obj.name, {})

            transform_changed = (
                snap["location"] != prev.get("location") or
                snap["rotation"] != prev.get("rotation") or
                snap["scale"]    != prev.get("scale")
            )
            geo_changed = snap["meshHash"] != prev.get("meshHash", -1)

            if transform_changed or geo_changed:
                msg = {
                    "type":     "transform",
                    "name":     obj.name,
                    "location": snap["location"],
                    "rotation": snap["rotation"],
                    "scale":    snap["scale"],
                }
                if geo_changed:
                    msg["meshData"] = snap["meshData"]
                _send(msg)

            if snap["materials"] != prev.get("materials"):
                for slot_idx, mat in snap["materials"].items():
                    if mat != (prev.get("materials") or {}).get(slot_idx):
                        _send({"type": "material", "name": obj.name,
                               "slot": slot_idx, "material": mat})

            _prev_state[obj.name] = snap

        if isinstance(id_data, bpy.types.Material):
            mat = id_data
            for obj in scene.objects:
                for i, slot in enumerate(obj.material_slots):
                    if slot.material and slot.material.name == mat.name:
                        _send({"type": "material", "name": obj.name,
                               "slot": str(i), "material": _mat_props(mat)})

        if isinstance(id_data, bpy.types.Light):
            # Light data changed (energy, color, etc.) — find its owner object
            for obj in scene.objects:
                if obj.type == "LIGHT" and obj.data and obj.data.name == id_data.name:
                    snap = _light_snapshot(obj)
                    if snap and snap != _prev_lights.get(obj.name):
                        _send({"type": "light_update", "name": obj.name, **snap})
                        _prev_lights[obj.name] = snap

        if isinstance(id_data, bpy.types.Image):
            img      = id_data
            data_url = _texture_dataurl(img)
            if data_url:
                _send({"type": "texture", "textureName": img.name,
                       "dataUrl": data_url})

    # ── Mesh deletion detection ───────────────────────────────────────────────
    current_mesh_names = {obj.name for obj in scene.objects if obj.type in _MESH_TYPES}
    for removed in list(_prev_state.keys()):
        if removed not in current_mesh_names:
            _send({"type": "object_removed", "name": removed})
            del _prev_state[removed]

    # ── Light deletion detection ──────────────────────────────────────────────
    current_light_names = {obj.name for obj in scene.objects if obj.type == "LIGHT"}
    for removed in list(_prev_lights.keys()):
        if removed not in current_light_names:
            _send({"type": "light_removed", "name": removed})
            del _prev_lights[removed]


# ─────────────────────────────────────────────────────────────────────────────
#  Full sync
# ─────────────────────────────────────────────────────────────────────────────

def _full_sync():
    global _prev_state, _prev_lights
    scene     = bpy.context.scene
    depsgraph = bpy.context.evaluated_depsgraph_get()

    objects = {}
    for obj in scene.objects:
        if obj.type not in _MESH_TYPES:
            continue
        snap = _object_snapshot(obj, depsgraph)
        objects[obj.name] = snap
        _prev_state[obj.name] = snap

    lights = {}
    for obj in scene.objects:
        if obj.type != "LIGHT":
            continue
        snap = _light_snapshot(obj)
        if snap:
            lights[obj.name] = snap
            _prev_lights[obj.name] = snap

    _send({"type": "full_sync", "objects": objects, "textures": {}, "lights": lights})
    _debug["last_full_sync_objects"] = len(objects)
    print(f"[BlenderLink] full sync sent ({len(objects)} meshes, {len(lights)} lights)")
    return None  # required by bpy.app.timers


# ─────────────────────────────────────────────────────────────────────────────
#  Ping check (verifies server is reachable)
# ─────────────────────────────────────────────────────────────────────────────

def _ping_server(url: str) -> bool:
    try:
        req = urllib.request.Request(url + "/ping", method="GET")  # /ping is public
        with urllib.request.urlopen(req, timeout=3) as r:
            return r.status == 200
    except Exception as e:
        _debug["last_error"] = str(e)
        return False


# ─────────────────────────────────────────────────────────────────────────────
#  Operators
# ─────────────────────────────────────────────────────────────────────────────

class BLENDERLINK_OT_connect(bpy.types.Operator):
    bl_idname    = "blenderlink.connect"
    bl_label     = "Connect"
    bl_description = "Connect to the BlenderLink relay server"

    def execute(self, context):
        global _connected, _server_url, _room_id

        prefs = context.scene.blenderlink
        url   = prefs.server_url.rstrip("/")

        _debug["state"]      = "CONNECTING"
        _debug["last_error"] = "-"

        if not _ping_server(url):
            _debug["state"] = "ERROR"
            self.report({"ERROR"}, f"Cannot reach server at {url} — is it running?")
            return {"CANCELLED"}

        _server_url = url
        _room_id    = prefs.room_id.strip() or "default"
        _connected  = True
        _debug["state"] = "CONNECTED"
        print(f"[BlenderLink] session key: {_room_id}")

        if _on_depsgraph_update not in bpy.app.handlers.depsgraph_update_post:
            bpy.app.handlers.depsgraph_update_post.append(_on_depsgraph_update)

        bpy.app.timers.register(_full_sync, first_interval=0.1)
        # Start polling for commands from the browser
        if not bpy.app.timers.is_registered(_poll_commands):
            bpy.app.timers.register(_poll_commands, first_interval=0.1)

        self.report({"INFO"}, f"BlenderLink connected to {url}")
        return {"FINISHED"}


class BLENDERLINK_OT_disconnect(bpy.types.Operator):
    bl_idname    = "blenderlink.disconnect"
    bl_label     = "Disconnect"
    bl_description = "Disconnect from the relay server"

    def execute(self, context):
        global _connected, _room_id
        _connected = False
        _room_id   = ""
        _debug["state"] = "DISCONNECTED"

        if _on_depsgraph_update in bpy.app.handlers.depsgraph_update_post:
            bpy.app.handlers.depsgraph_update_post.remove(_on_depsgraph_update)

        # Poll timer stops itself when _connected is False
        self.report({"INFO"}, "BlenderLink disconnected")
        return {"FINISHED"}


class BLENDERLINK_OT_force_sync(bpy.types.Operator):
    bl_idname    = "blenderlink.force_sync"
    bl_label     = "Force Full Sync"
    bl_description = "Re-send the entire scene state to connected browsers"

    def execute(self, context):
        _full_sync()
        self.report({"INFO"}, "BlenderLink full sync sent")
        return {"FINISHED"}


# ─────────────────────────────────────────────────────────────────────────────
#  Scene properties
# ─────────────────────────────────────────────────────────────────────────────

class BlenderLinkProps(bpy.types.PropertyGroup):
    server_url: bpy.props.StringProperty(
        name="Server URL",
        default="http://localhost:8765",
    )
    room_id: bpy.props.StringProperty(
        name="Session Key",
        description="Paste the UUID shown in the BlenderLink web viewer (e.g. 6ba7b810-9dad-…)",
        default="",
    )


# ─────────────────────────────────────────────────────────────────────────────
#  Panel
# ─────────────────────────────────────────────────────────────────────────────

class BLENDERLINK_PT_panel(bpy.types.Panel):
    bl_label       = "BlenderLink"
    bl_idname      = "BLENDERLINK_PT_panel"
    bl_space_type  = "PROPERTIES"
    bl_region_type = "WINDOW"
    bl_context     = "scene"

    def draw(self, context):
        layout    = self.layout
        prefs     = context.scene.blenderlink
        state     = _debug["state"]
        connected = state == "CONNECTED"

        layout.prop(prefs, "server_url")
        layout.prop(prefs, "room_id")

        row = layout.row(align=True)
        row.enabled = not connected
        row.operator("blenderlink.connect",    icon="LINKED")

        row2 = layout.row(align=True)
        row2.enabled = connected
        row2.operator("blenderlink.disconnect", icon="UNLINKED")

        layout.separator()
        layout.operator("blenderlink.force_sync", icon="FILE_REFRESH")

        layout.separator()
        box = layout.box()
        box.label(text="Debug", icon="INFO")

        icon_map = {
            "CONNECTED":    "CHECKMARK",
            "CONNECTING":   "TIME",
            "DISCONNECTED": "X",
            "ERROR":        "ERROR",
        }
        box.label(text=f"State: {state}", icon=icon_map.get(state, "QUESTION"))
        if _room_id:
            box.label(text=f"Session: {_room_id[:8]}…", icon="SCENE_DATA")
        box.label(text=f"Messages sent: {_debug['messages_sent']}")
        box.label(text=f"Last type: {_debug['last_message_type']}")
        box.label(text=f"Last sync objects: {_debug['last_full_sync_objects']}")
        if _debug["last_error"] != "-":
            box.label(text=f"Error: {_debug['last_error']}", icon="ERROR")


# ─────────────────────────────────────────────────────────────────────────────
#  Registration
# ─────────────────────────────────────────────────────────────────────────────

classes = [
    BlenderLinkProps,
    BLENDERLINK_OT_connect,
    BLENDERLINK_OT_disconnect,
    BLENDERLINK_OT_force_sync,
    BLENDERLINK_PT_panel,
]


def register():
    for cls in classes:
        bpy.utils.register_class(cls)
    bpy.types.Scene.blenderlink = bpy.props.PointerProperty(type=BlenderLinkProps)


def unregister():
    global _connected
    _connected = False
    if _on_depsgraph_update in bpy.app.handlers.depsgraph_update_post:
        bpy.app.handlers.depsgraph_update_post.remove(_on_depsgraph_update)
    for cls in reversed(classes):
        bpy.utils.unregister_class(cls)
    del bpy.types.Scene.blenderlink


if __name__ == "__main__":
    register()
