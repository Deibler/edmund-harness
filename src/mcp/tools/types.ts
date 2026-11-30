import type { z } from "zod";

export type ToolResult = {
  content: Array<
    { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
  >;
  isError?: boolean;
};

export type ToolDef<T extends z.ZodTypeAny = z.ZodTypeAny> = {
  name: string;
  description: string;
  inputSchema: T;
  handler: (args: z.infer<T>) => Promise<ToolResult> | ToolResult;
  /**
   * The skill, or skills, that are the playbook for this tool. When the tool
   * is called in a conversation that does not have that skill's current text
   * in front of it, the result says so once (`src/mcp/skill-standing.ts`).
   * An integration's tools take theirs from its manifest instead
   * (`instructions.skills`), so this is for tools that ship with the harness.
   */
  skill?: string | readonly string[];
};
