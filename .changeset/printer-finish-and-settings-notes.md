---
"edmund-harness": minor
---

Slicing has a finish, the printing skill has verified notes on settings, and two more things a person changes by hand are checked.

- **`print_slice` takes `finish`**: `fast` (Bambu's Standard presets, outer walls at 200 mm/s), `display` (its High Quality presets at the same layer height, 60 mm/s) or `detail` (display with Arachne walls and slowed small loops, for raised text and thin strokes). It must be chosen every time. Only the layer height could be chosen before, the High Quality presets at 0.20 and 0.16 mm could not be reached, and 82 of the first 91 jobs were sliced with the fastest preset. Measured on six of those jobs, display adds 6% to 34% to a small or medium print and 82% to a tall housing.
- **`print_slice` takes `nozzle`**, to slice for a nozzle that is not fitted and see what a swap would cost. A job sliced for another nozzle than the one on the printer does not start.
- **Verified notes.** `skills/printing/references/` has eleven new files (finish, small text and thin features, surfaces, multi-colour, supports, cooling, first layer, layer ranges, calibration, defects, and a table of all 571 setting keys with defaults and meanings). Every recommendation says where it comes from, and 98 key and value pairs were sliced with Bambu Studio 2.8.2 and read back from the G-code. A test holds every key the notes name to the key table.
- **Settings that mislead are caught.** `flush_into_objects` for a whole print is refused (it turned a two colour part into one colour, with no warning). `seam_slope_type` gets the key without which it changes nothing. A filament the design assigns and the slice does not use is reported.
- **Plate photos at night.** Two photos taken seconds apart used to leave the second in the dark; the chamber light is now held on between them. 32 of 80 plate checks had been unsure.
- `print_slice` reports how prints with the same preset have gone on this printer.
