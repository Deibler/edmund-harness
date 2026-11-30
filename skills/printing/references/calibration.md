# Calibration and dry filament

Summary: what the P2S calibrates by itself at every print, what only a person can calibrate, what Edmund's slices do and do not know about, and drying.

## What the printer does at the start of every print

Read from the P2S start G-code (installed preset) and from how the harness starts a print.
When the harness starts a print directly, it asks for bed levelling, flow dynamics calibration, vibration calibration and first layer inspection every time (`integrations/printer/src/runtime.ts`). When the start goes through Bambu Connect, those options are Connect's own. They were not checked here.

In order:

1. Heats the bed, homes, wipes the nozzle.
2. Checks the plate type and looks for anything under the bed.
3. Calibrates dynamic extrusion (flow dynamics, also called pressure advance) for the loaded filament.
4. Runs a vibration sweep.
5. Levels the bed.
6. Draws a load line, then turns on clog detection and air printing detection.

- This start sequence is 403 s (6.7 min) of every time estimate. Sliced here.
- Bambu says the P2S "is equipped with an eddy current sensor and supports active flow calibration" (Bambu wiki, "P2S FAQ").
- So flow dynamics is measured fresh for each print. The slices do not carry a fixed value: `enable_pressure_advance` is off in the presets (sliced here).

## What is not automatic

| Thing | Where it comes from | Who can change it |
|---|---|---|
| Flow ratio | `filament_flow_ratio` in the filament preset: 0.98 for most PLA, 0.95 for PETG | A person, with Bambu Studio's flow rate calibration |
| Nozzle temperature | The filament preset: 220 C for PLA | A key in `settings` |
| Maximum flow | `filament_max_volumetric_speed`: 21 mm³/s Bambu PLA Basic, 12 Generic PLA | A key in `settings` |
| Retraction | The printer preset (0.8 mm), or the filament's own override | Leave it |

Installed preset.

- Bambu Studio's manual flow rate calibration prints test patches, coarse from 80% to 120% and then fine (Bambu wiki, "Flow Rate Calibration"). A person runs it from the app.
- Bambu says to recalibrate flow dynamics for a new filament brand, a worn or replaced nozzle, or a changed temperature or maximum flow (Bambu wiki, "Flow Dynamics Calibration"). On this printer the automatic step at print start covers it.

## Edmund's slices use stock presets

`print_slice` runs Bambu Studio with its own clean settings folder and the presets shipped in the app (`integrations/printer/src/slicer.ts`).
**Anything a person calibrated and saved in their own Bambu Studio is not used.**
If someone gives a calibrated value, pass it as a key and say so:

- `filament_flow_ratio: 0.96` for a measured flow ratio.
- `nozzle_temperature: 210` for a temperature they trust.
- `filament_max_volumetric_speed: 8` to hold a troublesome filament back.

All three took effect here (sliced here). Save the value in that person's memory with the spool it belongs to.

## Spools without a Bambu tag

- A spool with no RFID is sliced with the Generic profile for its material.
- Generic PLA is limited to 12 mm³/s. Outer walls top out at 159 mm/s where Bambu PLA reaches 200 (sliced here). That is deliberate caution, not a fault.
- Generic PLA holds layers to 8 s where Bambu PLA uses 4 (installed preset).

## Drying

What the filament presets say for the AMS dryer (installed preset, `filament_dev_ams_drying_temperature` and `filament_dev_ams_drying_time`):

| Filament | AMS drying | Softens at |
|---|---|---|
| PLA (all kinds) | 45 C, 12 h | 45 C |
| PETG | 65 C, 12 h | 70 C |
| TPU | 65 C, 12 to 18 h | 30 C |
| ABS, ASA | 65 to 80 C, 8 to 12 h | 100 C |
| PA, PC | 65 to 80 C, 8 to 12 h | 108 to 120 C |

- The AMS 2 Pro reaches 65 C at most, and only in a room of 25 C or warmer (Bambu wiki, "Filament drying guide for AMS 2 Pro and AMS HT"). So it cannot give ABS, PA or PC their full temperature.
- 65 C is below what Bambu recommends for TPU, so TPU may not dry fully in the AMS (Bambu wiki, "TPU Printing Guide").
- Without the AMS: an oven for 8 h at about 50 C for PLA, 60 to 70 C for PETG, 65 to 75 C for TPU (Bambu wiki, "Beginner's Guide to Filaments Usage").
- Signs of wet filament: "stringing, oozing, holes, rough surfaces, and low strength", and for TPU bubbles and popping sounds (Bambu wiki, same guides).
- Drying is started by a person at the printer or in Bambu Handy. Edmund cannot start it.
- AMS humidity is in `printer_status`. Suggest drying when PETG or TPU strings or pops.

## Door and lid with PLA

- The filament preset's help says: when the bed is at or above the softening temperature (45 C for PLA, bed 55 C), open the front door or remove the top glass to avoid clogs (app help text, `temperature_vitrification`).
- For the P2S, Bambu says it can print PLA with the cover closed while the room is below 30 C, because the auxiliary fan pulls in outside air (Bambu wiki, "P2S FAQ" and "P2S Cooling Fan System").
- So: closed is fine in a normal room. In a hot room, or after clogs with PLA, ask for the door to be opened.

## What Edmund can and cannot do

- Can: pass any key, choose the profile by material, read humidity and temperatures, see the calibration steps happen on camera.
- Cannot: run a calibration print unattended, start the dryer, change the nozzle, save a value into the app's presets.
