import bpy, bmesh, math, sys, json, os, random, time
from mathutils import Vector

# Photoreal product shot, same env contract as before:
#   KITT_SCENE = {"subject":"bottle","width":1920,"height":1080,"samples":512,"out":"/tmp/render.png"}
#   KITT_DENOISE=1 runs OpenImageDenoise (the lane has the memory for it; the small box does not).
# What changed from the clean version, and why:
#   - nothing is perfect: thickness varies, glass has micro-scratches and smudge patches, the cap is
#     seated but slightly off-axis, the liquid surface is not a mirror, dust sits where dust sits.
#   - the light is a real rig, not an HDRI backdrop: one big soft box as key, a strip as rim, two
#     black flags to hold the edges, and a lit gradient card behind instead of a flat grey.
#   - the camera is a product camera: 100 mm at f/9, object off centre, focus on the front shoulder.

ARGS = json.loads(os.environ.get("KITT_SCENE", "{}"))
subject = ARGS.get("subject", "bottle")
width = int(ARGS.get("width", 1920)); height = int(ARGS.get("height", 1080))
samples = int(ARGS.get("samples", 512)); out = ARGS.get("out", "/tmp/render.png")
SEED = int(ARGS.get("seed", 7))
random.seed(SEED)

bpy.ops.wm.read_factory_settings(use_empty=True)
sc = bpy.context.scene
sc.render.engine = "CYCLES"
sc.cycles.device = "CPU"
sc.cycles.samples = samples
sc.cycles.use_adaptive_sampling = True
sc.cycles.adaptive_threshold = 0.005
sc.cycles.use_denoising = bool(int(os.environ.get("KITT_DENOISE", "1")))
sc.cycles.denoiser = "OPENIMAGEDENOISE"
sc.cycles.max_bounces = 24
sc.cycles.transmission_bounces = 24
sc.cycles.glossy_bounces = 12
sc.cycles.diffuse_bounces = 6
sc.cycles.volume_bounces = 4
sc.cycles.caustics_refractive = True
sc.cycles.caustics_reflective = True
sc.cycles.blur_glossy = 1.0
sc.cycles.sample_clamp_indirect = 8.0
sc.render.resolution_x = width; sc.render.resolution_y = height
sc.render.resolution_percentage = 100
sc.render.film_transparent = False
sc.view_settings.view_transform = "AgX"
sc.view_settings.look = "AgX - Medium High Contrast"
sc.view_settings.exposure = -1.35
sc.render.image_settings.file_format = "PNG"
sc.render.image_settings.color_depth = "16"
sc.render.filepath = out

# ---- world: almost dark. The light in this frame comes from the rig, not from a sky -------------
w = bpy.data.worlds.new("w"); sc.world = w; w.use_nodes = True
nt = w.node_tree; nt.nodes.clear()
bg = nt.nodes.new("ShaderNodeBackground")
bg.inputs["Color"].default_value = (0.045, 0.047, 0.052, 1)
bg.inputs["Strength"].default_value = 1.0
outn = nt.nodes.new("ShaderNodeOutputWorld")
nt.links.new(bg.outputs["Background"], outn.inputs["Surface"])


def new_mat(name):
    m = bpy.data.materials.new(name); m.use_nodes = True
    m.node_tree.nodes.clear()
    o = m.node_tree.nodes.new("ShaderNodeOutputMaterial")
    return m, m.node_tree, o


def principled(nt, **kw):
    b = nt.nodes.new("ShaderNodeBsdfPrincipled")
    for k, v in kw.items():
        key = k.replace("_", " ").title().replace("Ior", "IOR")
        if key in b.inputs:
            b.inputs[key].default_value = v
    return b


def noise(nt, scale, detail=6.0, rough=0.55, loc=(-600, 0)):
    n = nt.nodes.new("ShaderNodeTexNoise")
    n.inputs["Scale"].default_value = scale
    n.inputs["Detail"].default_value = detail
    n.inputs["Roughness"].default_value = rough
    n.location = loc
    return n


def ramp(nt, stops, loc=(-380, 0)):
    r = nt.nodes.new("ShaderNodeValToRGB"); r.location = loc
    els = r.color_ramp.elements
    while len(els) > 1:
        els.remove(els[-1])
    els[0].position = stops[0][0]; els[0].color = (*stops[0][1], 1)
    for pos, col in stops[1:]:
        e = els.new(pos); e.color = (*col, 1)
    return r


def bump_from(nt, tex_out, strength, distance=0.001, loc=(-200, -260)):
    b = nt.nodes.new("ShaderNodeBump"); b.location = loc
    b.inputs["Strength"].default_value = strength
    b.inputs["Distance"].default_value = distance
    nt.links.new(tex_out, b.inputs["Height"])
    return b


