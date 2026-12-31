import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";
import type { ToolDef, ToolResult } from "../../../src/mcp/tools/types.ts";
import { assertPathSafe } from "../../../src/util/path-safety.ts";
import { PLATES } from "../config.ts";
import { colorName } from "../src/color.ts";
import { type DesignCheck, designCheck } from "../src/designcheck.ts";
import { trackRecord } from "../src/ends.ts";
import type { Need } from "../src/filament.ts";
import { describeToolpaths, parseGcode } from "../src/gcode.ts";
import { VIEWS, legend, render } from "../src/preview.ts";
import { FINISHES } from "../src/profiles.ts";
import { droppedFilaments, settingRules } from "../src/setting-rules.ts";
import { type SliceResult, readSidecar, referenceConfig, safeName, slice } from "../src/slicer.ts";
import { bedLabelFor, printablePlate, zipEntry } from "../src/threemf.ts";
import { formatMinutes } from "../src/watches.ts";
import { FilamentInput, type PrinterKit, image, text } from "./kit.ts";

const SliceInput = z.object({
  name: z
    .string()
    .describe('What the print is called, e.g. "Sam\'s dragon". Shown on the printer and the page.'),
  model: z
    .string()
    .optional()
    .describe(
      "One model file: STL, OBJ, STEP or 3MF (a 3MF may carry per-part filament assignments).",
    ),
  parts: z
    .array(z.object({ path: z.string(), filament: z.number().int().min(1) }))
    .optional()
    .describe(
      "Instead of model: STL/OBJ parts modelled in one coordinate frame, each with a filament number; merged into one object with positions kept. This is how a multi-color design prints.",
    ),
  filaments: z
    .array(FilamentInput)
    .min(1)
    .describe("The project's filaments in order: filament 1, 2, ..."),
  plate: z
    .enum(PLATES)
    .optional()
    .describe("Build plate. Default: the one usually on the printer ([printer].plate)."),
  quality: z
    .enum(["extra_fine", "fine", "balanced", "standard", "draft"])
    .optional()
    .describe(
      "Layer height for the 0.4 nozzle: 0.08, 0.12, 0.16, 0.20 (default), 0.24 mm. Thinner layers smooth slopes and curves and do nothing for a vertical wall or a flat top; 0.12 takes 1.5 to 2.8 times as long as 0.20.",
    ),
  finish: z
    .enum(FINISHES)
    .describe(
      'How much care the walls get; choose it every time. "fast": Bambu\'s Standard preset, outer walls at 200 mm/s, for functional parts, housings, prototypes and anything hidden. "display": the High Quality preset at the same layer height (outer walls 60 mm/s, a third of the acceleration), for gifts, ornaments, figures and anything looked at closely; measured here it adds 6% to 34% to a small or medium print and nearly doubles a tall wall-heavy one, so say the extra time. "detail": display plus Arachne walls and slower small loops, for raised text, logos and thin strokes (strokes under 0.4 mm are dropped without it); for small ENGRAVED text use display, where classic walls do better. Not available at the draft layer height. Details in the printing skill: references/quality.md and detail.md.',
    ),
  nozzle: z
    .enum(["0.2", "0.4", "0.6", "0.8"])
    .optional()
    .describe(
      "Slice for a nozzle other than the one on the printer, to see what a swap would buy and cost before asking a person for it (the 0.2 mm nozzle resolves text down to 1.5 mm tall and takes 3.7 to 5.3 times as long). Default: the nozzle fitted now. A file sliced for another nozzle will not start until that nozzle is fitted.",
    ),
  settings: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
    .optional()
    .describe(
      'Any Bambu Studio process or filament setting by its key, e.g. {"enable_support": true, "support_type": "tree(auto)", "sparse_infill_density": "25%", "wall_loops": 3, "seam_position": "back", "brim_type": "outer_only"}. Find keys with print_settings.',
    ),
  copies: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .describe("How many of the model to put on the plate."),
  scale: z
    .number()
    .positive()
    .max(10)
    .optional()
    .describe("Scale the whole model, e.g. 1.5 for 150% (keeps painted colors)."),
  rotate_z: z.number().optional().describe("Rotate about Z in degrees."),
  rotate_x: z
    .number()
    .optional()
    .describe("Tip it over about X in degrees (e.g. 90 to lay it down)."),
  rotate_y: z.number().optional().describe("Rotate about Y in degrees."),
  plate_index: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("For a multi-plate project (many MakerWorld files): slice only this plate."),
  orient: z
    .boolean()
    .optional()
    .describe("Let the slicer choose the orientation (default: keep yours)."),
  mode: z
    .enum(["print", "project"])
    .optional()
    .describe(
      '"print" (default) slices to a print-ready file. "project" exports an editable Bambu Studio project with these settings embedded, for the approver or for MakerWorld.',
    ),
  work_id: z
    .number()
    .int()
    .optional()
    .describe(
      "The work log entry this is for (print_worklog). Only needed when this conversation has more than one open.",
    ),
});

