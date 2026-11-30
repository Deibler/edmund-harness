# The CAD kit

One Python environment every conversation shares, three tools, and recipes
that run. Every example on this page is executed by
`scripts/check_doc_examples.py`; if you change one, run it.

## The environment

`~/.edmund/cad/bin/python` has the CAD kernel and everything around it:
build123d 0.13 (OCCT: fillets, text, sweeps, STEP), trimesh, manifold3d
(booleans that always come out closed), shapely, scipy, scikit-image,
vtracer, pillow, matplotlib. Use it for every design script. Do not
`pip install --target` a copy into a project folder any more.

```bash
~/.edmund/cad/bin/python -c "import build123d, trimesh, manifold3d; print(build123d.__version__)"
```

If that fails, the environment is broken. Mend it; when nothing is wrong
this takes a second and changes nothing:

```bash
~/.edmund/cad/bin/cad-setup
```

On a machine where `~/.edmund/cad` does not exist yet, run
`skills/printing/scripts/cad-setup.sh` from the harness checkout: about ten
seconds on a fast connection, 780 MB. It needs `uv` (`brew install uv`).

The tools are in the same folder and work from any directory:

| Tool | Does |
|---|---|
| `~/.edmund/cad/bin/cad-check` | checks a design and draws it from six sides |
| `~/.edmund/cad/bin/logo-to-parts` | a logo or picture to one STL per colour |
| `~/.edmund/cad/bin/mesh-repair` | a broken or generated mesh to a closed solid on a flat base |

Conventions for every script: millimetres, Z up, the plate is z = 0, the
front of the printer is -Y. Model a part the way up it will print.

## Check before you slice

```python
from build123d import *

# A small hook: a plate for the wall and an arm that turns up at the end.
corner = (Align.MIN, Align.MIN, Align.MIN)
plate = Box(16, 4, 40, align=corner)
arm = Pos(0, 4, 8) * Box(16, 18, 5, align=corner)
lip = Pos(0, 18, 8) * Box(16, 4, 12, align=corner)
export_stl(plate + arm + lip, "hook.stl")
```

```bash
~/.edmund/cad/bin/cad-check hook.stl --out hook_check | tee hook.txt
grep -q "FAIL  overhangs" hook.txt        # it should fail: read on
```

It prints one line per check, PASS, WARN or FAIL, with the numbers, where
the trouble is and what to change, and writes into `--out`:

- `report.json`: everything, for a script to read.
- `views.png`: front and back three-quarter, top, front, right side,
  underside, lit so relief shows, parts in their filament colours, 10 mm
  grid on the plate. **Look at it.** It is the only picture of the model
  itself; the slicer's pictures come later and show toolpaths.
- `flags.png`: the same model in grey with every flagged region coloured,
  seen from above and from below. The legend names the colours.

The hook above is standing the way it will hang, so its arm sticks out
over nothing and its weight is not over its foot. The report says so:
`FAIL overhangs  a flat ledge sticks out 18.0 mm over nothing` and
`FAIL first_layer  centre of mass is ... outside its footprint`. Lay it on
its side instead (its whole outline becomes the first layer, and the
layers run along the arm, which is also the strong way) and it passes:

```python
from build123d import *

hook = import_stl("hook.stl")
export_stl(Rot(0, -90, 0) * hook, "hook_on_side.stl")
```

```bash
~/.edmund/cad/bin/cad-check hook_on_side.stl --out hook_side_check --strict
```

`--strict` makes the exit status 2 when any check FAILs, for use in a
script. Several parts in one frame, each with its filament, are given as
`path:filament`, or with the same `parts` list `print_slice` takes
(`--parts-json parts.json`). `--colors '#FFFFFF,#C8102E'` draws them in the
filament colours. A 3MF brings its own parts, filaments and colours.

### What each check measures

Heights are in 0.2 mm layers from the lowest point of the design. Areas are
added up per separate object on the plate and the worst object is judged.

