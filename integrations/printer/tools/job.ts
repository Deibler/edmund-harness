import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";
import type { ToolDef } from "../../../src/mcp/tools/types.ts";
import { chatIdFromKey, isGroupSession } from "../../../src/sessions/key.ts";
import { assertPathSafe } from "../../../src/util/path-safety.ts";
import { describeJob, describePlan } from "../src/describe.ts";
import { planFilaments } from "../src/filament.ts";
import { copyIntoJobDir, dropViewer, pageUrl } from "../src/settings.ts";
import { readSidecar } from "../src/slicer.ts";
import type { Job } from "../src/store.ts";
import { type PlateInfo, printablePlate, slicedBedType, zipEntry } from "../src/threemf.ts";
import { allTrays, describeTrays } from "../src/watches.ts";
import { type PrinterKit, text } from "./kit.ts";

const JobInput = z.object({
  action: z.enum(["create", "get", "list", "update", "plan"]),
  job_id: z.number().int().optional(),
  file: z.string().optional().describe("create/update: the sliced .gcode.3mf from print_slice."),
  title: z.string().optional(),
  requester: z
    .string()
    .optional()
    .describe("create: who the print is for, by name. Defaults to this DM's contact."),
  design_ok: z
    .string()
    .optional()
    .describe(
      "update: the requester's own words approving the design (quote them). Required before asking to print.",
    ),
  prefer: z
    .record(z.string(), z.number().int())
    .optional()
    .describe(
      'update: substitutes the person accepted, filament number -> tray (1-based slot), e.g. {"2": 3} to print filament 2 from AMS 1 slot 3.',
    ),
  work_id: z
    .number()
    .int()
    .optional()
    .describe(
      "create: the work log entry it belongs to, when this conversation has more than one open. update: file an older job under this entry.",
    ),
  outcome: z
    .string()
    .optional()
    .describe(
      "update: how the print came out, in a line, once it is over: what is good, any defect you or the person can see (strings, rough top, a lifted corner, a color in the wrong place), why it was stopped if it was, and what to change next time. Allowed on a finished or stopped job.",
    ),
});

/**
 * Everything a job takes from its sliced file. A new job and a swapped file
 * both read it here: an update that listed its own fields left out the plate,
 * and the start then named a plate the new file did not have.
 */
function fromSliced(file: string, plate: PlateInfo) {
  const side = readSidecar(file);
  return {
    file,
    plate: plate.index,
    plateType: side?.bedType || slicedBedType(file, plate.index),
    needs: plate.needs,
    estimateS: plate.predictionS,
    weightG: plate.weightG,
    settings: side?.settings ?? {},
  };
}

