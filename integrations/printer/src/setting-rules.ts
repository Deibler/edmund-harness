/**
 * Settings that do not do what their name says, caught before the slice.
 *
 * The slicer accepts any key, and the tool reads each one back from the
 * G-code to report what did not take. Two keys pass that check and still
 * mislead, both found by slicing on this printer's presets (Bambu Studio
 * 2.8.2, 2026-11-30):
 *
 *  - `flush_into_objects` set for the whole print makes the model itself
 *    the purge target: a two colour tile came back in one colour, with no
 *    warning and nothing reported as not applied. In the app it is set per
 *    object, for one sacrificial part. Refused.
 *  - `seam_slope_type` (the scarf seam) is echoed in the G-code and changes
 *    no toolpath unless `override_filament_scarf_seam_setting` is on, because
 *    since Bambu Studio 1.10 the filament's own seam setting wins. The
 *    companion key is added.
 */

type Settings = Record<string, string | number | boolean>;

const on = (v: string | number | boolean | undefined) =>
  v === true || v === 1 || v === "1" || v === "true";

export function settingRules(asked: Settings | undefined): {
  settings: Settings;
  /** What was changed for the caller, to say in the result. */
  notes: string[];
  /** Why the slice is refused, when it is. */
  refuse: string | null;
} {
  const settings: Settings = { ...(asked ?? {}) };
  const notes: string[] = [];
  if (on(settings.flush_into_objects)) {
    return {
      settings,
      notes,
      refuse:
        "flush_into_objects cannot be set for a whole print: it makes the model the place colors are purged into, and a two color part comes out in one color with no warning (sliced here to check). To waste less on color changes, put each color in fewer layers, or lower flush_multiplier a little after a test.",
    };
  }
  const scarf = settings.seam_slope_type;
  if (
    scarf !== undefined &&
    String(scarf) !== "none" &&
    settings.override_filament_scarf_seam_setting === undefined
  ) {
    settings.override_filament_scarf_seam_setting = true;
    notes.push(
      "Added override_filament_scarf_seam_setting: without it seam_slope_type is written into the file and changes nothing, because the filament's own seam setting wins.",
    );
  }
  return { settings, notes, refuse: null };
}

/**
 * The filaments a multi-part design assigns that the slice does not print
 * with. A setting or a part with no volume can drop a color without any
 * warning from the slicer; what the sliced file says it uses is the check.
 */
export function droppedFilaments(
  parts: Array<{ filament: number }> | undefined,
  used: Array<{ index: number }>,
): number[] {
  if (!parts?.length) return [];
  const has = new Set(used.map((n) => n.index));
  return [...new Set(parts.map((p) => p.filament))]
    .filter((f) => !has.has(f))
    .sort((a, b) => a - b);
}