| Check | PASS means | WARN | FAIL |
|---|---|---|---|
| `watertight` | no straight line through the model goes in and fails to come out | 0.02% of lines do, or a body is inside out | 0.5% of lines do: holes, or faces inside |
| `bodies` | every separate body is on the plate, or joined (within 0.1 mm, by any chain) to one that is | a stray sliver thinner than one line floats free: it will not print, delete it | a body floats: it touches nothing that stands on the plate |
| `bed_fit` | inside 256 x 256 x 256 mm | one object within 5 mm of the edge (no brim); a multi-colour part with no 45 mm strip for the prime tower | bigger than the bed |
| `first_layer` | each object's centre of mass is over its footprint | a 10 degree lean would tip it; over 5 times taller than its foot is wide; under 20 mm2 on the plate and tall | centre of mass outside the footprint |
| `overhangs` | under 25 mm2 steeper than 60 degrees from vertical, under 300 mm2 steeper than 45 | more than that; a flat ledge over 2 mm out | a flat ledge 5 mm out; anything that starts in mid-air (4 mm2) |
| `bridges` | flat ceilings held at both ends span 25 mm or less | over 25 mm | over 60 mm |
| `thin_walls` | no wall under 0.8 mm | 15 mm2 of wall under 0.8 mm; a flat sheet one layer thick | 25 mm2 under 0.42 mm; a sheet too thin to be in any layer |
| `fine_detail` | strokes 0.6 mm or more, slots 0.4 mm or more | 4 mm2 of stroke under 0.6 or slot under 0.4 | 10 mm2 of stroke under 0.42 or slot under 0.2 |
| `holes` | round vertical holes 1.5 mm or more | under 1.5 mm; a round sideways hole over 10 mm | under 0.6 mm |
| `color_fit` | every point belongs to one colour | 5 mm3 claimed by two colours; 3 mm2 of seam where colours stop 0.1 to 0.3 mm apart | |
| `color_visible` | from its best of ten sides (top, underside and eight round it), each colour shows a tenth or more of its own outline | a colour shows under a tenth of its outline; a colour shows nowhere but faces a hollow inside; one part of a colour is sealed under another colour | a colour shows nowhere and is wholly inside other parts: it names the filament, where it is, and how far in from which side |
| `color_layers` | under 25 filament changes | 25 or more | 100 or more |

A WARN is something to decide about, and often the answer is a slicer
setting: supports for an overhang, a brim for a small foot. A FAIL will not
print as drawn. `cad-check --self-test` builds a passing and a failing model
for every check and proves each verdict.

A colour counts as showing when it is at the surface or within 0.1 mm of
it (half a layer). An inlay flush in the top, one in the first layers of a
face-down print and lettering standing on a plate all show in full.
`flags.png` rings the place where a hidden colour is.

What it cannot see: colour painted onto a 3MF's triangles (only colour by
part), walls leaning between 30 and 53 degrees (they are measured along
five directions), a colour that shows only at a slant into a recess (it
reads as facing a hollow, a WARN), and anything about filament, speed or
warping.

## A logo or picture to a multi-colour print

```python
from PIL import Image, ImageDraw

# A stand-in logo: use the person's PNG, JPG or SVG instead.
im = Image.new("RGBA", (600, 600), (0, 0, 0, 0))
d = ImageDraw.Draw(im)
d.ellipse((20, 20, 580, 580), fill=(250, 250, 250, 255), outline=(200, 30, 40, 255), width=45)
d.polygon([(300, 110), (355, 250), (500, 255), (385, 345), (425, 490), (300, 405), (175, 490), (215, 345), (100, 255), (245, 250)], fill=(30, 70, 170, 255))
im.save("logo.png")
```

```bash
~/.edmund/cad/bin/logo-to-parts logo.png --out logo_parts --colors 3 --width 80 --loop
```

It reduces the picture to 2 to 4 colours, removes strokes and gaps under
0.5 mm (and tells you how much, per colour, and which colours went
entirely: small print at a small size), traces the regions so neighbours
share one edge, and writes one STL per colour in one frame, a
`*_preview.png` of exactly what will print, and `parts.json`. The last
lines it prints are the `parts` and `filaments` lists for `print_slice`.
Check them like any design:

```bash
~/.edmund/cad/bin/cad-check --parts-json <(~/.edmund/cad/bin/python -c "import json; print(json.dumps(json.load(open('logo_parts/parts.json'))['parts']))") --out logo_check
```