# ---- glass: uneven wall, micro-scratches, smudges, and a little absorption ----------------------
def glass_material():
    m, nt, o = new_mat("glass")
    b = principled(nt, Base_Color=(0.94, 0.97, 0.98, 1), Roughness=0.02, IOR=1.52,
                   Transmission_Weight=1.0, Coat_Weight=0.0)
    b.location = (200, 100)
    # roughness: clean glass, then smudge patches, then fine scratches
    smudge = noise(nt, 3.5, detail=4.0, rough=0.6, loc=(-900, 320))
    smudge_r = ramp(nt, [(0.35, (0.012, 0.012, 0.012)), (0.62, (0.10, 0.10, 0.10))], loc=(-680, 320))
    nt.links.new(smudge.outputs["Fac"], smudge_r.inputs["Fac"])
    scratch = noise(nt, 220.0, detail=8.0, rough=0.75, loc=(-900, 60))
    scratch_r = ramp(nt, [(0.45, (0.0, 0.0, 0.0)), (0.70, (0.05, 0.05, 0.05))], loc=(-680, 60))
    nt.links.new(scratch.outputs["Fac"], scratch_r.inputs["Fac"])
    add = nt.nodes.new("ShaderNodeMixRGB"); add.blend_type = "ADD"; add.location = (-460, 200)
    add.inputs["Fac"].default_value = 1.0
    nt.links.new(smudge_r.outputs["Color"], add.inputs["Color1"])
    nt.links.new(scratch_r.outputs["Color"], add.inputs["Color2"])
    nt.links.new(add.outputs["Color"], b.inputs["Roughness"])
    # micro relief: dust grain plus the scratches as shallow grooves
    grain = noise(nt, 900.0, detail=10.0, rough=0.8, loc=(-900, -200))
    mix = nt.nodes.new("ShaderNodeMixRGB"); mix.blend_type = "MIX"; mix.location = (-680, -200)
    mix.inputs["Fac"].default_value = 0.35
    nt.links.new(grain.outputs["Fac"], mix.inputs["Color1"])
    nt.links.new(scratch.outputs["Fac"], mix.inputs["Color2"])
    bp = bump_from(nt, mix.outputs["Color"], 0.10, 0.0006)
    nt.links.new(bp.outputs["Normal"], b.inputs["Normal"])
    # a faint green edge in the thick part of the glass, the way real flint glass reads
    absorb = nt.nodes.new("ShaderNodeVolumeAbsorption"); absorb.location = (200, -260)
    absorb.inputs["Color"].default_value = (0.86, 0.95, 0.90, 1)
    absorb.inputs["Density"].default_value = 0.6
    nt.links.new(b.outputs["BSDF"], o.inputs["Surface"])
    nt.links.new(absorb.outputs["Volume"], o.inputs["Volume"])
    return m


def liquid_material():
    m, nt, o = new_mat("liquid")
    b = principled(nt, Base_Color=(0.62, 0.30, 0.055, 1), Roughness=0.06, IOR=1.36,
                   Transmission_Weight=1.0)
    b.location = (200, 100)
    ripple = noise(nt, 24.0, detail=6.0, rough=0.6, loc=(-700, -120))
    bp = bump_from(nt, ripple.outputs["Fac"], 0.045, 0.0012)
    nt.links.new(bp.outputs["Normal"], b.inputs["Normal"])
    absorb = nt.nodes.new("ShaderNodeVolumeAbsorption"); absorb.location = (200, -240)
    absorb.inputs["Color"].default_value = (0.75, 0.38, 0.07, 1)
    absorb.inputs["Density"].default_value = 6.0
    nt.links.new(b.outputs["BSDF"], o.inputs["Surface"])
    nt.links.new(absorb.outputs["Volume"], o.inputs["Volume"])
    return m


def cap_material():
    m, nt, o = new_mat("cap")
    b = principled(nt, Base_Color=(0.86, 0.68, 0.34, 1), Metallic=1.0, Roughness=0.22)
    b.location = (200, 100)
    # brushed metal: fine directional grain, and wear along the top edge
    grain = noise(nt, 160.0, detail=10.0, rough=0.7, loc=(-760, -60))
    bp = bump_from(nt, grain.outputs["Fac"], 0.18, 0.0004)
    nt.links.new(bp.outputs["Normal"], b.inputs["Normal"])
    wear = noise(nt, 9.0, detail=5.0, rough=0.6, loc=(-760, 220))
    wear_r = ramp(nt, [(0.30, (0.16, 0.16, 0.16)), (0.75, (0.34, 0.34, 0.34))], loc=(-520, 220))
    nt.links.new(wear.outputs["Fac"], wear_r.inputs["Fac"])
    nt.links.new(wear_r.outputs["Color"], b.inputs["Roughness"])
    nt.links.new(b.outputs["BSDF"], o.inputs["Surface"])
    return m


