import { z } from "zod";
import { sanitizeOutbound } from "../../channels/sanitize-outbound.ts";
import { appleMapsLink } from "../../imessage/maps-link.ts";
import { sendMessage } from "../../imessage/send.ts";
import { loadPortalSecret } from "../../portal/token.ts";
import { chatIdFromKey, threadOf } from "../../sessions/key.ts";
import { log } from "../../util/log.ts";
import { assertPathSafe } from "../../util/path-safety.ts";
import { type AccessStore, accessFor, invitationLasts } from "../../webchat/access.ts";
import { mayUseWebsite, siteOrigin } from "../../webchat/admission.ts";
import { keepFile } from "../../webchat/files.ts";
import { SentFiles } from "../../webchat/sent-files.ts";
import { WebChatStore } from "../../webchat/store.ts";
import type { ToolContext } from "../context.ts";
import { recordToolSend, resolveAttachmentPath } from "./message.ts";
import type { ToolDef, ToolResult } from "./types.ts";

/**
 * The website, as the conversation's tools see it.
 *
 * `onWebsite` gives the send tools a second place to send to: during a turn
 * that answers the website they go there, and `where` says otherwise.
 * `websiteTools` gives out the way in.
 *
 * Both exist only in a conversation that may be opened on the website, so
 * every other conversation's tools are exactly what they were.
 */

const Where = z
  .enum(["website", "messages"])
  .optional()
  .describe(
    'Where it goes. Leave it out to answer where this turn came from. "messages" sends a text to their phone, "website" puts it on the page.',
  );

const said = (text: string): ToolResult => ({ content: [{ type: "text", text }] });
const failed = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });

type Args = Record<string, unknown> & { where?: "website" | "messages" };

/** What one send tool does when it sends to the website. */
type Sender = (args: Args, put: (body: string, files?: string[]) => void) => string | null;

const SENDERS: Record<string, Sender> = {
  send_message: (args, put) => {
    const text = sanitizeOutbound(String(args.text ?? "")).trim();
    if (!text) return "empty after sanitize";
    put(text);
    return null;
  },
  send_location: (args, put) => {
    const url = appleMapsLink(args as Parameters<typeof appleMapsLink>[0]);
    const note = sanitizeOutbound(String(args.note ?? "")).trim();
    const label = String(args.name ?? args.address ?? "Open in Maps").replace(/[[\]]/g, "");
    put([note, `[${label}](${url})`].filter(Boolean).join("\n\n"));
    return null;
  },
  send_attachment: (args, put) => {
    put(sanitizeOutbound(String(args.caption ?? "")).trim(), [String(args.file_path)]);
    return null;
  },
};

/** The send tools, able to reach the website as well as Messages. */
export function onWebsite(tools: ToolDef[], ctx: ToolContext): ToolDef[] {
  if (!mayUseWebsite(ctx.config, ctx.sessionKey)) return tools;
  let store: WebChatStore | null = null;
  const website = () => {
    store ??= new WebChatStore(ctx.dataDir);
    return store;
  };
  const answeringThere = () => website().openTurnFor(threadOf(ctx));

  const send = (tool: ToolDef, sender: Sender, args: Args): ToolResult => {
    const chatGuid = answeringThere() ?? ctx.chatGuids[0] ?? "";
    try {
      const problem = sender(args, (body, paths = []) => {
        const files = paths.map((given) => {
          const path = resolveAttachmentPath(given, ctx.sandboxPath);
          assertPathSafe(path);
          return keepFile(ctx.dataDir, ctx.sessionKey, path);
        });
        website().say({ sessionKey: threadOf(ctx), chatGuid, body, files });
        recordToolSend(ctx, body || undefined);
      });
      if (problem) return failed(problem);
    } catch (err) {
      return failed(`${tool.name}: ${(err as Error).message}`);
    }
    log.info(tool.name, "put on the website", { session: ctx.sessionKey });
    return said("sent on the website");
  };

  /** Send in Messages; a file's original is noted, because Messages lets go of its own. */
  const text = async (tool: ToolDef, args: Args): Promise<ToolResult> => {
    const result = await tool.handler(args);
    if (tool.name !== "send_attachment" || result.isError) return result;
    try {
      const path = resolveAttachmentPath(String(args.file_path), ctx.sandboxPath);
      new SentFiles(website().db).add(ctx.sessionKey, path);
    } catch (err) {
      log.warn("webchat", "a sent file was not noted", { err: String(err).slice(0, 200) });
    }
    return result;
  };

  return tools.map((tool): ToolDef => {
    if (tool.name === "react") {
      return {
        ...tool,
        handler: (args) =>
          answeringThere() && !args.target && !args.target_guid
            ? failed(
                "The website has no tapbacks. Say it in a word or reply KEEP_QUIET. To react to a text in Messages, name it with target.",
              )
            : tool.handler(args),
      };
    }
    const sender = SENDERS[tool.name];
    if (!sender || !(tool.inputSchema instanceof z.ZodObject)) return tool;
    return {
      ...tool,
      inputSchema: tool.inputSchema.extend({ where: Where }),
      handler: ({ where, ...args }: Args) => {
        const there = where ? where === "website" : answeringThere() !== null;
        return there ? send(tool, sender, args) : text(tool, args);
      },
    };
  });
}

