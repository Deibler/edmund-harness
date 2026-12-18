import { z } from "zod";
import { CronStore } from "../../cron/store.ts";
import {
  getChatDisplayName,
  getGroupParticipants,
  groupsForHandle,
} from "../../imessage/participants.ts";
import { type RelayInput, relativeAgo, relay } from "../../relay/relay.ts";
import { chatIdFromKey, isGroupSession, isSmsSession } from "../../sessions/key.ts";
import { StateStore } from "../../sessions/store.ts";
import { smsGroupKeyFor } from "../../sms/session.ts";
import { SmsStore } from "../../sms/store.ts";
import type { ToolContext } from "../context.ts";
import type { ToolDef } from "./types.ts";

/**
 * Cross-session messaging surface for the model.
 *
 * `list_contacts` — what the model can see (DM contacts, groupchats the
 * caller is in with Edmund).
 * `message_contact`  — relay a text to one of those targets. Routes through
 * the recipient's session via cron-fire; see relay/relay.ts.
 *
 * Both lines are in scope: iMessage (chat.db) and the text-message line
 * (SmsStore). A conversation on one is a separate session from any on the
 * other, and this is how they hand things to each other.
 *
 * Design note: tool descriptions intentionally do not mention "the other
 * person also has a bot." From the calling bot's POV this looks like
 * direct contact-to-contact messaging. The relay framing is only visible
 * on the *receiving* side, where the system event makes the relay explicit
 * (otherwise an inbound from a non-session-owner would confuse the bot).
 */

const SendMessageInput = z
  .object({
    message: z.string().min(1).describe("The text to send."),
    additional_context: z
      .string()
      .optional()
      .describe(
        "Optional context for the recipient about *why* you're reaching out — e.g. 'this is about the Saturday plans someone mentioned earlier'. Helpful when the recipient may need framing.",
      ),
    is_group_chat: z
      .boolean()
      .describe(
        "REQUIRED confirmation flag. true = sending to a group chat (must also pass group_chat_id, must NOT pass phone_number). false = sending to a single contact's DM (must also pass phone_number, must NOT pass group_chat_id). The redundancy with phone_number/group_chat_id is intentional — it forces you to be sure which target type you mean before any message goes out.",
      ),
    phone_number: z
      .string()
      .optional()
      .describe(
        "E.164 phone number of the contact, e.g. '+17175551234'. ONLY for DM targets (is_group_chat=false). Must be a number you've already seen in message history (check list_contacts first).",
      ),
    group_chat_id: z
      .string()
      .optional()
      .describe(
        "Stable chat GUID for a group chat (the value list_contacts returns). ONLY for group targets (is_group_chat=true). Must be a group both you and the calling user are in. A group text on the text-message (SMS) line has an id that starts 'sms:CH'.",
      ),
    channel: z
      .enum(["imessage", "sms"])
      .optional()
      .describe(
        "ONLY for DM targets. Which line to reach the person on. Leave it out and iMessage is used when there is iMessage history with the number, else the text-message (SMS) line. Pass 'sms' for someone list_contacts shows on the SMS line, or whose iMessage does not deliver (an Android phone).",
      ),
    media_paths: z
      .array(z.string())
      .max(10)
      .optional()
      .describe(
        "Optional: absolute paths of files to attach — PDFs, images, videos, voice memos, anything iMessage accepts (≤100 MB each, ≤250 MB total, ≤10 files). Each file is COPIED into the recipient's sandbox before delivery; image files surface to the recipient inline (they see the pixels), other files are listed in the recipient's envelope with their staged path so the recipient can `send_attachment` them. Use this for handoff like 'send Sam the trip PDF' — generate or grab the file first, then pass its absolute path here.",
      ),
  })
  .strict();

