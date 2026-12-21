import { z } from "zod";
import type { ToolContext } from "../../src/mcp/context.ts";
import type { ToolDef, ToolResult } from "../../src/mcp/tools/types.ts";
import { isGroupSession } from "../../src/sessions/key.ts";
import { uploadToken } from "./src/store.ts";

const text = (body: string, isError = false): ToolResult => ({
  content: [{ type: "text", text: body }],
  ...(isError ? { isError: true } : {}),
});

export function uploadTools(ctx: ToolContext): ToolDef[] {
  return [
    {
      name: "upload_link",
      description:
        "This chat's private upload page: a link where the person can send you photos and videos at full size from a phone or computer browser, with no 100 MB iMessage cap and no recompression. Files land in uploads/ in this chat's sandbox and you are woken with their paths when they finish. Give it when someone wants to send big or full-quality files. Same link every time; DMs only.",
      inputSchema: z.object({}),
      handler: () => {
        if (isGroupSession(ctx.sessionKey)) {
          return text("Upload links are for one person: ask them in their DM.", true);
        }
        const origin = ctx.config.shelf?.origin?.trim() ?? "";
        if (!origin) {
          return text("No public host is configured here ([shelf] origin is empty).", true);
        }
        const token = uploadToken(ctx.dataDir, ctx.sessionKey);
        return text(
          `${origin.replace(/\/+$/, "")}/upload/${token}/\nAnyone with this link can send files into this chat, so give it only to this person. Files go to uploads/ in this sandbox.`,
        );
      },
    },
  ];
}
