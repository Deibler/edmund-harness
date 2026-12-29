/**
 * "Reset conversation memory" and an erase clear the thread a conversation is
 * on. The process kept warm for it still held everything, and answered the next
 * message from it; and the thread set aside on the other CLI stayed.
 */
import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetConversation } from "../dashboard/server/services/portalData.ts";
import { WorkerPool } from "../src/claude/pool.ts";
import { StateStore } from "../src/sessions/store.ts";

const KEY = "imessage:dm:+15550100001";
const dir = mkdtempSync(join(tmpdir(), "forgotten-thread-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
writeFileSync(
  join(dir, "claude"),
  `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "fixtures", "fake-claude-resume.ts")}" "$@"\n`,
);
chmodSync(join(dir, "claude"), 0o755);

test("a turn that starts a new thread is not given the process that holds the old one", async () => {
  const pool = new WorkerPool({ maxWorkers: 2, idleEvictMs: 3_600_000, perTurnIdleMs: 10_000 });
  const env = { ...(process.env as Record<string, string>), PATH: `${dir}:${process.env.PATH}` };
  const stream = ["-p", "--input-format", "stream-json", "--output-format", "stream-json"];
  const content = [{ type: "text", text: "hi" }];
  const stdinPayload = `${JSON.stringify({ type: "user", message: { role: "user", content } })}\n`;
  const turn = async (...thread: string[]) => {
    const argv = [...stream, "--replay-user-messages", ...thread];
    const r = await pool.run({
      sessionKey: KEY,
      rebindKey: "k",
      spawn: { argv, env, cwd: dir, perTurnIdleMs: 10_000, sessionKey: KEY },
      payload: { stdinPayload },
    });
    expect(r.ok).toBe(true);
    return pool.getStats().workers.map((w) => w.pid);
  };
  try {
    const first = await turn("--session-id", "a");
    expect(first).toHaveLength(1);
    // The same thread goes on in the same process.
    expect(await turn("--resume", "a")).toEqual(first);
    const next = await turn("--session-id", "b");
    expect(next).toHaveLength(1);
    expect(next).not.toEqual(first);
  } finally {
    await pool.stop();
  }
}, 20_000);

test("a reset forgets the thread of the other CLI too", () => {
  const state = new StateStore(dir);
  try {
    state.upsertSession({
      ...{ sessionKey: KEY, chatGuid: "any;-;+15550100001", claudeSessionId: "one" },
      ...{ isGroup: 0, lastInboundMs: 1, lastOutboundMs: 1 },
    } as Parameters<typeof state.upsertSession>[0]);
    state.setModelThreads(KEY, '{"codex":{"id":"two"}}');
    expect(state.getSession(KEY)).toMatchObject({
      claudeSessionId: "one",
      modelThreads: expect.stringContaining("two"),
    });
    resetConversation(state, KEY);
    expect(state.getSession(KEY)).toMatchObject({ claudeSessionId: null, modelThreads: null });
  } finally {
    state.close();
  }
});
