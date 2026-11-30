# Visible faces: seams, scarf seams, ironing, wall order

Summary: the keys that change how an outside face is laid down, which of them really take effect in this Bambu Studio, and the time each adds.

Everything here was sliced here unless tagged otherwise. Nothing was printed, so "looks better" is never claimed from these tests.

## Where the seam goes

`seam_position` takes `"aligned"` (default, one line up the part), `"back"`, `"nearest"` or `"random"`.

- Use `"back"` when the part has a back nobody sees.
- On a box, `"aligned"` usually lands the seam on a corner. User reports. Check the `seams` view.
- `"random"` scatters it. Bambu's wiki names random seams as the usual cause of dots on the surface (Bambu wiki, "Seam" print quality page).
- Check with `print_preview` view `seams` before showing anyone.

## Scarf seam: it needs two keys

A scarf seam ramps the start and end of each outer loop so the seam is a taper, not a step.

**What does not work:** `seam_slope_type: "all"` alone. The value shows in the G-code, `has_scarf_joint_seam` reads 1, and the toolpaths have no ramp at all. The older note in this folder said this was enough. It is not.

**What works** (ramped moves found in the outer wall of every layer):

```
{"override_filament_scarf_seam_setting": true, "seam_slope_type": "external"}
```

| Key | Effect |
|---|---|
| `seam_slope_type: "external"` | Outer contours only. A tube got 20 mm of ramp per layer |
| `seam_slope_type: "all"` | Contours and holes. The same tube got 40 mm per layer |
| `seam_slope_conditional: true` (default) | Skips loops with a sharp corner. A cube got no scarf, a cylinder did |
| `seam_slope_conditional: false` | Scarf everywhere, the cube too |
| `seam_slope_inner_walls: false` | Outer wall only. Default ramps the inner walls as well |
| `seam_slope_min_length: 20` | Longer ramp. Default 10 mm |

- The other route is the filament key `filament_scarf_seam_type: "external"` (or `"all"`), with no override. It gave the same toolpaths.
- No P2S filament preset turns scarf on. All 74 ship with `none`. Installed preset.
- Cost: 1.6% on a 30 mm cylinder, 4% on a tube with `"all"`.
- Bambu says scarf seams "in most cases can reduce the visibility of seams", and that they are skipped on steep overhangs (Bambu wiki, "Seam settings" and the 1.9.1 release notes). The 1.10.1 release notes say scarf seam is "temporarily disabled by default" (Bambu Studio release notes).
- Use it on round, smooth parts where a seam line would show: vases, domes, cylinders. Leave it off for boxes.

## Ironing

Ironing runs the hot nozzle over a finished top face again with very little plastic.

| `ironing_type` | What gets ironed | Added on a 60 x 40 mm plaque |
|---|---|---|
| `"no ironing"` (default) | Nothing | 0 |
| `"topmost"` | Only the highest face of the part | 22 s when raised letters were the highest thing. 8 min 44 s on a plain plaque |
| `"top"` | Every top face: the field, letter tops, floors of engraving | 8 min 40 s |
| `"solid"` | Every solid layer | 61 min. Never use it |

- **A flat face with raised text needs `"top"`.** `"topmost"` irons only the letter tops and leaves the field.
- Time is about 22 s per cm² of top face at the defaults. It was the same on Standard and High Quality.
- The defaults are `ironing_flow: "10%"`, `ironing_spacing: 0.15`, `ironing_speed: 30`, `ironing_inset: 0.21`. Installed preset.
- `ironing_spacing: 0.25` cut the added time to 5 min 17 s. `0.1` raised it to 12 min 56 s.
- `ironing_speed: 60` cut it to 4 min 36 s. `15` raised it to 17 min.
- `ironing_flow: "15%"` put 50% more plastic in the same passes. Time unchanged.
- `ironing_direction` is an angle added to the top surface lines. The default 45 gave lines at 90 degrees.
- Bambu warns that ironing can clog the hotend with PLA, PETG and TPU, and only helps flat tops (Bambu wiki, "Ironing"). Start with the defaults.
- With `"top"`, the floor of engraved text was ironed too (the 2.4 mm level of the plaque).

## Wall order and precise wall

| Key | Result |
|---|---|
| `wall_sequence: "inner wall/outer wall"` (default) | Inner then outer |
| `wall_sequence: "outer wall/inner wall"` | Outer first |
| `wall_sequence: "inner-outer-inner wall"` with `wall_loops: 3` | Inner, outer, then the wall next to it |
| `precise_outer_wall: true` | Outer and inner wall centres 0.435 mm apart, up from 0.392. The walls no longer overlap |
| `is_infill_first: true` | Infill before walls |

- **`precise_outer_wall` only works with the default order.** With either other order the slicer warned "Precise outer wall will be ignored unless the order of walls is set to inner/outer".
- Bambu says inner then outer is better on overhangs, and outer first can show the seam more (Bambu wiki, "Bambu Studio advanced quality settings").
- For a part that must fit another part, `precise_outer_wall: true` is the one to try. App help text: "Improve shell precision by adjusting outer wall spacing".

## Top surfaces

- The presets use `top_surface_pattern: "monotonicline"` and `top_one_wall_type: "all top"`. Installed preset.
- 0.20 Standard has 5 top layers and 3 bottom layers. 0.12 High Quality has 5 and 5. 0.08 has 9 and 7. Installed preset.
- White and yellow show infill through thin tops. Add `top_shell_layers`. User reports.
