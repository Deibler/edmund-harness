/**
 * A whole turn from the website, with only the model stood in for: typed on the
 * site, run as a turn, delivered by the code that delivers every reply.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setWebsiteDeliverer } from "../src/channels/deliver.ts";
import { type TurnOpts, handleBatch } from "../src/channels/turn.ts";
import { ConfigSchema } from "../src/config/config.ts";
import { CronStore } from "../src/cron/store.ts";
import type { InboundMessage } from "../src/imessage/types.ts";
import { PEOPLE_DIR } from "../src/model/persona.ts";
import { type SessionKey, taskKey } from "../src/sessions/key.ts";
import { StateStore } from "../src/sessions/store.ts";
import { WebChannel } from "../src/webchat/channel.ts";

const HANDLE = "+15550100077";
const KEY = `imessage:dm:${HANDLE}` as SessionKey;
const TASK = "00000001-aaaa-4bbb-8ccc-dddddddddddd";
const IN_TASK = taskKey(KEY, TASK);

/** A first message starts a file on the person, and where those are is fixed. */
const personFile = join(PEOPLE_DIR, `${HANDLE.slice(1)}.md`);
const hadFile = existsSync(personFile);

let dataDir: string;
let channel: WebChannel;
let handed: Array<{ key: string; msg: InboundMessage }>;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "webchat-turn-"));
  handed = [];
  channel = new WebChannel({
    dataDir,
    maxMessageChars: 1_000,
    admits: (key) => key === KEY,
    chatGuidFor: () => `any;-;${HANDLE}`,
    deliver: (key, msg) => handed.push({ key, msg }),
    interrupt: () => false,
    presentable: (_key, text) => text,
  });
  setWebsiteDeliverer((key, markdown) => channel.reply(key, markdown));
});
afterEach(() => {
  setWebsiteDeliverer(null);
  channel.close();
  rmSync(dataDir, { recursive: true, force: true });
  if (!hadFile) rmSync(personFile, { force: true });
});

const run: NonNullable<TurnOpts["run"]> = async (input) => {
  input.onNote?.("Looking now.");
  return { ok: true, backend: "claude", reply: "The **shingles** first.", claudeSessionId: "s" };
};

async function ask(text: string, task: string | null): Promise<void> {
  const clientId = crypto.randomUUID();
  expect(channel.submit({ sessionKey: KEY, task, clientId, text, files: [] }).ok).toBe(true);
  const { key, msg } = handed.at(-1)!;
  const nothing = { all: () => [], get: () => null };
  const deps = {
    config: ConfigSchema.parse({
      paths: { data_dir: dataDir },
      self: { handles: [] },
      identity: {},
      allowlist: {},
      announcements: { enabled: false },
      behavior: { auto_typing: false },
      webchat: { enabled: true },
    }),
    state: new StateStore(dataDir),
    crons: new CronStore(dataDir),
    contacts: { label: () => null, displayName: () => null, allKnownHandles: () => [] },
    echoes: { recordSent: () => {} },
    activeSessions: new Set(),
    turnControllers: new Map(),
    chatDb: { query: () => nothing },
    alert: { notify: async () => {} },
    pipeline: { enqueue: () => {} },
    website: channel,
  } as never;
  await channel.track((k, batch) => handleBatch(k as SessionKey, batch, deps, { run }))(key, [msg]);
}
const said = (key: string) =>
  channel.store.page(key, Number.MAX_SAFE_INTEGER, 50).map((m) => m.body);

describe("a message typed on the website", () => {
  test("in a task is answered in that task, and the conversation has none of it", async () => {
    await ask("Where do I start on the roof?", TASK);
    expect(said(IN_TASK)).toEqual([
      "Where do I start on the roof?",
      "Looking now.",
      "The **shingles** first.",
    ]);
    expect(said(KEY)).toEqual([]);
  });

  test("in the conversation is answered there", async () => {
    await ask("How is the print?", null);
    expect(said(KEY).at(-1)).toBe("The **shingles** first.");
  });
});
