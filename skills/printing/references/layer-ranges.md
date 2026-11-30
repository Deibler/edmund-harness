# Different layer heights in one print

Summary: how to print part of a model with finer layers, or other settings, between two heights. There is no `print_slice` option for it yet; a project file carries it.

Everything here was sliced here. Test piece: a 20 mm block with a cone on top, 20 mm tall in all.

## What it buys

| Slice | Time | Layers |
|---|---|---|
| All at 0.20 mm | 14 min 46 s | 100 |
| Bottom 10 mm at 0.20, top 10 mm at 0.08 | 19 min 27 s | 175 |
| All at 0.12 mm (High Quality) | 20 min 17 s | 166 |
| All at 0.08 mm (High Quality) | 26 min 47 s | 249 |

Fine layers only on the sloped half cost 32% more than coarse everywhere, and 27% less than fine everywhere.
Use it for a dome, a face, a shallow slope or a curved lid on an otherwise plain part.

## Recipe that works with today's tools

A project file (3MF) can hold a list of height ranges. The slicer honours it.

1. `print_slice` with `mode: "project"` and the model. It writes an editable `.3mf` and slices nothing.
2. In the sandbox, make a folder `Metadata` beside the file, with `layer_config_ranges.xml` in it:

```
<?xml version="1.0" encoding="utf-8"?>
<objects>
 <object id="1">
  <range min_z="10" max_z="20">
   <option opt_key="layer_height">0.08</option>
  </range>
 </object>
</objects>
```

3. Add it to the project: `zip project.3mf Metadata/layer_config_ranges.xml` (run in the folder that holds both).
4. `print_slice` with `model` set to that `.3mf`, same filaments and `quality` as before.
5. Check it took: the layer count rises, and `print_preview` view `layer` shows thinner layers in the range.

Rules:

- `id` is the object's number in the project, counting from 1. A single model is 1.
- `min_z` and `max_z` are mm from the plate.
- Two ranges on one object worked (0.24 mm below 10 mm, 0.08 mm above). Keep ranges from overlapping.
- Heights from 0.08 to 0.28 mm are allowed on the 0.4 nozzle (installed preset, `min_layer_height` and `max_layer_height`).
- A range can carry other keys too. `<option opt_key="outer_wall_speed">30</option>` slowed the outer wall to 30 mm/s inside the range only. One past job arrived from MakerWorld with a range like this.
- Do not use it with tree supports (Bambu wiki, "Variable Layer Height": "not supported with organic tree supports").

## A smooth ramp

A second file gives a height that changes gradually, like the app's adaptive layer tool.
Name it `Metadata/layer_heights_profile.txt` and add it the same way. One line per object:

```
object_id=1|0;0.2;10;0.2;12;0.16;15;0.12;18;0.08;20;0.08
```

The numbers are pairs: a height above the plate in mm, then the layer height wanted there.
The slicer interpolates between pairs. This line gave 138 layers running from 0.20 down to 0.08 mm, in 16 min 44 s.
It needs at least three pairs (Bambu Studio source).

## What the slicer itself accepts

The command line's assemble list also takes `height_ranges` on an object, and `print_params` for per-object settings. Both sliced correctly here.
`print_slice` does not pass them through yet. The project file route above is the one to use.