/** Give out and take back the way in. */
export function websiteTools(ctx: ToolContext): ToolDef[] {
  const origin = siteOrigin(ctx.config);
  if (!origin || !mayUseWebsite(ctx.config, ctx.sessionKey)) return [];
  const { webchat } = ctx.config;
  const withAccess = <T>(use: (access: AccessStore) => T): T => {
    const access = accessFor(ctx.config.webchat, ctx.dataDir, loadPortalSecret(ctx.dataDir));
    try {
      return use(access);
    } finally {
      access.close();
    }
  };

  return [
    {
      name: "send_chat_link",
      description:
        "Text this person a sign-in link to your website, where this same conversation continues on a computer or any browser: every message so far, what you are working on, the files you made and what you remember about them. Use it when they ask for the link or the site, or want to talk from a computer. It sends the link and a short code to their phone itself and never shows them to you, so do not promise to paste a link. Each works once, so send a new one whenever they ask. A link to a job needs none of this: it signs them in by itself.",
      inputSchema: z.object({}).strict(),
      handler: async () => {
        const invitation = withAccess((access) => access.invite(ctx.sessionKey));
        const target = {
          to: chatIdFromKey(ctx.sessionKey),
          isGroup: false,
          chatGuid: ctx.chatGuids[0],
        };
        const link = await sendMessage({
          ...target,
          text: `${origin}/open#${invitation.ticket}`,
        });
        if (!link.ok) return failed(`the link could not be sent: ${link.error}`);
        const code = await sendMessage({
          ...target,
          text: `On another computer, go to ${new URL(origin).host} and enter ${invitation.code}. The link and the code work once, within ${invitationLasts(webchat.link_minutes)}.`,
        });
        recordToolSend(ctx);
        log.info("webchat", "sent a sign-in link", { session: ctx.sessionKey });
        return said(
          code.ok
            ? "Sent to their phone: a sign-in link, and a code for a computer without Messages. They have both, so say only what is worth adding."
            : `The link was sent, but the code was not (${code.error}).`,
        );
      },
    },
    {
      name: "website_sign_ins",
      description:
        'The browsers signed in to this conversation on your website. Lists them, or with `sign_out` ends one (its id) or every one ("all"), at once. Use it when they ask where they are signed in, lost a computer, or did not recognise a sign-in.',
      inputSchema: z.object({
        sign_out: z.string().optional().describe('A sign-in\'s id from the list, or "all".'),
      }),
      handler: ({ sign_out }: { sign_out?: string }) =>
        withAccess((access) => {
          if (sign_out) {
            const n = access.signOut(ctx.sessionKey, sign_out === "all" ? undefined : sign_out);
            return n > 0 ? said(`signed out ${n}`) : failed("no such sign-in");
          }
          const devices = access.devices(ctx.sessionKey);
          if (devices.length === 0) return said("no browser is signed in");
          return said(
            devices
              .map(
                (d) =>
                  `${d.id}  ${d.label}, signed in ${new Date(d.madeMs).toISOString()}, last used ${new Date(d.seenMs).toISOString()}`,
              )
              .join("\n"),
          );
        }),
    },
  ];
}
