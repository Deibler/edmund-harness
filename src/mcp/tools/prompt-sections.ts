import { z } from "zod";
import { getGroupParticipants } from "../../imessage/participants.ts";
import { readOptional } from "../../model/persona.ts";
import { type SectionDeps, promptSectionsFor } from "../../model/prompt-sections.ts";
import type { ToolContext } from "../context.ts";
import type { ToolDef } from "./types.ts";

/**
 * Opens the longer file behind a section of the system prompt
 * (`[[prompt_sections]] reference`). Only a conversation that has such a
 * section has this tool, and each call asks again who it is for.
 */
export function promptSectionTools(
  ctx: ToolContext,
  deps: Pick<SectionDeps, "personaDir"> = {},
): ToolDef[] {
  const withDetails = () =>
    promptSectionsFor(ctx.sessionKey, ctx.config, {
      ...deps,
      guest: ctx.guestTier != null,
      groupMembers: (chatGuid) => getGroupParticipants(ctx.chatDb, chatGuid),
    }).filter((section) => section.referencePath !== null);
  const titles = withDetails().map((section) => section.title);
  if (titles.length === 0) return [];

  const input = z.object({
    section: z.string().describe(`Which section of your system prompt: ${titles.join(", ")}.`),
  });
  return [
    {
      name: "read_section_details",
      description:
        "Open the full notes behind a section of your system prompt. The prompt carries a summary; this has the rest.",
      inputSchema: input,
      handler: ({ section }) => {
        const wanted = section.trim().toLowerCase();
        const sections = withDetails();
        const found = sections.find((s) => s.title.toLowerCase() === wanted);
        const text = found?.referencePath ? readOptional(found.referencePath) : undefined;
        if (text) return { content: [{ type: "text", text }] };
        const have = sections.map((s) => s.title).join(", ") || "none";
        return {
          content: [
            { type: "text", text: `No section "${section}" with more behind it. Yours: ${have}.` },
          ],
          isError: true,
        };
      },
    } satisfies ToolDef<typeof input>,
  ];
}
