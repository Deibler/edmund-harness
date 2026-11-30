# Multi-colour: what a colour change costs

Summary: measured time and grams per colour change, why colour in a few layers is cheap and colour in every layer is not, and which keys reduce waste and which one destroys the print.

Everything here was sliced here unless tagged. Test piece: a 50 x 50 x 10 mm tile (13 to 15 g) with 18 mm colour patches, 0.20mm Standard, Bambu PLA Matte.

## The cost of one change

**Each filament change costs about 1.6 to 1.9 minutes and 0.5 to 0.7 g.**

| Print | Changes | Purge time | Waste | Model |
|---|---|---|---|---|
| Tile, 2 colours | 50 | 83 min | 31 g | 13 g |
| Tile, 4 colours | 150 | 3 h 58 | 76 g | 15 g |
| Past job: four colour flat sign | 18 | 33 min | 10 g | 55 g |
| Past job: three colour figurine | 136 | 4 h 15 | 90 g | 21 g |

The figurine was 5 h 44 in all. 4 h 15 of that was purging, and 81% of the filament was waste.

Count the changes before promising anything: **each layer needs one change for every colour in it beyond the first.**
Two colours in 50 layers is 50 changes. Four colours in 50 layers is 150.

## Few layers against many

The same tile and the same patches. Only where the colour sits changed.

| Layout | Changes | Total time | Waste |
|---|---|---|---|
| 2 colours, patch is a 0.6 mm inlay in the top face | 3 | 28 min | 3.2 g |
| 2 colours, patch runs through all 50 layers | 50 | 1 h 49 | 31 g |
| 4 colours, patches are 0.6 mm inlays in the top face | 9 | 41 min | 7.4 g |
| 4 colours, patches run through all 50 layers | 150 | 4 h 36 | 76 g |

- Put colour on flat faces as inlays 0.4 to 1.0 mm deep. That is the whole trick.
- Colour up a vertical face changes every layer. Say the cost before slicing it for someone.
- Thinner layers multiply changes. The figurine had 136 changes at 0.20 mm and 299 at 0.08 mm.

## Which pair of colours

The slicer works out the purge from the two colours. Read it in the G-code as `flush_volumes_matrix`.

| From, to | Purge |
|---|---|
| White to black | 183 mm³ |
| Black to white | 635 mm³ |
| White to yellow | 298 mm³ |
| Yellow to white | 393 mm³ |
| Red to blue | 258 mm³ |
| Blue to red | 440 mm³ |

Going to a lighter colour costs up to 3.5 times as much as going darker.
In a two colour print both directions happen equally often, so swapping which colour is the body changed nothing (31.0 g both ways).

## Keys that reduce waste

On the 2 colour, 50 change tile (31.0 g waste, 1 h 49):

| Setting | Waste | Time | Note |
|---|---|---|---|
| `flush_multiplier: 0.7` | 22.9 g | 1 h 42 | Purge scales with the number. The tower does not |
| `flush_multiplier: 0.5` | 17.8 g | 1 h 37 | |
| `flush_into_infill: true` | 28.9 g | 1 h 48 | Small gain: this tile has little infill per layer |
| `flush_into_infill: true` and `flush_multiplier: 0.7` | 21.9 g | 1 h 42 | |
| `enable_prime_tower: false` | 27.0 g | 1 h 39 | Saves the 4 g tower. No warning from the slicer |
| `flush_into_support` (on by default) | 1.8 g less than off | | Only when the print has supports |

- `flush_multiplier` is the lever that always works. Bambu suggests 0.8 or 0.9 and says to test for colour bleed first (Bambu wiki, "Reduce Waste during Filament Change"). Lower is riskier when the new colour is lighter. Bleed was not tested here.
- `flush_into_infill` purges into the part's own infill. Dark purge can show through light or translucent walls (app help text). Use it on opaque, dark-walled parts with real infill.
- `enable_prime_tower: false` sliced without complaint, and two past jobs printed that way. The help text says the tower exists to "avoid appearance defects". Not compared here.
- The prime tower cannot be moved from here. `wipe_tower_x` and `wipe_tower_y` were ignored at four different positions: the slicer placed the tower itself, at the back right of the plate, and listed both keys as NOT APPLIED.

## Never set `flush_into_objects`

`flush_into_objects: true` turned the 2 colour tile and the 4 colour tile into **single colour prints**.
No filament changes, no warning, nothing in NOT APPLIED. The patches were printed in the body colour.
The app's own text for it: "This object will be used to purge the nozzle after a filament change... Colours of the objects will be mixed as a result" (app help text). Set for the whole print, every object becomes a purge target.
The older note in this folder recommended it. Do not use it.

## Before showing a multi-colour slice

1. Read `Filament changes` and the `Flush` and `Prime tower` times in the result.
2. If purging is more than a third of the time, say so and offer a design with colour on flat faces.
3. Check the `filament` colouring in `print_preview`: every colour must still be where it was asked for.
4. Give waste in grams. People are surprised by it.
