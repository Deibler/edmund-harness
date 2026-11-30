# Finish: fast, display or detail

Summary: the three finishes, what each changes in the G-code, what each cost in time on six real past jobs, and how to ask for each today.

## The three finishes

| Finish | What it is | Use it for |
|---|---|---|
| fast | The Standard preset. What `quality` gives today at 0.24, 0.20 and 0.16 | Functional parts, prototypes, housings, big prints, anything hidden |
| display | The High Quality preset at the same layer height | Gifts, ornaments, figures, anything people look at closely |
| detail | display, plus Arachne walls, slower small loops and a longer minimum layer time | Anything with text, a logo or thin strokes |

What changes, at 0.20 mm (installed preset, confirmed in the G-code here):

| | fast | display |
|---|---|---|
| Outer wall | 200 mm/s | 60 mm/s |
| Inner wall | 300 mm/s | 150 mm/s |
| Top surface | 200 mm/s | 150 mm/s |
| Sparse infill | 270 mm/s, grid | 200 mm/s, gyroid |
| Outer wall acceleration | 6000 mm/s² | 2000 mm/s² |
| Other acceleration | 10000 mm/s² | 4000 mm/s² |
| Walls, line widths, layer height, filament used | same | same |

Bambu describes High Quality as "prioritizing strength and print quality" (installed preset).
Slower outer walls are widely reported to hide ringing and uneven gloss (user reports).
Neither was printed and compared here.

## What each finish cost: six past jobs re-sliced

Sliced here at 0.20 mm. Time is the slicer's estimate. Grams changed by 2% or less.

| Job | fast | display | detail | fast + Arachne |
|---|---|---|---|---|
| Single colour ornament with raised text, 4 in | 48 min | 58 min (1.21x) | 60 min (1.24x) | 49 min |
| Four colour flat sign with text | 1 h 54 | 2 h 32 (1.34x) | 2 h 33 (1.34x) | 1 h 53 |
| Two colour flat ornament, 4 in | 39 min | 44 min (1.13x) | 42 min (1.08x) | 36 min |
| Three colour figurine, 136 colour changes | 5 h 44 | 6 h 06 (1.06x) | 6 h 16 (1.09x) | 5 h 44 |
| Functional clip | 1 h 14 | 1 h 29 (1.19x) | 1 h 29 (1.19x) | 1 h 14 |
| Housing, 195 mm tall, 360 g | 6 h 13 | 11 h 19 (1.82x) | 11 h 02 (1.77x) | 5 h 55 |

Outer wall speed found in the G-code (median by length): fast 200 mm/s with Bambu PLA Matte and 159 mm/s with Generic PLA. display 60 mm/s. detail 60 mm/s, with small loops at 30 mm/s.

Reading the table:

- **display adds 6% to 34% on small and medium things.** Say the extra minutes and offer it.
- **display nearly doubles a big wall-heavy print.** Do not use it there unless asked.
- **detail costs the same as display**, within 5%.
- **Arachne costs no time.** On these six jobs it was between 7% faster and 0.3% slower.
- **On a figurine with many colour changes the finish hardly matters.** Purging was 4 h 15 of the 5 h 44. Fix the colours first (`multicolor.md`).

## How to ask for each

`print_slice` takes `finish`: `"fast"`, `"display"` or `"detail"`. It has no default: choose it every time, and say the extra time when you choose the slower one.

| `quality` (layer) | fast | display | detail |
|---|---|---|---|
| `draft` 0.24 | 0.24mm Standard | none: Bambu ships no High Quality preset at 0.24, the slice is refused | none |
| `standard` 0.20 | 0.20mm Standard | 0.20mm High Quality | 0.20mm High Quality + detail keys |
| `balanced` 0.16 | 0.16mm Standard | 0.16mm High Quality | 0.16mm High Quality + detail keys |
| `fine` 0.12 | 0.12mm High Quality | same | same + detail keys |
| `extra_fine` 0.08 | 0.08mm High Quality | same | same + detail keys |

Sliced here through the tool's own path: fast gave 200 mm/s outer walls and classic walls; display 60 mm/s; detail 60 mm/s, Arachne, small loops slowed.

The detail keys, which the tool adds for you:

```
{"wall_generator": "arachne", "small_perimeter_threshold": 6.5,
 "small_perimeter_speed": "50%"}
```

and a minimum layer time of 8 s on filaments whose own is shorter.

What they do (sliced here):

- `wall_generator: "arachne"` prints strokes down to 0.2 mm that classic walls drop below 0.4 mm. See `detail.md`. For small engraved text classic is better: choose display there.
- `small_perimeter_threshold` is a radius in mm. Any outer loop shorter than 6.28 times the value prints at `small_perimeter_speed`. With 6.5, loops under 41 mm slow to half speed: letters, pins, holes up to 13 mm across. The presets ship with 0, so it never applies.
- The longer layer time holds each layer for at least 8 s where the 20 mm/s floor allows. Bambu PLA ships with 4, Generic PLA with 8. It is raised, never lowered: PETG profiles keep their 10 to 12 s. See `cooling.md`.
- Anything you pass in `settings` wins over the finish. `finish: "detail"` with `wall_generator: "classic"` keeps classic walls and the slow small loops.

## Layer height

Sliced here on the same six jobs, as a multiple of fast at 0.20:

| Preset | Time, range over six jobs |
|---|---|
| 0.16 Standard (`balanced`) | 1.12x to 1.24x |
| 0.16 High Quality | 1.27x to 2.17x |
| 0.12 High Quality (`fine`) | 1.55x to 2.80x |
| 0.08 High Quality (`extra_fine`) | 2.26x to 4.51x |

- Thinner layers smooth slopes and curves. They do nothing for a vertical wall or a flat top.
- Thinner layers add colour changes. The figurine went from 136 changes at 0.20 to 209 at 0.12 and 299 at 0.08.
- For one curved area on a plain part, use fine layers only there: `layer-ranges.md`.
- `layer_height: 0.12` as a key also works on the Standard preset. Sliced here.

## Small parts ignore the preset

On a 6 mm pin and a 10 mm tower, fast and display gave the same wall speed, 20 to 29 mm/s.
The cooling rule set the speed, not the preset. Sliced here.
For small parts choose by `cooling.md`, not by finish.