export function contactsTools(ctx: ToolContext): ToolDef[] {
  return [
    {
      name: "list_contacts",
      description:
        "List the contacts and group chats you can message via message_contact, on iMessage and on the text-message (SMS) line. Sections: (1) DMs — every person who has their own session with the assistant, with name, phone, optional email, and last interaction time; one on the SMS line says so; (2) Group chats — only groups where YOU (the calling user) and the assistant are both members, with the group id, name (if any), participant list, and last interaction time; (3) Group texts on the SMS line, the same way, with ids that start 'sms:CH'. Use this BEFORE calling message_contact to find the right phone number or group_chat_id; if a name the user mentioned isn't here, ask the user for the number rather than guessing.",
      inputSchema: z.object({}),
      handler: async () => {
        const text = renderContactList(ctx);
        return { content: [{ type: "text", text }] };
      },
    },
    {
      name: "message_contact",
      description:
        "Get permission for this recipient before sharing private health information. A relay does not authorize forwarding to others. " +
        "Reach out to one of your contacts (DM) or post to a group chat you're in. Uses iMessage, or the text-message (SMS) line for a group text on it (a group_chat_id that starts 'sms:CH') and for a person reached there (channel 'sms'). The recipient receives it as a normal message and may respond — when they do, their response comes back to you as a regular message you can continue the conversation with. Pick the target type explicitly: is_group_chat=true with group_chat_id for groups, is_group_chat=false with phone_number for DMs. The recipient must already exist in message history; new numbers are not accepted. Use list_contacts first to confirm the right id/number. It works from a group chat too: the message is passed along for whoever in the room just asked. Note: this is for messaging *other* contacts — for a mid-turn 'on it' heads-up to whoever you are currently talking to, use `send_message` instead. To hand off media along with the message (PDF, image, video, voice memo, etc.) pass absolute paths in `media_paths` — each file is copied into the recipient's sandbox, images surface to them inline, and non-image files are listed for them to forward via `send_attachment`. Caps: ≤10 files, ≤100 MB each, ≤250 MB total.",
      inputSchema: SendMessageInput,
      handler: async (args) => {
        // The running turn's relay depth and sender, recorded by runModel as
        // it started.
        const state = stateStore(ctx);
        const inboundDepth = state.turnDepth(ctx.sessionKey);
        const origin = relayOrigin(ctx, state);

        const result = relay(
          {
            ...origin,
            message: args.message,
            additionalContext: args.additional_context ?? null,
            isGroupChat: args.is_group_chat,
            phoneNumber: args.phone_number,
            groupChatId: args.group_chat_id,
            inboundDepth,
            mediaPaths: args.media_paths,
            channel: args.channel,
          },
          {
            config: ctx.config,
            chatDb: ctx.chatDb,
            contacts: ctx.contacts,
            state,
            crons: ctx.cron instanceof CronStore ? ctx.cron : (ctx.cron as CronStore),
            sms: smsDirectory(ctx),
          },
        );
        if (!result.ok) return errResp(result.error);
        return {
          content: [
            {
              type: "text",
              text: `relayed to ${result.targetSessionKey} (depth ${result.envelopeDepth})`,
            },
          ],
        };
      },
    },
  ];
}

/**
 * Who a relay from this conversation is from, and where an answer goes.
 *
 * In a DM that is the person. In a group it is whoever's message started the
 * turn (StateStore.turnSender): relays from a group used to be refused
 * because nothing said which of the people in the room had asked. A group
 * turn nobody's message started (a scheduled job, a relay being answered)
 * is from the room itself, which may post only where it shares a member.
 */
export function relayOrigin(
  ctx: ToolContext,
  state: Pick<StateStore, "turnSender">,
): Pick<
  RelayInput,
  "originatorHandle" | "originatorDisplayName" | "replyTo" | "originGroupMembers"
> {
  const id = chatIdFromKey(ctx.sessionKey);
  const onSms = isSmsSession(ctx.sessionKey);
  const nameOf = (h: string) => ctx.contacts.label(h) ?? h;
  if (!isGroupSession(ctx.sessionKey)) {
    return {
      originatorHandle: id,
      originatorDisplayName: nameOf(id),
      replyTo: { kind: "dm", handle: id, channel: onSms ? "sms" : "imessage" },
    };
  }
  const group = onSms ? (smsDirectory(ctx)?.groupInfo(id) ?? null) : null;
  let members: string[] = [];
  let title: string | null = null;
  try {
    members = onSms ? (group?.participants ?? []) : getGroupParticipants(ctx.chatDb, id);
    title = onSms ? (group?.friendlyName ?? null) : getChatDisplayName(ctx.chatDb, id);
  } catch {
    // A room chat.db cannot describe is still a room; it is named by its people, or not at all.
  }
  const people = members.map((h) => (ctx.contacts.displayName(h) ?? nameOf(h)).split(/\s+/)[0]);
  const label = title
    ? `"${title}"`
    : people.length > 0
      ? `with ${people.join(", ")}`
      : "you are in";
  const replyTo = {
    kind: "group" as const,
    groupChatId: onSms ? `sms:${id}` : id,
    label,
  };
  const sender = state.turnSender(ctx.sessionKey);
  if (sender) {
    return { originatorHandle: sender, originatorDisplayName: nameOf(sender), replyTo };
  }
  return {
    originatorHandle: "",
    originatorDisplayName: `the group chat ${label}`,
    replyTo,
    originGroupMembers: members,
  };
}

/**
 * Format the list_contacts output. Pure-ish (only reads chat.db / state),
 * which keeps the rendering testable separately if needed.
 */
