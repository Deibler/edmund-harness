import { z } from "zod";
import type { ToolDef } from "../../../src/mcp/tools/types.ts";
import { chatIdFromKey, isGroupSession } from "../../../src/sessions/key.ts";
import { colorName } from "../src/color.ts";
import type { WorkFilament } from "../src/store.ts";
import { allTrays } from "../src/watches.ts";
import { trayHolding } from "../src/worklog.ts";
import { FilamentInput, type PrinterKit, text } from "./kit.ts";

const WorklogInput = z.object({
  action: z.enum(["submit", "list", "update", "close"]),
  work_id: z.number().int().optional().describe("update/close: the entry."),
  title: z.string().optional().describe('submit: what it is called, e.g. "Sam\'s dragon".'),
  who: z
    .string()
    .optional()
    .describe("submit: who it is for, by name. Defaults to this DM's contact."),
  summary: z
    .string()
    .optional()
    .describe(
      "submit/update: what the print is, in a sentence or two, for someone who has not seen this conversation: the thing, how many, how big, how many plates. Every conversation can read it, so nothing private.",
    ),
  filaments: z
    .array(FilamentInput)
    .optional()
    .describe(
      "submit/update: every color it will print in, as tray numbers (what is loaded) or material and hex color.",
    ),
  note: z.string().optional().describe("close: why it was dropped, in a few words."),
});

/** The work log the conversations that print share. */
export function worklogTools(kit: PrinterKit): ToolDef[] {
  const { ctx, withStore, worklogText, printerNow, filedFilaments } = kit;
  return [
    {
      name: "print_worklog",
      description:
        "The shared print work log: what every conversation is making on the printer, for whom and in which colors, what each loaded spool is for, and what changed in the AMS and when. It is how you know why the printer holds the colors it does, and how the other conversations know about your print. Read it before planning one (printer_status shows it too). Submit yours BEFORE you start on a print, before slicing: what it is, who it is for, a sentence or two on what the print is, and every color it will use. One entry per piece of work, however many plates. It keeps itself up after that: where an entry stands comes from its jobs, its colors from the sliced files, and an entry nobody is working on lapses after two days. Close one only when the person drops the idea.",
      inputSchema: WorklogInput,
      handler: async (args) => {
        const printer = await printerNow();
        const trays = printer ? allTrays(printer) : null;
        if (args.action === "list") return text(worklogText(printer));
        if (args.action === "submit") {
          const title = args.title?.trim() ?? "";
          const summary = args.summary?.trim() ?? "";
          if (!title || !summary)
            return text(
              "Give a title and a summary: what the print is, in a sentence or two, for someone who has not seen this conversation.",
              true,
            );
          if (!args.filaments?.length)
            return text(
              "Say which colors it will use (filaments): a tray number for something loaded, or a material and hex color.",
              true,
            );
          const handle = isGroupSession(ctx.sessionKey) ? "" : chatIdFromKey(ctx.sessionKey);
          const who = args.who?.trim() || (handle ? (ctx.contacts.displayName(handle) ?? "") : "");
          if (!who) return text("Say who the print is for (who).", true);
          const filaments = filedFilaments(args.filaments, trays);
          if ("error" in filaments) return text(filaments.error, true);
          const work = withStore((s) =>
            s.createWork({
              sessionKey: ctx.sessionKey,
              title,
              who,
              summary,
              filaments: filaments.list,
            }),
          );
          const missing = trays ? filaments.list.filter((f) => !trayHolding(f, trays)) : [];
          return text(
            [
              `Filed as work #${work.id}. What you slice and the jobs you create in this conversation go under it.`,
              !trays
                ? "The printer could not be read, so what is loaded is unknown."
                : missing.length
                  ? `Not loaded right now: ${missing.map((f) => `${colorName(f.color)} ${f.type}`).join(", ")}. Before asking anyone to swap a spool, look below at what each loaded spool is for; another conversation's print may be using it.`
                  : "Everything it needs is loaded right now.",
              worklogText(printer),
            ].join("\n"),
          );
        }
        const work = args.work_id !== undefined ? withStore((s) => s.work(args.work_id!)) : null;
        if (!work) return text("No such entry; give its work_id.", true);
        if (work.sessionKey !== ctx.sessionKey)
          return text("That entry belongs to another conversation; only it can change it.", true);
        if (args.action === "close") {
          const running = withStore((s) => s.jobsOfWork([work.id])).some((j) =>
            ["starting", "printing"].includes(j.status),
          );
          if (running)
            return text("It is printing; it closes itself when the print is over.", true);
          withStore((s) => s.closeWork(work.id, args.note ?? ""));
          return text(`Closed #${work.id}. It no longer shows as current work.`);
        }
        const patch: {
          title?: string;
          summary?: string;
          who?: string;
          filaments?: WorkFilament[];
        } = {};
        if (args.title?.trim()) patch.title = args.title.trim();
        if (args.summary?.trim()) patch.summary = args.summary.trim();
        if (args.who?.trim()) patch.who = args.who.trim();
        if (args.filaments?.length) {
          const filaments = filedFilaments(args.filaments, trays);
          if ("error" in filaments) return text(filaments.error, true);
          patch.filaments = filaments.list;
        }
        withStore((s) => s.updateWork(work.id, patch));
        return text(`Updated #${work.id}.\n${worklogText(printer)}`);
      },
    },
  ];
}
