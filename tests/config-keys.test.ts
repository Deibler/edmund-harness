/**
 * config.toml, the example and the schema say the same things.
 *
 * zod drops an unknown key without a word, so the example could show `groups`
 * under [security], where nothing read it, and 52 keys the schema had were in
 * no example at all.
 */
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "smol-toml";
import { z } from "zod";
import { ConfigSchema, loadConfig, unreadConfigKeys } from "../src/config/config.ts";
import { schemaDef, unknownKeys } from "../src/config/keys.ts";
import { defineSection } from "../src/integrations/section.ts";
import { log } from "../src/util/log.ts";
import { replaceWithBackup } from "../src/util/replace-with-backup.ts";

const ROOT = join(import.meta.dir, "..");
const example = readFileSync(join(ROOT, "config.example.toml"), "utf8");
const dir = mkdtempSync(join(tmpdir(), "config-keys-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** The core's schema with each integration's own in the place it leaves open. */
const sections: Record<string, unknown> = { ...ConfigSchema.shape };
for (const name of readdirSync(join(ROOT, "integrations"))) {
  const file = join(ROOT, "integrations", name, "config.ts");
  const source = await Bun.file(file)
    .text()
    .catch(() => "");
  const key = source.match(/defineSection\("([a-z_]+)"/)?.[1];
  if (key) sections[key] = (await import(file)).Schema;
}

/** Every key a schema has, dotted. `*` stands for a name the operator chooses. */
function keysOf(schema: unknown, path: string): string[] {
  const def = schemaDef(schema);
  if (def?.type === "object") {
    return Object.entries(def.shape!).flatMap(([k, v]) => keysOf(v, `${path}.${k}`));
  }
  const inner = def?.type === "array" ? def.element : def?.type === "record" ? def.valueType : null;
  if (inner && schemaDef(inner)?.type === "object") {
    return keysOf(inner, def!.type === "record" ? `${path}.*` : path);
  }
  return [path];
}

/** Every key the example shows, set or commented out, under the section it stands in. */
function keysShown(text: string): string[] {
  const shown = new Set<string>();
  let section = "";
  for (const line of text.split("\n")) {
    const header = line.match(/^(?:# )?\[\[?([a-z_]+(?:\.(?:[\w-]+|"[^"]+"))*)\]\]?\s*(?:#.*)?$/);
    if (header) {
      section = header[1]!;
      shown.add(section);
      continue;
    }
    const key = line.match(/^(?:# )?([a-z_]\w*)\s*=\s*(.*)$/);
    if (!key) continue;
    shown.add(`${section}.${key[1]}`);
    // The keys of a table written on one line.
    const inline = key[2]!.match(/^\[?\{(.*)\}/)?.[1] ?? "";
    for (const m of inline.matchAll(/(?:^|,)\s*([a-z_]\w*)\s*=/g)) {
      shown.add(`${section}.${key[1]}.${m[1]}`);
    }
  }
  return [...shown];
}
const pattern = (key: string) =>
  new RegExp(`^${key.replaceAll(".", "\\.").replaceAll("*", '(?:"[^"]+"|[\\w-]+)')}$`);

describe("the example shows what there is", () => {
  const known = Object.entries(sections).flatMap(([name, schema]) => keysOf(schema, name));
  const shown = keysShown(example);

  test("every key of the schema, each under its own section", () => {
    expect(known.length).toBeGreaterThan(400);
    expect(known.filter((key) => !shown.some((s) => pattern(key).test(s)))).toEqual([]);
  });

  test("and none that nothing reads, commented out or not", () => {
    const open = ["mcp_servers", "connections.keyed", "audiences"];
    const real = (s: string) =>
      known.some((key) => pattern(key).test(s) || key.startsWith(`${s}.`)) ||
      open.some((o) => s === o || s.startsWith(`${o}.`)) ||
      // The name an operator gave a table of theirs, and a table with nothing under it.
      known.some((key) => key.includes(".*.") && pattern(`${key.split(".*.")[0]}.*`).test(s));
    expect(shown.filter((s) => !real(s))).toEqual([]);
    expect(unknownKeys(parse(example), z.object(sections as z.ZodRawShape))).toEqual([]);
  });
});

describe("a key nothing reads", () => {
  test("is found in a table, a list of tables, a table of tables and a whole section", () => {
    const schema = z.object({
      plain: z.object({ a: z.number().default(1) }).prefault({}),
      list: z.array(z.object({ a: z.number() })).default([]),
      named: z.record(z.string(), z.object({ a: z.number().optional() })).default({}),
      either: z.union([z.string(), z.object({ a: z.number() })]).optional(),
      open: z.unknown().optional(),
    });
    const value = {
      plain: { a: 1, typo: 2 },
      list: [{ a: 1 }, { a: 2, typo: 3 }, { a: 2, typo: 3 }],
      named: { mine: { typo: 1 } },
      either: { a: 1, typo: 1 },
      open: { anything: 1 },
      nobody: { a: 1 },
    };
    expect(unknownKeys(value, schema)).toEqual([
      "plain.typo",
      "list.typo",
      "named.mine.typo",
      "either.typo",
      "nobody",
    ]);
    expect(unknownKeys({ plain: { a: 1 }, open: 3 }, schema)).toEqual([]);
  });

  test("is told at the start and never refuses it", () => {
    const path = join(dir, "typo.toml");
    writeFileSync(path, '[self]\n[identity]\n[allowlist]\ndm = []\n[security]\ngroups = ["x"]\n');
    expect(unreadConfigKeys(path)).toEqual(["security.groups"]);
    expect(loadConfig(path).allowlist.groups).toEqual([]);
    const boot = readFileSync(join(ROOT, "src/boot/prepare.ts"), "utf8");
    expect(boot.indexOf("unreadConfigKeys()")).toBeGreaterThan(
      boot.indexOf("installLogSink(resolve"),
    );
  });

  test("is told for an integration's own table, once a config", () => {
    const warn = spyOn(log, "warn").mockImplementation(() => {});
    try {
      const read = defineSection("lamp", z.object({ on: z.boolean().default(false) }).prefault({}));
      const config = { lamp: { on: true, colour: "red" } } as never;
      expect(read(config)).toEqual({ on: true });
      read(config);
      expect(warn.mock.calls.map((c) => c[2])).toEqual([{ keys: ["colour"] }]);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("replacing the file", () => {
  test("keeps the old one, and lets nobody else read the new one", () => {
    const path = join(dir, "config.toml");
    writeFileSync(path, "old", { mode: 0o600 });
    const backup = replaceWithBackup(path, "new");
    expect(readFileSync(path, "utf8")).toBe("new");
    expect(readFileSync(backup, "utf8")).toBe("old");
    expect([path, backup].map((f) => statSync(f).mode & 0o777)).toEqual([0o600, 0o600]);
  });

  test("with no copy of the old one, says so and writes nothing", () => {
    const shut = join(dir, "shut");
    mkdirSync(shut);
    const path = join(shut, "config.toml");
    writeFileSync(path, "old");
    chmodSync(shut, 0o500);
    try {
      expect(() => replaceWithBackup(path, "new")).toThrow("no backup could be made");
      expect(readFileSync(path, "utf8")).toBe("old");
      expect(readdirSync(shut)).toEqual(["config.toml"]);
    } finally {
      chmodSync(shut, 0o700);
    }
  });
});

test("`edmund config show` prints no credential", async () => {
  const home = join(dir, "show");
  mkdirSync(home);
  writeFileSync(
    join(home, "config.toml"),
    `[self]
[identity]
[allowlist]
[keys]
brave = "brave-credential-1111"
[printer]
access_code = "code-credential-2222"
[mirror]
token = "mirror-credential-3333"
[dashboard]
pin_hash = "$argon2id$credential-4444"
[mcp_servers.example]
type = "http"
url = "https://example.com/mcp"
headers = { Authorization = "Bearer credential-5555" }
[connections.keyed.example]
label = "Example"
command = "/usr/bin/true"
key_env = "EXAMPLE_KEY"
key_help = "in its settings"
verify = { url = "https://example.com/me", header = "api-key" }
`,
  );
  // Not through cli/main.ts, which goes to the checkout and its live config first.
  const command = JSON.stringify(join(ROOT, "cli/commands/config.ts"));
  const run = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `(await import(${command})).configCommand({ positional: ["show"], flags: {} })`,
    ],
    { cwd: home },
  );
  const out = run.stdout.toString();
  expect(out).toContain("•••2222");
  expect(out).toContain("EXAMPLE_KEY");
  expect(out).not.toContain("credential");
  expect(out).not.toContain("4444");
  // As the file is laid out: the models first, the plumbing last.
  expect(out.indexOf("[claude]")).toBeLessThan(out.indexOf("[keys]"));
  expect(out.indexOf("[keys]")).toBeLessThan(out.indexOf("[paths]"));
});
