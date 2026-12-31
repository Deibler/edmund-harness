import { z } from "zod";
import type { ToolDef } from "../../../src/mcp/tools/types.ts";
import { RenderInput, UpdateInput, safeContentId } from "../src/content-input.ts";
import { isMirrorSession } from "../src/context.ts";
import { summarizeContent } from "../src/protocol.ts";
import { showReadyScreen } from "../src/ready.ts";
import { describeReport, screenReport, whereItIs, wordNote } from "../src/screen.ts";
import { settle } from "../src/settle.ts";
import { type MirrorKit, err, ok } from "./kit.ts";

export const MIRROR_CLOSE_TOOL_NAME = "Close";

/** What is up on the mirror: put there, changed, moved, taken down. */
export function contentTools(kit: MirrorKit): ToolDef[] {
  const { ctx, withStore, put, seen } = kit;
  return [
    {
      name: MIRROR_CLOSE_TOOL_NAME,
      description:
        "Put away the Mirror chat UI. Only when they ask you to dismiss or close it: the mirror closes by itself after you answer. It waits until everything you have to say has been said, and cancels nothing.",
      inputSchema: z.object({}),
      handler: async () => {
        if (!isMirrorSession(ctx.sessionKey)) {
          return {
            content: [{ type: "text", text: "Close() is only available in a Mirror session." }],
            isError: true,
          };
        }
        const id = withStore((store) => store.enqueueLocalClose());
        return {
          content: [
            {
              type: "text",
              text: `Close noted (${id}). The mirror closes once everything has been said, so still tell them anything they are owed.`,
            },
          ],
        };
      },
    },
    {
      name: "render_mirror_content",
      description:
        "Put one thing on the smart mirror. Read the mirror skill first. Ask what you would DRAW before what you would write: `blocks` makes a widget out of figures, charts, rings, a month, a map, an hour strip, pictures; keep it near 12 words. One message per item. Components and props are schema-validated; HTML/CSS/scripts are impossible. Say what it is FOR with `intent` (ambient / answer / focus) and let the mirror place it. The answer says what really happened on the glass (shown, shrunk, waiting, cut and how much is missing): read it, and never say something is up that it does not say is shown.",
      inputSchema: RenderInput,
      handler: async (args) => {
        const id = args.id ?? safeContentId(args.component);
        const { content, note } = put({ ...args, id }, "tool.render");
        return {
          content: [
            {
              type: "text",
              text: `queued ${summarizeContent(content)}\n${await seen(content.revision, content.id)}${wordNote(content.component, content.props)}${note}`,
            },
          ],
        };
      },
    },
    {
      name: "update_mirror_content",
      description:
        "Replace an existing mirror content item by stable ID with a fully validated typed component. Read list_mirror_content first if you do not know its current placement. The answer says what really happened on the glass: read it before saying anything is up.",
      inputSchema: UpdateInput,
      handler: async (args) => {
        const { content, note } = put(args, "tool.update");
        const text = `queued ${summarizeContent(content)}\n${await seen(content.revision, content.id)}${wordNote(content.component, content.props)}${note}`;
        return { content: [{ type: "text", text }] };
      },
    },
    {
      name: "show_ready_screen",
      description:
        "Put a screen that is already made on the glass at once. 'newsreel': today's top stories in pictures, about 45 seconds, then it leaves by itself; use it whenever someone asks for the news or the headlines. 'weather': the sky now and what is coming, about 20 seconds; use it whenever someone asks about the weather. 'dinner': tonight's dish with its picture and when to start it; use it when someone asks what's for dinner. 'game': tonight's game or the score of the team followed. 'shopping': the shopping list; use it when someone asks to see it. Never compose any of these yourself. Returns what is on it, to talk about.",
      inputSchema: z.object({
        name: z.enum(["newsreel", "weather", "dinner", "game", "shopping"]),
      }),
      handler: async ({ name }) => {
        const out = withStore((store) => showReadyScreen({ store, config: ctx.config }, name));
        return { content: [{ type: "text", text: out.ok ? out.onGlass : out.say }] };
      },
    },
    {
      name: "remove_mirror_content",
      description:
        "Remove one mirror content item by stable ID. Protected baseline fixtures cannot be removed.",
      inputSchema: z.object({
        id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9:_-]{0,79}$/),
      }),
      handler: async ({ id }) => {
        const { removed, revision } = withStore((store) => ({
          removed: store.removeContent(id, "tool.remove"),
          revision: store.snapshot().revision,
        }));
        if (!removed) return { content: [{ type: "text", text: `${id} not found` }] };
        const looked = await screenReport(ctx.config, revision);
        const after = !looked.ok
          ? `NOT CHECKED: ${looked.why}.`
          : looked.report.items.some((item) => item.id === id)
            ? `The screen still lists ${id}.`
            : `${id} is off the glass.\n${describeReport(looked.report)}`;
        return { content: [{ type: "text", text: `queued removal of ${id}\n${after}` }] };
      },
    },
    {
      name: "list_mirror_content",
      description:
        "List the current page, presentation revision, and all active typed content. Call before a redesign or when updating an existing item.",
      inputSchema: z.object({}),
      handler: async () => {
        const snapshot = withStore((store) => store.snapshot());
        const lines = snapshot.contents.map((item) => summarizeContent(item));
        return {
          content: [
            {
              type: "text",
              text: [
                `revision=${snapshot.revision} page=${snapshot.page} rotation=${snapshot.rotation}`,
                ...(lines.length > 0 ? lines : ["(no content)"]),
              ].join("\n"),
            },
          ],
        };
      },
    },
    {
      name: "move_mirror_content",
      description:
        "Do what a person asks about where something sits: put it at the top, middle or bottom, make it bigger or smaller, keep it there (it stops expiring), hide it, or hand it back to automatic. The choice stays with that id through new content and restarts. Only the fields you pass change. The answer says where it really landed: tell them that, not what you asked for.",
      inputSchema: z.object({
        id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9:_-]{0,79}$/),
        place: z.enum(["top", "middle", "bottom", "auto"]).optional(),
        size: z.enum(["large", "medium", "small", "auto"]).optional(),
        keep: z.boolean().optional(),
        hidden: z.boolean().optional(),
        automatic: z
          .boolean()
          .optional()
          .describe("true: forget every choice made by hand for it."),
      }),
      handler: async ({ id, place, size, keep, hidden, automatic }) => {
        const before = await screenReport(ctx.config, 0, 0);
        const revision = withStore((store) => {
          const next = { ...(automatic ? {} : store.getManual(id)) };
          if (place === "auto") next.place = undefined;
          else if (place && next.place !== place) {
            next.place = place;
            next.at = Date.now();
          }
          if (!next.place) next.at = undefined;
          if (size) next.size = size === "auto" ? undefined : size;
          if (keep !== undefined) next.keep = keep || undefined;
          if (hidden !== undefined) next.hidden = hidden || undefined;
          // Nothing left chosen means automatic again, so drop the empty keys.
          const chosen = Object.fromEntries(
            Object.entries(next).filter(([, value]) => value !== undefined),
          );
          return store.setManual(id, chosen, "tool.move");
        });
        if (revision === null) return err(`${id} not found`);
        const looked = await screenReport(ctx.config, revision);
        if (!looked.ok) return ok(`saved. NOT CHECKED: ${looked.why}.`);
        const box = (report: typeof looked.report) =>
          JSON.stringify(report.items.find((item) => item.id === id)?.box);
        const moved =
          before.ok &&
          box(before.report) === box(looked.report) &&
          ((place && place !== "auto") || (size && size !== "auto"))
            ? "\nIt did not move or change size on the glass. Say so."
            : "";
        return ok(
          `saved.\n${whereItIs(looked.report, id)}${moved}\n${describeReport(looked.report, id)}`,
        );
      },
    },
    {
      name: "mirror_asked",
      description:
        'Act on what is up because somebody asked, without needing its id: keep_up ("keep that up"), go_back ("go back": the one showing goes, an earlier one may come back), thats_all ("that\'s all": every answer goes; kept things, a running timer and a recipe stay).',
      inputSchema: z.object({ action: z.enum(["keep_up", "go_back", "thats_all"]) }),
      handler: async ({ action }) => {
        const done = await settle(action, withStore, ctx.config);
        if (done.revision === null) return ok(done.said);
        return ok(`${done.said}\n${await seen(done.revision, done.id)}`);
      },
    },
  ];
}
