# Settings: where to start

Summary: how `print_slice` settings work, what each preset really does, and which file to open for each goal. Open this first, then one focused file.

## How a setting reaches the slicer

`print_slice` takes `quality` (the layer height), `finish` (how much care the walls get: `quality.md`) and `settings` (any key with a value).
A key goes to the process preset, or to every filament when it is a filament key.
After slicing, each key is read back from the G-code. A key that did not take is listed as NOT APPLIED.

Values are strings like the app's (`"25%"`, `"tree(auto)"`), numbers or booleans.

Four traps, all sliced here:

- **A key can be echoed and still do nothing.** `seam_slope_type: "all"` alone shows in the G-code and adds no scarf seam. `print_slice` adds the second key it needs and says so. See `surfaces.md`.
- **`flush_into_objects: true` removes the colours.** A two colour tile printed in one colour, with no warning. `print_slice` refuses it. See `multicolor.md`.
- **A colour can vanish for other reasons.** When a design gives a part a filament and the slice prints nothing with it, the result says COLOR DROPPED. Do not print that file.
- **A wrong word is ignored, a wrong number fails.** `seam_position: "rear"` was reported as NOT APPLIED and the default was used. `wall_loops: "three"` failed the slice.
- **Printer keys work too.** `retraction_length` and `z_hop` took effect through `settings`. Leave them alone without a reason.

## Where these notes come from

Every line that recommends something says where it comes from:

| Tag | Means |
|---|---|
| sliced here | Sliced on this Mac with Bambu Studio 2.8.2 on 2026-11-30, and read from the G-code. About toolpaths, time and grams. |
| installed preset | Read from the preset files inside the installed app. |
| app help text | The setting's own description in Bambu Studio's source for this version. |
| Bambu wiki (page) | From Bambu's wiki. The pages would not open from this Mac, so these lines come from search excerpts of the named page. Check the page before quoting it. |
| user reports | Commonly reported. Not measured here. |

**Nothing was printed for these notes.** A slice shows what the printer is told to do. How a surface looks afterwards was not measured. Where a note says a finish "looks better", it is Bambu's claim or a user report, and it says so.

## The presets (0.4 mm nozzle)

`quality` picks the layer height and `finish` picks the family. With `finish: "fast"`:

| `quality` | Preset used | Layer | Outer wall | Outer wall acceleration |
|---|---|---|---|---|
| `draft` | 0.24mm Standard | 0.24 | 200 mm/s | 5000 |
| `standard` (default) | 0.20mm Standard | 0.20 | 200 mm/s | 6000 |
| `balanced` | 0.16mm Standard | 0.16 | 200 mm/s | 5000 |
| `fine` | 0.12mm High Quality | 0.12 | 60 mm/s | 2000 |
| `extra_fine` | 0.08mm High Quality | 0.08 | 60 mm/s | 2000 |

Installed preset. Bambu calls Standard "prioritizing speed" and High Quality "prioritizing print quality".

- `finish: "display"` or `"detail"` uses the High Quality preset at the same layer height (60 mm/s outer walls, 2000 acceleration) from 0.20 mm down. There is none at 0.24. See `quality.md`.
- Every P2S preset uses `wall_generator: "classic"`. Installed preset. `finish: "detail"` switches to Arachne.
- `nozzle: "0.2"` slices for the 0.2 mm nozzle while the 0.4 is fitted, to compare times before asking a person to swap. That file does not start until the nozzle matches. See `detail.md`.
- The speed in the G-code is often lower than the preset. Generic PLA is capped at 159 mm/s on outer walls by its flow limit (12 mm³/s). Small layers are slowed to 20 mm/s for cooling. Sliced here.
- Every print starts with about 6.7 minutes of calibration and heating in the estimate (403 s). Sliced here.

## What to reach for, by goal

| Goal | Do this | Details |
|---|---|---|
| A gift, ornament or anything looked at closely | `finish: "display"` | `quality.md` |
| Raised text, thin strokes, logos | `finish: "detail"` and the size rules | `detail.md` |
| Small engraved text | `finish: "display"` (classic walls keep letter islands that Arachne loses) | `detail.md` |
| Text too small for the 0.4 nozzle | Slice with `nozzle: "0.2"` to get the time, then ask a person about fitting it. It costs 3.7 to 5.3 times the time | `detail.md` |
| Smooth flat top | `ironing_type: "top"`. About 22 s per cm² of top face | `surfaces.md` |
| Hide the seam | `seam_position: "back"`, or a scarf seam with two keys | `surfaces.md` |
| A small or thin part that goes soft | Print 2 to 4 copies and raise `slow_down_layer_time` | `cooling.md` |
| Fewer grams wasted on colour changes | Put colour in few layers. Then `flush_multiplier` | `multicolor.md` |
| Overhangs | `enable_support: true`, then the interface keys | `supports.md` |
| Stays stuck, flat bottom, clean edges | Brim, first layer temperature, elephant foot | `first-layer.md` |
| Fine layers only where the shape needs them | Height ranges in the project file | `layer-ranges.md` |
| Something looks wrong on a print | Symptom table | `defects.md` |
| Is the printer tuned, is the filament dry | What the printer does itself | `calibration.md` |
| Strength | `wall_loops: 4`, `sparse_infill_density: "30%"`, `sparse_infill_pattern: "gyroid"`, `top_shell_layers: 5`, `bottom_shell_layers: 4`. User reports that walls add more than infill | |
| Light and fast, decor only | `wall_loops: 2`, `sparse_infill_density: "10%"`, `sparse_infill_pattern: "lightning"` | |
| Vase | `spiral_mode: true`. One wall, no top, one part | |
| Rough texture | `fuzzy_skin: "external"` | |
| Hole or outside size off by a little | `xy_hole_compensation: 0.1` grows holes, `xy_contour_compensation: -0.05` shrinks the outside. App help text | |
| One part finished before the next starts | `print_sequence: "by object"`. Only short parts that clear the toolhead | |

All keys in this table were accepted with these values. Sliced here.

## Every key: `setting-keys.tsv`

`setting-keys.tsv` lists all 571 keys this Bambu Studio accepts.
Do not read it whole. Search it:

```
grep -i "ironing" skills/printing/references/setting-keys.tsv | cut -f1-5
```

Columns: `key`, `default` (P2S, 0.4 nozzle, 0.20mm Standard, Generic PLA, textured PEI), `kind`, `label` (the name in the app), `values_or_unit`, `help`.

- `kind` is `process`, `filament`, `machine`, `project`, or `internal` (written by the slicer, not a setting).
- A filament default of `nil` means "use the printer's value".
- How it was made: keys and defaults come from the G-code of a 20 mm cube sliced here with stock presets. Kind, label, allowed values and help come from Bambu Studio's source at the tag of the installed version (v02.08.02.61), checked against the installed preset files and the installed program.
- `print_settings` searches the same defaults by key name. The file adds the meaning and the allowed values.
- Licence: the `label`, `values_or_unit` and `help` columns are Bambu Studio's own text, copyright Bambu Lab, from github.com/bambulab/BambuStudio. `setting-keys.tsv` is passed on under Bambu Studio's licence, AGPL-3.0, and not under this repository's.

## Rules of thumb

- Change one or two things, slice again, and read what moved.
- Read the NOT APPLIED line and every warning. Then check the toolpaths show the change. Echoed is not applied.
- Scaling a model does not scale clearances, threads or snap fits. User reports.
- A long structural print pays most for a slower finish: 6 h 13 min became 11 h 19 min. Sliced here.
