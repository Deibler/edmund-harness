/**
 * `edmund sessions brownnose invoke` keeps the same spacing as the observer
 * and the dashboard: two days from the last message that reached the chat. It
 * counted every attempt, so one the main model had vetoed an hour before held
 * the next one back.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runBrownNose } from "../cli/commands/sessions-brownnose.ts";
import { ConfigSchema } from "../src/config/config.ts";
import { CronStore } from "../src/cron/store.ts";
import { GhostPrefsStore, enrollmentDefaults } from "../src/ghost/prefs.ts";
import { noteEnqueueFailed, readRecentDecisions } from "../src/ghost/think.ts";
import type { SessionKey } from "../src/sessions/key.ts";
import { emptyChatDb } from "./helpers/chat-db.ts";

const KEY = "imessage:dm:+15550103031" as SessionKey;
const HOUR = 3_600_000;
let dataDir: string;
let chat: ReturnType<typeof emptyChatDb>;
let quiet: ReturnType<typeof spyOn>;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "brownnose-cli-"));
  chat = emptyChatDb();
  // Looking up what reached a chat reads the column that tells a DM from a
  // group. A chat that cannot be read counts as reached.
  const db = new Database(chat.path);
  db.exec("ALTER TABLE chat ADD COLUMN style INTEGER");
  db.close();
  quiet = spyOn(process.stdout, "write").mockImplementation(() => true);
});
afterEach(() => {
  quiet.mockRestore();
  chat.cleanup();
  rmSync(dataDir, { recursive: true, force: true });
});

/** A fire an hour ago, then the operator asks for one from the terminal. */
async function invokeAfter(reached: boolean) {
  const prefs = new GhostPrefsStore(dataDir);
  prefs.upsert(KEY, {
    enabled: true,
    defaultsIfNew: enrollmentDefaults(ConfigSchema.shape.brown_nose.parse({}), KEY),
  });
  const id = prefs.recordFire({
    sessionKey: KEY,
    firedAtMs: Date.now() - HOUR,
    brief: "an earlier one",
    tags: [],
  });
  if (reached) prefs.markDelivered(id);
  else prefs.recordOutcome(id, "vetoed");
  prefs.close();
  const config = ConfigSchema.parse({
    paths: { data_dir: dataDir, chat_db: chat.path },
    self: { handles: [] },
    identity: {},
    allowlist: {},
  });
  await runBrownNose(
    {
      positional: ["brownnose", "invoke", KEY],
      flags: { brief: "say hello", "fire-now": true },
    },
    config,
    {} as never,
    {} as never,
  );
  const crons = new CronStore(dataDir);
  const waiting = crons.listActive(KEY).length;
  crons.close();
  return waiting;
}

describe("asking for one from the terminal", () => {
  test("is not held back by one that never reached them", async () => {
    expect(await invokeAfter(false)).toBe(1);
  });

  test("is held back by one that did", async () => {
    expect(await invokeAfter(true)).toBe(0);
  });

  test("a yes the queue refused is in the chat's log as not sent", () => {
    noteEnqueueFailed(KEY, "too soon");
    expect(readRecentDecisions(KEY, 1)[0]).toMatchObject({
      act: false,
      note: "enqueue-failed",
      reason: expect.stringContaining("enqueue failed: too soon"),
    });
  });
});
