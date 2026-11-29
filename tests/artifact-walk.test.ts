/**
 * The recall index finds new sandbox files by walking every sandbox. That
 * walk ran on the daemon's main thread, a second or two every minute and
 * five or six after a start (2026-11-26); it runs in a process of its own
 * now, and the daemon falls back to its own thread only when that fails.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ChatDb } from "../src/imessage/db.ts";
import {
  type ArtifactWalkRequest,
  DEFAULT_ARTIFACT_EXTENSIONS,
  walkSandboxes,
  walkSandboxesInChild,
} from "../src/memory/artifact-walk.ts";
import { HashEmbedProvider } from "../src/memory/embed-provider.ts";
import { Indexer } from "../src/memory/indexer.ts";
import { VectorStore } from "../src/memory/vector-store.ts";

const chatDbStub = {
  query: () => ({ all: () => [], get: () => ({ n: 0 }) }),
} as unknown as ChatDb;

let root = "";
let sandboxRoot = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "artifact-walk-"));
  sandboxRoot = join(root, "sandbox");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const T0 = Date.UTC(2026, 10, 1);
function put(rel: string, minutesAfter: number, body = `the text of ${rel}`): string {
  const path = join(sandboxRoot, rel);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, body);
  const at = new Date(T0 + minutesAfter * 60_000);
  utimesSync(path, at, at);
  return path;
}

/** Two conversations' sandboxes, with what a walk must and must not find. */
function tree(): ArtifactWalkRequest {
  put("dm_a/notes.md", 1);
  put("dm_a/deep/er/plan.txt", 5);
  put("dm_a/data.json", 3);
  put("dm_b/report.html", 2);
  put("dm_b/script.py", 4);
  // Not indexed: a picture, a hidden file, machine state, a dependency tree,
  // received media.
  put("dm_a/photo.png", 9);
  put("dm_a/.hidden.md", 9);
  put("dm_a/pending.json", 9);
  put("dm_a/node_modules/pkg/readme.md", 9);
  put("dm_b/received-files/doc.txt", 9);
  return {
    roots: [
      { dir: join(sandboxRoot, "dm_a"), chatGuid: "chat-a" },
      { dir: join(sandboxRoot, "dm_b"), chatGuid: "chat-b" },
    ],
    exts: DEFAULT_ARTIFACT_EXTENSIONS,
    watermark: T0 + 1 * 60_000,
    cap: 3,
  };
}
const names = (r: { candidates: { path: string }[] }) =>
  r.candidates.map((c) => c.path.slice(sandboxRoot.length + 1));

describe("walking the sandboxes", () => {
  test("counts every indexable file and hands back the oldest changed ones", () => {
    const result = walkSandboxes(tree());
    expect(result.total).toBe(5);
    // notes.md is at the watermark, not after it; the cap leaves out the newest.
    expect(names(result)).toEqual(["dm_b/report.html", "dm_a/data.json", "dm_b/script.py"]);
    expect(result.candidates[0]).toMatchObject({
      chatGuid: "chat-b",
      sessionDir: join(sandboxRoot, "dm_b"),
      mtime: T0 + 2 * 60_000,
    });
  });

  test("the child process answers exactly as the same walk on this thread", async () => {
    const request = tree();
    expect(await walkSandboxesInChild(request)).toEqual(walkSandboxes(request));
  });

  test("a child that fails, says nonsense or never answers is an error, not an empty walk", async () => {
    const request = tree();
    const script = (body: string) => {
      const path = join(root, `child-${Math.random().toString(36).slice(2)}.ts`);
      writeFileSync(path, body);
      return pathToFileURL(path);
    };
    await expect(
      walkSandboxesInChild(request, script("console.error('disk gone'); process.exit(3);")),
    ).rejects.toThrow("exit 3: disk gone");
    await expect(
      walkSandboxesInChild(request, script('process.stdout.write(\'{"total":"many"}\');')),
    ).rejects.toThrow("not a walk result");
    await expect(
      walkSandboxesInChild(
        request,
        script("await new Promise((r) => setTimeout(r, 30_000));"),
        200,
      ),
    ).rejects.toThrow("no answer in");
    await expect(
      walkSandboxesInChild(request, pathToFileURL(join(root, "no-such-script.ts"))),
    ).rejects.toThrow();
  });
});

describe("the indexer's tick", () => {
  function indexer(walk?: (r: ArtifactWalkRequest) => ReturnType<typeof walkSandboxesInChild>) {
    const store = new VectorStore(join(root, "recall.sqlite"));
    store.resetIfModelChanged("hash", 32);
    const made = new Indexer(
      chatDbStub,
      store,
      new HashEmbedProvider("hash", 32),
      {
        maxChars: 2000,
        minChars: 1,
        batchSize: 64,
        chunkSize: 500,
        backfillDays: 0,
        sandboxRoot,
        ...(walk ? { walkSandboxes: walk } : {}),
      },
      undefined,
      (dir) => (dir === "dm_a" ? "chat-a" : dir === "dm_b" ? "chat-b" : null),
    );
    return { store, indexer: made };
  }

  test("asks for one walk, and both indexes from it and counts by it", async () => {
    tree();
    put("stale_dir/unknown.md", 1); // no conversation resolves to it
    const asked: ArtifactWalkRequest[] = [];
    const { store, indexer: ix } = indexer(async (request) => {
      asked.push(request);
      return walkSandboxes(request);
    });
    try {
      const tick = await ix.tick();
      expect(asked).toHaveLength(1);
      expect(asked[0]!.roots.map((r) => r.chatGuid).sort()).toEqual(["chat-a", "chat-b"]);
      expect(asked[0]!.cap).toBe(200);
      expect(tick.artifacts).toBe(5);
      // The coverage bar's denominator is that walk's count, not a second walk.
      expect(tick.coverage.totalArtifacts).toBe(5);
      expect(store.get(`artifact:${join(sandboxRoot, "dm_b/script.py")}#0`)?.chatGuid).toBe(
        "chat-b",
      );
      put("dm_a/later.md", 60);
      const next = await ix.tick();
      expect(asked).toHaveLength(2);
      expect(next.artifacts).toBe(1);
      expect(next.coverage.totalArtifacts).toBe(6);
    } finally {
      store.close();
    }
  });

  test("walks on its own thread when the walk cannot be had any other way", async () => {
    tree();
    let asked = 0;
    const { store, indexer: ix } = indexer(async () => {
      asked++;
      throw new Error("spawn EAGAIN");
    });
    try {
      const tick = await ix.tick();
      expect(asked).toBe(1);
      expect(tick.artifacts).toBe(5);
      expect(tick.coverage.totalArtifacts).toBe(5);
    } finally {
      store.close();
    }
  });

  test("uses the child process unless told otherwise", async () => {
    tree();
    const { store, indexer: ix } = indexer();
    try {
      expect((await ix.tick()).artifacts).toBe(5);
    } finally {
      store.close();
    }
    const source = await Bun.file(join(import.meta.dir, "../src/memory/indexer.ts")).text();
    expect(source).toContain("(this.cfg.walkSandboxes ?? walkSandboxesInChild)(request)");
    // Nothing in the indexer walks a sandbox itself except that fallback.
    expect(source.match(/walkSandboxes\(request\)/g)).toHaveLength(1);
    expect(source).not.toContain("walkArtifacts(");
  });
});