const PreviewInput = z.object({
  file: z.string().optional().describe("A sliced .gcode.3mf. Or give job_id."),
  job_id: z.number().int().optional(),
  views: z
    .array(z.enum(VIEWS))
    .max(4)
    .optional()
    .describe(
      'Up to four: iso, iso_back, top, front, back, left, right, seams (seam positions in red), supports, overhangs, layer (one layer from above, with seams), first_layer. Default ["iso", "seams"].',
    ),
  layer: z.number().int().min(1).optional().describe("Layer number for the layer view."),
  color_by: z
    .enum(["feature", "filament"])
    .optional()
    .describe("Default feature, like the slicer's preview."),
});

/** A model made into a file the printer runs, looked at before anybody is asked. */
export function slicingTools(kit: PrinterKit): ToolDef[] {
  const {
    ctx,
    cfg,
    configured,
    notReady,
    access,
    workDir,
    withStore,
    trayById,
    isHelper,
    filedUnder,
  } = kit;
  return [
    {
      name: "print_slice",
      description:
        "File the print in the work log first (print_worklog submit). Slice a model for the P2S with Bambu Studio's own engine and any settings, and see the result, with the model itself checked as it will print (walls too thin to exist, overhangs, parts that float or tip, colors that overlap or cost too many changes) and the flagged places marked in a picture: time, filament per color, time per feature, every slicer warning and error (overhangs that need support, floating parts, collisions), a render of the plate and the toolpath preview. Re-run with changed settings until the preview and warnings are right. Use print_preview for more views (seams, layers, supports).",
      inputSchema: SliceInput,
      handler: async (args) => {
        try {
          // A print is in the shared log before any work on it starts.
          const filed =
            (args.mode ?? "print") === "print" && !isHelper ? filedUnder(args.work_id) : null;
          if (filed && "error" in filed) return text(filed.error, true);
          for (const p of [
            args.model,
            ...((args.parts ?? []) as Array<{ path: string }>).map((x) => x.path),
          ])
            if (p) assertPathSafe(p);
          const rules = settingRules(args.settings);
          if (rules.refuse) return text(rules.refuse, true);
          const filaments = [];
          for (const f of args.filaments) {
            if (f.tray !== undefined) {
              if (!configured) return notReady();
              const { tray } = await trayById(f.tray);
              if (!tray?.loaded) return text(`Tray ${f.tray} is empty.`, true);
              filaments.push({
                type: tray.type,
                color: tray.color,
                infoIdx: tray.infoIdx || undefined,
              });
            } else filaments.push({ type: f.type ?? "PLA", color: f.color ?? "#FFFFFF" });
          }
          let fitted = "";
          if (configured) {
            const snap = await access()
              .snapshot()
              .catch(() => null);
            if (snap?.state.nozzle.diameter) fitted = snap.state.nozzle.diameter;
          }
          const nozzle = args.nozzle ?? (fitted || "0.4");
          const r = await slice({
            slicerPath: cfg.slicer_path,
            outDir: workDir,
            name: args.name,
            model: args.model,
            parts: args.parts,
            filaments,
            plate: args.plate ?? cfg.plate,
            quality: args.quality,
            finish: args.finish ?? "fast",
            nozzle,
            settings: rules.settings,
            copies: args.copies,
            orient: args.orient,
            scale: args.scale,
            rotate: { z: args.rotate_z, x: args.rotate_x, y: args.rotate_y },
            plateIndex: args.plate_index,
            mode: args.mode,
          });
          if (filed) withStore((s) => s.touchWork(filed.work.id));
          // How prints sliced this way have actually gone here: the printer's own record.
          const record = trackRecord(
            withStore((s) => s.jobs({ limit: 400 })).filter(
              (j) => readSidecar(j.file)?.process === r.process,
            ),
            r.process,
          );
          // The model itself, measured as it will print: what the slicer does not say.
          const check =
            (args.mode ?? "print") === "print"
              ? await designCheck(r.file, join(workDir, "check", safeName(args.name)), {
                  plate: r.plate?.index,
                })
              : null;
          return sliceResult(
            r,
            args.mode ?? "print",
            [
              filed ? `Filed under work #${filed.work.id}, "${filed.work.title}".` : "",
              `Finish: ${r.finish ?? "fast"}.`,
              fitted && Number(nozzle) !== Number(fitted)
                ? `SLICED FOR A ${nozzle} mm NOZZLE; the printer has the ${fitted} mm one fitted. This file is for comparing times and for asking a person about a swap: it will not start until a ${nozzle} mm nozzle is on the printer.`
                : "",
              droppedFilaments(args.parts, r.plate?.needs ?? []).length
                ? `COLOR DROPPED: the design assigns filament ${droppedFilaments(args.parts, r.plate?.needs ?? []).join(", ")} to a part, and this slice prints nothing with it. The slicer gave no warning. A part with no volume in the model, or a setting, removed it: do not print this file.`
                : "",
              ...rules.notes,
              record ?? "",
            ]
              .filter(Boolean)
              .join("\n"),
            check,
          );
        } catch (e) {
          return text(
            `Slicing failed: ${(e as Error).message}\nFix what it names (orientation, supports, a setting) and slice again.`,
            true,
          );
        }
      },
    },
    {
      name: "print_preview",
      description:
        "Look at sliced toolpaths like the slicer's preview: from any side, by feature or filament, seams in red, supports or overhangs picked out, or one layer from above. Also returns the analysis (layers, seams, supports, overhangs, filament changes) and the slicer's warnings. Check seams and overhangs before showing a design is ready.",
      inputSchema: PreviewInput,
      handler: async (args) => {
        try {
          let file = args.file;
          if (!file && args.job_id) file = withStore((s) => s.job(args.job_id!)?.file);
          if (!file || !existsSync(file)) return text("Give a sliced file or a job id.", true);
          assertPathSafe(file);
          const info = printablePlate(file);
          const gcode = info ? zipEntry(file, `Metadata/plate_${info.index}.gcode`) : null;
          if (!gcode) return text("That file has no G-code; slice it in print mode first.", true);
          const t = parseGcode(gcode.toString("utf8"));
          const colors = (info?.needs ?? []).sort((a, b) => a.index - b.index).map((n) => n.color);
          const views = args.views?.length ? args.views : ["iso", "seams"];
          const content: ToolResult["content"] = [];
          for (const v of views) {
            const r = render(t, {
              view: v as (typeof VIEWS)[number],
              layer: args.layer,
              colorBy: args.color_by,
              filamentColors: colors,
            });
            content.push({ type: "text", text: r.caption });
            content.push(image(r.png));
          }
          const side = readSidecar(file);
          const lines = [
            ...describeToolpaths(t),
            `Colors: ${legend(t, { view: "iso", colorBy: args.color_by, filamentColors: colors })}.`,
          ];
          if (side) {
            lines.push(...reportLines(side));
          }
          content.unshift({ type: "text", text: lines.join("\n") });
          return { content };
        } catch (e) {
          return text(`Preview failed: ${(e as Error).message}`, true);
        }
      },
    },
    {
      name: "print_settings",
      description:
        'Find Bambu Studio setting keys and their P2S default values (all of them, not just those in profiles), to change them in print_slice. Search by words like "support", "seam", "infill", "brim", "wall", "ironing", "temperature".',
      inputSchema: z.object({
        query: z.string().describe("Words to match in setting names."),
      }),
      handler: async (args) => {
        try {
          const config = await referenceConfig(cfg.slicer_path, join(ctx.dataDir, "printer"));
          const words: string[] = String(args.query)
            .toLowerCase()
            .split(/[\s,]+/)
            .filter(Boolean);
          const lines = Object.entries(config)
            .filter(([k]) => words.some((w) => k.includes(w)))
            .slice(0, 80)
            .map(([k, v]) => `${k} = ${v.length > 80 ? `${v.slice(0, 80)}...` : v}`);
          return text(
            lines.length
              ? `P2S defaults (0.20 mm standard, PLA, textured PEI):\n${lines.join("\n")}`
              : `No setting matches "${args.query}".`,
          );
        } catch (e) {
          return text(`Could not read the settings: ${(e as Error).message}`, true);
        }
      },
    },
  ];
}

