import type { z } from "zod";

export type ToolResult = {
  content: Array<
    { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
  >;
  isError?: boolean;
};

/**
 * The default is `ZodType<any, any>`, not `ZodTypeAny`: in zod 4 the latter
 * infers `unknown`, and no handler in a `ToolDef[]` could read its arguments.
 */
// biome-ignore lint/suspicious/noExplicitAny: a list of tools holds handlers of every argument shape
type AnySchema = z.ZodType<any, any>;

export type ToolDef<T extends AnySchema = AnySchema> = {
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
  /**
   * Mends a slip the model keeps making despite the description saying
   * otherwise, before the arguments are checked: returns the arguments to use
   * and one sentence per change, which the result reports. Only for slips
   * with one obvious meaning; anything else is refused as before.
   */
  repair?: (args: Record<string, unknown>) => { args: Record<string, unknown>; notes: string[] };
};