| Option | For |
|---|---|
| `--style inlay` (default) | colours flush in the top face, 0.6 mm deep: three layers of changes |
| `--style raised` | colours stand 0.6 mm above the plate: one filament change, and relief you can feel |
| `--style face-down` | colours in the first three layers, mirrored: the face prints against the plate, smooth |
| `--shape outline / rect / round` | the plate follows the picture, or is a rectangle or disc round it |
| `--plate-color '#1E1E22'` | the plate in its own colour (a rect or round plate round a cut-out logo gets one anyway) |
| `--palette '#FFFFFF,#C8102E'` | use exactly the loaded filaments' colours instead of guessing |
| `--background drop` | a JPG's plain background is not printed |
| `--border 2`, `--loop`, `--width`, `--base`, `--depth`, `--min-feature` | a rim, a hanging loop, sizes |

## Cookbook

Each recipe is whole: copy it, change the numbers at the top, run it with
`~/.edmund/cad/bin/python`, then `cad-check` what it wrote.

### A name on an ornament, in two colours

```python
from build123d import *

NAME, R, T, RAISE = "AVERY", 35, 2.4, 0.8          # disc radius, thickness, how far the name stands up
flat = (Align.CENTER, Align.CENTER, Align.MIN)

disc = Cylinder(R, T, align=flat)
loop = Pos(0, R + 2.5, 0) * (Cylinder(5, T, align=flat) - Cylinder(1.9, T, align=flat))
name = Pos(0, 0, T) * extrude(Text(NAME, font_size=15, font="Arial Rounded MT Bold"), RAISE)

export_stl(disc + loop, "ornament_base.stl")       # filament 1
export_stl(name, "ornament_name.stl")              # filament 2: one colour change, at the top
```

```bash
~/.edmund/cad/bin/cad-check ornament_base.stl ornament_name.stl:2 --colors '#C8102E,#FFFFFF' --out ornament_check --strict
```

The loop overlaps the disc by 2.5 mm and its hole is 3.8 mm: a loop that
only touches the rim snaps off, and a hole under 3 mm will not take a hook.
Raised lettering costs one filament change. Any font file works with
`font_path="/path/to/Font.ttf"`; choose a bold one, so strokes stay over
0.6 mm at the size you need.

### Text on an arc

```python
from build123d import *

T = 2.4
flat = (Align.CENTER, Align.CENTER, Align.MIN)
arc = CenterArc((0, 0), 28, 165, -150)             # centre, radius, start angle, sweep: left to right over the top
words = Text("MERRY CHRISTMAS", font_size=5.6, font="Verdana", font_style=FontStyle.BOLD, path=arc, position_on_path=0.5)

export_stl(Cylinder(35, T, align=flat), "arc_base.stl")
export_stl(Pos(0, 0, T) * extrude(words, 0.8), "arc_words.stl")
```

For words under the bottom, sweep the other way so they read left to
right: `CenterArc((0, 0), 28, 195, 150)`. Letters on the outside of a curve
lean together at their feet. Verdana and Trebuchet MS are spaced widely
enough to stay apart at this size; with Arial Rounded the same line comes
out with letters 0.1 mm apart, and `fine_detail` warns.

### Inlaid text: colour flush in the top face

```python
from build123d import *

W, H, T, DEPTH = 70, 26, 3.0, 0.6
plate = Box(W, H, T, align=(Align.CENTER, Align.CENTER, Align.MIN))
plate = fillet(plate.edges().filter_by(Axis.Z), 4)
word = Pos(0, 0, T - DEPTH) * extrude(Text("KITCHEN", font_size=13, font="Arial", font_style=FontStyle.BOLD), DEPTH)

export_stl(plate - word, "inlay_base.stl")         # the base with the letters cut out of it
export_stl(word, "inlay_word.stl")                 # the letters that fill the cut
```

```bash
~/.edmund/cad/bin/cad-check inlay_base.stl inlay_word.stl:2 --out inlay_check --strict
```

Always `base - inlay`: every point then belongs to exactly one part, and
`color_fit` passes. Do not shrink the inlay "for clearance": the two are
printed as one object and must touch. 0.6 mm deep is three layers and nine
or so changes for three colours; deeper only costs purge.

### A badge with a rim

```python
from build123d import *

W, H, T, RIM = 76, 32, 2.0, 1.2
flat = (Align.CENTER, Align.CENTER, Align.MIN)
body = fillet(Box(W, H, T, align=flat).edges().filter_by(Axis.Z), 6)
inner = fillet(Box(W - 2 * RIM, H - 2 * RIM, 1, align=flat).edges().filter_by(Axis.Z), 6 - RIM)
rim = Pos(0, 0, T) * (fillet(Box(W, H, 0.8, align=flat).edges().filter_by(Axis.Z), 6) - Pos(0, 0, -0.1) * inner)
words = Pos(0, 0, T) * extrude(Text("SAM  ·  HELPER", font_size=8, font="Arial", font_style=FontStyle.BOLD), 0.8)
magnet = Pos(0, 0, 0) * Cylinder(5.1, 1.2, align=flat)       # a 10 x 1 mm magnet, 0.1 mm over each way, pressed in from behind

export_stl(body - magnet, "badge_base.stl")
export_stl(rim + words, "badge_top.stl")
```