/** The print job: the thing the approver says yes to. */
export function jobTools(kit: PrinterKit): ToolDef[] {
  const { ctx, configured, notReady, access, workDir, withStore, chatHere, selfOf, filedUnder } =
    kit;
  /** The slicer's picture of the plate, kept with the job. "" when the file has none. */
  const platePicture = (jobId: number, file: string, plate: number): string => {
    const png = zipEntry(file, `Metadata/plate_${plate}.png`);
    if (!png) return "";
    const tmp = join(workDir, `job-${jobId}-plate.png`);
    mkdirSync(workDir, { recursive: true });
    writeFileSync(tmp, png);
    return copyIntoJobDir(ctx.dataDir, jobId, tmp, "plate.png");
  };
  return [
    {
      name: "print_job",
      description:
        "Print jobs: create one from a sliced file (it becomes the thing the approver says yes to; it is filed under this conversation's work log entry), record how a print came out once it is over (update outcome), see or list them, record the requester's approval of the design (design_ok, their words), pin substitute filaments, swap in a re-sliced file, or plan: which AMS slots it will use and exactly what someone has to load or swap first.",
      inputSchema: JobInput,
      handler: async (args) => {
        if (args.action === "list") {
          return text(
            withStore((s) => s.jobs({ limit: 15 }))
              .map(
                (j) =>
                  `${j.id} "${j.title}" for ${j.requester || "?"}: ${j.status.replace("_", " ")}${j.endNote ? ` (${j.endNote})` : ""}`,
              )
              .join("\n") || "No print jobs yet.",
          );
        }
        if (args.action === "create") {
          if (!args.file || !existsSync(args.file))
            return text("Give the sliced .gcode.3mf from print_slice.", true);
          assertPathSafe(args.file);
          const plate = printablePlate(args.file);
          if (!plate)
            return text("That file is not sliced. Slice it with print_slice first.", true);
          const handle = isGroupSession(ctx.sessionKey) ? "" : chatIdFromKey(ctx.sessionKey);
          const requester =
            args.requester || (handle ? (ctx.contacts.displayName(handle) ?? "") : "");
          if (!requester) return text("Say who the print is for (requester).", true);
          const filed = filedUnder(args.work_id);
          if ("error" in filed) return text(filed.error, true);
          const origin = chatHere();
          const job = withStore((s) => {
            const j = s.createJob({
              title:
                args.title ||
                basename(args.file!)
                  .replace(/\.gcode\.3mf$|\.3mf$/i, "")
                  .replace(/_/g, " "),
              requester,
              requesterHandle: handle,
              originSession: ctx.sessionKey,
              originChat: origin,
              ...fromSliced(args.file!, plate),
              source: "",
              preview: "",
              workId: filed.work.id,
            });
            s.touchWork(filed.work.id);
            s.updateJob(j.id, { preview: platePicture(j.id, args.file!, plate.index) });
            return s.job(j.id)!;
          });
          let planText = "";
          if (configured) {
            try {
              const snap = await access().snapshot();
              planText = describePlan(
                planFilaments(job.needs, allTrays(snap.state), job.prefer),
                allTrays(snap.state),
              );
            } catch (e) {
              planText = `Could not read the AMS: ${(e as Error).message}`;
            }
          }
          const own = selfOf(job);
          const earlier = withStore((s) => s.jobs({ session: ctx.sessionKey, limit: 30 }))
            .filter((j) => j.id !== job.id && (j.outcome || j.endNote))
            .slice(0, 3)
            .map(
              (j) =>
                `job ${j.id} "${j.title}" (${j.status}): ${[j.endNote, j.outcome].filter(Boolean).join(" ")}`,
            );
          return text(
            `${describeJob(job, null, "")}\nFiled under work #${filed.work.id}, "${filed.work.title}".\n${earlier.length ? `How earlier prints in this conversation went:\n- ${earlier.join("\n- ")}\n` : ""}${planText}\nNext: show ${requester} the preview and get their OK on the design (record it with design_ok), then ${own ? `because ${requester} approves their own prints: print_request_approval with action "filament" (they confirm the spools are right and loaded), then action "start" for their go-ahead` : "print_request_approval"}.`,
          );
        }
        const job = args.job_id ? withStore((s) => s.job(args.job_id!)) : null;
        if (!job) return text("No such job.", true);
        if (args.action === "get") {
          const a = withStore((s) => s.liveApproval(job.id, "start"));
          return text(describeJob(job, a, pageUrl(ctx.config, job.token)));
        }
        if (args.action === "plan") {
          if (!configured) return notReady();
          const snap = await access().snapshot();
          const plan = planFilaments(job.needs, allTrays(snap.state), job.prefer);
          return text(
            `${describePlan(plan, allTrays(snap.state))}\nLoaded now: ${describeTrays(snap.state)}.`,
          );
        }
        // update
        if (args.outcome?.trim()) {
          // How it came out is recorded after the fact, by the conversation it belongs to.
          if (job.originSession !== ctx.sessionKey)
            return text("That print belongs to another conversation.", true);
          if (["draft", "awaiting_approval", "approved", "starting"].includes(job.status))
            return text("It has not printed yet, so there is no outcome to record.", true);
          withStore((s) => s.updateJob(job.id, { outcome: args.outcome!.trim() }));
          if (
            !args.title &&
            !args.design_ok &&
            !args.prefer &&
            !args.file &&
            args.work_id === undefined
          )
            return text(`Recorded for job ${job.id}: ${args.outcome.trim()}`);
        }
        if (["printing", "starting"].includes(job.status))
          return text("This job is printing; it cannot be changed now.", true);
        const patch: Partial<Job> = {};
        if (args.title) patch.title = args.title;
        if (args.design_ok) patch.designNote = args.design_ok;
        if (args.work_id !== undefined) {
          const filed = filedUnder(args.work_id);
          if ("error" in filed) return text(filed.error, true);
          patch.workId = filed.work.id;
          withStore((s) => s.touchWork(filed.work.id));
        }
        if (args.prefer) {
          patch.prefer = Object.fromEntries(
            Object.entries(args.prefer).map(([f, t]) => [Number(f), Number(t) - 1]),
          );
        }
        let reset = false;
        if (args.file) {
          assertPathSafe(args.file);
          const plate = printablePlate(args.file);
          if (!plate) return text("That file is not sliced.", true);
          Object.assign(patch, fromSliced(args.file, plate), {
            preview: platePicture(job.id, args.file, plate.index),
          });
          reset = true;
        }
        if (args.prefer) reset = true;
        withStore((s) => {
          s.updateJob(job.id, patch);
          // A yes was for the file and colors it saw; a different one needs a new yes.
          if (reset && ["awaiting_approval", "approved"].includes(job.status)) {
            const a = s.liveApproval(job.id, "start");
            if (a) s.expire(a.id);
            s.updateJob(job.id, { status: "draft" });
          }
        });
        if (args.file) dropViewer(ctx.dataDir, job.id);
        const fresh = withStore((s) => s.job(job.id))!;
        return text(
          `${describeJob(fresh, null, "")}${reset && job.status !== "draft" ? "\nThe earlier approval no longer applies to the changed job; ask again." : ""}`,
        );
      },
    },
  ];
}
