import { z } from "zod";
import { dmChatGuid, latestMessageInGuids } from "../../../src/imessage/participants.ts";
import { sendMessage } from "../../../src/imessage/send.ts";
import { recordToolSend } from "../../../src/mcp/tools/message.ts";
import type { ToolDef } from "../../../src/mcp/tools/types.ts";
import { chatIdFromKey, normalizeHandle } from "../../../src/sessions/key.ts";
import { findAskGuid } from "../src/approval.ts";
import { type PrinterKit, text } from "./kit.ts";

const ApproversInput = z.object({
  action: z.enum(["list", "allow", "revoke"]),
  who: z
    .string()
    .optional()
    .describe("allow/revoke: the person, by the name they are saved under, or their number."),
  message: z
    .string()
    .optional()
    .describe(
      "allow: your question to the approver in your own voice. The person, their number and what it lets them do are added after it.",
    ),
});

/** Who may approve their own prints. */
export function approverTools(kit: PrinterKit): ToolDef[] {
  const {
    ctx,
    configured,
    access,
    approverList,
    approver,
    isApproverSession,
    withStore,
    personNamed,
  } = kit;
  return [
    {
      name: "print_approvers",
      description: `Who may approve their own prints. ${approver} can let someone approve the prints they ask for in their own chat with Edmund: that person's yes then starts their print instead of ${approver}'s, after they confirm the filament is right and loaded. Only in ${approver}'s own DM. allow sends ${approver} the question, and their yes in Messages is what turns it on (you cannot turn it on yourself); revoke turns it off at once; list shows who has it.`,
      inputSchema: ApproversInput,
      handler: async (args) => {
        if (!isApproverSession)
          return text(
            `Only ${approver}, in their own DM, decides who approves their own prints.`,
            true,
          );
        const day = (ms: number) =>
          new Date(ms).toLocaleString("en-US", {
            timeZone: "America/New_York",
            month: "short",
            day: "numeric",
            hour: "numeric",
            minute: "2-digit",
          });
        // How a grant was made. Without it a grant made any other way than by
        // a text looks, to whoever reads the list, like one nobody made.
        const grantedHow = (by: string) =>
          !by
            ? ""
            : /^\+?\d|@/.test(by)
              ? `, turned on by a yes in Messages from ${by}`
              : `, turned on by ${by}`;
        if (args.action === "list") {
          // Read Messages for an answer now rather than on the runtime's next tick.
          if (configured) await access().checkApprovals();
          const all = withStore((s) => s.selfApprovers());
          return text(
            all
              .map((p) =>
                p.grantedMs !== null
                  ? `${p.name || p.handle} (${p.handle}): approves their own prints since ${day(p.grantedMs)}${grantedHow(p.grantedBy)}.`
                  : `${p.name || p.handle} (${p.handle}): asked ${day(p.askedMs)}, no yes from ${approver} yet, so not allowed.`,
              )
              .join("\n") ||
              `Nobody approves their own prints; every print needs ${approver}'s yes.`,
          );
        }
        const person = personNamed(args.who ?? "");
        if ("error" in person) return text(person.error, true);
        const label = person.name ? `${person.name} (${person.handle})` : person.handle;
        if (args.action === "revoke") {
          return withStore((s) => s.revokeSelfApprover(person.handle))
            ? text(
                `${label} no longer approves their own prints; theirs need ${approver}'s yes again.`,
              )
            : text(`${label} was not approving their own prints.`, true);
        }
        if (approverList.includes(person.handle))
          return text(`${label} is already an approver.`, true);
        if (withStore((s) => s.approvesOwnPrints(person.handle)))
          return text(`${label} already approves their own prints.`);
        const to = normalizeHandle(chatIdFromKey(ctx.sessionKey));
        const chatGuid =
          latestMessageInGuids(ctx.chatDb, ctx.chatGuids)?.chatGuid ?? dmChatGuid(ctx.chatDb, to);
        const words =
          args.message?.trim() || `Let ${person.name || person.handle} approve their own prints?`;
        const body = `${words}\n\n${label} would approve their own prints: in their own chat with me, their yes starts a print they asked for, with no yes from you, after they confirm the filament is right and loaded. Reply yes to allow it, or no.`;
        const askedMs = Date.now();
        const sent = await sendMessage({ to, isGroup: false, text: body, chatGuid });
        if (!sent.ok) return text(`Could not send the question: ${sent.error}`, true);
        recordToolSend(ctx);
        const approval = withStore((s) => {
          const a = s.createApproval({
            jobId: null,
            action: "grant",
            chatGuid,
            sessionKey: ctx.sessionKey,
            askedMs,
            askText: body,
            trays: "",
            plan: null,
            target: person.handle,
          });
          s.proposeSelfApprover(person.handle, person.name, a.id);
          s.log("approval_asked", `grant for ${person.handle} in the approver's DM`);
          return a;
        });
        for (let i = 0; i < 6; i++) {
          await Bun.sleep(1000);
          const guid = findAskGuid(ctx.chatDb, chatGuid, askedMs, words);
          if (guid) {
            withStore((s) => s.setAskGuid(approval.id, guid));
            break;
          }
        }
        return text(
          `Asked ${approver} here; the question is already in this chat, so do not repeat it. It is not on yet: only their yes in Messages turns it on. When they answer, call print_approvers list to see whether it took.`,
        );
      },
    },
  ];
}
