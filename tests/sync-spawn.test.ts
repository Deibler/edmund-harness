/**
 * No new synchronous child process in what the daemon loads.
 *
 * The daemon has one thread. A synchronous spawn stops all of it until the
 * child exits: no message is read, no reply is sent, no timer fires. Quitting
 * FaceTime that way took 105 minutes of the thread over two days (2026-12-02
 * and 12-03), each stall under the 5 s the stall monitor reports. A printer
 * send read the app's accessibility tree every 400 ms, and one read takes
 * about 4.5 s (measured 2026-12-05): the daemon was frozen for most of every
 * send.
 *
 * What the daemon loads is computed, not listed: every file reachable by a
 * runtime import from `src/main.ts` and from the entry of each integration
 * that runs a runtime in the daemon (its manifest names `export_name`). A
 * synchronous spawn in any of them has to be on the list below, with the
 * number of calls and the reason it may block. Anything else uses
 * `runCommand` (`src/util/run-command.ts`). An entry that no longer matches
 * the code fails too, so the list stays true.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { Glob } from "bun";

const REPO = join(import.meta.dir, "..");

const ALLOWED: Record<string, { calls: number; why: string }> = {
  "src/watch/lockdown.ts": {
    calls: 1,
    why: "runShell, the security watch's shell: `crontab -l` every few minutes (762 reads, 5.5 s in all, 2026-12-02 to 12-05; 35 ms at most), and `launchctl list`, `lsof`, `ps`, `kill` when the watch acts",
  },
  "src/model/turn-workers.ts": {
    calls: 1,
    why: "one `ps` at boot, and in the watchdog once the daemon is gone",
  },
  "src/voice/speech-sidecar.ts": {
    calls: 1,
    why: "lists the Kokoro voice archive (`unzip -Z1`) when calls start and when voices are listed",
  },
  "src/sessions/screen-lock.ts": {
    calls: 1,
    why: "one `ps` when a screen lock's holder is checked",
  },
  "src/agents/resume.ts": {
    calls: 2,
    why: "`ps` and `pgrep` for sub-agent runners at boot, and in the CLI's pause",
  },
  "src/codex/executable.ts": {
    calls: 1,
    why: "`codex --version`, only when the Codex backend is chosen",
  },
  "src/claude/healers.ts": {
    calls: 2,
    why: "`sips` on an image the API refused for its size, after that failure",
  },
  "src/util/data-layout.ts": {
    calls: 1,
    why: "`lsof` for a data migration (CLI) and the boot guard",
  },
  "src/util/daemon-restart.ts": {
    calls: 1,
    why: "`launchctl print`, from the restart supervisor, a process of its own",
  },
  "src/boot/qos.ts": {
    calls: 1,
    why: "boot only: one `ps` for the daemon's own scheduling priority",
  },
  "src/calls/providers/web/server.ts": {
    calls: 1,
    why: "makes the web-call TLS certificate once, when it is missing",
  },
  "integrations/mirror/src/luminance.ts": {
    calls: 1,
    why: "`sips` on an image staged for the mirror; ran in the tool process in the records",
  },
  "integrations/printer/src/makerworld.ts": {
    calls: 2,
    why: "the daemon imports only `boundPrinterName`, which does not spawn; downloads run in the tool process",
  },
  "integrations/printer/src/mesh.ts": {
    calls: 4,
    why: "reached only through `safeName` (slicer.ts), which does not spawn; mesh work runs in the tool process",
  },
  "integrations/printer/src/threemf.ts": {
    calls: 2,
    why: "`unzip` reads of a sliced file's plates, a few per print, under 60 ms each",
  },
};

const IMPORT_RE =
  /(?:^|[\s;])(import|export)\s+(type\s+)?(?:[^'"`;]*?\s+from\s+)?["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)|require\(\s*["']([^"']+)["']\s*\)/g;
const SYNC_NAMES = ["spawnSync", "execSync", "execFileSync"];
const CHILD_PROCESS_IMPORT_RE = /import\s*\{([^}]*)\}\s*from\s*["'](?:node:)?child_process["']/g;

const strip = (code: string) => code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

function sourceFiles(): string[] {
  const out: string[] = [];
  for (const root of ["src", "integrations"]) {
    for (const f of new Glob("**/*.ts").scanSync({ cwd: join(REPO, root) })) {
      if (f.includes("node_modules/") || f.endsWith(".d.ts") || f.endsWith(".test.ts")) continue;
      if (f.includes("/test/")) continue;
      out.push(`${root}/${f}`);
    }
  }
  return out;
}

