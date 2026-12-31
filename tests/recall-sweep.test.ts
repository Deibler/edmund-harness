/**
 * What leaves the recall index again.
 *
 * Until 2026-12-31 nothing did: a deleted file kept its rows, and every
 * worktree and clone made in a sandbox was indexed whole. 734,000 of 1.28
 * million rows were one or the other. The walk that finds files to index now
 * also says which of the files the index holds should not be in it, a page a
 * tick. Removing too much is the failure that matters here: rows of a deleted
 * file cannot be made again.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ChatDb } from "../src/imessage/db.ts";
import {
  type ArtifactWalkRequest,
  DEFAULT_ARTIFACT_EXTENSIONS,
  walkSandboxes,
} from "../src/memory/artifact-walk.ts";
import { HashEmbedProvider } from "../src/memory/embed-provider.ts";
import { Indexer } from "../src/memory/indexer.ts";
import { type IndexRow, VectorStore } from "../src/memory/vector-store.ts";

const chatDbStub = {
  query: () => ({ all: () => [], get: () => ({ n: 0 }) }),
} as unknown as ChatDb;

const T0 = Date.UTC(2026, 10, 1);
const DAY = 24 * 3_600_000;

let root = "";
let sandbox = "";
let store: VectorStore;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "recall-sweep-"));
  sandbox = join(root, "sandbox");
  mkdirSync(join(sandbox, "dm_a"), { recursive: true });
  store = new VectorStore(join(root, "recall.sqlite"));
  store.resetIfModelChanged("hash", 32);
});
afterEach(() => {
  store.close();
  rmSync(root, { recursive: true, force: true });
});

function put(rel: string, body = `the text of ${rel}`, at = T0): string {
  const path = join(sandbox, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
  utimesSync(path, new Date(at), new Date(at));
  return path;
}

function row(ref: string, over: Partial<IndexRow> = {}): IndexRow {
  return {
    ref,
    kind: "artifact",
    chatGuid: "chat-a",
    sender: "me",
    ts: T0,
    text: `row of ${ref}`,
    vec: new Float32Array(32).fill(1 / Math.sqrt(32)),
    model: "hash",
    ...over,
  };
}
const ref = (rel: string, seq = 0) => `artifact:${join(sandbox, rel)}#${seq}`;
const indexed = () =>
  store.refsWithPrefix("artifact:").map((r) => r.slice(`artifact:${sandbox}/dm_a/`.length));

function indexer(provider = new HashEmbedProvider("hash", 32)): Indexer {
  return new Indexer(
    chatDbStub,
    store,
    provider,
    {
      maxChars: 2000,
      minChars: 1,
      batchSize: 64,
      chunkSize: 500,
      backfillDays: 0,
      sandboxRoot: sandbox,
      walkSandboxes: async (r) => walkSandboxes(r),
    },
    undefined,
    (dir) => (dir === "dm_a" ? "chat-a" : null),
  );
}

/** As if the last pass were more than a day ago. */
function passDue(): void {
  store.setWatermark("artifact.sweep_done", Date.now() - DAY - 1);
}

const ask = (...rels: string[]): ArtifactWalkRequest => ({
  roots: [{ dir: join(sandbox, "dm_a"), chatGuid: "chat-a" }],
  exts: DEFAULT_ARTIFACT_EXTENSIONS,
  watermark: Date.now(),
  cap: 200,
  check: rels.map((rel) => ({ path: join(sandbox, rel), mtime: T0 })),
});
const dropped = (r: ArtifactWalkRequest) =>
  walkSandboxes(r).drop.map((p) => p.slice(sandbox.length + 1));

describe("a copy of a repository", () => {
  const remote = '[core]\n\tbare = false\n[remote "origin"]\n\turl = https://example.com/x.git\n';

  test("is not indexed: a worktree, a clone, a tool's cache", () => {
    put("dm_a/notes.md");
    put("dm_a/wt/README.md");
    put("dm_a/wt/.git", "gitdir: /somewhere/.git/worktrees/wt\n");
    put("dm_a/lib/src/index.ts");
    put("dm_a/lib/.git/config", remote);
    put("dm_a/uv/archive/pkg/module.py");
    put("dm_a/uv/CACHEDIR.TAG", "Signature: 8a477f597d28d172789f06886806bc55");
    const request = ask("dm_a/notes.md", "dm_a/wt/README.md", "dm_a/lib/src/index.ts");
    request.check!.push({ path: join(sandbox, "dm_a/uv/archive/pkg/module.py"), mtime: T0 });
    expect(walkSandboxes(request).total).toBe(1);
    expect(dropped(request)).toEqual([
      "dm_a/wt/README.md",
      "dm_a/lib/src/index.ts",
      "dm_a/uv/archive/pkg/module.py",
    ]);
  });

  test("is not a repository that was started here, nor the sandbox itself", () => {
    put("dm_a/game/rules.md");
    put("dm_a/game/.git/config", '[core]\n\tbare = false\n[branch "main"]\n');
    // The whole sandbox under git, with a remote: it is still the sandbox.
    put("dm_a/.git/config", remote);
    put("dm_a/plan.md");
    const request = ask("dm_a/game/rules.md", "dm_a/plan.md");
    expect(walkSandboxes(request).total).toBe(2);
    expect(dropped(request)).toEqual([]);
  });
});