### A tree topper: a star with a socket

```python
import math
from build123d import *

POINTS, R_OUT, R_IN, T = 5, 60, 25, 14              # a 120 mm star, 14 mm thick
BORE, DEPTH = 9.0, 38                               # the tree's tip goes in here

pts = [(r * math.sin(i * math.pi / POINTS), r * math.cos(i * math.pi / POINTS)) for i in range(2 * POINTS) for r in [R_OUT if i % 2 == 0 else R_IN]]
star = extrude(Polygon(*pts, align=None), T)
star = chamfer(star.edges().group_by(Axis.Z)[-1], 3)          # soften the top face; the bottom stays sharp on the plate
low = min(y for _, y in pts)                                   # the notch between the two lower points
socket = Pos(0, low, T / 2) * Rot(-90, 0, 0) * Cylinder(BORE / 2, DEPTH, align=(Align.CENTER, Align.CENTER, Align.MIN))
export_stl(star - socket, "topper.stl")
```

It prints lying flat. The socket is a round hole on its side: at 9 mm the
top of it bridges cleanly; over 10 mm give it a pointed top instead.

### A bracket that is strong the right way

```python
from build123d import *

W, ARM, T = 24, 40, 5                               # width, length of each leg, thickness
profile = Polygon((0, 0), (ARM, 0), (ARM, T), (T + 10, T), (T, T + 10), (T, ARM), (0, ARM), align=None)   # an L with a 45 degree web
bracket = extrude(profile, W)
bracket = fillet(bracket.edges().filter_by(Axis.Z).filter_by(lambda e: e.length == W), 1.5)

for x, y, turn in [(ARM - 10, T, 90), (T, ARM - 10, 0)]:       # a screw hole in each leg
    hole = Rot(0, 0, turn) * Rot(0, -90, 0) * Cylinder(2.25, T + 2, align=(Align.CENTER, Align.CENTER, Align.MIN))
    bracket -= Pos(x if turn == 0 else x, y if turn == 90 else y, W / 2) * hole
export_stl(bracket, "bracket.stl")
```

The L is drawn flat and pulled up, so it prints lying on its side: every
layer is a whole L and the load runs along the layers. Printed standing,
the same bracket splits between layers at the corner. The web is at 45
degrees, a brace that needs no support. Slice load-bearing parts with
`wall_loops: 4` (settings.md).

### A snap hook

```python
from build123d import *

L, T, W = 14.0, 1.6, 6.0                            # beam length, thickness (the way it bends), width
CATCH, EASE = 1.0, 30                               # how far the hook catches, lead-in angle
strain = 1.5 * T * CATCH / L**2                     # at the root, when the hook is pushed back by CATCH
assert strain <= 0.02, f"{strain:.1%} is too much for PLA (2%); PETG takes 4%: make it longer or thinner"

beam = Polygon((0, 0), (L, 0), (L + 3, 0), (L + 3, T), (L + 3 - 3 * 0.4, T + CATCH), (L, T + CATCH), (L, T), (0, T), align=None)
hook = extrude(beam, W)
root = Pos(-4, -3, 0) * Box(4, T + 6, W, align=(Align.MIN, Align.MIN, Align.MIN))
export_stl(hook + root, "snap.stl")
print(f"strain at the root {strain:.2%}")
```

Drawn as a side view and pulled up, so the beam's layers run along it:
a hook printed standing up breaks at its first bend. The slot it snaps
into is 0.2 mm bigger on each side. `overhangs` passes it: the catch is a
lip 1 mm deep.

### Fillets that do not fail