def surface_material():
    m, nt, o = new_mat("table")
    b = principled(nt, Base_Color=(0.42, 0.40, 0.37, 1), Roughness=0.55)
    b.location = (200, 100)
    # stone: two noise scales for the mottle, one stretched wave for the veining
    mottle = noise(nt, 6.0, detail=8.0, rough=0.6, loc=(-900, 200))
    fine = noise(nt, 90.0, detail=10.0, rough=0.7, loc=(-900, -60))
    col = ramp(nt, [(0.30, (0.20, 0.19, 0.17)), (0.70, (0.40, 0.38, 0.34))], loc=(-660, 200))
    nt.links.new(mottle.outputs["Fac"], col.inputs["Fac"])
    nt.links.new(col.outputs["Color"], b.inputs["Base Color"])
    mixn = nt.nodes.new("ShaderNodeMixRGB"); mixn.blend_type = "OVERLAY"; mixn.location = (-460, -60)
    mixn.inputs["Fac"].default_value = 0.4
    nt.links.new(mottle.outputs["Fac"], mixn.inputs["Color1"])
    nt.links.new(fine.outputs["Fac"], mixn.inputs["Color2"])
    bp = bump_from(nt, mixn.outputs["Color"], 0.22, 0.0015)
    nt.links.new(bp.outputs["Normal"], b.inputs["Normal"])
    rough = ramp(nt, [(0.25, (0.42, 0.42, 0.42)), (0.80, (0.68, 0.68, 0.68))], loc=(-460, 320))
    nt.links.new(mottle.outputs["Fac"], rough.inputs["Fac"])
    nt.links.new(rough.outputs["Color"], b.inputs["Roughness"])
    nt.links.new(b.outputs["BSDF"], o.inputs["Surface"])
    return m


def backdrop_material():
    m, nt, o = new_mat("backdrop")
    b = principled(nt, Base_Color=(0.16, 0.16, 0.17, 1), Roughness=0.9)
    b.location = (200, 100)
    # a real card is never one tone: it falls off toward the top and picks up the key from one side
    grad = nt.nodes.new("ShaderNodeTexGradient"); grad.location = (-700, 0)
    grad.gradient_type = "LINEAR"
    mapping = nt.nodes.new("ShaderNodeMapping"); mapping.location = (-900, 0)
    mapping.inputs["Rotation"].default_value = (0, 0, math.radians(90))
    tc = nt.nodes.new("ShaderNodeTexCoord"); tc.location = (-1100, 0)
    nt.links.new(tc.outputs["Object"], mapping.inputs["Vector"])
    nt.links.new(mapping.outputs["Vector"], grad.inputs["Vector"])
    col = ramp(nt, [(0.05, (0.05, 0.05, 0.055)), (0.55, (0.16, 0.16, 0.17)), (0.95, (0.30, 0.30, 0.31))],
               loc=(-460, 0))
    nt.links.new(grad.outputs["Fac"], col.inputs["Fac"])
    nt.links.new(col.outputs["Color"], b.inputs["Base Color"])
    em = nt.nodes.new("ShaderNodeEmission"); em.location = (200, -160)
    em.inputs["Strength"].default_value = 0.12
    nt.links.new(col.outputs["Color"], em.inputs["Color"])
    mixs = nt.nodes.new("ShaderNodeMixShader"); mixs.location = (420, 0)
    mixs.inputs["Fac"].default_value = 0.35
    nt.links.new(b.outputs["BSDF"], mixs.inputs[1])
    nt.links.new(em.outputs["Emission"], mixs.inputs[2])
    nt.links.new(mixs.outputs["Shader"], o.inputs["Surface"])
    return m


def lathe(name, profile, segments=96, loc=(0, 0, 0)):
    me = bpy.data.meshes.new(name)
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
            k = (j + 1) % segments
            bm.faces.new((rings[i][j], rings[i][k], rings[i + 1][k], rings[i + 1][j]))
    bm.normal_update()
    bm.to_mesh(me); bm.free()
    ob = bpy.data.objects.new(name, me); bpy.context.collection.objects.link(ob)
    ob.location = loc
    for p in ob.data.polygons:
        p.use_smooth = True
    return ob