function reportLines(r: SliceResult): string[] {
  const lines: string[] = [];
  if (r.report.errors.length) lines.push(`SLICER ERRORS: ${r.report.errors.join(" | ")}`);
  if (r.report.warnings.length) lines.push(`SLICER WARNINGS: ${r.report.warnings.join(" | ")}`);
  else lines.push("Slicer warnings: none.");
  const times = Object.entries(r.report.featureTimes)
    .filter(([, s]) => s >= 30)
    .sort((a, b) => b[1] - a[1])
    .map(([k, s]) => `${k} ${formatMinutes(s / 60)}`);
  if (times.length) lines.push(`Time by feature: ${times.join(", ")}.`);
  if (r.report.filamentChanges) lines.push(`Filament changes: ${r.report.filamentChanges}.`);
  return lines;
}

function sliceResult(
  r: SliceResult,
  mode: string,
  filed = "",
  check: DesignCheck | null = null,
): ToolResult {
  const p = r.plate;
  const lines = [
    `Sliced "${basename(r.file)}" (${r.process}, ${bedLabelFor(r.bedType)}).`,
    `File: ${r.file}`,
  ];
  if (filed) lines.push(filed);
  if (p) {
    lines.push(
      `Time: ${formatMinutes((r.report.totalS || p.predictionS) / 60)} total. Filament: ${p.weightG.toFixed(1)} g.`,
    );
    for (const n of p.needs as Need[])
      lines.push(
        `  filament ${n.index}: ${colorName(n.color)} ${n.type} ${n.color}, ${n.grams.toFixed(1)} g`,
      );
    lines.push(`Supports: ${p.supportUsed ? "yes" : "none"}.`);
  }
  lines.push(`Profiles: ${r.filamentProfiles.join(", ")}.`);
  if (Object.keys(r.settings).length) lines.push(`Your settings: ${JSON.stringify(r.settings)}.`);
  if (r.ignored.length)
    lines.push(
      `NOT APPLIED: ${r.ignored.join("; ")}. Look the key and its allowed values up with print_settings.`,
    );
  lines.push(...reportLines(r));
  const content: ToolResult["content"] = [{ type: "text", text: lines.join("\n") }];
  if (r.preview && existsSync(r.preview)) {
    content.push({ type: "text", text: "The plate as the slicer renders it:" });
    content.push(image(readFileSync(r.preview)));
  }
  if (mode === "print") {
    const gcode = zipEntry(r.file, `Metadata/plate_${p?.index ?? 1}.gcode`);
    if (gcode) {
      const t = parseGcode(gcode.toString("utf8"));
      const colors = (p?.needs ?? []).sort((a, b) => a.index - b.index).map((n) => n.color);
      const v = render(t, {
        view: "iso",
        colorBy: colors.length > 1 ? "filament" : "feature",
        filamentColors: colors,
      });
      content.push({
        type: "text",
        text: `${v.caption} ${describeToolpaths(t).slice(2).join(" ")}`,
      });
      content.push(image(v.png));
    }
  }
  if (check) {
    content.push({ type: "text", text: check.text });
    if (check.flags && existsSync(check.flags)) content.push(image(readFileSync(check.flags)));
  }
  if (mode === "print")
    content.push({
      type: "text",
      text: check?.fail
        ? "The design check failed: fix the design and slice again before creating a job."
        : "When it looks right: print_job create with this file.",
    });
  return { content };
}
