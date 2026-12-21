import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../../../src/config/config.ts";
import { easternDate } from "../../../src/util/clock.ts";
import type { Year } from "./story.ts";

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

// Bump only the contract whose saved outputs are no longer usable. Every
// consumer also keys on its actual inputs, including upstream results.
const revisions: Record<string, number> = {
  study: 1,
  firstpass: 1,
  commission: 1,
  investigate: 1,
  challenge: 1,
  resolve: 1,
  conclude: 1,
  reflections: 1,
  draft: 1,
  rejection: 1,
  story: 1,
  art: 1,
};

// Last whole-program cache format. Accept only a known compatible build
// with an exact match on its original scope, input, checksum and schema.
const legacyBuilds = [
  "6804e267ebcedbc83cd21214ceffbb2ce0e62560745583ae5871614778e5fadd",
  "73585e31cd064673a02635f9fb4dee83a65ee603a07f37586ea08e43133afcce",
];

export function runScope(data: Year, config: Config, profile: unknown, direction: string) {
  const recipient = [data.sessionKey, data.year, data.audience, data.firstName];
  const evidence = [data.lines, data.notes, data.projects];
  const models = [profile, config.ideation.model];
  const study = digest([...recipient, ...evidence, ...models]);
  let legacy: string[] | undefined;
  return {
    study,
    directed: digest([study, direction]),
    until: data.until,
    // Only hash the transcript again when an older file is actually found.
    legacy() {
      legacy ??= legacyBuilds.map((build) =>
        digest([
          build,
          ...recipient,
          easternDate(new Date(data.until)),
          ...evidence,
          direction,
          ...models,
        ]),
      );
      return legacy;
    },
  };
}

function read(path: string) {
  try {
    const { key, value, checksum, until } = JSON.parse(readFileSync(path, "utf8"));
    if (checksum === digest(until === undefined ? [key, value] : [key, value, until]))
      return { key, value, until };
  } catch {
    // Missing, partial or unreadable checkpoint.
  }
}

// A stopped follow-up can already have a complete first reading.
export function savedStudy(dir: string) {
  return (["study", "firstpass"] as const).find((name) =>
    existsSync(join(dir, ".workflow", `${name}.json`)),
  );
}

// Pin the evidence window only. Collect still checks today's permissions,
// audience and activity and re-reads the sources inside this window.
export function studyCutoff(dir: string): number | undefined {
  const name = savedStudy(dir);
  if (!name) return;
  const until = read(join(dir, ".workflow", `${name}.json`))?.until;
  return Number.isSafeInteger(until) ? until : undefined;
}

// Private to this erasable draft. Never store transcript rows, tool responses,
// editorial approval, browser results or permission to send.
export function checkpoints(
  dir: string,
  scope: ReturnType<typeof runScope> | string,
  options: { resume?: boolean; onWork?: () => void } = {},
) {
  const root = join(dir, ".workflow");
  const required = options.resume ? (savedStudy(dir) ?? "study") : undefined;
  async function step<T>(
    name: string,
    input: unknown,
    parse: (value: unknown) => T,
    run: () => Promise<T>,
    keep: (value: T) => boolean = () => true,
  ): Promise<T> {
    if (!/^[a-z]+[0-9]*$/.test(name)) throw Error("Invalid workflow step");
    const kind = name.replace(/\d+$/, "");
    const revision = revisions[kind] ?? 1;
    const research = name === "study" || name === "firstpass";
    const base = typeof scope === "string" ? scope : research ? scope.study : scope.directed;
    const key = digest([base, name, revision, input]);
    const path = join(root, `${name}.json`);
    const until = research && typeof scope !== "string" ? scope.until : undefined;
    function save(value: T) {
      mkdirSync(root, { recursive: true, mode: 0o700 });
      const tmp = `${path}.${process.pid}.tmp`;
      const checksum = digest(until === undefined ? [key, value] : [key, value, until]);
      writeFileSync(tmp, JSON.stringify({ key, value, until, checksum }), { mode: 0o600 });
      renameSync(tmp, path);
    }
    const saved = read(path);
    if (
      saved &&
      (saved.key === key ||
        (revision === 1 &&
          typeof scope !== "string" &&
          scope.legacy().some((id) => saved.key === digest([id, name, input]))))
    ) {
      let value: T | undefined;
      try {
        value = parse(saved.value);
      } catch {
        // A schema change can make a previously complete result unusable.
      }
      if (value !== undefined && keep(value)) {
        if (saved.key !== key) save(value);
        console.log(`stage Resumed · ${name}`);
        return value;
      }
    }
    if (name === required) {
      const reason = saved
        ? "The saved year study no longer matches this chat, its sources or the current research settings."
        : "The saved year study is missing or damaged.";
      throw Error(`${reason} No new research ran. Discard the draft to start over.`);
    }
    options.onWork?.();
    const value = parse(await run());
    if (keep(value)) save(value);
    return value;
  }
  return { step, clear: () => rmSync(root, { force: true, recursive: true }) };
}
