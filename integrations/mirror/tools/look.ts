import { z } from "zod";
import type { ToolDef } from "../../../src/mcp/tools/types.ts";
import { mirrorConfig } from "../config.ts";
import { RenderInput, safeContentId, toContentInput } from "../src/content-input.ts";
import { MirrorContentSchema } from "../src/protocol.ts";
import {
  describeReport,
  screenPicture,
  screenPreview,
  screenReport,
  wordNote,
} from "../src/screen.ts";
import type { MirrorKit } from "./kit.ts";

/** Seeing what the screen really shows, or would. */
export function lookTools(kit: MirrorKit): ToolDef[] {
  const { ctx, withStore, onMyOwn } = kit;
  return [
    {
      name: "look_at_mirror",
      description:
        "A picture of the mirror's screen as it is right now, with the screen's report of each item (shown, shrunk, waiting, cut, overlaps). Screen pixels only, never a camera. Look before telling anyone something is up.",
      inputSchema: z.object({}),
      handler: async () => {
        const looked = await screenReport(ctx.config, 0, 0);
        const text = looked.ok ? describeReport(looked.report) : `No report: ${looked.why}.`;
        try {
          const data = await screenPicture(ctx.config);
          return {
            content: [
              { type: "text", text },
              { type: "image", data, mimeType: "image/png" },
            ],
          };
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          return {
            content: [{ type: "text", text: `No picture: ${reason}.\n${text}` }],
            isError: true,
          };
        }
      },
    },
    {
      name: "preview_mirror_content",
      description:
        "Try something before anyone sees it: the mirror draws it off screen together with what is up now and returns the picture and the same report. Nothing changes on the glass. Takes the same arguments as render_mirror_content. Use it for anything new, large or `blocks`; fix what is cut, then render.",
      inputSchema: RenderInput,
      handler: async (args) => {
        const id = args.id ?? safeContentId(args.component);
        const input = toContentInput(
          { ...args, id },
          mirrorConfig(ctx.config).default_ttl_seconds,
          {
            existing: withStore((store) => store.getContent(id)),
            onMyOwn: onMyOwn(),
          },
        );
        const now = Date.now();
        const manual = withStore((store) => store.getManual(id));
        const content = MirrorContentSchema.parse({
          ...input,
          ...(manual ? { manual } : {}),
          protected: false,
          revision: 0,
          createdAtMs: now,
          updatedAtMs: now,
        });
        try {
          const { report, png } = await screenPreview(ctx.config, content);
          return {
            content: [
              {
                type: "text",
                text: `${describeReport(report, id, true)}${wordNote(content.component, content.props)}`,
              },
              { type: "image", data: png, mimeType: "image/png" },
            ],
          };
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          return { content: [{ type: "text", text: `No try-out: ${reason}.` }], isError: true };
        }
      },
    },
  ];
}
