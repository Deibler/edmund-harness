import { z } from "zod";
import { searchWorkRecords } from "../../claude/work-record.ts";
import type { ToolContext } from "../context.ts";
import type { ToolDef } from "./types.ts";

const SearchInput = z.object({
  query: z
    .string()
    .min(2)
    .describe("Words to find together: a name, a number, part of a phrase or a file name."),
});

/**
 * The detail a compaction's summary left out (claude/work-record.ts), for a
 * conversation with no file tools. One that has them searches the file.
 */
export function workRecordTools(ctx: ToolContext): ToolDef[] {
  return [
    {
      name: "search_work_record",
      description:
        "Search what this conversation said and did before it was last summarised: every message, tool call and result, kept in full. Use before stating, redoing or rebuilding something the summary only mentions. Returns the lines around each place the words are found, newest first.",
      inputSchema: SearchInput,
      handler: (args) => {
        const found = searchWorkRecords(ctx.sandboxPath, args.query);
        if (found.length === 0) {
          return {
            content: [
              {
                type: "text",
                text: `Nothing in the record has "${args.query}". Try fewer words, or search_history for the messages themselves.`,
              },
            ],
          };
        }
        const text = found
          .map((f) => `--- ${f.record}, from line ${f.line} ---\n${f.text}`)
          .join("\n\n");
        return { content: [{ type: "text", text }] };
      },
    } satisfies ToolDef<typeof SearchInput>,
  ];
}
