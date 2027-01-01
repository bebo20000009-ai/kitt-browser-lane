import bpy, bmesh, math, sys, json, os, time
from mathutils import Vector

ARGS = json.loads(os.environ.get("KITT_SCENE", "{}"))
subject = ARGS.get("subject", "bottle")
width = int(ARGS.get("width", 1920)); height = int(ARGS.get("height", 1080))
samples = int(ARGS.get("samples", 128)); out = ARGS.get("out", "/tmp/render.png")
hdri = ARGS.get("hdri", "")

bpy.ops.wm.read_factory_settings(use_empty=True)
sc = bpy.context.scene
sc.render.engine = "CYCLES"
sc.cycles.device = "CPU"
sc.cycles.samples = samples
sc.cycles.use_adaptive_sampling = True
sc.cycles.adaptive_threshold = 0.01
sc.cycles.use_denoising = bool(int(os.environ.get("KITT_DENOISE", "1")))
sc.cycles.denoiser = "OPENIMAGEDENOISE"
sc.cycles.max_bounces = 12
sc.cycles.transmission_bounces = 12
sc.cycles.glossy_bounces = 8
sc.render.resolution_x = width; sc.render.resolution_y = height
sc.render.resolution_percentage = 100
sc.render.film_transparent = False
sc.view_settings.view_transform = "AgX"
sc.view_settings.look = "AgX - Medium High Contrast"
sc.render.image_settings.file_format = "PNG"
sc.render.image_settings.color_depth = "16"
sc.render.filepath = out

# ---- world: a real HDRI, not a flat colour ------------------------------------------------------
w = bpy.data.worlds.new("w"); sc.world = w; w.use_nodes = True
nt = w.node_tree; nt.nodes.clear()
bg = nt.nodes.new("ShaderNodeBackground")
env = nt.nodes.new("ShaderNodeTexEnvironment")
if hdri and os.path.exists(hdri):
    env.image = bpy.data.images.load(hdri)
    nt.links.new(env.outputs["Color"], bg.inputs["Color"])
    bg.inputs["Strength"].default_value = 0.35
else:
    bg.inputs["Color"].default_value = (0.05, 0.06, 0.08, 1); bg.inputs["Strength"].default_value = 1.0
outn = nt.nodes.new("ShaderNodeOutputWorld")
nt.links.new(bg.outputs["Background"], outn.inputs["Surface"])

def mat(name, base, rough=0.4, metal=0.0, transmission=0.0, ior=1.45, noise=None, coat=0.0):
    m = bpy.data.materials.new(name); m.use_nodes = True
    bsdf = m.node_tree.nodes["Principled BSDF"]
    bsdf.inputs["Base Color"].default_value = (*base, 1)
    bsdf.inputs["Roughness"].default_value = rough
    bsdf.inputs["Metallic"].default_value = metal
    bsdf.inputs["Transmission Weight"].default_value = transmission
    bsdf.inputs["IOR"].default_value = ior
    if coat:
        bsdf.inputs["Coat Weight"].default_value = coat
    if noise:
        tex = m.node_tree.nodes.new("ShaderNodeTexNoise"); tex.inputs["Scale"].default_value = noise[0]
        bump = m.node_tree.nodes.new("ShaderNodeBump"); bump.inputs["Strength"].default_value = noise[1]
        m.node_tree.links.new(tex.outputs["Fac"], bump.inputs["Height"])
        m.node_tree.links.new(bump.outputs["Normal"], bsdf.inputs["Normal"])
    return m

def lathe(name, profile, segments=96, loc=(0,0,0)):
    """A real revolve: a profile curve turned into a closed mesh. No primitives pretending."""
    me = bpy.data.meshes.new(name); ob = bpy.data.objects.new(name, me)
    bpy.context.collection.objects.link(ob)
    bm = bmesh.new()
    rings = []
    for (r, z) in profile:
        ring = []
        for i in range(segments):
            a = 2 * math.pi * i / segments
            ring.append(bm.verts.new((r * math.cos(a), r * math.sin(a), z)))
        rings.append(ring)
    for i in range(len(rings) - 1):
        for j in range(segments):
            j2 = (j + 1) % segments
            bm.faces.new((rings[i][j], rings[i][j2], rings[i+1][j2], rings[i+1][j]))
    bm.normal_update(); bm.to_mesh(me); bm.free()
    for p in me.polygons: p.use_smooth = True
    ob.location = loc
    return ob

