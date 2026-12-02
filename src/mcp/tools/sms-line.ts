import { join } from "node:path";
import { z } from "zod";
import type { Config } from "../../config/config.ts";
import type { CronStore } from "../../cron/store.ts";
import { stageRelayMedia } from "../../relay/relay-media.ts";
import type { ContactBook } from "../../sessions/contacts.ts";
import { normalizeHandle } from "../../sessions/key.ts";
import { StateStore } from "../../sessions/store.ts";
import { admitSmsSender } from "../../sms/admission.ts";
import { resolveTwilioCreds } from "../../sms/creds.ts";
import { foldHeldIntoTranscript, heldReleaseText, heldSenderBlock } from "../../sms/held.ts";
import {
  downloadMedia,
  parseMessageMedia,
  sdkConversationMediaApi,
  sdkMessageMediaFetcher,
} from "../../sms/media.ts";
import { smsChatGuidFor, smsKeyFor } from "../../sms/session.ts";
import { type HeldText, SmsStore } from "../../sms/store.ts";
import type { ToolContext } from "../context.ts";
import { isOperatorConversation } from "./daemon.ts";
import type { ToolDef, ToolResult } from "./types.ts";

/**
 * The operator's side of the text-message line's door.
 *
 * A text from a number that is not admitted is held and reported in the
 * operator's conversation (src/sms/held.ts). These are what that report
 * points at: `sms_held` to read what is waiting, `sms_admit` to let a number
 * in. Only the operator's own conversation has them, because letting a
 * number in gives whoever holds it a conversation at the contact tier.
 */

const text = (body: string, isError = false): ToolResult => ({
  content: [{ type: "text", text: body }],
  ...(isError ? { isError: true } : {}),
});

const AdmitInput = z
  .object({
    handle: z
      .string()
      .min(1)
      .describe(
        "The phone number to let in, E.164 (e.g. '+15551230001'), as the held-text report or `sms_held()` showed it.",
      ),
  })
  .strict();

/** Fetch what a held text carried. Injectable: a test has no Twilio. */
export type HeldMediaFetcher = (
  texts: HeldText[],
  destDir: string,
) => Promise<{ paths: string[]; missed: number }>;

/** The production fetcher: the REST record of each wordless text, then its files. */
const fetchHeldMedia: HeldMediaFetcher = async (texts, destDir) => {
  const wordless = texts.filter((t) => !t.body.trim());
  if (wordless.length === 0) return { paths: [], missed: 0 };
  const resolved = await resolveTwilioCreds();
  if (!resolved) return { paths: [], missed: wordless.length };
  const fetchMedia = sdkMessageMediaFetcher(resolved.creds);
  const api = sdkConversationMediaApi(resolved.creds);
  const paths: string[] = [];
  let missed = 0;
  for (const t of wordless) {
    try {
      const media = parseMessageMedia(await fetchMedia(t.conversationSid, t.messageSid));
      if (media.length === 0) {
        missed++;
        continue;
      }
      const chatServiceSid = await api.chatServiceSid(t.conversationSid);
      for (const m of media) {
        const path = await downloadMedia({
          creds: resolved.creds,
          chatServiceSid,
          media: m,
          destDir,
        });
        if (path) paths.push(path);
        else missed++;
      }
    } catch {
      missed++;
    }
  }
  return { paths, missed };
};

/** What letting a number in needs. The tool and the dashboard both pass it. */
export type AdmitDeps = {
  config: Config;
  dataDir: string;
  contacts: Pick<ContactBook, "displayName" | "label">;
  cron: Pick<CronStore, "create">;
  /** Who opened the door: a session key, or a surface such as "dashboard". */
  by: string;
  fetchMedia?: HeldMediaFetcher;
};

export type AdmitResult =
  | {
      ok: true;
      handle: string;
      who: string;
      /** They could already text the line before this call. */
      alreadyAdmitted: boolean;
      /** Held texts handed to the conversation with them. */
      released: number;
      files: number;
      missed: number;
      /** The conversation that will answer, when anything was released. */
      sessionKey: string | null;
    }
  | { ok: false; error: string };

/**
 * Let a number text the line and hand on whatever of theirs was held: into
 * the transcript at the times it came, its files into that conversation's
 * sandbox, and one turn there to answer. The only implementation: the
 * `sms_admit` tool and the dashboard's "Let in" both call it.
 */
