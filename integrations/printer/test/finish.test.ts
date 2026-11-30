import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DETAIL_KEYS, FINISHES, processName } from "../src/profiles.ts";
import { droppedFilaments, settingRules } from "../src/setting-rules.ts";
import { parseConfigBlock, readSidecar, slice } from "../src/slicer.ts";
import { zipEntry } from "../src/threemf.ts";

/**
 * The finish of a print, and the settings that mislead. Of the first 91
 * jobs, 82 were sliced with the fastest preset, ornaments with text among
 * them, because the slower family of presets could not be asked for.
 */

describe("which preset a finish means", () => {
  test("fast is Bambu's Standard family; display and detail are its High Quality family at the same layer", () => {
    expect(processName("standard", "0.4", "fast")).toBe("0.20mm Standard @BBL P2S");
    expect(processName("standard", "0.4", "display")).toBe("0.20mm High Quality @BBL P2S");
    expect(processName("standard", "0.4", "detail")).toBe("0.20mm High Quality @BBL P2S");
    expect(processName("balanced", "0.4", "fast")).toBe("0.16mm Standard @BBL P2S");
    expect(processName("balanced", "0.4", "display")).toBe("0.16mm High Quality @BBL P2S");
    // The thin layers come only as High Quality, whatever is asked.
    for (const finish of FINISHES) {
      expect(processName("fine", "0.4", finish)).toBe("0.12mm High Quality @BBL P2S");
      expect(processName("extra_fine", "0.4", finish)).toBe("0.08mm High Quality @BBL P2S");
    }
    // Nothing asked for is what it always was.
    expect(processName("standard", "0.4")).toBe("0.20mm Standard @BBL P2S");
    expect(processName("no such quality", "0.4", "display")).toBe("0.20mm High Quality @BBL P2S");
  });

  test("a draft layer has no High Quality preset, and that is said rather than papered over", () => {
    expect(processName("draft", "0.4", "fast")).toBe("0.24mm Standard @BBL P2S");
    expect(processName("draft", "0.4", "display")).toBeNull();
    expect(processName("draft", "0.4", "detail")).toBeNull();
  });

  test("the 0.2 mm nozzle has its own presets, by layer", () => {
    expect(processName("standard", "0.2")).toBe("0.10mm Standard @BBL P2S 0.2 nozzle");
    expect(processName("balanced", "0.2", "display")).toBe(
      "0.12mm Balanced Quality @BBL P2S 0.2 nozzle",
    );
    expect(processName("fine", "0.2", "detail")).toBe("0.08mm High Quality @BBL P2S 0.2 nozzle");
  });
});

describe("settings that do not do what they say", () => {
  test("flushing into objects for a whole print is refused: it prints a two color part in one color", () => {
    for (const v of [true, 1, "1", "true"]) {
      const r = settingRules({ flush_into_objects: v, wall_loops: 3 });
      expect(r.refuse).toContain("comes out in one color");
    }
    expect(settingRules({ flush_into_objects: false }).refuse).toBeNull();
    expect(settingRules({ flush_into_infill: true }).refuse).toBeNull();
    expect(settingRules(undefined)).toEqual({ settings: {}, notes: [], refuse: null });
  });

  test("a scarf seam gets the key without which it is written down and does nothing", () => {
    const r = settingRules({ seam_slope_type: "all" });
    expect(r.settings).toEqual({
      seam_slope_type: "all",
      override_filament_scarf_seam_setting: true,
    });
    expect(r.notes.join(" ")).toContain("changes nothing");
    // Asked for explicitly, either way, it is left as asked; and "none" needs nothing.
    const off = settingRules({
      seam_slope_type: "all",
      override_filament_scarf_seam_setting: false,
    });
    expect(off.settings.override_filament_scarf_seam_setting).toBe(false);
    expect(off.notes).toEqual([]);
    expect(settingRules({ seam_slope_type: "none" }).settings).toEqual({ seam_slope_type: "none" });
  });

  test("a color the design assigns and the slice does not print is named", () => {
    const parts = [{ filament: 1 }, { filament: 2 }, { filament: 2 }, { filament: 4 }];
    expect(droppedFilaments(parts, [{ index: 1 }, { index: 2 }, { index: 4 }])).toEqual([]);
    expect(droppedFilaments(parts, [{ index: 1 }])).toEqual([2, 4]);
    // One model file carries its own colors; nothing is assigned here to compare with.
    expect(droppedFilaments(undefined, [{ index: 1 }])).toEqual([]);
  });
});

