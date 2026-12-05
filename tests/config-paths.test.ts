/**
 * A relative path in the config means the same folder whoever reads it.
 *
 * The daemon runs from the repo root, but a tool process runs in its chat's
 * sandbox. `data_dir = "./data"` resolved against the working directory, so a
 * tool process read and wrote `<sandbox>/data`: by 2026-12-05 nine throwaway
 * recall indexes there held every generated image and video, none of them in
 * the real index, and tool-side transcription never found the local model.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config/config.ts";

const MINIMAL = `
[self]
handles = []

[allowlist]

[identity]

[paths]
data_dir = "./data"
chat_db = "~/Library/Messages/chat.db"
`;

let root = "";
const cwdWas = process.cwd();
afterEach(() => {
  process.chdir(cwdWas);
  if (root) rmSync(root, { recursive: true, force: true });
});

describe("paths in the config file", () => {
  test("a relative data_dir is the config file's folder, from any working directory", () => {
    root = mkdtempSync(join(tmpdir(), "config-paths-"));
    const repo = join(root, "repo");
    const sandbox = join(root, "sandbox", "dm_15550100000");
    mkdirSync(repo, { recursive: true });
    mkdirSync(sandbox, { recursive: true });
    writeFileSync(join(repo, "config.toml"), MINIMAL);

    process.chdir(repo);
    const fromRepo = loadConfig(join(repo, "config.toml")).paths.data_dir;
    process.chdir(sandbox);
    const fromSandbox = loadConfig(join(repo, "config.toml")).paths.data_dir;

    expect(fromRepo).toBe(join(repo, "data"));
    expect(fromSandbox).toBe(join(repo, "data"));
  });

  test("a home-relative chat_db is still expanded", () => {
    root = mkdtempSync(join(tmpdir(), "config-paths-"));
    writeFileSync(join(root, "config.toml"), MINIMAL);
    expect(loadConfig(join(root, "config.toml")).paths.chat_db).toBe(
      join(homedir(), "Library/Messages/chat.db"),
    );
  });
});