export async function admitAndRelease(rawHandle: string, deps: AdmitDeps): Promise<AdmitResult> {
  const handle = normalizeHandle(rawHandle);
  if (!/^\+?\d{8,15}$/.test(handle)) {
    return { ok: false, error: `${rawHandle} is not a phone number` };
  }
  const { config, contacts } = deps;
  const store = new SmsStore(deps.dataDir);
  try {
    const before = admitSmsSender(handle, {
      sms: config.sms,
      store,
      isKnownSender: (h) => contacts.displayName(h) !== null,
    });
    if (config.sms.allowlist.length > 0 && !before.admitted) {
      return {
        ok: false,
        error: `[sms].allowlist is set in config.toml, and it alone decides who may text the line. ${handle} is not on it; add it there.`,
      };
    }
    store.admit(handle, "operator", deps.by);
    const who = contacts.label(handle) ?? handle;
    const base = { ok: true as const, handle, who, alreadyAdmitted: before.admitted };

    const held = store.held(handle);
    if (held.length === 0) {
      return { ...base, released: 0, files: 0, missed: 0, sessionKey: null };
    }

    const sessionKey = smsKeyFor(handle);
    const fetched = await (deps.fetchMedia ?? fetchHeldMedia)(
      held,
      join(deps.dataDir, "sms-media"),
    );
    let files: string[] = [];
    let images: string[] = [];
    let missed = fetched.missed;
    if (fetched.paths.length > 0) {
      const staged = stageRelayMedia({
        mediaPaths: fetched.paths,
        targetSessionKey: sessionKey,
        originatorDisplayName: "held texts",
      });
      if (staged.ok) {
        files = staged.staged.paths;
        images = staged.staged.imagePaths;
      } else {
        missed += fetched.paths.length;
      }
    }

    foldHeldIntoTranscript(store, handle);
    const state = new StateStore(deps.dataDir);
    try {
      if (!state.getSession(sessionKey)) {
        // A fire for a session with no record is skipped (scheduler/fire.ts).
        state.upsertSession({
          sessionKey,
          claudeSessionId: null,
          chatGuid: smsChatGuidFor(handle),
          isGroup: 0,
          lastInboundMs: 0,
          lastOutboundMs: 0,
        });
      }
    } finally {
      state.close();
    }
    deps.cron.create({
      sessionKey,
      systemEvent: heldReleaseText({
        sender: { handle, label: contacts.label(handle), texts: held },
        files,
        missed,
      }),
      schedule: { kind: "once", atMs: Date.now() },
      gracePeriodMs: null,
      attachImages: images.length > 0 ? images : undefined,
    });
    return { ...base, released: held.length, files: files.length, missed, sessionKey };
  } finally {
    store.close();
  }
}

export function smsLineTools(
  ctx: ToolContext,
  deps: { fetchMedia?: HeldMediaFetcher } = {},
): ToolDef[] {
  if (!ctx.config.sms.enabled || !isOperatorConversation(ctx)) return [];
  return [
    {
      name: "sms_held",
      description:
        "List the texts being held on the text-message (SMS) line: messages from numbers that are not let in yet, which nobody has answered. Grouped by sender, oldest first. Use it when the person asks who has texted the SMS number, or before `sms_admit`.",
      inputSchema: z.object({}),
      handler: async () => {
        const store = new SmsStore(ctx.dataDir);
        try {
          const bySender = new Map<string, HeldText[]>();
          for (const t of store.held()) {
            const list = bySender.get(t.handle);
            if (list) list.push(t);
            else bySender.set(t.handle, [t]);
          }
          if (bySender.size === 0) return text("no texts are being held");
          const blocks = [...bySender.entries()].map(([handle, texts]) =>
            heldSenderBlock({ handle, label: ctx.contacts.label(handle), texts }).join("\n"),
          );
          return text(
            `${blocks.join("\n\n")}\n\nTo let one in and hand its texts to the conversation with it: \`sms_admit(handle)\`.`,
          );
        } finally {
          store.close();
        }
      },
    },
    {
      name: "sms_admit",
      description:
        "Let a phone number text the text-message (SMS) line. From then on its texts reach you in a conversation with that number, and any texts of theirs that were being held are handed to that conversation now, which answers them. Call it when the person you are talking to says to let a number in, or wants a number to be able to text you. It sends nothing by itself.",
      inputSchema: AdmitInput,
      handler: async (args) => {
        const r = await admitAndRelease(String(args.handle), {
          config: ctx.config,
          dataDir: ctx.dataDir,
          contacts: ctx.contacts,
          cron: ctx.cron,
          by: ctx.sessionKey,
          fetchMedia: deps.fetchMedia,
        });
        if (!r.ok) return text(`error: ${r.error}`, true);
        if (r.released === 0) {
          return text(
            `${r.who} may text the SMS line${r.alreadyAdmitted ? " (they already could)" : " from now on"}. Nothing of theirs was being held, so nothing was handed on.`,
          );
        }
        const n = r.released;
        const fileNote =
          r.files + r.missed > 0
            ? ` ${r.files} attachment${r.files === 1 ? "" : "s"} fetched${r.missed > 0 ? `, ${r.missed} could not be` : ""}.`
            : "";
        return text(
          `${r.who} may text the SMS line from now on. ${n} held text${n === 1 ? "" : "s"} of theirs ${n === 1 ? "was" : "were"} handed to the conversation with ${r.handle} (${r.sessionKey}), which will answer them over SMS.${fileNote} You do not need to answer them yourself.`,
        );
      },
    },
  ];
}
