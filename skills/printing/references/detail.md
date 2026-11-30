# Small text and thin features

Summary: the smallest strokes, letters and depths each nozzle and wall generator will print, measured from G-code, and when to ask a person to fit the 0.2 mm nozzle.

## How this was measured

A coupon with bars, slots and the word "Ra8" in Arial Bold and Arial Regular was sliced 13 ways.
For every stroke, the area the nozzle covers was compared with the model, layer by layer.
"Printed" means at least 80% of the stroke is covered. "Readable" also needs the holes in letters to be no more than 20% filled.
Sliced here. This is what the slicer will attempt. Nothing was printed, so stringing, droop and blobs are not in these numbers.

Letter size here is cap height: the height of a capital letter in mm.
Arial Bold strokes are 20% of the cap height. Arial Regular strokes are 13%.

## Raised text on a top face

| Setup | Thinnest stroke printed | Arial Bold from | Arial Regular from |
|---|---|---|---|
| 0.4 nozzle, classic walls (today's default) | 0.40 mm | 2.5 mm cap | 4 mm cap |
| 0.4 nozzle, `wall_generator: "arachne"` | 0.20 mm, printed 0.39 wide | 2.5 mm cap | 3 mm cap |
| 0.4 nozzle, classic and `detect_thin_wall: true` | 0.20 mm, printed 0.25 wide | 2.5 mm cap | 2 mm cap |
| 0.2 nozzle, classic walls | 0.20 mm | 2 mm cap | 2 mm cap |
| 0.2 nozzle, Arachne | 0.20 mm | 2 mm cap | 1.5 mm cap |

- **Classic walls drop any stroke under 0.4 mm.** Not thinner: gone. Regular text at 3 mm cap was 41% printed, at 2.5 mm nothing.
- **Arachne prints every stroke, but never thinner than about 0.39 mm.** A 0.2 mm stroke comes out twice as wide. Letters under 2.5 mm cap fill in: the holes in bold letters were 32% filled at 2 mm and 65% at 1.5 mm.
- Layer height did not change these limits between 0.20 and 0.08 mm.
- Safe rule for the 0.4 nozzle: **strokes 0.5 mm or more. Bold at 2.5 mm cap or taller, regular at 4 mm, or 3 mm with Arachne.**

## Engraved text on a top face

- Every slot from 0.2 mm wide stayed open in the toolpaths, in every setup. Whether a 0.2 mm slot stays open in plastic was not tested. Design slots 0.4 mm or wider (user reports).
- What fails first is the island inside a letter: the middle of "a", "8" and "R".
- 0.4 nozzle, classic: islands print from 2 mm cap in bold and 1.5 mm in regular.
- 0.4 nozzle, Arachne: islands print from 3 mm cap in bold and 2.5 mm in regular. **Arachne is worse for small engraved text.**
- 0.2 nozzle: fine from 1.5 mm cap, the smallest tested.

## Depth and height on a top face

- A raised or engraved feature exists only in whole layers. At 0.20 mm layers: 0.06 and 0.09 mm vanished, 0.12 to 0.2 mm made one layer, 0.3 and 0.4 mm two, 0.6 mm three.
- Make text at least two layers deep or tall: **0.4 mm at 0.20 layers, 0.24 mm at 0.12**. One layer is the bare minimum.
- A colour inlay needs enough layers to hide the colour below. The presets use 5 top layers at 0.20 mm (installed preset).

## Text on a vertical face

| Setup | Thinnest raised stroke | Raised Bold from | Raised Regular from |
|---|---|---|---|
| 0.4 nozzle, classic | 0.45 mm | 2.5 mm cap | 4 mm cap |
| 0.4 nozzle, Arachne | 0.20 mm | 1.5 mm cap | 1.5 mm cap |
| 0.4 nozzle, classic and `detect_thin_wall: true` | 0.80 mm | 4 mm cap | 5 mm cap |
| 0.2 nozzle, classic | 0.25 mm | 1.5 mm cap | 2 mm cap |
| 0.2 nozzle, Arachne | 0.20 mm | 1.5 mm cap | 1.5 mm cap |

1.5 mm cap was the smallest size tested.

- **`detect_thin_wall` makes raised text on a wall worse.** It dropped every stroke from 0.3 to 0.6 mm wide. Use Arachne instead.
- Strokes that run along the wall are made of whole layers. At 0.20 mm layers a 0.2 mm stroke is one layer, 0.3 to 0.5 mm is two, 0.6 mm is three, 1.0 mm is five. At 0.12 mm layers a 0.2 mm stroke is two layers and 1.0 mm is nine.
- Raised strokes on a wall hang in the air on their underside. The slicer prints them anyway. Whether they droop was not tested. Keep them 0.6 mm or less proud, or use engraving (user reports).
- Engraved grooves on a wall stayed in the toolpaths from 0.2 mm wide in every setup. Engraved text was readable from 2 mm cap on the 0.20 mm presets, and from 1.5 to 2.5 mm on the others.
- A raised step of 0.12 mm was already followed by the outer wall.

## The 0.2 mm nozzle

What it gains (sliced here): strokes at their true width down to 0.2 mm, and text down to 2 mm cap, without Arachne's fattening.

What it costs (sliced here, same six jobs as `quality.md`, 0.10mm Standard on the 0.2 nozzle against 0.20mm Standard on the 0.4):

| Job | 0.4 nozzle | 0.2 nozzle | Multiple |
|---|---|---|---|
| Single colour ornament with text | 48 min | 3 h 27 | 4.3x |
| Four colour flat sign | 1 h 54 | 9 h 50 | 5.2x |
| Two colour flat ornament | 39 min | 2 h 25 | 3.7x |
| Three colour figurine | 5 h 44 | 30 h 35 | 5.3x |
| Functional clip | 1 h 14 | 5 h 25 | 4.4x |
| Housing, 195 mm tall | 6 h 13 | 32 h 50 | 5.3x |

- Against the 0.4 nozzle at the same 0.12 mm layer, the 0.2 nozzle still took 1.8 to 2.9 times as long.
- Why: Bambu PLA Basic on the 0.2 nozzle is limited to 2 mm³/s of flow, against 21 on the 0.4 (installed preset). Lines are 0.22 mm wide and the presets use 4 walls.
- Presets for the 0.2 nozzle: 0.10mm Standard, 0.12mm Balanced Quality, 0.08mm High Quality. The tool uses 0.10mm Standard whatever `quality` says.
- No 0.2 nozzle preset exists for PLA Marble, PLA Sparkle, PLA Wood, PLA Aero, PLA-CF or PETG-CF (installed preset). Bambu warns that carbon fibre, glass fibre and sparkle filaments clog a 0.2 nozzle (Bambu wiki, "Printing with 0.2mm nozzles - Frequently Asked Questions").

**Ask a person about swapping to the 0.2 nozzle when all of these hold:**

1. The text or line work must be smaller than the 0.4 limits above, and making it bigger or bolder is not acceptable.
2. The part is small. A 40 minute print becomes two and a half hours. A six hour print becomes more than a day.
3. The filament has a 0.2 nozzle preset.

Say the time on both nozzles and let them choose. The swap is done by hand at the printer.
`print_slice` reads the fitted nozzle from the printer, so slice again after the swap.
Try these first, in order: make the text bold, make it bigger, engrave it, turn on Arachne.
