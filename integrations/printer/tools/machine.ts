import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { ToolDef } from "../../../src/mcp/tools/types.ts";
import { shelveFile } from "../../../src/shelf/shelf.ts";
import { assertPathSafe } from "../../../src/util/path-safety.ts";
import { CtrlSession } from "../src/ctrl.ts";
import { describeStatus, describeWatch } from "../src/describe.ts";
import { trayFingerprint } from "../src/filament.ts";
import { chooseRoute } from "../src/gate.ts";
import { describeError, loadErrorDb, lookupCode, wikiLink } from "../src/hms.ts";
import { safeName } from "../src/slicer.ts";
import type { WatchKind } from "../src/store.ts";
import { allTrays } from "../src/watches.ts";
import { type PrinterKit, image, text } from "./kit.ts";

const WatchInput = z.object({
  action: z.enum(["add", "list", "remove"]),
  kind: z
    .enum(["progress", "layer", "finish", "state", "error", "filament"])
    .optional()
    .describe(
      "progress (needs percent), layer (needs layer), finish, state (any change, e.g. paused), error, filament (an AMS change, optionally one slot).",
    ),
  percent: z.number().int().min(1).max(100).optional(),
  layer: z.number().int().min(1).optional(),
  slot: z.number().int().min(1).optional().describe("filament: only this tray (1-based)."),
  note: z.string().optional().describe("What to do when it fires; you will see it then."),
  repeat: z
    .boolean()
    .optional()
    .describe("Fire every time rather than once (state, error, filament)."),
  id: z.number().int().optional().describe("remove: the watch id."),
});