```python
from build123d import *

box = Box(40, 30, 12, align=(Align.CENTER, Align.CENTER, Align.MIN))
pocket = Pos(0, 0, 4) * Box(30, 20, 8, align=(Align.CENTER, Align.CENTER, Align.MIN))

# 1. Round the plain shape first, cut afterwards: fewer and simpler edges.
body = fillet(box.edges().filter_by(Axis.Z), 5)             # the four upright corners
body = fillet(body.edges().group_by(Axis.Z)[-1], 1.5)       # the top rim
body = chamfer(body.edges().group_by(Axis.Z)[0], 0.6)       # the bottom edge: a chamfer, never a fillet, on the plate
body -= pocket

# 2. When a radius might not fit, try it and step down: a failed fillet raises, it does not guess.
inside = body.edges().filter_by(Axis.Z).filter_by(lambda e: abs(e.center().X) < 16)
for r in (6.0, 4.0, 2.5, 1.5, 0.8):
    try:
        rounded = fillet(inside, r)
    except Exception:
        continue
    if rounded.is_valid and rounded.volume > 0:
        body = rounded
        break
export_stl(body, "tray.stl")
print(f"inside corners rounded {r} mm")
```

A fillet fails when its radius is bigger than a neighbouring face can
give, or when it is asked for after cuts have made slivers of edge. Pick
edges by what they are (`filter_by(Axis.Z)`: upright; `group_by(Axis.Z)[-1]`:
the top ring; `[0]`: the bottom), never by index. A fillet on the bottom
edge is an overhang that starts flat on the plate and prints ragged:
chamfer it.

## Outlines first: 2D shapes pulled up

Much of what this household prints is flat: ornaments, stencils, signs.
Draw those in 2D with shapely, where joining, cutting, growing and
shrinking outlines is one call each, then pull them up with manifold3d,
which cannot produce an open mesh. Do not stitch triangles by hand.

```python
import numpy as np, trimesh
from manifold3d import CrossSection, FillRule, Manifold
from shapely.geometry import Point
from shapely.ops import unary_union


def pull_up(shape, z0, z1):
    """A shapely shape as a solid between two heights."""
    rings = []
    for p in getattr(shape, "geoms", [shape]):
        rings.append(list(p.exterior.coords)[:-1])
        rings += [list(h.coords)[:-1] for h in p.interiors]
    return Manifold.extrude(CrossSection(rings, FillRule.EvenOdd), z1 - z0).translate([0, 0, z0])


def save(solid, path):
    m = solid.to_mesh()
    trimesh.Trimesh(np.asarray(m.vert_properties)[:, :3], np.asarray(m.tri_verts), process=False).export(path)


# A snowflake stencil: a disc with shapes cut through, no cut closer than 1.2 mm to the next.
disc = Point(0, 0).buffer(40, 96)
arms = [Point(0, 0).buffer(1).union(Point(26 * np.cos(a), 26 * np.sin(a)).buffer(1)).convex_hull.buffer(1.2) for a in np.arange(6) * np.pi / 3]
dots = [Point(33 * np.cos(a), 33 * np.sin(a)).buffer(2.2) for a in (np.arange(12) + 0.5) * np.pi / 6]
cuts = unary_union(arms + dots)
stencil = disc.difference(cuts)
assert stencil.buffer(-0.6).buffer(0.6).area > 0.99 * stencil.area, "something is thinner than 1.2 mm"
save(pull_up(stencil, 0, 0.8), "stencil.stl")
```

`shape.buffer(-0.6).buffer(0.6)` is the shape with everything narrower
than 1.2 mm removed; comparing areas is a one-line thinness test while you
are still in 2D. Text as outlines: build it with build123d (`Text(...)`),
or trace a picture of it with `logo-to-parts`.

## Organic shapes without a GPU

Soft, blobby, sculpted shapes do not come from boxes and fillets. Three
ways that run on this Mac's processor in seconds.

**A field you can add up.** Describe the shape as a number at every point
(positive inside), blend the pieces smoothly, and take the surface where
it crosses zero.

