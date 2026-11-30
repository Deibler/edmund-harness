# Print defects: symptom, cause, fix

Summary: for each common flaw, the likely cause, the setting or design change to try, and whether the chamber camera can show it.

How to read this file:

- **Nothing here was printed and compared.** Causes are from Bambu's wiki where a page is named, otherwise user reports. Each fix names a key that was accepted and took effect in a slice here; the file in the last column has the numbers.
- **Camera** is reasoning, not a test. The camera is 1080p and sees the whole 256 mm plate, so one pixel covers at least 0.15 mm. Anything under about 1 mm cannot be judged from a frame. "Yes" means big enough to see. Always look (`printer_camera`) before naming a cause.

## While it prints

| Symptom | Likely cause | Try | Camera | More |
|---|---|---|---|---|
| Loose strands, a nest of filament | The part came off the plate, or an overhang printed in air. First-layer adhesion is the most common cause (Bambu wiki, "Troubleshooting Spaghetti in 3D Printing") | Wash the plate. `brim_type: "outer_only"`, `brim_width: 5`. `enable_support: true` for the overhang | Yes | `first-layer.md`, `supports.md` |
| First layer will not stick, or drags | Dirty plate, wrong plate in the slice, bed too cool (Bambu wiki, "Printed Model Warping: Causes and Solutions") | Wash with dish soap. Slice for the real plate. `textured_plate_temp_initial_layer: 65`. `initial_layer_speed: 30` | Yes | `first-layer.md` |
| A corner lifts | Shrinkage as the part cools. Fans too high, cold room (same wiki page) | Brim. `close_fan_the_first_x_layers: 3`. Hotter first layer. Round sharp corners in the design | Only a large lift | `first-layer.md` |
| The whole print steps sideways at one height | Nozzle hit a curled edge, or something blocked the head (Bambu wiki, "Layer Shift: Causes and Solutions") | Tell the approver. Next time support or re-orient the overhang that curled | Yes | `supports.md` |
| A thin tip or small tower goes soft and lumpy | Layers too short to cool. "Commonly a problem when printing very small objects" (Bambu wiki, "Overheated layers, droopy prints: Causes and Solutions") | `copies: 2` to `4` and `slow_down_layer_time: 12` | Only when bad | `cooling.md` |
| Popping, bubbles, sudden strings | Wet filament (Bambu wiki, "Beginner's Guide to Filaments Usage") | Dry it | Strings only when heavy | `calibration.md` |

## On the finished part

| Symptom | Likely cause | Try | Camera | More |
|---|---|---|---|---|
| Fine hairs between parts of the print | Wet filament first, then nozzle too hot (Bambu wiki, "Stringing and oozing") | Dry it. `nozzle_temperature` down 5 to 10 C | No | `calibration.md` |
| A line or row of dots up the side | The seam. Random seams are the usual cause of dots (Bambu wiki, "Seam") | `seam_position: "back"`. On round parts add a scarf seam, which needs two keys | No | `surfaces.md` |
| Ripples after corners, uneven shine on walls | Speed and acceleration (user reports). Bambu's own advice for ringing is belts and vibration calibration (Bambu wiki, "Possible Printing Problems") | The display finish: outer wall 60 mm/s and 2000 mm/s² in place of 200 and 6000 | No | `quality.md` |
| Bands of different gloss on a wall | Layers of different length print at different speeds once the cooling rule slows the short ones (user reports) | The display finish. Or `cooling_slowdown_logic: "consistent_surface"` | No | `cooling.md` |
| Small text missing, or letters filled in | Strokes under 0.4 mm are dropped by classic walls. Arachne widens them to 0.39 mm | Bigger or bolder text. `wall_generator: "arachne"`. The 0.2 nozzle as a last resort | No | `detail.md` |
| The bottom edge flares out | Elephant foot | `elefant_foot_compensation: 0.2`. Lower the first-layer bed temperature | No | `first-layer.md` |
| Rough, sagging underside | Overhang without support, or support too far below | `enable_support: true`. `support_interface_top_layers: 3`, `support_interface_spacing: 0.2` | No, it faces down | `supports.md` |
| Support will not come off | Gap too small for the same filament | `support_top_z_distance: 0.2` or more. Or a PETG interface under PLA | No | `supports.md` |
| Gaps or thin lines in the top face | Flow a little low, or a partial clog (Bambu wiki, "Common print quality problems and solutions") | `top_shell_layers: 5` or more. A person can calibrate flow ratio | Only when severe | `calibration.md` |
| Top face shows the lines, not smooth | Normal for a top face | `ironing_type: "top"` | No | `surfaces.md` |
| Infill pattern shows through walls or top | Thin shells, light colour (user reports) | `wall_loops: 3`, more `top_shell_layers` | No | |
| Missing lines, weak walls | Clog, wet filament, or printing faster than the filament melts (Bambu wiki, "Under-Extrusion") | `filament_max_volumetric_speed` lower. Dry it | Only when severe | `calibration.md` |
| Colours smeared into each other after a change | Purge too small for that colour pair | `flush_multiplier` back to 1 or higher | No | `multicolor.md` |
| A colour is missing altogether | `flush_into_objects` was set, or a filament was mapped to the wrong slot | Remove that key. Check the `filament` view | Yes | `multicolor.md` |
| Holes too tight, parts do not fit | Holes print small (user reports) | `xy_hole_compensation: 0.1`. `precise_outer_wall: true` | No | `surfaces.md` |

## After any failure

1. Look at the last camera frame and the timelapse. Say what is visible, not what is likely.
2. Check `printer_status` for an error code. A code beats a guess.
3. Change one thing for the next attempt, and say which.
4. Save what failed and what fixed it to the person's memory.
