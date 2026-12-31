import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { dmChatGuid, latestMessageInGuids } from "../../../src/imessage/participants.ts";
import { sendMessage } from "../../../src/imessage/send.ts";
import { recordToolSend, sendIntoSmsConversation } from "../../../src/mcp/tools/message.ts";
import type { ToolDef } from "../../../src/mcp/tools/types.ts";
import type { PrinterAccess } from "../src/access.ts";
import { findAskGuid } from "../src/approval.ts";
import { groupAsk, mayTakeJob } from "../src/ask.ts";
import { colorName } from "../src/color.ts";
import { describePlan } from "../src/describe.ts";
import { describeNeed, planFilaments, planFingerprint, trayFingerprint } from "../src/filament.ts";
import { filamentConfirmation } from "../src/gate.ts";
import { framesDir } from "../src/settings.ts";
import { bedLabelFor } from "../src/threemf.ts";
import { allTrays, formatMinutes } from "../src/watches.ts";
import { type PrinterKit, text } from "./kit.ts";

const ApprovalInput = z.object({
  action: z
    .enum(["start", "cancel", "resume", "plate", "filament"])
    .describe(
      "start, cancel or resume a print; plate: after the yes to a print, when print_start's plate check is unsure, send your photo of the plate to confirm it is clear; filament: only for someone who approves their own prints, before asking them to start: ask them to confirm the spools it will use are the right ones and are loaded.",
    ),
  job_id: z
    .number()
    .int()
    .optional()
    .describe("start and plate: the job. cancel/resume: the job if it is one of Edmund's."),
  frame_id: z
    .number()
    .int()
    .optional()
    .describe("plate: the printer_camera frame_id of the photo to send, taken after the yes."),
  message: z
    .string()
    .describe(
      'Your ask in your own voice, e.g. "Hey Alex, Sam wants to print a dragon. Can you put red PLA in slot 4?" For a plate check, say what you see: "Can you confirm the plate is clear? I think I see a faint line at the front, but it looks fine to print." The facts and how to answer are added after it.',
    ),
});