```python
import numpy as np, trimesh
from skimage import measure

g = np.linspace(-32, 32, 129)                       # a 64 mm cube of space, 0.5 mm cells
X, Y, Z = np.meshgrid(g, g, g, indexing="ij")


def ball(x, y, z, r):
    return r - np.sqrt((X - x) ** 2 + (Y - y) ** 2 + (Z - z) ** 2)


def blend(*fields, k=0.35):                         # a smooth union: bigger k, sharper joins
    return np.log(sum(np.exp(k * f) for f in fields)) / k


# A sitting bear: body, head, ears, muzzle, paws.
bear = blend(ball(0, 0, -8, 17), ball(0, 0, 14, 12), ball(-9, 0, 24, 4.5), ball(9, 0, 24, 4.5), ball(0, -10, 12, 5), ball(-13, -8, -14, 6), ball(13, -8, -14, 6))
bear = np.minimum(bear, Z + 20)                     # cut it flat 20 mm below the middle, to stand on
v, f, _, _ = measure.marching_cubes(bear, 0.0, spacing=(g[1] - g[0],) * 3)
mesh = trimesh.Trimesh(v + g[0], f[:, ::-1])
mesh.apply_translation([0, 0, -mesh.bounds[0][2]])
mesh.export("bear.stl")
print(mesh.is_watertight, mesh.extents.round(1))
```

```bash
~/.edmund/cad/bin/cad-check bear.stl --out bear_check
```

Other fields: a box is `np.minimum.reduce([a - abs(X), b - abs(Y), c - abs(Z)])`,
a cylinder `r - np.hypot(X, Y)`, a cut is `np.minimum(shape, -cutter)`, a
shell is `np.minimum(shape, wall - shape)`. Halve the cell size for finer
detail (eight times the work).

**Hulls, with manifold3d.** The skin stretched over a few spheres is a
pebble, a limb or a tapering body; joined, they are a creature. Everything
stays a closed solid and still takes exact cuts. Rounded bellies and chins
are overhangs: expect `overhangs` to warn on shapes like these, and slice
them with tree supports.

```python
import numpy as np, trimesh
from manifold3d import Manifold, set_circular_segments

set_circular_segments(48)


def blob(*spheres):                                 # (x, y, z, radius): the skin stretched over them
    return Manifold.batch_hull([Manifold.sphere(r).translate([x, y, z]) for x, y, z, r in spheres])


body = blob((0, 0, 13, 15), (0, 24, 14, 11), (0, 40, 17, 5))            # a whale: a fat body tapering to the tail
fluke = blob((0, 40, 17, 4), (-11, 50, 19, 2.5)) + blob((0, 40, 17, 4), (11, 50, 19, 2.5))
fins = blob((-12, 2, 7, 5), (-23, 8, 5, 3)) + blob((12, 2, 7, 5), (23, 8, 5, 3))
whale = (body + fluke + fins).trim_by_plane([0, 0, 1], 4)               # cut 4 mm up: a wide flat belly to print on
whale = whale.translate([0, 0, -4])

m = whale.to_mesh()
trimesh.Trimesh(np.asarray(m.vert_properties)[:, :3], np.asarray(m.tri_verts)).export("whale.stl")
print(round(whale.volume() / 1000, 1), "cm3")
```

**Blender, with no window.** For what Blender's modifiers do well:
subdividing a rough cage into a smooth form, displacing a surface with
noise (bark, stone, fur), remeshing. It runs with the screen locked.

```bash
cat > rock.py <<'EOF'
import bpy
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.mesh.primitive_ico_sphere_add(subdivisions=5, radius=20)
rock = bpy.context.object
rock.scale = (1.3, 1.0, 0.7)
tex = bpy.data.textures.new("lumps", type="CLOUDS"); tex.noise_scale = 18
mod = rock.modifiers.new("displace", "DISPLACE"); mod.texture = tex; mod.strength = 9
remesh = rock.modifiers.new("remesh", "REMESH"); remesh.mode = "VOXEL"; remesh.voxel_size = 0.6   # one closed skin, whatever the displacement did
bpy.ops.object.modifier_apply(modifier="displace"); bpy.ops.object.modifier_apply(modifier="remesh")
bpy.ops.wm.stl_export(filepath="rock_raw.stl")
EOF
/opt/homebrew/bin/blender --background --python rock.py > blender.log 2>&1
~/.edmund/cad/bin/mesh-repair rock_raw.stl rock.stl --flat-base 3
```

## Mesh repair

For a model someone downloaded, an old hand-built mesh, or anything
`cad-check` fails on `watertight`:

```python
import numpy as np, trimesh

# A broken mesh to practise on: a ball with a hole torn in it and a stray sheet inside.
ball = trimesh.creation.icosphere(4, 20)
keep = ball.triangles_center[:, 0] < 17
torn = trimesh.Trimesh(ball.vertices, ball.faces[keep], process=False)
sheet = trimesh.creation.box((30, 30, 0.001))
trimesh.util.concatenate([torn, sheet]).export("broken.stl")
```