// These run the real slicer, where there is one: what a finish puts in the G-code.
const SLICER = "/Applications/BambuStudio.app/Contents/MacOS/BambuStudio";
describe.skipIf(!existsSync(SLICER))("a finish, sliced", () => {
  const dir = mkdtempSync(join(tmpdir(), "printer-finish-"));
  // A 20 mm cube, as an ASCII STL.
  const cube = join(dir, "cube.stl");
  const v = [
    [0, 0, 0],
    [20, 0, 0],
    [20, 20, 0],
    [0, 20, 0],
    [0, 0, 20],
    [20, 0, 20],
    [20, 20, 20],
    [0, 20, 20],
  ];
  const faces = [
    [0, 2, 1],
    [0, 3, 2],
    [4, 5, 6],
    [4, 6, 7],
    [0, 1, 5],
    [0, 5, 4],
    [1, 2, 6],
    [1, 6, 5],
    [2, 3, 7],
    [2, 7, 6],
    [3, 0, 4],
    [3, 4, 7],
  ];
  writeFileSync(
    cube,
    `solid cube\n${faces
      .map(
        (f) =>
          `facet normal 0 0 0\nouter loop\n${f.map((i) => `vertex ${v[i]!.join(" ")}`).join("\n")}\nendloop\nendfacet`,
      )
      .join("\n")}\nendsolid cube\n`,
  );
  const sliced = async (name: string, more: Partial<Parameters<typeof slice>[0]>, type = "PLA") => {
    const r = await slice({
      slicerPath: SLICER,
      outDir: join(dir, name),
      name,
      model: cube,
      filaments: [{ type, color: "#FFFFFF" }],
      plate: "textured_pei",
      nozzle: "0.4",
      rotate: {},
      ...more,
    });
    const gcode = zipEntry(r.file, `Metadata/plate_${r.plate?.index ?? 1}.gcode`);
    return { r, config: parseConfigBlock(gcode?.toString("utf8") ?? "") };
  };
  const first = (v: string | undefined) => (v ?? "").split(",")[0];

  test("fast, display and detail put what they promise into the G-code, and name what they changed", async () => {
    const fast = await sliced("fast", { finish: "fast" });
    expect(fast.r.process).toBe("0.20mm Standard @BBL P2S");
    expect(first(fast.config.outer_wall_speed)).toBe("200");
    expect(fast.config.wall_generator).toBe("classic");
    expect(first(fast.config.small_perimeter_threshold)).toBe("0");

    const display = await sliced("display", { finish: "display" });
    expect(display.r.process).toBe("0.20mm High Quality @BBL P2S");
    expect(display.r.finish).toBe("display");
    expect(first(display.config.outer_wall_speed)).toBe("60");
    expect(first(display.config.outer_wall_acceleration)).toBe("2000");
    expect(display.config.wall_generator).toBe("classic");
    // Slower walls take longer, and the layer height is the same.
    expect(display.r.plate!.predictionS).toBeGreaterThan(fast.r.plate!.predictionS);
    expect(display.config.layer_height).toBe(fast.config.layer_height);

    const detail = await sliced("detail", { finish: "detail" });
    expect(detail.r.process).toBe("0.20mm High Quality @BBL P2S");
    expect(detail.config.wall_generator).toBe("arachne");
    expect(first(detail.config.small_perimeter_threshold)).toBe("6.5");
    expect(first(detail.config.small_perimeter_speed)).toBe("50%");
    expect(Number(first(detail.config.slow_down_layer_time))).toBeGreaterThanOrEqual(8);
    expect(detail.r.ignored).toEqual([]);
    expect(detail.r.settings).toMatchObject(DETAIL_KEYS);
    // The record beside the file says how it was sliced, for the next reader.
    expect(readSidecar(detail.r.file)).toMatchObject({ finish: "detail", nozzle: "0.4" });
  }, 240_000);

  test("what is asked for by name wins over the finish, and a longer layer time is never shortened", async () => {
    const classic = await sliced("detail-classic", {
      finish: "detail",
      settings: { wall_generator: "classic" },
    });
    expect(classic.config.wall_generator).toBe("classic");
    expect(first(classic.config.small_perimeter_threshold)).toBe("6.5");
    // PETG holds a layer longer than detail asks for; detail must not lower it.
    const plain = await sliced("petg-fast", { finish: "fast" }, "PETG");
    const detail = await sliced("petg-detail", { finish: "detail" }, "PETG");
    const before = Number(first(plain.config.slow_down_layer_time));
    expect(before).toBeGreaterThan(8);
    expect(Number(first(detail.config.slow_down_layer_time))).toBe(before);
  }, 240_000);

  test("a draft layer with a display finish is refused in words, and a file says which nozzle it is for", async () => {
    await expect(sliced("draft-display", { quality: "draft", finish: "display" })).rejects.toThrow(
      "no display finish at the draft layer height",
    );
    const fine = await sliced("fine-nozzle", { nozzle: "0.2", quality: "balanced" });
    expect(fine.r.process).toBe("0.12mm Balanced Quality @BBL P2S 0.2 nozzle");
    expect(fine.r.plate?.nozzle).toBe("0.2");
    expect(first(fine.config.nozzle_diameter)).toBe("0.2");
    rmSync(dir, { recursive: true, force: true });
  }, 240_000);
});