def plane(name, size, z=0.0, mat_=None):
    me = bpy.data.meshes.new(name); ob = bpy.data.objects.new(name, me)
    bpy.context.collection.objects.link(ob)
    bm = bmesh.new(); bmesh.ops.create_grid(bm, x_segments=1, y_segments=1, size=size)
    bm.to_mesh(me); bm.free(); ob.location.z = z
    if mat_: ob.data.materials.append(mat_)
    return ob

def cube(name, sx, sy, sz, loc, mat_=None, bevel=0.0):
    bpy.ops.mesh.primitive_cube_add(size=1, location=loc)
    ob = bpy.context.object; ob.name = name; ob.scale = (sx, sy, sz)
    bpy.ops.object.transform_apply(scale=True)
    if bevel:
        m = ob.modifiers.new("bev", "BEVEL"); m.width = bevel; m.segments = 3
        ob.modifiers.new("sub", "SUBSURF").levels = 1
    if mat_: ob.data.materials.append(mat_)
    return ob

stone = mat("stone", (0.34, 0.33, 0.31), rough=0.55, noise=(6.0, 0.25))
oak   = mat("oak", (0.30, 0.17, 0.08), rough=0.42, noise=(14.0, 0.12))
copper= mat("copper", (0.95, 0.52, 0.32), rough=0.22, metal=1.0)
glass = mat("glass", (1,1,1), rough=0.03, transmission=1.0, ior=1.5)
glaze = mat("glaze", (0.86, 0.83, 0.78), rough=0.18, coat=0.6, noise=(30.0, 0.05))
gold  = mat("gold", (1.0, 0.72, 0.29), rough=0.25, metal=1.0)
fruit = mat("fruit", (0.78, 0.20, 0.06), rough=0.35, noise=(40.0, 0.08))

if subject == "bottle":
    plane("floor", 6, 0, stone)
    cube("plinth", 1.5, 1.1, 0.12, (0, 0, 0.06), stone, bevel=0.02)
    # a shell, not a solid: outer wall up and inner wall back down, so light refracts through it
    prof = [(0.001,0.0),(0.20,0.0),(0.22,0.02),(0.22,0.34),(0.20,0.36),(0.09,0.40),
            (0.07,0.44),(0.07,0.58),(0.085,0.60),(0.085,0.645),
            (0.062,0.645),(0.052,0.58),(0.052,0.44),(0.072,0.40),(0.185,0.36),
            (0.185,0.02),(0.001,0.02)]
    b = lathe("bottle", prof, 128, (0, 0, 0.12))
    b.data.materials.append(glass)
    # the liquid: a smaller shell with an amber body, so the bottle has something inside it
    liq = mat("liquid", (0.62, 0.36, 0.10), rough=0.06, transmission=0.85, ior=1.36)
    lp = [(0.001,0.03),(0.178,0.03),(0.178,0.30),(0.165,0.315),(0.001,0.315)]
    l = lathe("liquid", lp, 96, (0, 0, 0.12))
    l.data.materials.append(liq)
    cap = lathe("cap", [(0.001,0.0),(0.075,0.0),(0.078,0.02),(0.078,0.07),(0.001,0.07)], 96, (0,0,0.12+0.64))
    cap.data.materials.append(gold)
    target = Vector((0, 0, 0.42))