```bash
~/.edmund/cad/bin/mesh-repair broken.stl mended.stl --flat-base 2
~/.edmund/cad/bin/cad-check mended.stl --out mended_check --strict
```

It prints what it found and what it did. First it tidies (welds, fills
small holes, turns faces the same way) and measures whether that was
enough. If not, it rebuilds: it wraps a new closed skin round everything
the outside cannot reach, so faces inside the model, edges shared by four
faces and inside-out patches stop mattering. The new skin follows the old
within about 0.3 mm; detail finer than 0.2 mm (`--detail`) is lost, and so
is anything under 0.8 mm thick. `--height 80` scales to 80 mm tall;
`--flat-base 2` slices 2 mm off the bottom so it stands.

## A mesh from an image-to-3D service

Hosted generators (Tripo, Meshy, fal) need a paid key that is not set up;
do not call one. When someone brings a mesh one of them made (a GLB, OBJ
or STL), treat it as raw material, never as a part:

1. `mesh-repair theirs.glb part.stl --y-up --height 80 --flat-base 1.5`.
   These meshes come about one unit tall, Y up, with holes, faces inside
   and no flat side. Pick the height the person wants and cut enough off
   the bottom to give a foot as wide as a third of the height. If the
   picture shows it lying down, the file was Z up: leave `--y-up` off.
2. `cad-check part.stl`, and look at `views.png`. Expect `overhangs` to
   warn: a figure has a chin and arms. Slice with tree supports.
3. If it is tall on a small foot (`first_layer` warns), add a brim, or
   set it on a base: `Cylinder` under it, joined with manifold3d.

## What was measured

Thresholds in `cad_check.py` are named constants with their source beside
them. The ones that were measured rather than taken from a rule of thumb,
on 2026-11-30 with Bambu Studio's own P2S 0.20 mm Standard profile:

| Question | Method | Result |
|---|---|---|
| How thin a wall does the slicer print? | sliced fins 0.20 to 1.00 mm thick, read the G-code | 0.40 mm and under: no extrusion at all. 0.42 mm and up: printed, as one line doubled back until 0.8 mm |
| How thin a flat sheet? | sliced shelves 0.05 to 0.40 mm thick | 0.05 mm: nothing. 0.10 to 0.20 mm: one 0.2 mm layer. 0.30 and 0.40 mm: two layers |
| How narrow a slot survives slicing? | sliced slots 0.05 to 0.50 mm wide | 0.05 mm: closed over. 0.10 mm and up: kept at the drawn width (whether plastic then fuses it is not measured) |
| How small a hole survives slicing? | sliced holes 0.3 to 3.0 mm | all kept at the drawn size in the toolpath; closing is a matter of plastic, so the hole limits are rules of thumb |
| Do mid-air verdicts agree with the slicer? | 11 test models sliced; 2 past slices where the slicer had warned | of the test models, the 4 the slicer warned about ("floating cantilever", "floating regions") are the 4 `cad-check` fails, and none of the other 7 fails on overhangs or bodies. Of the past slices, the cantilever fails here too; the "floating regions" on an articulated figure get only an overhang WARN. So a pass here does not replace reading the slicer's warnings |
| Is the filament-change count right? | compared with the slicer's own count on the 29 past multi-colour slices | the 24 printed layer by layer from separate parts: exact on 20, within 1 on 23, never more than 2 out. Wrong for a painted 3MF (28 against the slicer's 136: painted colour is not read) and too high for the 4 printed "by object" |
| How much of each colour shows on prints that were made? | the 76 colours in the 29 multi-colour jobs printed, each measured from ten sides | 73 show 67% or more of their own outline from their best side. Two show 14% and 18%: a dark chamber seen through a smoke detector's vents, which was meant. One shows nothing: a diffuser behind a one-layer skin, facing a hollow. Hence the limits: under a tenth is "barely shows", and nothing in view fails only when the colour is also wholly inside other parts |
| Which past prints does it flag? | the 72 jobs that were printed (61 finished, 11 stopped by a person) | no FAIL on any. A WARN on 27 of the 61 (44%) and on 8 of the 11 (73%). With only 11 that difference could be chance (p = 0.11), and 7 of the 11 were also printed to the end from the identical model, so the shape was not why they were stopped: the record gives a wrong wall count, wet filament, a change of plan and poor sticking. The comments on the thresholds in `cad_check.py` say which prints each was tuned against |