describe("a file the index holds", () => {
  test("is dropped when it is deleted, and only then", () => {
    put("dm_a/kept.md");
    // There, and passed over by the walk: made pictures, a folder of helpers.
    put("dm_a/agents/one/report.md");
    put("dm_a/.hidden/note.md");
    expect(
      dropped(
        ask(
          "dm_a/kept.md",
          "dm_a/agents/one/report.md",
          "dm_a/.hidden/note.md",
          "dm_a/deleted.md",
          "dm_a/deleted/folder/too.md",
        ),
      ),
    ).toEqual(["dm_a/deleted.md", "dm_a/deleted/folder/too.md"]);
  });

  test("is kept when its sandbox was not walked", () => {
    expect(dropped(ask("dm_b/other.md", "dm_ab/other.md"))).toEqual([]);
  });

  test("is kept when its disk is not plugged in", () => {
    // The sandboxes of the live machine are behind such a link.
    symlinkSync(join(root, "Volumes/Unplugged/work"), join(sandbox, "dm_a/work"));
    expect(dropped(ask("dm_a/work/notes.md", "dm_a/work/deep/er.md"))).toEqual([]);

    const linked = join(root, "linked");
    symlinkSync(join(root, "Volumes/Unplugged/sandbox"), linked);
    const request: ArtifactWalkRequest = {
      ...ask(),
      roots: [{ dir: join(linked, "dm_a"), chatGuid: "chat-a" }],
      check: [{ path: join(linked, "dm_a/notes.md"), mtime: T0 }],
    };
    expect(walkSandboxes(request)).toEqual({ total: 0, candidates: [], drop: [], moved: [] });
  });

  test("is kept when its folder cannot be looked into", () => {
    put("dm_a/shut/notes.md");
    chmodSync(join(sandbox, "dm_a/shut"), 0o000);
    try {
      expect(dropped(ask("dm_a/shut/notes.md", "dm_a/shut/gone.md"))).toEqual([]);
    } finally {
      chmodSync(join(sandbox, "dm_a/shut"), 0o755);
    }
  });
});

describe("the sweep", () => {
  test("removes every chunk of what is gone and touches no other kind of row", async () => {
    put("dm_a/kept.md");
    store.upsert([
      row(ref("dm_a/deleted.md")),
      row(ref("dm_a/deleted.md", 1)),
      row(ref("dm_a/kept.md")),
      // A made picture is filed without a number, and outlives its file.
      row(`artifact:${join(sandbox, "dm_a/images/made.png")}`),
      row("person:sam.md#0", { kind: "person-file" }),
      row("msg:1", { kind: "message" }),
    ]);
    await indexer().tick();
    expect(indexed()).toEqual(["images/made.png", "kept.md#0"]);
    expect(store.countByKind("person-file")).toBe(1);
    expect(store.countByKind("message")).toBe(1);
  });

  test("goes a page a tick, picks up where it was after a restart, and rests for a day", async () => {
    const many = Array.from({ length: 4_100 }, (_, i) =>
      row(ref(`dm_a/old/${String(i).padStart(4, "0")}.md`)),
    );
    store.upsert(many);
    await indexer().tick();
    expect(store.countByKind("artifact")).toBe(2_100);
    // Another process: only what is in the store carries over.
    await indexer().tick();
    expect(store.countByKind("artifact")).toBe(100);
    await indexer().tick();
    expect(store.countByKind("artifact")).toBe(0);

    store.upsert([row(ref("dm_a/deleted.md"))]);
    await indexer().tick();
    expect(indexed()).toEqual(["deleted.md#0"]);
    passDue();
    await indexer().tick();
    expect(indexed()).toEqual([]);
  });

  test("gets past a page on which everything stays", async () => {
    store.upsert(
      Array.from({ length: 2_000 }, (_, i) =>
        row(`artifact:${join(sandbox, `dm_a/images/${String(i).padStart(4, "0")}.png`)}`),
      ),
    );
    store.upsert([row(ref("dm_a/notes/deleted.md"))]);
    await indexer().tick();
    expect(store.countByKind("artifact")).toBe(2_001);
    await indexer().tick();
    expect(store.countByKind("artifact")).toBe(2_000);
  });

  test("indexes a moved file at its new place, though its time is old", async () => {
    const at = put("dm_a/draft/letter.md", "the letter about the lease");
    const ix = indexer();
    await ix.tick();
    expect(indexed()).toEqual(["draft/letter.md#0"]);
    mkdirSync(join(sandbox, "dm_a/final"));
    renameSync(at, join(sandbox, "dm_a/final/letter.md"));
    passDue();
    await ix.tick();
    expect(indexed()).toEqual(["final/letter.md#0"]);
  });

  test("keeps a moved file's old rows while the new ones cannot be made", async () => {
    const at = put("dm_a/letter.md", "the letter about the lease");
    const provider = new HashEmbedProvider("hash", 32);
    const ix = indexer(provider);
    await ix.tick();
    mkdirSync(join(sandbox, "dm_a/final"));
    renameSync(at, join(sandbox, "dm_a/final/letter.md"));
    passDue();
    const embed = provider.embed.bind(provider);
    provider.embed = async () => {
      throw new Error("the embedder is not up");
    };
    await ix.tick();
    expect(indexed()).toEqual(["letter.md#0"]);
    provider.embed = embed;
    await ix.tick();
    expect(indexed()).toEqual(["final/letter.md#0"]);
  });
});

test("re-indexing a file leaves alone the one whose name goes on from its own", async () => {
  put("dm_a/site.js", "let a = 1");
  put("dm_a/site.json", '{"title":"the page"}');
  const ix = indexer();
  await ix.tick();
  expect(indexed()).toEqual(["site.js#0", "site.json#0"]);
  put("dm_a/site.js", "let a = 2", Date.now() + 1_000);
  await ix.tick();
  expect(indexed()).toEqual(["site.js#0", "site.json#0"]);
});
