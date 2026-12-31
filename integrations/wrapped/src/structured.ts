import { z } from "zod";

export type Output = { label: string; schema: z.ZodType; allowSkip?: boolean };
/** Asks a model for one piece of the page. */
export type Writer = (instruction: string, source: unknown, format: Output) => Promise<unknown>;

// Both model CLIs enforce this subset. Cardinality, string limits and
// cross-field checks remain mandatory in the application after generation.
function portable(node: Record<string, unknown>): object {
  if (node.type === "object") {
    const properties = Object.fromEntries(
      Object.entries(node.properties as Record<string, Record<string, unknown>>).map(
        ([key, child]) => [key, portable(child)],
      ),
    );
    return {
      type: "object",
      properties,
      required: Object.keys(properties),
      additionalProperties: false,
    };
  }
  if (node.type === "array") {
    const children = node.prefixItems as Record<string, unknown>[] | undefined;
    if (children?.some((item) => JSON.stringify(item) !== JSON.stringify(children[0])))
      throw new Error("Use named fields for mixed arrays in a model schema.");
    return {
      type: "array",
      items: portable((children?.[0] ?? node.items) as Record<string, unknown>),
    };
  }
  if (Array.isArray(node.anyOf)) return { anyOf: node.anyOf.map(portable) };
  if (node.enum) return { type: node.type, enum: node.enum };
  if (!node.type) throw new Error("Incomplete model output schema.");
  return { type: node.type };
}

export class OutputFailure extends Error {}

// The only model return channel is a data object. A failed review is a
// valid verdict. Retry a broken transport, never retry a negative verdict.
export async function structured(
  format: Output,
  request: (schema: object, correction: string) => Promise<string | null>,
  progress: (message: string) => void,
) {
  const schema = format.allowSkip ? z.object({ story: format.schema.nullable() }) : format.schema;
  const shape = portable(z.toJSONSchema(schema, { io: "input" }));
  let problem = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) progress(`Retrying ${format.label} · attempt ${attempt + 1} of 3`);
    const raw = await request(shape, problem);
    if (!raw) {
      problem = "No completed structured result.";
      continue;
    }
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      problem = "The response was incomplete. Submit the typed result again.";
      continue;
    }
    const parsed = schema.safeParse(value);
    if (parsed.success) {
      if (!format.allowSkip) return parsed.data;
      const story = (parsed.data as { story: unknown }).story;
      return story ?? { skip: true };
    }
    problem = `Correct these fields: ${parsed.error.issues
      .slice(0, 6)
      .map((issue) => `${issue.path.join(".")} (${issue.code})`)
      .join(", ")}`;
  }
  throw new OutputFailure(`${format.label} failed after three attempts. ${problem}`);
}
