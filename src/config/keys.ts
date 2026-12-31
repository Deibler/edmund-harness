/**
 * Which keys of a config table nothing reads.
 *
 * zod drops a key its schema does not declare without a word, so a misspelled
 * setting, or one written under the wrong section, looks set and does
 * nothing: `groups` stood under [security] in the example for months.
 */

type Def = {
  type: string;
  innerType?: unknown;
  in?: unknown;
  shape?: Record<string, unknown>;
  element?: unknown;
  valueType?: unknown;
  options?: unknown[];
};

/** What a schema is once defaults, optionals and pipes are taken off. */
export function schemaDef(schema: unknown): Def | null {
  let def = (schema as { _zod?: { def: Def } } | undefined)?._zod?.def;
  while (def?.innerType ?? def?.in) {
    def = ((def!.innerType ?? def!.in) as { _zod: { def: Def } })._zod.def;
  }
  return def ?? null;
}

/** Dotted paths in `value` that `schema` has no place for. A table the schema leaves open is not looked into. */
export function unknownKeys(value: unknown, schema: unknown, path = ""): string[] {
  const def = schemaDef(schema);
  if (!def || typeof value !== "object" || value === null) return [];
  if (def.type === "array" && Array.isArray(value)) {
    return [...new Set(value.flatMap((item) => unknownKeys(item, def.element, path)))];
  }
  const under = (key: string) => (path ? `${path}.${key}` : key);
  const entries = Object.entries(value);
  if (def.type === "record") {
    return entries.flatMap(([key, item]) => unknownKeys(item, def.valueType, under(key)));
  }
  if (def.type === "union") {
    // Of the forms that are tables, the one it fits best is the one it was meant to be.
    const tables = def.options!.filter((o) => /object|record|array/.test(schemaDef(o)?.type ?? ""));
    const each = tables.map((option) => unknownKeys(value, option, path));
    return each.sort((a, b) => a.length - b.length)[0] ?? [];
  }
  if (def.type !== "object") return [];
  return entries.flatMap(([key, item]) =>
    Object.hasOwn(def.shape!, key) ? unknownKeys(item, def.shape![key], under(key)) : [under(key)],
  );
}