/** Entries of the integrations whose runtime runs in the daemon. */
function runtimeEntries(): string[] {
  const out: string[] = [];
  for (const m of new Glob("*/manifest.yaml").scanSync({ cwd: join(REPO, "integrations") })) {
    const text = readFileSync(join(REPO, "integrations", m), "utf8");
    const runtime = text.match(/^runtime:\n((?:[ \t]+.*\n?|\n)*)/m)?.[1] ?? "";
    const named = /^\s+export_name:\s*\S+/m.test(runtime);
    const lazy = /^\s+lazy:\s*true\b/m.test(runtime);
    if (named && !lazy) out.push(`integrations/${dirname(m)}/index.ts`);
  }
  return out.sort();
}

function daemonFiles(files: string[]): Set<string> {
  const known = new Set(files);
  const edges = new Map<string, string[]>();
  for (const f of files) {
    const to: string[] = [];
    for (const m of strip(readFileSync(join(REPO, f), "utf8")).matchAll(IMPORT_RE)) {
      const spec = m[3] ?? m[4] ?? m[5];
      if (!spec?.startsWith(".") || (m[2] && m[3])) continue;
      const base = normalize(join(dirname(f), spec));
      const hit = [base, `${base}.ts`, join(base, "index.ts")].find((c) => known.has(c));
      if (hit) to.push(hit);
    }
    edges.set(f, to);
  }
  const seen = new Set<string>();
  const stack = ["src/main.ts", ...runtimeEntries()];
  while (stack.length > 0) {
    const f = stack.pop()!;
    if (seen.has(f)) continue;
    seen.add(f);
    stack.push(...(edges.get(f) ?? []));
  }
  return seen;
}

/** Calls of a synchronous spawn, by its own name, a renamed import, a namespace or `Bun`. */
function syncSpawns(file: string): number {
  const code = strip(readFileSync(join(REPO, file), "utf8"));
  const names = new Set(SYNC_NAMES);
  for (const m of code.matchAll(CHILD_PROCESS_IMPORT_RE)) {
    for (const spec of m[1]!.split(",")) {
      const [imported, local] = spec.trim().split(/\s+as\s+/);
      if (imported && local && SYNC_NAMES.includes(imported)) names.add(local);
    }
  }
  const call = new RegExp(
    `(?<![\\w$])(?:${[...names].join("|")})\\s*\\(|Bun\\.spawnSync\\s*\\(`,
    "g",
  );
  return [...code.matchAll(call)].length;
}

describe("synchronous spawns in what the daemon loads", () => {
  const files = sourceFiles();
  const daemon = daemonFiles(files);

  test("the daemon's runtime integrations are found", () => {
    expect(runtimeEntries()).toEqual([
      "integrations/mirror/index.ts",
      "integrations/printer/index.ts",
      "integrations/radaromega/index.ts",
      "integrations/uploads/index.ts",
    ]);
    expect(daemon.has("integrations/printer/src/connect.ts")).toBe(true);
  });

  test("each one is on the list, with its reason", () => {
    const found: Record<string, number> = {};
    for (const f of daemon) {
      const n = syncSpawns(f);
      if (n > 0) found[f] = n;
    }
    const unlisted = Object.entries(found)
      .filter(([f, n]) => ALLOWED[f]?.calls !== n)
      .map(([f, n]) => `${f}: ${n} synchronous spawn(s), allowed ${ALLOWED[f]?.calls ?? 0}`);
    expect(unlisted).toEqual([]);
  });

  test("every entry on the list is still true", () => {
    const stale = Object.entries(ALLOWED)
      .filter(([f, { calls }]) => !daemon.has(f) || syncSpawns(f) !== calls)
      .map(([f]) => f);
    expect(stale).toEqual([]);
  });
});
