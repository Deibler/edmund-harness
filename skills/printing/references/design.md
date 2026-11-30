# Designing for print

Design, check, look, then slice. The check takes a few seconds and catches
what the slicer will not tell you until the part is on the plate, or never:
a wall too thin to exist, a part that tips, colours that overlap, a name
whose letters fuse.

## The loop

1. Write the design as a script and run it with the shared CAD
   environment, `~/.edmund/cad/bin/python` (build123d, trimesh,
   manifold3d, shapely and the rest: `cad-kit.md`). Millimetres, Z up, the
   plate at z = 0, modelled the way up it will print.
2. Export each colour as its own STL in one coordinate frame. A single STL
   has no colour.
3. `~/.edmund/cad/bin/cad-check part.stl other.stl:2 --out check`. Read
   every WARN and FAIL. A FAIL will not print as drawn: change the design.
   A WARN is a decision: often a slicer setting (supports, a brim), and
   something to tell the person if it will show.
4. Open `check/views.png` and `check/flags.png` and look. Does it look like
   the thing? Count the repeated parts. `blind_check` describes a picture
   cold if you want a second opinion.
5. Only then `print_slice`, with the same parts list, and read the preview
   (`preview.md`). For a designed part, send the person a view of the
   model in its colours before the sliced view (`SKILL.md`).

```python
from build123d import *

# A cable clip: a C that prints lying on its side, with a screw hole.
T, W = 2.4, 10                                      # wall, width
ring = Circle(7) - Circle(7 - T) - Rectangle(8, 5, align=(Align.CENTER, Align.MAX))
tab = Pos(0, 7 - T / 2) * Rectangle(8, T + 8, align=(Align.CENTER, Align.MIN))
clip = extrude(ring + tab, W)
clip -= Pos(0, 7 + T / 2 + 4.5, W / 2) * Rot(0, 90, 0) * Cylinder(1.75, 12)
export_stl(clip, "clip.stl")
```

```bash
~/.edmund/cad/bin/cad-check clip.stl --out clip_check --strict
```

## Which tool for which shape

| Shape | Use | Recipe in cad-kit.md |
|---|---|---|
| Mechanical: brackets, holders, clips, boxes, anything with fillets or a fit | build123d | Cookbook |
| Flat: ornaments, signs, stencils, badges, anything cut from a sheet | shapely outlines pulled up with manifold3d; text from build123d | Outlines first |
| A logo or picture in colours | `logo-to-parts` | A logo or picture |
| Soft and sculpted: animals, figures, rocks | a field and marching cubes, manifold3d hulls, or Blender with no window | Organic shapes |
| Someone else's mesh, or a generated one | `mesh-repair`, then check it | Mesh repair |

Do not build a mesh by listing triangles: one wrong index is a hole, and
nothing tells you. The tools above make closed solids, and `cad-check`
measures whether what you ended up with is one.

## Rules, with the numbers the check uses

Line width 0.42 mm, layers 0.2 mm, bed 256 x 256 x 256 mm: Bambu's own
P2S profile for the 0.4 mm nozzle.

- **Walls.** 0.8 mm or more (two lines); 1.2 mm for anything that takes a
  load. Under 0.42 mm the slicer prints nothing at all: measured, a 0.40 mm
  fin produced no extrusion and a 0.42 mm one did. Between the two it is
  one line doubled back, which holds its shape and snaps.
- **Flat sheets** are whole layers: 0.2, 0.4, 0.6 mm. A 0.3 mm sheet
  prints 0.4 mm thick; one under 0.1 mm may not print.
- **Overhangs.** Up to 45 degrees from vertical prints clean. Past 60 it
  droops without support. A flat ledge up to 1 mm out is a lip and is
  fine (a snap hook); past 2 mm it sags; at 5 mm it is printed onto air.
  Turn a flat ceiling into a 45 degree chamfer, or re-orient.
- **Nothing starts in mid-air.** The lowest point of every feature needs
  something under it or beside it in the same layer. The slicer's
  "floating regions" and "floating cantilever" warnings are this.
- **Bridges.** A flat ceiling held at both ends: 25 mm clean, sagging
  beyond, hopeless past 60 mm.
- **Bottom edges.** Chamfer them (0.4 to 1 mm), never fillet: a fillet on
  the plate starts as an overhang at its flattest.
- **Holes.** Vertical holes print about 0.2 mm small: draw them that much
  over. Under 1.5 mm they need clearing with a pin. A round hole on its
  side is fine to 10 mm; larger, give it a pointed (teardrop) top.
- **Fits.** 0.2 mm per side for a sliding fit, 0.3 to 0.4 mm for a joint
  printed in place, 0.1 mm for a press fit (test first). A gap under
  0.2 mm between two walls fuses; under 0.1 mm the slicer closes it itself.
- **Text.** Strokes 0.6 mm or more, the gaps inside and between letters
  0.4 mm or more, raised or sunk 0.6 to 1 mm. That means bold fonts and
  letters about 5 mm tall or more. On a top face text is crisp; on an
  upright face it is stepped by the layers. These are comfortable sizes.
  The smallest that survive slicing, per nozzle and wall generator, were
  measured and are in `detail.md` (strokes under 0.4 mm are dropped by the
  default walls; `finish: "detail"` keeps them).
- **Standing up.** The centre of mass must be over the footprint. A part
  more than five times as tall as its foot is wide, or one a 10 degree lean
  would tip, wants a wider foot, a brim (`brim_type: "outer_only"`), or to
  be laid down.
- **Hanging loops.** A ring 2 mm wide or more round a hole of 3 mm or
  more, overlapping the body by 2 mm, the full thickness of the part.
- **Orientation.** The largest flat face on the plate. Layers pull apart
  far more easily than they break across: lay a hook, clip or bracket on
  its side so each layer is the whole profile. The face people will see
  goes up or sideways, never onto supports.
- **Strength** comes from walls and orientation before infill.
- **Size.** Bigger than the bed: split it and join with pins or dovetails.

## Colour costs layers, not volume

On the AMS every change of colour is a purge and about a minute. What a
colour costs is the number of layers it shares with another colour.
`cad-check` counts the changes the way the slicer will: on 24 past
slices made from separate parts it was exact on 20 and never more than
two out.

- **Raised colour** (lettering standing on a plate): one change in the
  whole print.
- **Inlaid colour** in a flat face, 0.6 mm deep: three layers, so three
  changes per extra colour. This is the usual choice for a flat, smooth
  face.
- **Face down**: the same inlay in the first three layers, mirrored, so
  the face prints against the plate.
- **Colour up a wall** changes on every layer: a 30 mm stripe is 150
  changes. 25 changes earns a warning and 100 a FAIL: redesign so the
  colour lies in a flat face, or print it as a separate piece that clips
  or glues on.
- Cut each colour out of the others (`base - inlay`): every point belongs
  to one part, and the parts touch with no clearance. `color_fit` checks.
- Every colour must reach a face: flush in the top, in the first layers of
  a face-down print, or standing on the surface. One layer of another
  colour over it hides it. A colour sealed inside another costs its
  filament and its changes and shows nowhere, and no other check notices:
  `color_visible` fails it and says how far under which side it is. It
  warns when a colour shows under a tenth of its outline, or only into a
  hollow, so a core or a diffuser is something you decided.
- Four colours at most: one AMS. A fifth cannot be swapped in mid-print.

## Before showing a design

- `cad-check` is clean, or every WARN is one you can explain.
- You have looked at `views.png` and it looks like the thing, from the
  back and from underneath as well.
- It is sliced, and the preview is read (`preview.md`).
- You know the time and the grams before you promise anything.