function renderContactList(ctx: ToolContext): string {
  const state = stateStore(ctx);
  const inGroup = isGroupSession(ctx.sessionKey);
  // In a group, "you" is whoever's message this turn is answering.
  const senderHandle = inGroup
    ? (state.turnSender(ctx.sessionKey) ?? "")
    : chatIdFromKey(ctx.sessionKey);
  const senderIsGroup = inGroup && !senderHandle;
  const lines: string[] = [];

  // ---- DMs ----
  lines.push("DMs:");
  const sessions = state.listSessions().filter((s) => s.isGroup === 0);
  if (sessions.length === 0) {
    lines.push("  (no DM contacts yet)");
  } else {
    for (const s of sessions) {
      const canon = chatIdFromKey(s.sessionKey);
      const aliases = ctx.contacts.aliasesFor(canon);
      const phones = aliases.filter((h) => !h.includes("@"));
      const emails = aliases.filter((h) => h.includes("@"));
      const onSms = isSmsSession(s.sessionKey);
      const name =
        ctx.contacts.displayName(canon) ??
        (onSms ? ctx.contacts.label(canon) : null) ??
        "(no name on file)";
      const last = relativeAgo(Math.max(s.lastInboundMs, s.lastOutboundMs));
      const handlesStr = [phones.join(", "), emails.join(", ")].filter(Boolean).join(" · ");
      const line = onSms ? ' — on the text-message (SMS) line: channel "sms"' : "";
      lines.push(`  - ${name} — ${handlesStr || canon}${line} — last interaction ${last}`);
    }
  }

  // ---- Group chats ----
  lines.push("");
  lines.push("Group chats (you and the assistant both in):");
  if (senderIsGroup) {
    lines.push(
      "  (this turn was not started by one person's message, so there is nobody whose groups to list)",
    );
    return lines.join("\n");
  }
  const callerCanons = new Set(
    [senderHandle, ...ctx.contacts.aliasesFor(senderHandle)].map((h) => ctx.contacts.canon(h)),
  );

  const callerGroupGuids = new Set(groupsForHandle(ctx.chatDb, senderHandle));
  // Also try canonical aliases of the caller, in case chat.db stored a
  // different handle variant (phone vs Apple ID) than what's in the session key.
  for (const alias of ctx.contacts.aliasesFor(senderHandle)) {
    for (const g of groupsForHandle(ctx.chatDb, alias)) callerGroupGuids.add(g);
  }

  const groupSessions = state.listSessions().filter((s) => s.isGroup === 1);
  const visibleGroups = groupSessions.filter((s) => callerGroupGuids.has(s.chatGuid));
  if (visibleGroups.length === 0) {
    lines.push("  (no shared groups)");
  } else {
    for (const s of visibleGroups) {
      const name = getChatDisplayName(ctx.chatDb, s.chatGuid) ?? "(unnamed)";
      const participants = getGroupParticipants(ctx.chatDb, s.chatGuid).map((h) => {
        const dn = ctx.contacts.displayName(h);
        return dn ? `${dn} (${h})` : h;
      });
      const last = relativeAgo(Math.max(s.lastInboundMs, s.lastOutboundMs));
      lines.push(
        `  - ${s.chatGuid} · ${name} — participants: ${participants.join(", ")} — last interaction ${last}`,
      );
    }
  }

  // ---- Group texts on the SMS line ----
  // chat.db has never heard of these, so they were invisible here and the
  // assistant in an iMessage chat could not name the room it was asked to
  // post in.
  const sms = smsDirectory(ctx);
  if (sms) {
    const mine = sms
      .listGroups()
      .filter((g) => g.participants.some((h) => callerCanons.has(ctx.contacts.canon(h))));
    lines.push("", "Group texts on the text-message (SMS) line (you and the assistant both in):");
    if (mine.length === 0) {
      lines.push("  (no shared group texts)");
    } else {
      const lastMs = (sid: string): number => {
        const session = state.getSession(smsGroupKeyFor(sid));
        return Math.max(
          session?.lastInboundMs ?? 0,
          session?.lastOutboundMs ?? 0,
          sms.lastMessageMs(sid) ?? 0,
        );
      };
      // Most recently used first: the room someone means is usually the live one.
      const rooms = mine
        .map((g) => ({ g, last: lastMs(g.conversationSid) }))
        .sort((x, y) => y.last - x.last);
      for (const { g, last } of rooms) {
        const participants = g.participants.map((h) => {
          const dn = ctx.contacts.label(h);
          return dn && dn !== h ? (dn.includes(h) ? dn : `${dn} (${h})`) : h;
        });
        const name = g.friendlyName ? ` · ${g.friendlyName}` : "";
        lines.push(
          `  - sms:${g.conversationSid}${name} — participants: ${participants.join(", ")} — last interaction ${relativeAgo(last)}`,
        );
      }
    }
  }
  return lines.join("\n");
}

/**
 * The SMS line's records, or null when the line is off. One per tool
 * context, opened on first use like the history tools' (sms-history.ts).
 */
const smsStores = new WeakMap<ToolContext, SmsStore>();
export function smsDirectory(ctx: ToolContext): SmsStore | null {
  if (!ctx.config.sms?.enabled) return null;
  let store = smsStores.get(ctx);
  if (!store) {
    store = new SmsStore(ctx.dataDir);
    smsStores.set(ctx, store);
  }
  return store;
}

/**
 * The tool context exposes the cron store but not the state store — the
 * MCP subprocess needs both. Open state.db read+write here on demand. The
 * underlying `bun:sqlite` connection is cheap to open, and StateStore's
 * constructor is idempotent (mkdirSync + migrate).
 */
function stateStore(ctx: ToolContext): StateStore {
  return new StateStore(ctx.dataDir);
}

function errResp(msg: string) {
  return {
    content: [{ type: "text" as const, text: `error: ${msg}` }],
    isError: true,
  };
}
