/**
 * Safari's engine as a reader for `webFetch`.
 *
 * `native/page-reader.swift` loads one address in WebKit, with nothing on
 * screen, and prints the page as JSON. It is a real browser on this Mac, so
 * it is often answered where a plain request, a cloud renderer and headless
 * Chrome are turned away. Measured 2026-12-05 on the 50 pages that had walled
 * a plain request: alone it opened 45 (the cloud renderer 33, headless Chrome
 * 23). Of the 7 that the renderer and the archive together had not opened
 * (two shoe shops, a shop's search, a hardware shop, a local news site twice,
 * a forum thread) it opened 4 on every run and the other 3 on some: a shop's
 * search and the news site let it in at one hour and not at the next. With
 * it in the order, 47 to 49 of the 50 were read, run to run.
 *
 * Driving Safari itself was the other way to do this, and was not taken:
 * Safari carries whatever it is signed in to, so an address the model chose
 * would be loaded with those logins; it needs a grant to script Safari; and
 * the on-screen tools need the screen, which belongs to whoever is at the
 * Mac. The helper has an in-memory data store (no cookie in, none kept),
 * plays no sound, and refuses every load to this machine or the local
 * network: a redirect there, and a request there from inside a page, were
 * each watched to get through with the guard taken out and to stop with it
 * back.
 *
 * The helper is compiled on first use and cached by a hash of its source, so
 * an edit rebuilds it and no binary is committed.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PageReader } from "./page-reader.ts";
import { assertPublicUrl } from "./ssrf.ts";

const SOURCE = join(import.meta.dir, "native", "page-reader.swift");
/** How long the helper waits for a page to settle before handing back what is there. */
const READ_SECONDS = 24;
/** The helper ends itself 6 s after that; this is the caller giving up on the process. */
const READER_TIMEOUT_MS = (READ_SECONDS + 8) * 1000;
const MAX_OUTPUT_BYTES = 8_000_000;
/** WebKit starts three processes a page. Two pages at once is plenty for this machine. */
const AT_ONCE = 2;
/** A read that waited longer than this for its turn is dropped. */
const QUEUE_PATIENCE_MS = 20_000;

function run(
  cmd: string,
  args: string[],
  timeoutMs: number,
  input?: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const proc = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    // A helper that exits before reading must not take this process with it.
    proc.stdin.on("error", () => {});
    proc.stdin.end(input ?? "");
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => proc.kill("SIGKILL"), timeoutMs);
    proc.stdout.on("data", (c) => {
      if (stdout.length < MAX_OUTPUT_BYTES) stdout += c.toString();
    });
    proc.stderr.on("data", (c) => {
      if (stderr.length < 4_000) stderr += c.toString();
    });
    const finish = (code: number | null) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    };
    proc.on("error", () => finish(null));
    proc.on("close", finish);
  });
}

let building: Promise<string | null> | undefined;

/**
 * The compiled helper, built if this source has not been built yet. `null`
 * where it cannot be: not a Mac, or no Swift compiler.
 */
async function pageReaderBinary(): Promise<string | null> {
  building ??= build();
  const have = await building;
  // A process that outlives an edit to the source remembers a helper the
  // next build has since cleared away: build again from what is there now.
  if (have && !existsSync(have)) {
    building = build();
    return building;
  }
  return have;
}

function build(): Promise<string | null> {
  return (async () => {
    if (process.platform !== "darwin" || !existsSync(SOURCE)) return null;
    const hash = createHash("sha256").update(readFileSync(SOURCE)).digest("hex").slice(0, 12);
    const dir = join(homedir(), "Library", "Caches", "edmund-harness", "web");
    const bin = join(dir, `page-reader-${hash}`);
    if (existsSync(bin)) return bin;

    mkdirSync(dir, { recursive: true });
    const tmp = `${bin}.${process.pid}.tmp`;
    const built = await run("swiftc", ["-O", "-swift-version", "5", "-o", tmp, SOURCE], 180_000);
    if (built.code !== 0 || !existsSync(tmp)) {
      rmSync(tmp, { force: true });
      // Not remembered: the next call tries again, in case the compiler was only busy.
      building = undefined;
      return null;
    }
    renameSync(tmp, bin);
    // Builds of older sources are never used again.
    for (const name of readdirSync(dir)) {
      if (name.startsWith("page-reader-") && join(dir, name) !== bin && !name.endsWith(".tmp")) {
        rmSync(join(dir, name), { force: true });
      }
    }
    return bin;
  })();
}

let running = 0;
const waiting: (() => void)[] = [];
async function turn<T>(work: () => Promise<T>): Promise<T> {
  if (running >= AT_ONCE) await new Promise<void>((go) => waiting.push(go));
  running++;
  try {
    return await work();
  } finally {
    running--;
    waiting.shift()?.();
  }
}

type HelperOutput = { title?: string; text?: string; html?: string; url?: string; error?: string };

/**
 * `bin` stands in for the compiled helper in tests: anything that takes an
 * address and prints the helper's JSON.
 */
export function safariReader(opts: { bin?: string } = {}): PageReader {
  return {
    name: "safari",
    browser: true,
    timeoutMs: READER_TIMEOUT_MS + 2_000,
    read: (url) => {
      const asked = Date.now();
      return turn(async () => {
        // Queued behind two others for so long that the caller has moved on
        // to the next reader: do not start a page nobody is waiting for.
        if (Date.now() - asked > QUEUE_PATIENCE_MS) return null;
        const bin = opts.bin ?? (await pageReaderBinary());
        if (!bin || !existsSync(bin)) return null;
        // The address goes in on standard input, never on the command line,
        // where the process log and every other process could read it.
        const ran = await run(bin, ["-", String(READ_SECONDS)], READER_TIMEOUT_MS, `${url}\n`);
        const line = ran.stdout.trim().split("\n").pop() ?? "";
        let out: HelperOutput;
        try {
          out = JSON.parse(line) as HelperOutput;
        } catch {
          throw new Error(
            ran.code === null ? "the reader did not finish" : "the reader gave no page",
          );
        }
        if (out.error) throw new Error(out.error);
        // The helper refuses private addresses itself. This is the same check
        // made again from outside it, on where the page ended up.
        if (out.url) await assertPublicUrl(out.url);
        if (!out.html && !out.text) return null;
        return { html: out.html ?? "", text: out.text };
      });
    },
  };
}
