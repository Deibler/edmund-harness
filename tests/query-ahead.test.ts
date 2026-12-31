/**
 * A message waits 1.5 s in case its sender is still typing. The search it
 * will need starts in that time, and must be the search it would have had.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionPipeline } from "../src/channels/pipeline.ts";
import { queryTextAhead } from "../src/channels/turn/inbound-text.ts";
import type { InboundMessage } from "../src/imessage/types.ts";
import { type PreparedQuery, autoRecall, prepareQuery } from "../src/memory/auto-recall.ts";
import { HashEmbedProvider } from "../src/memory/embed-provider.ts";
import { QueryAhead } from "../src/memory/query-ahead.ts";
import { VectorStore, normalize } from "../src/memory/vector-store.ts";
import type { SessionKey } from "../src/sessions/key.ts";
import { SessionLocks } from "../src/sessions/locks.ts";
import { inItsOwnTime } from "./helpers/clock.ts";

inItsOwnTime();

const prepared = (text: string): PreparedQuery => ({ text, vec: new Float32Array(1), words: [] });
const message = (text: string, more: Partial<InboundMessage> = {}) =>
  ({ text, isGroup: false, attachments: [], attachmentTranscripts: {}, ...more }) as InboundMessage;

describe("what is prepared", () => {
  test("is used for exactly its own text, once worked out", async () => {
    const asked: string[] = [];
    const ahead = new QueryAhead(async (text) => {
      asked.push(text);
      return prepared(text);
    });
    ahead.start("where is the charger ");
    ahead.start("where is the charger");
    expect((await ahead.take(" where is the charger"))?.text).toBe("where is the charger");
    expect(await ahead.take("where is the charger I ordered")).toBeNull();
    expect(asked).toEqual(["where is the charger"]);
  });

  test("a failure is nothing prepared, and what is old is let go", async () => {
    const failing = new QueryAhead(() => Promise.reject(new Error("no embedder")));
    failing.start("a");
    expect(await failing.take("a")).toBeNull();
    const brief = new QueryAhead(async (text) => prepared(text), 5);
    brief.start("a");
    await Bun.sleep(20);
    expect(await brief.take("a")).toBeNull();
    const many = new QueryAhead(async (text) => prepared(text));
    for (let i = 0; i < 40; i++) many.start(`text ${i}`);
    expect(await many.take("text 0")).toBeNull();
    expect(await many.take("text 39")).not.toBeNull();
  });
});

describe("a recall with its query prepared", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahead-"));
  const store = new VectorStore(join(dir, "r.sqlite"));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("finds the same, and embeds and looks up its words once in all", async () => {
    const provider = new HashEmbedProvider("h", 64);
    const texts = [
      "the patio restaurant downtown",
      "a blue bicycle",
      "the restaurant with a patio",
    ];
    const { vectors } = await provider.embed(texts);
    store.upsert(
      texts.map((text, i) => ({
        ref: `msg:${i}`,
        kind: "message" as const,
        chatGuid: "chatA",
        sender: "+15550100071",
        ts: 1_000 + i,
        text,
        vec: normalize(vectors[i]!),
        model: "h",
      })),
    );
    let embeds = 0;
    const counted = {
      ...provider,
      modelId: "h",
      dim: 64,
      embed: (t: string[]) => {
        embeds++;
        return provider.embed(t);
      },
    } as unknown as HashEmbedProvider;
    let lookups = 0;
    const words = store.sparseCandidates.bind(store);
    store.sparseCandidates = (t) => {
      lookups++;
      return words(t);
    };
    const query = "which restaurant had the patio";
    const opts = { chatGuid: "chatA", limit: 5, minScore: 0, excludeRecentMs: 0 };
    const plain = await autoRecall(query, counted, store, opts);
    expect([embeds, lookups]).toEqual([1, 1]);
    const ready = await prepareQuery(query, counted, store);
    const ahead = await autoRecall(query, counted, store, { ...opts, prepared: ready });
    expect([embeds, lookups]).toEqual([2, 2]);
    expect(ahead.recent.length).toBeGreaterThan(0);
    expect(ahead.recent).toEqual(plain.recent);
    // Prepared for another text: not used.
    await autoRecall("a blue bicycle", counted, store, { ...opts, prepared: ready });
    expect([embeds, lookups]).toEqual([3, 3]);
    store.close();
  });
});

describe("a message being held", () => {
  const key = "imessage:dm:+15550100071" as SessionKey;
  const pipelineWith = (onHeld: (texts: string[]) => void, debounceMs = 20) => {
    const batches: string[][] = [];
    const errors: unknown[] = [];
    const pipeline = new SessionPipeline({
      debounceMs,
      locks: new SessionLocks(),
      handler: async (_key, batch) => void batches.push(batch.map((m) => m.text)),
      onHeld: (_key, held) => onHeld(held.map((m) => m.text)),
      onError: (e) => errors.push(e),
    });
    return { pipeline, batches, errors };
  };

  test("is offered at once, and again with whatever joins it", async () => {
    const offered: string[][] = [];
    const { pipeline, batches } = pipelineWith((texts) => offered.push(texts));
    pipeline.enqueue(key, message("one"));
    expect(offered).toEqual([["one"]]);
    pipeline.enqueue(key, message("two"));
    expect(offered).toEqual([["one"], ["one", "two"]]);
    await Bun.sleep(60);
    expect(batches).toEqual([["one", "two"]]);
  });

  test("still gets its turn when preparing for it fails", async () => {
    const { pipeline, batches, errors } = pipelineWith(() => {
      throw new Error("the recall process is gone");
    });
    pipeline.enqueue(key, message("one"));
    await Bun.sleep(60);
    expect(batches).toEqual([["one"]]);
    expect(errors).toHaveLength(1);
  });

  test("is prepared for as its turn will read it", () => {
    expect(queryTextAhead([message("where is it"), message("the charger")], ["Edmund"])).toBe(
      "where is it the charger",
    );
    const inGroup = message("Edmund, where is it", { isGroup: true });
    expect(queryTextAhead([inGroup], ["Edmund"])).toBe("where is it");
    expect(queryTextAhead([message("", { attachments: ["/a.jpg"] })], ["Edmund"])).toBe("");
  });
});