elif subject == "kettle":
    plane("floor", 6, 0, oak)
    body = lathe("kettle", [(0.001,0.0),(0.30,0.0),(0.34,0.06),(0.34,0.30),(0.28,0.40),
                            (0.14,0.46),(0.001,0.47)], 128, (0,0,0.0))
    body.data.materials.append(copper)
    spout = lathe("spout", [(0.001,0.0),(0.06,0.0),(0.05,0.10),(0.03,0.20),(0.001,0.26)], 64, (0.30,0,0.16))
    spout.rotation_euler = (0, math.radians(58), 0); spout.data.materials.append(copper)
    handle = bpy.ops.mesh.primitive_torus_add(location=(0,0,0.52), major_radius=0.16, minor_radius=0.022)
    bpy.context.object.data.materials.append(copper)
    target = Vector((0, 0, 0.26))
else:  # bowl
    plane("floor", 6, 0, oak)
    bowl = lathe("bowl", [(0.001,0.0),(0.14,0.0),(0.16,0.03),(0.34,0.10),(0.36,0.14),
                          (0.33,0.16),(0.30,0.12),(0.12,0.06),(0.001,0.05)], 128, (0,0,0.0))
    bowl.data.materials.append(glaze)
    for i, (dx, dy, r) in enumerate([(-0.09,0.02,0.085),(0.08,0.05,0.08),(0.0,-0.09,0.09),(0.03,0.10,0.075)]):
        bpy.ops.mesh.primitive_uv_sphere_add(segments=48, ring_count=24, radius=r,
                                             location=(dx, dy, 0.16 + r*0.6))
        ob = bpy.context.object; bpy.ops.object.shade_smooth(); ob.data.materials.append(fruit)
    target = Vector((0, 0, 0.18))

# ---- lights: HDRI does the ambient, two soft sources give shape ---------------------------------
def area(loc, rot, size, energy, color=(1,1,1)):
    bpy.ops.object.light_add(type="AREA", location=loc, rotation=rot)
    l = bpy.context.object; l.data.size = size; l.data.energy = energy; l.data.color = color
    return l
area((2.2, -2.4, 2.6), (math.radians(52), 0, math.radians(38)), 2.0, 420)
area((-2.6, -1.4, 1.6), (math.radians(74), 0, math.radians(-58)), 1.6, 160, (1.0, 0.94, 0.86))

# ---- backdrop: a dark sweep, because glass and metal only read against contrast ------------------
bpy.ops.mesh.primitive_plane_add(size=12, location=(0, 2.2, 0))
back = bpy.context.object; back.name = "backdrop"; back.rotation_euler = (math.radians(78), 0, 0)
back.data.materials.append(mat("backdrop", (0.045, 0.05, 0.06), rough=0.5))

# ---- camera: framed from the subject's own height, on a three-quarter angle ----------------------
SUBJ_H = {"bottle": 0.95, "kettle": 0.70, "bowl": 0.40}[subject]
lens = 85.0; sensor = 36.0
fov = 2 * math.atan(sensor / (2 * lens))
dist = (SUBJ_H / (2 * math.tan(fov / 2))) / 0.55          # subject fills ~62% of frame height
cam_loc = Vector((dist * 0.42, -dist * 0.90, target.z + SUBJ_H * 0.35))
bpy.ops.object.camera_add(location=cam_loc)
cam = bpy.context.object; sc.camera = cam
cam.data.lens = lens; cam.data.sensor_width = sensor
cam.data.dof.use_dof = True
cam.data.dof.aperture_fstop = 2.8
cam.data.dof.focus_distance = (cam.location - target).length
d = target - cam.location
cam.rotation_euler = d.to_track_quat("-Z", "Y").to_euler()

# ---- render ------------------------------------------------------------------------------------
t = time.time()
bpy.ops.render.render(write_still=True)
print("KITT_RENDER_S", round(time.time() - t, 1))
print("KITT_SETTINGS", json.dumps({"engine": "CYCLES", "device": "CPU", "samples": samples,
    "adaptive_threshold": 0.01, "denoiser": ("OPENIMAGEDENOISE" if bool(int(os.environ.get("KITT_DENOISE","1"))) else None), "resolution": [width, height],
    "hdri": os.path.basename(hdri) if hdri else None, "lens_mm": 85, "fstop": 2.8,
    "subject": subject}))
