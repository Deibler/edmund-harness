# Cooling small and thin parts

Summary: how the slicer slows small layers so they can cool, which keys really change the time each layer gets, and what printing 2 to 4 copies does.

Everything here was sliced here unless tagged. Test pieces: a 6 mm pin and a 10 x 10 mm tower, both 30 mm tall, 0.20 mm layers, Bambu PLA Matte.

## What the slicer does on its own

A layer that finishes too fast lands on plastic that is still soft. Tips droop and small towers go lumpy.
The filament preset handles this with three keys:

| Key | Bambu PLA | Generic PLA | Does |
|---|---|---|---|
| `slow_down_for_layer_cooling` | on | on | Slows a short layer down |
| `slow_down_layer_time` | 4 s | 8 s | The layer time it aims for |
| `slow_down_min_speed` | 20 mm/s | 20 mm/s | It never goes slower than this |

Installed preset. The PLA fan is already at 100% from layer 2 (`fan_min_speed` and `fan_max_speed` are both 100), so fan keys add nothing for PLA.

**On small parts this rule sets the speed, not the preset.** The pin printed at 20 mm/s on both Standard and High Quality.

## The floor matters more than the target

| Setup | Time per layer | Wall speed | Print time |
|---|---|---|---|
| Pin, defaults (target 4 s) | 2.4 s | 20 mm/s | 14 min |
| Pin, `slow_down_layer_time: 12` | 2.4 s | 20 mm/s | 14 min |
| Pin, `slow_down_layer_time: 12` and `slow_down_min_speed: 10` | 4.8 s | 10 mm/s | 20 min |
| Tower, defaults (target 4 s) | 3.9 s | 29 mm/s | 18 min |
| Tower, `slow_down_layer_time: 8` | 5.6 s | 20 mm/s | 23 min |
| Tower, `slow_down_layer_time: 12` and `slow_down_min_speed: 10` | 11.2 s | 10 mm/s | 36 min |

- **Raising `slow_down_layer_time` alone did nothing for the pin.** It was already at the 20 mm/s floor and could not reach even 4 s.
- To give a tiny part more time, lower `slow_down_min_speed` as well, or print copies.
- Turning the slow-down off printed the pin's walls at 200 mm/s with 0.2 s layers. Never do that for a small part.

## Printing copies

| Setup | Time per layer | Time away from each copy | Wall speed | Print time |
|---|---|---|---|---|
| 1 pin | 2.4 s | 0 | 20 mm/s | 14 min |
| 2 pins | 3.9 s | 1.9 s | 25 mm/s | 19 min |
| 4 pins | 3.8 s | 2.9 s | 52 mm/s | 21 min |
| 4 pins, `slow_down_layer_time: 12` | 9.6 s | 7.2 s | 20 mm/s | 35 min |
| 1 tower | 3.9 s | 0 | 29 mm/s | 18 min |
| 4 towers | 3.9 s | 2.9 s | 126 mm/s | 24 min |
| 4 towers, `slow_down_layer_time: 12` | 11.8 s | 8.8 s | 39 mm/s | 41 min |

- Copies give each part a rest while the nozzle is on the others.
- **Copies alone do not lengthen the layer.** The slicer speeds back up until the layer is at the target again. Four towers printed at 126 mm/s for the same 3.9 s layer.
- For real extra cooling use both: `copies: 4` and `slow_down_layer_time: 12`.
- Four pins cost 21 minutes against 14 for one. Four for the price of one and a half.
- Bambu's wiki also suggests printing several parts at once to raise layer time, and calls slow-down "particularly effective for sharp spires, small details" (Bambu wiki, "Cooling Settings" and "Troubleshooting and Solutions for 3D Printing Layer Lines").

## What to do

| Part | Do |
|---|---|
| Anything with layers under about 1 cm² (tips, pins, antennae, thin text posts) | `copies: 2` to `4`, and `slow_down_layer_time: 8` to `12` |
| One small part, no room or filament for copies | `slow_down_layer_time: 12` and `slow_down_min_speed: 10`. It doubles the time |
| A normal part with one thin tip | Leave it. The rule already slows the tip's layers only |
| Text or small loops on a big part | The detail finish in `quality.md` |

- Which layers are slow: the estimate says so. `p2s.md` notes that small layers run slower than the plain preset speed.
- `cooling_slowdown_logic: "consistent_surface"` slows infill and inner walls before the outer wall (app help text). It took effect here. Its look was not compared.
- `no_slow_down_for_cooling_on_outwalls: true` keeps outer walls at speed. App help text says it avoids gloss changes. It also removes most of the cooling on a small part.

## Other filaments

| Filament | Fan | `slow_down_layer_time` | Fan off for first layers |
|---|---|---|---|
| Bambu PLA Basic, Matte | 100% | 4 s | 1 |
| Bambu PLA Silk | 100% | 6 s | 1 |
| Generic PLA | 100% | 8 s | 1 |
| Bambu PETG HF | 30 to 60% | 10 s | 3 |
| Generic PETG | 40 to 90% | 12 s | 3 |
| Bambu TPU 95A | 100% | 8 s, floor 10 mm/s | 1 |
| Generic ABS | 10 to 80% | 3 s | 3 |

Installed preset. PETG and ABS run less fan so layers bond (user reports). Do not copy PLA values onto them.