/** What the printer is doing: its state, camera, watches, timelapses and errors. */
export function machineTools(kit: PrinterKit): ToolDef[] {
  const { ctx, cfg, configured, notReady, access, workDir, withStore, worklogText } = kit;
  return [
    {
      name: "printer_status",
      description: `Everything about ${cfg.name} (the Bambu Lab 3D printer) right now: state, progress, time left, temperatures, every AMS slot's filament (material, color, how much is left), humidity, errors in Bambu's own words, whether it can take a print from you, and the shared work log: what every conversation is printing or about to, in which colors, what each loaded spool is for and when the AMS last changed. Read the 'printing' skill before planning or troubleshooting a print.`,
      inputSchema: z.object({}),
      handler: async () => {
        if (!configured) return notReady();
        try {
          const snap = await access().snapshot();
          const body = describeStatus(snap.state, loadErrorDb(ctx.dataDir), {
            name: cfg.name,
            via: snap.via,
            modules: snap.modules,
            route: chooseRoute(
              cfg.send_via,
              snap.state.developerMode,
              existsSync(cfg.bambu_connect_app),
            ),
          });
          const mine = withStore((s) => s.activeWatches(ctx.sessionKey));
          const extra = [
            worklogText(snap.state),
            mine.length ? `Your wake-ups: ${mine.map(describeWatch).join("; ")}.` : "",
          ]
            .filter(Boolean)
            .join("\n");
          return text(
            `${body}${extra ? `\n${extra}` : ""}${snap.via === "direct" ? "\n(Read directly: Edmund's daemon runtime is not running, so starting, cancelling and wake-ups are unavailable until a restart.)" : ""}`,
          );
        } catch (e) {
          return text(`Could not reach the printer: ${(e as Error).message}`, true);
        }
      },
    },
    {
      name: "printer_camera",
      description:
        "A live picture from the printer's camera (chamber light switched on for it). Look at it: the plate, the print in progress, a failure. Returns a frame_id; print_start needs the id of a frame you took after the approver's yes, to show you checked the plate is empty.",
      inputSchema: z.object({
        save_to: z
          .string()
          .optional()
          .describe("Also copy the picture to this path, e.g. to send it."),
      }),
      handler: async (args) => {
        if (!configured) return notReady();
        try {
          const f = await access().frame();
          let saved = f.path;
          if (args.save_to) {
            assertPathSafe(args.save_to);
            writeFileSync(args.save_to, f.jpeg);
            saved = args.save_to;
          }
          return {
            content: [
              {
                type: "text",
                text: `frame_id ${f.id}, taken ${new Date(f.id).toLocaleTimeString("en-US", { timeZone: "America/New_York" })}, saved at ${saved}`,
              },
              image(f.jpeg, "image/jpeg"),
            ],
          };
        } catch (e) {
          return text(`No picture: ${(e as Error).message}`, true);
        }
      },
    },
    {
      name: "printer_watch",
      description:
        "Wake yourself when something happens at the printer: a percent or layer is reached, the print ends (you get a photo), it pauses or changes state, an error appears, or the filament in the AMS changes (e.g. after asking someone to swap a spool). Every print you start already wakes you at 25/50/75%, at the end, on errors and on pauses.",
      inputSchema: WatchInput,
      handler: async (args) => {
        if (!configured) return notReady();
        if (args.action === "list") {
          return text(
            withStore((s) => s.activeWatches(ctx.sessionKey).map(describeWatch).join("\n")) ||
              "No wake-ups set in this conversation.",
          );
        }
        if (args.action === "remove") {
          if (!args.id) return text("Give the id to remove.", true);
          return withStore((s) =>
            s.removeWatch(args.id!, ctx.sessionKey)
              ? text(`Removed #${args.id}.`)
              : text(`No active wake-up #${args.id} here.`, true),
          );
        }
        const kind = args.kind as WatchKind | undefined;
        if (!kind) return text("Say which kind.", true);
        if (kind === "progress" && !args.percent)
          return text("A progress wake-up needs a percent.", true);
        if (kind === "layer" && !args.layer) return text("A layer wake-up needs a layer.", true);
        let printKey = "";
        let baseline = "";
        try {
          const snap = await access().snapshot();
          if (["progress", "layer", "finish"].includes(kind)) printKey = snap.printKey;
          if (kind === "filament") {
            baseline = trayFingerprint(
              allTrays(snap.state),
              args.slot ? [args.slot - 1] : undefined,
            );
          }
        } catch (e) {
          if (kind === "filament")
            return text(`Cannot read the AMS to set this: ${(e as Error).message}`, true);
        }
        const w = withStore((s) =>
          s.addWatch({
            sessionKey: ctx.sessionKey,
            kind,
            threshold: kind === "progress" ? args.percent : kind === "layer" ? args.layer : null,
            slot: args.slot ? args.slot - 1 : null,
            note: args.note,
            printKey,
            repeat: args.repeat ?? false,
            baseline,
          }),
        );
        return text(
          `Set: ${describeWatch(w)}.${printKey === "" && ["progress", "layer", "finish"].includes(kind) ? " Nothing is printing, so it applies to the next print that starts." : ""}`,
        );
      },
    },
    {
      name: "printer_timelapse",
      description:
        "The printer's timelapse videos: list them, or fetch one (the latest by default) into this chat's folder, optionally onto their shelf for a permanent link. Look at it with your video tool before describing it.",
      inputSchema: z.object({
        action: z.enum(["list", "get"]),
        name: z
          .string()
          .optional()
          .describe("get: the file name from the list. Default the newest."),
        share: z
          .boolean()
          .optional()
          .describe("get: also put it on this person's shelf and return the link."),
      }),
      handler: async (args) => {
        if (!configured) return notReady();
        let s: CtrlSession | null = null;
        try {
          s = await CtrlSession.open({
            host: cfg.host,
            accessCode: cfg.access_code,
            expectCn: cfg.serial,
          });
          const files = (await s.list("timelapse")).sort((a, b) => b.time - a.time);
          if (args.action === "list") {
            return text(
              files
                .slice(0, 25)
                .map(
                  (f) =>
                    `${f.name}: "${f.modelName}", ${new Date(f.time * 1000).toLocaleString("en-US", { timeZone: "America/New_York" })}, ${(f.size / 1e6).toFixed(1)} MB, ${(f.durationMs / 1000).toFixed(1)} s`,
                )
                .join("\n") || "No timelapses on the printer.",
            );
          }
          const f = args.name ? files.find((x) => x.name === args.name) : files[0];
          if (!f) return text("No such timelapse.", true);
          const data = await s.download(f.path);
          mkdirSync(join(workDir, "timelapses"), { recursive: true });
          const out = join(workDir, "timelapses", `${safeName(f.modelName || "print")}-${f.name}`);
          writeFileSync(out, data);
          let link = "";
          if (args.share && ctx.config.shelf?.origin) {
            link = shelveFile({
              dataDir: ctx.dataDir,
              sessionKey: ctx.sessionKey,
              src: out,
              origin: ctx.config.shelf.origin,
              title: `Timelapse: ${f.modelName}`,
            }).url;
          }
          return text(
            `Saved "${f.modelName}" timelapse (${(data.length / 1e6).toFixed(1)} MB) at ${out}${link ? `\nPermanent link: ${link}` : ""}`,
          );
        } catch (e) {
          return text(`Timelapse: ${(e as Error).message}`, true);
        } finally {
          s?.close();
        }
      },
    },
    {
      name: "printer_error_lookup",
      description:
        "What a Bambu error code means, in Bambu's words, for codes a person reads off the screen or the app (0300_0100_0001_0007, 0300-400C, HMS_...). Current printer errors already come decoded in printer_status.",
      inputSchema: z.object({ code: z.string() }),
      handler: (args) => {
        const e = lookupCode(args.code, loadErrorDb(ctx.dataDir));
        if (!e) return text(`"${args.code}" does not look like a Bambu error code.`, true);
        return text(
          `${describeError(e)}\nHelp: ${wikiLink(e)}${e.known ? "" : "\nThis code is not in Bambu's list for this printer; search the wiki for it."}`,
        );
      },
    },
  ];
}
