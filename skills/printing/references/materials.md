# Materials

Summary: what each filament's installed profile sets (temperatures, flow limit), what each material is good and bad at, plates, and colour.

The slicer picks the profile from the spool's RFID id, else the Generic profile for the material.
Override only with a reason. Tags are explained in `settings.md`.

## What the installed profiles set (P2S, 0.4 nozzle)

| Filament | Nozzle | Bed, textured PEI | Flow limit | Notes |
|---|---|---|---|---|
| Bambu PLA Basic | 220 C | 55 C | 21 mm³/s | |
| Bambu PLA Matte | 220 C | 55 C | 22 mm³/s | |
| Bambu PLA Silk, Silk+ | 230 C | 55 C | 12 mm³/s | Slower than Basic |
| Generic PLA (no tag) | 220 C | 55 C | 12 mm³/s | Outer walls top out at 159 mm/s (sliced here) |
| Bambu PLA-CF | 230 C | 55 C | 15 mm³/s | No 0.2 nozzle profile |
| Bambu PETG HF | 245 C | 70 C | 21 mm³/s | Fan 30 to 60% |
| Bambu PETG Basic | 250 C | 70 C | 15 mm³/s | |
| Generic PETG | 255 C | 70 C | 12 mm³/s | |
| Bambu TPU 95A | 230 C | 35 C | 3.6 mm³/s | Very slow by design |
| Bambu TPU for AMS | 230 C | 35 C | 18 mm³/s | |
| Bambu ABS | 270 C | 90 C | 16 mm³/s | |
| Bambu ASA | 270 C | 100 C | 18 mm³/s | |
| Generic PC | 280 C | 100 C | 16 mm³/s | |
| Generic PA (nylon) | 260 C | 100 C | 12 mm³/s | |
| Bambu Support for PLA | 220 C | 55 C | 12 mm³/s | For support interfaces: `supports.md` |

Installed preset. The flow limit caps real speed: 12 mm³/s came out as 159 mm/s for a 0.42 mm wide, 0.2 mm tall line (sliced here).

## What each is for

User reports and general practice, not measured here.

| Material | Good for | Watch out for |
|---|---|---|
| **PLA** (Basic, Matte) | Almost everything decorative. Stiff, crisp detail, easy | Softens near 55 C: no car dashboards, no dishwasher, no hot drinks |
| **PLA Silk, Galaxy, Marble** | Looks | Weaker between layers. Silk shows every flaw |
| **PLA-CF** | Stiff matte parts | Abrasive (fine on this hardened nozzle), brittle |
| **PETG** | Functional parts, outdoors, water | Strings when wet. Sticks too well to smooth PEI: use glue stick there |
| **TPU** (85A to 95A) | Flexible: bumpers, gaskets, feet | Feed anything softer than 95A from the external spool. Slow |
| **ABS, ASA** | Heat and sun (ASA outdoors), tough | Warps without a hot chamber. This chamber is not heated: keep parts small, add brim, close the door. Fumes: ventilate |
| **PC, PA, PA-CF** | Engineering | Must be very dry. The AMS dryer is not hot enough for them (`calibration.md`). Warps |
| **PVA, BVOH** | Dissolvable support | Soaks up water in minutes. Keep sealed |

## Plates

- **Textured PEI** (the default here): PLA, PETG, TPU, ABS and ASA stick. Parts release when cool. The bottom takes the texture. Wash with dish soap and water, no acetone (Bambu wiki, "Bambu Lab Textured PEI Plate Cleaning Guide").
- **Smooth PEI**: glossy bottom. PETG can bond too hard: glue stick as a release layer (user reports).
- **Cool Plate SuperTack**: PLA at a 40 C bed (sliced here). Not for PETG (user reports).
- If the plate in the slice is not the plate on the bed, the bed temperature and first layer are wrong. Ask when unsure. The printer's plate check also warns. See `first-layer.md`.

## Moisture

Wet filament pops, strings and prints weak. PETG, TPU, nylon, PC and PVA take up water fastest (user reports).
Drying temperatures, what the AMS 2 Pro can reach, and the signs of wet filament are in `calibration.md`.
Drying is started at the printer or in Bambu Handy, not by Edmund.

## Colour

- Bambu spools report their exact colour by RFID. Other spools carry whatever colour was set by hand on the AMS.
- Silk and matte of the "same" colour look different. Say so before substituting.
- White and yellow need more walls and top layers to hide infill (user reports).
- Going from a dark colour to a light one purges up to 3.5 times as much as the reverse (sliced here, `multicolor.md`).