def shade_smooth(ob):
    for p in ob.data.polygons:
        p.use_smooth = True


# ---- the object --------------------------------------------------------------------------------
# outer wall up from the foot to the lip, then back down the inside: a real shell, so refraction
# has two surfaces to cross and the base looks thick from the side.
outer = [(0.000, 0.000), (0.108, 0.000), (0.112, 0.006), (0.116, 0.030), (0.120, 0.060),
         (0.122, 0.098), (0.121, 0.150), (0.113, 0.196), (0.094, 0.232), (0.062, 0.258),
         (0.041, 0.278), (0.035, 0.320), (0.034, 0.392), (0.038, 0.404)]
inner = [(0.030, 0.404), (0.030, 0.330), (0.031, 0.288), (0.052, 0.262), (0.080, 0.238),
         (0.100, 0.204), (0.108, 0.152), (0.109, 0.100), (0.107, 0.062), (0.103, 0.034),
         (0.096, 0.018), (0.060, 0.016), (0.000, 0.016)]
body = lathe("bottle", outer + inner, segments=128)
body.data.materials.append(glass_material())
# uneven wall: a slow displacement, a fraction of a millimetre, so the highlights wobble like real glass
disp_tex = bpy.data.textures.new("wallvar", type="CLOUDS")
disp_tex.noise_scale = 0.35
disp = body.modifiers.new("wallvar", "DISPLACE")
disp.texture = disp_tex; disp.strength = 0.0016; disp.mid_level = 0.5
bpy.context.view_layer.objects.active = body
bpy.ops.object.modifier_apply(modifier=disp.name)
shade_smooth(body)

# liquid: fills to just under the shoulder, with a meniscus ring where it meets the wall
liq_top = 0.212
liq = lathe("liquid", [(0.000, 0.018), (0.094, 0.018), (0.101, 0.040), (0.103, liq_top)], segments=96)
liq.data.materials.append(liquid_material())
shade_smooth(liq)

men = lathe("meniscus", [(0.1005, liq_top - 0.004), (0.1045, liq_top), (0.1005, liq_top + 0.0015)],
            segments=96)
men.data.materials.append(liquid_material())
shade_smooth(men)

# cap: seated on the lip, turned a degree off, with a bevel so the edge catches light
bpy.ops.mesh.primitive_cylinder_add(vertices=96, radius=0.0425, depth=0.052, location=(0, 0, 0.428))
cap = bpy.context.object; cap.name = "cap"
bev = cap.modifiers.new("bev", "BEVEL"); bev.width = 0.0025; bev.segments = 4
bpy.context.view_layer.objects.active = cap
bpy.ops.object.modifier_apply(modifier=bev.name)
cap.rotation_euler = (math.radians(0.9), math.radians(0.6), 0)
cap.data.materials.append(cap_material())
shade_smooth(cap)

# ---- dust: a few specks where dust lands, never everywhere -------------------------------------
dust_mat_m, dust_nt, dust_o = new_mat("dust")
dust_b = principled(dust_nt, Base_Color=(0.72, 0.70, 0.66, 1), Roughness=0.85)
dust_nt.links.new(dust_b.outputs["BSDF"], dust_o.inputs["Surface"])
for i in range(70):
    ang = random.uniform(0, 2 * math.pi)
    z = random.choice([random.uniform(0.20, 0.26), random.uniform(0.30, 0.40)])
    r = 0.104 if z < 0.27 else 0.036
    r *= random.uniform(0.94, 1.0)
    bpy.ops.mesh.primitive_ico_sphere_add(subdivisions=1, radius=random.uniform(0.0004, 0.0011),
                                          location=(r * math.cos(ang), r * math.sin(ang), z))
    d = bpy.context.object; d.data.materials.append(dust_mat_m)
    shade_smooth(d)

# ---- the surface and the backdrop ---------------------------------------------------------------
bpy.ops.mesh.primitive_plane_add(size=6.0, location=(0, 0, 0))
table = bpy.context.object; table.name = "table"
table.data.materials.append(surface_material())

bpy.ops.mesh.primitive_plane_add(size=30.0, location=(0, 2.2, 2.0), rotation=(math.radians(90), 0, 0))
back = bpy.context.object; back.name = "backdrop"
back.data.materials.append(backdrop_material())
back.location = (0, 2.2, 2.0)


def area(name, loc, rot, size, size_y, energy, color=(1, 1, 1), spread=180):
    bpy.ops.object.light_add(type="AREA", location=loc, rotation=rot)
    l = bpy.context.object; l.name = name
    l.data.shape = "RECTANGLE"
    l.data.size = size; l.data.size_y = size_y
    l.data.energy = energy; l.data.color = color
    l.data.spread = math.radians(spread)
    return l