/** Asking for the yes, in the chat where it is read back from. */
export function approvalTools(kit: PrinterKit): ToolDef[] {
  const {
    ctx,
    configured,
    notReady,
    access,
    approverList,
    approver,
    isApproverSession,
    withStore,
    decisionOf,
    approverHere,
    chatHere,
    selfOf,
  } = kit;
  return [
    {
      name: "print_request_approval",
      description: `Ask ${approver} to approve a print (or a cancel or resume). Nothing starts without their yes. It goes into this group if they are in it (a Messages group or a group text), otherwise to their DM in Messages, with the job's facts and the swaps it needs added after your words; the reply is read from that conversation's own record, never from you, and you are woken when it comes. A print made in another conversation can be asked for from one ${approver} is in: asking brings the print here, asks made for it elsewhere stop counting, and from then on it is started here and its end is reported here. Needs the requester's design OK recorded first (print_job update design_ok). After the yes, if print_start's plate check is unsure, use action "plate" with your printer_camera frame_id to send them the photo and ask them to confirm the plate is clear; their yes counts as the plate check for 15 minutes. Someone ${approver} has let approve their own prints is asked in their own chat instead of ${approver}, in two steps: first action "filament" (they confirm the spools the print will use are the right ones and are loaded), then action "start"; print_job says when that applies.`,
      inputSchema: ApprovalInput,
      handler: async (args) => {
        if (!configured) return notReady();
        if (approverList.length === 0)
          return text(
            "No approver is configured ([printer].approvers or [security].operator_handles).",
            true,
          );
        // The printer is read once, by the first check that needs it: a
        // refusal the store alone decides does not wait on the printer.
        type Snapshot = Awaited<ReturnType<PrinterAccess["snapshot"]>>;
        let snapshot: Promise<Snapshot | null> | null = null;
        const readPrinter = (): Promise<Snapshot | null> => {
          snapshot ??= access()
            .snapshot()
            .catch(() => null);
          return snapshot;
        };
        const made = args.job_id ? withStore((s) => s.job(args.job_id!)) : null;
        const present = approverHere();
        // A print made elsewhere can be asked for here when an approver is in
        // this conversation (ask.ts). From here on it is read as it will
        // stand once the ask is out; it moves only when the ask has gone.
        const taking =
          !!made &&
          made.originSession !== ctx.sessionKey &&
          mayTakeJob({ action: args.action, jobStatus: made.status, approverHere: present });
        const job =
          made && taking
            ? { ...made, originSession: ctx.sessionKey, originChat: chatHere() }
            : made;
        // Someone the approver lets approve their own prints answers for a job of theirs.
        const self = args.action === "cancel" || args.action === "resume" ? null : selfOf(job);
        const deciders = self ? [...approverList, self] : approverList;
        const asked = self ? job?.requester || "the person whose print it is" : approver;
        let facts = "";
        let plan = null;
        let target = "";
        let attachments: string[] = [];
        let frameMs: number | null = null;
        if (args.action === "plate") {
          if (!job) return text("Which job? The plate check is for a print job.", true);
          if (job.originSession !== ctx.sessionKey)
            return text("Ask from the conversation the print belongs to.", true);
          const startAsk = withStore((s) => s.liveApproval(job.id, "start"));
          const yes = startAsk ? decisionOf(startAsk, deciders) : null;
          if (!startAsk || yes?.verdict !== "approve")
            return text(
              `${asked} has not said yes to this print yet; the plate check comes after that yes.`,
              true,
            );
          if (!args.frame_id)
            return text("Pass the frame_id of your printer_camera photo of the plate.", true);
          const photo = join(framesDir(ctx.dataDir), `${args.frame_id}.jpg`);
          if (!existsSync(photo))
            return text(`No frame ${args.frame_id}; take one with printer_camera.`, true);
          if (args.frame_id < yes.ms)
            return text(
              "That photo is from before the yes; take a new one with printer_camera.",
              true,
            );
          attachments = [photo];
          frameMs = args.frame_id;
          facts = `The plate for ${job.title}, just now. Reply yes if it is clear, or no.`;
        } else if (args.action === "filament") {
          if (!job) return text("Which job? The filament check is for a print job.", true);
          if (job.originSession !== ctx.sessionKey)
            return text("Ask from the conversation the print belongs to.", true);
          if (!self)
            return text(
              `${approver} approves this print, and the filament is part of what they say yes to. The filament check is only for someone who approves their own prints.`,
              true,
            );
          const st = await readPrinter();
          if (!st) return text("Cannot read the printer to see what is loaded.", true);
          plan = planFilaments(job.needs, allTrays(st.state), job.prefer);
          if (!plan.ok)
            return text(
              `Not everything this print needs is loaded, so there is nothing to confirm yet:\n${describePlan(plan, allTrays(st.state))}\nAsk them to load it (printer_watch with kind filament tells you when), then ask again.`,
              true,
            );
          // What the AMS reports is what it was told; a spool set by hand is only as right as whoever set it.
          facts = `${job.title} will print with: ${plan.assignments
            .map(
              (a) =>
                `${colorName(a.need.color)} ${a.need.type} from ${a.tray.label}${a.tray.rfid ? "" : " (set by hand)"}`,
            )
            .join("; ")}. Reply yes if those are the spools you want and they are loaded, or no.`;
        } else if (args.action === "start") {
          if (!job) return text("Which job? Create one with print_job first.", true);
          if (job.originSession !== ctx.sessionKey)
            return text(
              present
                ? `Job ${job.id} is ${job.status.replace("_", " ")}, so it cannot be brought into this conversation now.`
                : `Ask from the conversation the print belongs to. ${approver} is not in this one, and a print can be asked for only where it was made or where ${approver} is.`,
              true,
            );
          if (job.workId === null)
            return text(
              "This print is not in the shared work log. File it with print_worklog submit (what it is, who it is for, the colors), then attach the job: print_job update with work_id.",
              true,
            );
          if (!job.designNote)
            return text(
              `Record ${job.requester || "the requester"}'s OK on the design first (print_job update design_ok with their words).`,
              true,
            );
          if (["printing", "starting", "finished", "failed", "cancelled"].includes(job.status))
            return text(`Job ${job.id} is ${job.status}.`, true);
          const st = await readPrinter();
          if (!st) return text("Cannot read the printer to plan the filament.", true);
          plan = planFilaments(job.needs, allTrays(st.state), job.prefer);
          const uses = [
            ...plan.assignments.map(
              (a) => `${colorName(a.need.color)} ${a.need.type} from ${a.tray.label}`,
            ),
            ...plan.swaps.map(
              (s) =>
                `${colorName(s.need.color)} ${s.need.type} in ${s.slot.label} (needs loading${s.replaces ? `, replacing the ${colorName(s.replaces.color)}` : ""})`,
            ),
          ];
          facts = `${job.title} for ${job.requester}: about ${formatMinutes(job.estimateS / 60)}, ${job.weightG.toFixed(0)} g, ${bedLabelFor(job.plateType)}. Filament: ${uses.join("; ")}. Reply yes to print it, or no.`;
          if (plan.unplaceable.length)
            return text(
              `This design needs more colors than the AMS can hold: ${plan.unplaceable.map(describeNeed).join("; ")}.`,
              true,
            );
          if (self) {
            // Their yes to their own print stands only with their word on the spools.
            const ask = withStore((s) => s.liveApproval(job.id, "filament"));
            const filament = filamentConfirmation({
              now: Date.now(),
              job,
              filamentConfirm: ask ? { approval: ask, decision: decisionOf(ask, deciders) } : null,
              deciders,
              plan,
              // The daemon knows when the AMS last changed and checks that at the start.
              amsChangedMs: null,
            });
            if (filament.state !== "valid")
              return text(
                `${asked} approves their own prints, and that takes one step before the go-ahead. ${filament.problem}`,
                true,
              );
          }
        } else {
          const st = await readPrinter();
          if (!st) return text("Cannot read the printer.", true);
          target = st.state.taskName;
          facts = `"${target}" is ${st.state.stateLabel}${st.state.percent !== null ? ` at ${st.state.percent}%` : ""}. Reply yes to ${args.action} it, or no.`;
        }
        // Where to ask: this group when the approver is in it, else the approver's DM.
        let chatGuid = "";
        let to = "";
        let isGroup = false;
        // A group text is asked, and answered, on the text-message line.
        const group = groupAsk(ctx.sessionKey, present);
        const bySms = group?.bySms ?? false;
        if (group) {
          chatGuid = group.chatGuid;
          to = group.to;
          isGroup = true;
        }
        if (!to && self) {
          // Their own print: asked here, in their own chat.
          to = self;
          chatGuid =
            latestMessageInGuids(ctx.chatDb, ctx.chatGuids)?.chatGuid ?? dmChatGuid(ctx.chatDb, to);
        }
        if (!to) {
          to = approverList[0]!;
          chatGuid = isApproverSession
            ? (latestMessageInGuids(ctx.chatDb, ctx.chatGuids)?.chatGuid ??
              dmChatGuid(ctx.chatDb, to))
            : dmChatGuid(ctx.chatDb, to);
        }
        const body = `${args.message.trim()}\n\n${facts}`;
        const st = await readPrinter();
        const askedMs = Date.now();
        const sent = bySms
          ? await sendIntoSmsConversation(ctx, body, attachments[0])
          : await sendMessage({ to, isGroup, text: body, chatGuid, attachments });
        if (!sent.ok) return text(`Could not send the ask: ${sent.error}`, true);
        const ownChat = bySms || ctx.chatGuids.includes(chatGuid);
        if (ownChat) recordToolSend(ctx);
        const approval = withStore((s) => {
          // The ask is out, in front of the approver: the print lives here now.
          if (
            job &&
            taking &&
            !s.moveJob(job.id, { session: ctx.sessionKey, chat: job.originChat })
          )
            return null;
          const a = s.createApproval({
            jobId: job?.id ?? null,
            action: args.action,
            chatGuid,
            sessionKey: ctx.sessionKey,
            askedMs,
            askText: body,
            // A filament check is about the plan as it stood: these filaments from these trays.
            trays:
              args.action === "filament" && plan
                ? planFingerprint(plan)
                : st
                  ? trayFingerprint(allTrays(st.state))
                  : "",
            plan,
            target,
            frameMs,
          });
          if (job && args.action === "start") s.updateJob(job.id, { status: "awaiting_approval" });
          if (job?.workId) s.touchWork(job.workId);
          s.log(
            "approval_asked",
            `${args.action} in ${isGroup ? "the group" : self && to === self ? "their own DM (they approve their own prints)" : "the approver's DM"}`,
            job?.id ?? null,
          );
          return a;
        });
        if (!approval)
          return text(
            `The ask went out, but job ${job?.id} changed while it did and could not be brought into this conversation. Read it again with print_job get before saying anything more about it.`,
            true,
          );
        // Find the ask in Messages so a tapback on it counts. A group text has
        // no tapbacks; a reaction there is tied to the ask by the words it quotes.
        for (let i = 0; i < 6 && !bySms; i++) {
          await Bun.sleep(1000);
          const guid = findAskGuid(ctx.chatDb, chatGuid, askedMs, args.message);
          if (guid) {
            withStore((s) => s.setAskGuid(approval.id, guid));
            break;
          }
        }
        const where = isGroup ? "in this group" : ownChat ? "here" : `in ${approver}'s DM`;
        const moved = taking
          ? ` Job ${job?.id} was made in another conversation and is with this one now: start it here after the yes, and its end is reported here. An ask made for it elsewhere no longer counts.`
          : "";
        const byText = bySms
          ? " Over text a yes in words is what counts; a reaction counts only as a like on the ask itself."
          : "";
        if (args.action === "plate")
          return text(
            `Sent ${asked} the photo ${where}. Do not repeat it.${ownChat ? " It is already in this chat." : ""} When they say it is clear you will be woken; then call print_start with job_id ${job?.id} and frame_id ${frameMs}. Their yes stands for 15 minutes.`,
          );
        if (args.action === "filament")
          return text(
            `Asked ${asked} ${where} to confirm the filament. Do not repeat it; it is already in this chat. When they say the spools are right and loaded, ask for the go-ahead: print_request_approval with action "start". Their word stands for 30 minutes, and only while the AMS stays as it is.`,
          );
        if (self && to === self)
          return text(
            `Asked ${asked} ${where} for the go-ahead; they approve their own prints. Do not repeat the ask; it is already in this chat. After their yes: printer_camera, look at the plate yourself, then print_start.`,
          );
        return text(
          `Asked ${where}. Do not repeat the ask.${ownChat ? " It is already in this chat, so do not send it again in your reply." : ` Tell ${job?.requester || "them"} you have asked ${approver} if useful.`} You will be woken when ${approver} answers${plan && !plan.ok ? "; meanwhile a filament wake-up (printer_watch kind filament) will tell you when the swap is done" : ""}.${moved}${byText}`,
        );
      },
    },
  ];
}
