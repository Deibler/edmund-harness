/**
 * Preloaded before anything else of a test file, and only of use to
 * scripts/test-cache/run.ts: says to the library that writes down what is read
 * (scripts/test-cache/reads.c) which test file this is, and which folders are
 * listed. Bun lists every folder it imports from, and from outside the two
 * look the same; a new file matters to the second only.
 */
import { afterAll } from "bun:test";

if (process.env.EDMUND_READS) {
  const fs: typeof import("node:fs") = require("node:fs");
  const { resolve } = require("node:path") as typeof import("node:path");
  const say = (what: string) => void fs.accessSync(`/EDMUND-READS/${what}`);
  const tell = (what: string) => {
    try {
      say(what);
    } catch {
      // It is never there. Asking is how it is told.
    }
  };
  const listed = (folder: unknown) => tell(`list/${resolve(String(folder ?? "."))}`);

  type Any = (...args: unknown[]) => unknown;
  const before = (of: object, names: string[], tellOf: (args: unknown[]) => void) => {
    const at = of as Record<string, Any>;
    for (const name of names) {
      const real = at[name];
      if (typeof real !== "function") continue;
      at[name] = function (this: unknown, ...args: unknown[]) {
        tellOf(args);
        return real.apply(this, args);
      };
    }
  };
  const path = ([p]: unknown[]) => listed(p instanceof URL ? Bun.fileURLToPath(p) : p);
  before(fs, ["readdirSync", "readdir", "opendirSync", "opendir", "cpSync", "cp", "watch"], path);
  before(fs.promises, ["readdir", "opendir", "cp"], path);
  // A pattern, not a folder: from wherever it starts.
  const anywhere = () => listed(".");
  before(fs, ["globSync", "glob"], anywhere);
  before(fs.promises, ["glob"], anywhere);
  before(Bun.Glob.prototype, ["scan", "scanSync"], ([at]) => {
    listed(typeof at === "string" ? at : (at as { cwd?: string } | undefined)?.cwd);
  });
  // A worker thread has none of this. Every folder it opens counts as listed.
  globalThis.Worker = new Proxy(Worker, {
    construct(target, args, as) {
      listed("/");
      return Reflect.construct(target, args, as);
    },
  });

  tell(`test/${Bun.main}`);
  // The runner opens the next file before it gets here again.
  afterAll(() => tell("next/"));
}
