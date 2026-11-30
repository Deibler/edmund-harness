# First layer, adhesion and elephant foot

Summary: what every preset does on the first layer, the keys that change it, and how elephant foot compensation behaves, all read back from G-code.

Everything here was sliced here unless tagged. Test piece: a 30 x 30 x 5 mm square, Bambu PLA Matte, textured PEI.

## What the presets do

| | 0.4 nozzle, every preset | 0.2 nozzle presets |
|---|---|---|
| First layer height | 0.2 mm | 0.1 mm |
| First layer line width | 0.5 mm | 0.25 mm |
| First layer walls | 50 mm/s | 40 mm/s |
| First layer fill | 105 mm/s | 50 mm/s |
| Part fan | off on layer 1, on from layer 2 | same |
| Bed, PLA on textured PEI | 55 C for every layer | same |
| Elephant foot compensation | 0.15 mm | 0.15 on 0.10mm Standard, 0 on 0.08mm High Quality and 0.12mm Balanced Quality |

Installed preset, confirmed in the G-code. The first layer is the same on Standard and High Quality, at every layer height.
The start sequence also shifts the nozzle height by 0.01 to 0.02 mm for the textured plate (installed preset, start G-code).

## Elephant foot

The first layer is squashed and spreads outward. That flare is elephant foot.
`elefant_foot_compensation` pulls the first layer's outline inward to make room.

| Value | First layer outline, per side |
|---|---|
| 0 | 0.04 mm inside the layers above (the wider first line only) |
| 0.15 (preset) | 0.19 mm inside |
| 0.3 | 0.34 mm inside |

- The key works as written: the value is mm per side.
- Leave 0.15 for normal parts.
- Parts that must sit flush or slide into a slot: check the bottom edge on the first print, then raise toward 0.2 if it flares. Bambu's method is to print at 0 and measure bottom against top (Bambu wiki, "Elephant foot compensation").
- Bambu notes a gap between brim and part "is usually caused by" this compensation (same page).
- The 0.2 nozzle fine presets ship with 0. Set `elefant_foot_compensation: 0.1` on them if a fitted part flares. Not printed here.
- Bambu says high bed temperature with PLA can add elephant foot (Bambu wiki, "Bambu Lab Textured PEI Plate Troubleshooting Guide").

## Keys that change the first layer

| Goal | Key and value | Measured |
|---|---|---|
| Stick better: slower | `initial_layer_speed: 30`, `initial_layer_infill_speed: 60` | Walls 30, fill 60 mm/s. 8 s longer on the square |
| Stick better: hotter bed for layer 1 | `textured_plate_temp_initial_layer: 65` | Bed 65 C, then 55 C from layer 2 |
| Stick better: brim | `brim_type: "outer_only"`, `brim_width: 5` | 1.35 m of brim, 29 s |
| Easier brim removal | `brim_object_gap: 0.1` (preset) | |
| No brim at all | `brim_type: "no_brim"` | The preset is `"auto_brim"`, which added none to this square |
| Fan off longer | `close_fan_the_first_x_layers: 3` | Fan first on at layer 4 |
| More squish | `initial_layer_flow_ratio: 1.05` | 5% more plastic in the first layer |
| Thicker first layer | `initial_layer_print_height: 0.3` | 0.3 mm first layer |
| A raft under a tiny part | `raft_layers: 3` | Accepted. One past job used it for a 4 g part |
| One wall on layer 1 | `only_one_wall_first_layer: true` | Inner wall gone from layer 1 |
| Skirt | `skirt_loops: 2` | Preset is 0 |

- Bambu's range for textured PEI is 55 to 65 C, with an 8 to 10 mm brim when adhesion is weak (Bambu wiki, "Bambu Lab Textured PEI Plate Troubleshooting Guide").
- For PLA, PETG and TPU Bambu suggests no fan for the first 3 layers against warping (Bambu wiki, "Printed Model Warping: Causes and Solutions").
- Wash the plate with dish soap and water. No acetone (Bambu wiki, "Bambu Lab Textured PEI Plate Cleaning Guide").

## The plate must match

The slice carries the plate type. A different plate changes bed temperature and first layer height.

| Plate in the slice | Bed for PLA Matte |
|---|---|
| Textured PEI | 55 C |
| Smooth PEI (High Temp Plate) | 55 C |
| Cool Plate SuperTack | 40 C |

If the plate on the bed is not the one in the slice, slice again for the real plate.

## Small footprints

- A tall part on a small base tips over. Add a brim. Look at `print_preview` view `first_layer`.
- Text and fine detail on the first layer print squashed. Put the detailed face up, or accept the plate texture on it.
- Face-down text takes the plate texture. Compensation moves each first-layer edge 0.15 mm, so an engraved stroke is 0.3 mm wider on layer 1 than on layer 2. Engrave at least two layers deep (0.4 mm).
