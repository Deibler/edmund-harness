import { resolve } from "node:path";
import { z } from "zod";
import type { ToolDef } from "../../../src/mcp/tools/types.ts";
import { assertPathSafe } from "../../../src/util/path-safety.ts";
import { publishMirrorAsset } from "../src/assets.ts";
import { mirrorFrameId } from "../src/protocol.ts";
import type { MirrorKit } from "./kit.ts";

/** The mirror itself: its page, rotation, overlay, pictures and voice. */
export function displayTools(kit: MirrorKit): ToolDef[] {
  const { ctx, withStore } = kit;
  return [
    {
      name: "set_mirror_page",
      description:
        "Switch the active mirror page. Content on page '*' remains visible on every page.",
      inputSchema: z.object({
        page: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$/),
      }),
      handler: async ({ page }) => {
        const revision = withStore((store) => store.setPage(page, "tool.page"));
        return { content: [{ type: "text", text: `queued page ${page} at revision ${revision}` }] };
      },
    },
    {
      name: "set_mirror_rotation",
      description:
        "Set the mirror display orientation in degrees. This is durable across reconnects and restarts.",
      inputSchema: z.object({
        rotation: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]),
      }),
      handler: async ({ rotation }) => {
        const revision = withStore((store) => store.setRotation(rotation, "tool.rotation"));
        return {
          content: [
            {
              type: "text",
              text: `queued mirror rotation ${rotation}° at revision ${revision}`,
            },
          ],
        };
      },
    },
    {
      name: "reset_mirror_baseline",
      description:
        "Recover the mirror to its known-good baseline. Removes all custom ephemeral, session, and persistent content, returns to home, and preserves the protected clock/date fixtures.",
      inputSchema: z.object({
        confirm: z
          .boolean()
          .describe("Must be true. This intentionally removes all custom persistent content too."),
      }),
      handler: async ({ confirm }) => {
        if (!confirm) {
          return {
            content: [{ type: "text", text: "not reset: confirm must be true" }],
            isError: true,
          };
        }
        const result = withStore((store) => store.resetToBaseline("tool.reset"));
        return {
          content: [
            {
              type: "text",
              text: `queued baseline reset at revision ${result.revision}; removed ${result.removed.length} item(s)`,
            },
          ],
        };
      },
    },
    {
      name: "show_mirror_overlay",
      description:
        "Show bounded plain text in the active voice overlay. This is transient interaction state, not durable dashboard content.",
      inputSchema: z.object({
        phase: z.enum(["idle", "listening", "thinking", "speaking", "showing"]).default("showing"),
        text: z.string().trim().max(4_000).optional(),
      }),
      handler: async ({ phase, text }) => {
        const id = mirrorFrameId("overlay");
        withStore((store) =>
          store.enqueueCommand({
            v: 2,
            id,
            type: "overlay_set",
            overlay: {
              phase,
              ...(text ? { botText: text } : {}),
            },
          }),
        );
        return { content: [{ type: "text", text: `overlay queued (${id})` }] };
      },
    },
    {
      name: "push_mirror_asset",
      description:
        "Upload an image, video, audio file, PDF, or other bounded artifact from the current sandbox to the mirror. Returns a local mirror asset URL for a typed component. For images it also returns a MEASURED `treatment` (photo or chart) — copy it straight into the image_card rather than judging it yourself; it comes from the actual pixels, and a map or chart shown as a photo is a lit rectangle in a dark room. Prefer send_attachment when the intent is simply to show/deliver the file.",
      inputSchema: z.object({
        file_path: z
          .string()
          .describe("Absolute path under an allowed Edmund sandbox/output root."),
      }),
      handler: async ({ file_path }) => {
        const path = resolve(file_path);
        assertPathSafe(path);
        const asset = await publishMirrorAsset(path, ctx.config);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(asset),
            },
          ],
        };
      },
    },
    {
      name: "speak_on_mirror",
      description:
        "Speak one brief plain-language line during a voice conversation. It is suppressed outside a recent user-opened voice volley. The text is also captioned, so speech is never the only copy.",
      inputSchema: z.object({
        text: z.string().trim().min(1).max(1_000),
      }),
      handler: async ({ text }) => {
        const id = withStore((store) => store.enqueueLocalSpeak(text));
        return { content: [{ type: "text", text: `speech queued (${id})` }] };
      },
    },
  ];
}