# key: a large soft box, high and to the left, the way a product shot is lit
key = area("key", (-0.95, -0.85, 1.05), (math.radians(58), 0, math.radians(-42)), 1.30, 0.90, 900)
# rim: a strip behind and to the right, to draw the edge of the glass against the card
rim = area("rim", (0.85, 0.95, 0.85), (math.radians(112), 0, math.radians(38)), 0.18, 1.60, 620,
           color=(1.0, 0.98, 0.94))
# fill: a wide, weak card low and front-right so the shadow side is not dead
fill = area("fill", (1.10, -1.10, 0.42), (math.radians(78), 0, math.radians(48)), 1.10, 1.10, 300)
# a small hard accent for the specular on the cap
acc = area("accent", (0.10, -0.60, 1.25), (math.radians(20), 0, 0), 0.10, 0.10, 90)

card_light = area("card", (0.0, 0.30, 1.75), (math.radians(-58), 0, 0), 3.0, 2.0, 300)
top_light = area("top", (0.05, -0.55, 1.55), (math.radians(6), 0, 0), 2.2, 2.2, 420)

# flags: black cards that take light away, which is what makes an edge read as an edge
flag_mat_m, flag_nt, flag_o = new_mat("flag")
flag_b = principled(flag_nt, Base_Color=(0.008, 0.008, 0.008, 1), Roughness=0.9)
flag_nt.links.new(flag_b.outputs["BSDF"], flag_o.inputs["Surface"])
for name, loc, rot, sx, sy in (("flag_l", (-1.45, 0.05, 0.55), (0, math.radians(90), math.radians(90)), 0.55, 0.55),
                               ("flag_r", (1.40, 0.10, 0.60), (0, math.radians(90), math.radians(-90)), 0.50, 0.70)):
    bpy.ops.mesh.primitive_plane_add(size=1.0, location=loc, rotation=rot)
    f = bpy.context.object; f.name = name; f.scale = (sx, sy, 1)
    f.data.materials.append(flag_mat_m)

bounce_mat_m, bounce_nt, bounce_o = new_mat("bounce")
bounce_b = principled(bounce_nt, Base_Color=(0.92, 0.92, 0.90, 1), Roughness=0.75)
bounce_nt.links.new(bounce_b.outputs["BSDF"], bounce_o.inputs["Surface"])
bpy.ops.mesh.primitive_plane_add(size=1.0, location=(-1.05, -0.55, 0.30),
                                 rotation=(math.radians(90), 0, math.radians(72)))
bn = bpy.context.object; bn.name = "bounce"; bn.scale = (0.9, 1.4, 1)
bn.data.materials.append(bounce_mat_m)
cap_light = area("cap", (-0.34, -0.30, 0.86), (math.radians(64), 0, math.radians(-30)), 0.22, 0.10, 90)

# ---- camera: 100 mm at f/9, object off centre, focus on the front shoulder ----------------------
lens = 85.0; sensor = 36.0; fstop = 9.0
target = bpy.data.objects.new("target", None); bpy.context.collection.objects.link(target)
target.location = (0.02, 0.0, 0.235)
cam_loc = Vector((-1.02, -2.24, 0.44))
bpy.ops.object.camera_add(location=cam_loc)
cam = bpy.context.object; sc.camera = cam
cam.data.lens = lens; cam.data.sensor_width = sensor
cam.data.dof.use_dof = True
cam.data.dof.focus_distance = (cam_loc - Vector((0.02, 0.0, 0.26))).length
cam.data.dof.aperture_fstop = fstop
trk = cam.constraints.new("TRACK_TO"); trk.target = target
trk.track_axis = "TRACK_NEGATIVE_Z"; trk.up_axis = "UP_Y"
# shift the frame so the object sits left of centre, the way a real product shot is composed
cam.data.shift_x = 0.10
cam.data.shift_y = 0.015

sc.render.threads_mode = "AUTO"
t0 = time.time()
print("KITT_SETTINGS", json.dumps({"engine": "CYCLES", "device": "CPU", "samples": samples,
    "adaptive_threshold": 0.005, "denoise": bool(int(os.environ.get("KITT_DENOISE", "1"))),
    "resolution": [width, height], "lens_mm": lens, "fstop": fstop,
    "caustics": True, "seed": SEED, "subject": subject}), flush=True)
bpy.ops.render.render(write_still=True)
print("KITT_RENDER_SECONDS", round(time.time() - t0, 1), flush=True)
print("KITT_OK", out, flush=True)
