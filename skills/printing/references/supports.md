# Supports

Summary: when to turn supports on, which interface keys change what the underside lands on, and how to use a second filament as a release layer from `print_slice`.

Everything here was sliced here unless tagged. Test piece: a table, a 30 x 30 x 3 mm top held 12 mm up on an 8 mm post. 0.20mm Standard, Bambu PLA Matte. Without supports it takes 15 min and 3.0 g.

## When

- The slicer warns "floating cantilever", "floating regions" or "large overhangs". Each means supports or a new orientation.
- Try turning the part first (`rotate_x`, `rotate_y`). A support always leaves a mark where it touched.
- `enable_support: true` turns them on. Supports are off in every preset.
- The angle that triggers them is `support_threshold_angle`: 30 at 0.20 mm, 20 at 0.12, 15 at 0.08 (installed preset).

## Normal or tree

| `support_type` | Time added | Support plastic |
|---|---|---|
| `"normal(auto)"` | 2 min 42 s | 3.4 g |
| `"normal(auto)"` with `support_style: "snug"` | 2 min 9 s | 2.8 g |
| `"tree(auto)"` (the preset's type) | 8 min 15 s | 2.4 g |

- Under a flat overhang, normal was faster. Tree used less plastic.
- Bambu says tree suits complex shapes and normal gives a better surface under large flat overhangs (Bambu wiki, "Support").
- Figures and organic shapes: tree. Flat ceilings, shelves, bridges: normal.
- `support_on_build_plate_only: true` keeps supports off the model's own surfaces.
- `"tree(auto)"` already uses the organic style. `support_style: "tree_organic"` gave the identical slice.

## The interface: what the underside sits on

The top of the support is a denser "interface". Four keys shape it.

| Key | Preset | Measured |
|---|---|---|
| `support_top_z_distance` | one layer height | The gap under the part. 0.3, 0.2, 0.1 and 0 each came out exactly |
| `support_interface_top_layers` | 2 | 0, 2 or 3 dense layers. 3 added 13 s and 0.1 g |
| `support_interface_spacing` | 0.5 | Gap between interface lines. 0.5 gave lines 0.88 mm apart, 0.2 gave 0.58, 0 gave a solid sheet |
| `support_interface_pattern` | `"auto"` | `"rectilinear"`, `"concentric"`, `"rectilinear_interlaced"` and `"grid"` all took |

- The underside itself was printed the same way every time: as a bridge at 50 mm/s. The interface keys change what it lands on, not how it is laid.
- A smaller gap gives a flatter underside and a support that is harder to remove (Bambu wiki, "Support": with the same filament "it's not recommended to be set to be 0 but about 0.2").
- A tidier underside in the same filament: `support_interface_top_layers: 3`, `support_interface_spacing: 0.2`, keep the gap at one layer. Cost here: 51 s and 0.45 g.

## A second filament as the release layer

Two plastics that do not stick to each other can touch. Then the gap can be zero and the underside prints on a solid sheet.
This works from `print_slice`. The interface was printed by filament 2 and the rest of the support by filament 1.

```
filaments: [the PLA, {"type": "PETG", "color": "#00AE42"}]
settings: {"enable_support": true, "support_type": "normal(auto)",
           "support_interface_filament": 2,
           "support_top_z_distance": 0, "support_interface_spacing": 0,
           "support_interface_top_layers": 3}
```

| Interface filament | Total time | Total filament | Changes |
|---|---|---|---|
| Same PLA (default interface) | 18 min | 6.4 g | 0 |
| PETG HF | 37 min | 13.2 g | 4 |
| Bambu Support for PLA | 38 min | 13.8 g | 4 |

- It costs four filament changes per supported zone: about 19 minutes and 6 g here.
- **Only the interface.** Putting the whole support in the second filament (`support_filament: 2`) took 60 changes, 2 h 18 and 43 g of waste.
- The slicer gave no warning for PLA at 220 C with PETG at 245 C. The bed stays at the first filament's temperature (55 C).
- Bambu recommends "PETG only as the support interface" for PLA, with zero top distance (Bambu wiki, "Printing guide for using PLA Basic and PETG HF/PETG Basic for support").
- How cleanly PETG releases from PLA on this printer was not printed here.
- The PETG must be in an AMS slot, dry. Plan it with `print_job plan` like any colour.

## Reading the result

- `print_preview` view `supports`: green is support. Look for green on faces people will see.
- Supports: yes or none is in the slice result, with grams.
- Tell the person where the marks will be before they see them.
