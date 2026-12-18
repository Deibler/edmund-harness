import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setSmsDeliverer } from "../src/channels/deliver.ts";
import type { Deps } from "../src/channels/deps.ts";
import { writePending } from "../src/channels/session-queue.ts";
import { type TurnOpts, handleBatch } from "../src/channels/turn.ts";
import { ConfigSchema } from "../src/config/config.ts";
import { CronStore } from "../src/cron/store.ts";
import type { InboundMessage } from "../src/imessage/types.ts";
import { StateStore } from "../src/sessions/store.ts";

for (const scenario of [
  "correction",
  "independent",
  "thrown timeout",
  "rejected",
  "quota",
  "second failure",
  "second timeout",
  "third message",
  "keep draft",
]) {
  test(`revision recovery — ${scenario}`, async () => {
    const followUp = scenario === "independent" ? "Also what about lunch?" : "Actually Thursday";
    const dataDir = mkdtempSync(join(tmpdir(), "retry-draft-"));
    const key = "sms:dm:+15550100002";
    const config = ConfigSchema.parse({
      paths: { data_dir: dataDir },
      self: { handles: [] },
      identity: {},
      allowlist: {},
      announcements: { enabled: false },
      behavior: { coalesce_pending: true, auto_typing: false },
    });
    const state = new StateStore(dataDir);
    const crons = new CronStore(dataDir);
    const first: InboundMessage = {
      rowId: 1,
      msgGuid: "G1",
      fromMe: false,
      fromHandle: "",
      chatIdentifier: "+15550100002",
      chatGuid: "sms:+15550100002",
      isGroup: false,
      service: "SMS",
      timestampMs: Date.now() - 5000,
      attachments: [],
      attachmentTranscripts: {},
      text: "Use Wednesday",
      replyToGuid: null,
    };
    const second = {
      ...first,
      rowId: 2,
      msgGuid: "G2",
      text: followUp,
      timestampMs: first.timestampMs + 1000,
    };
    const queue: InboundMessage[] = [];
    const sent: string[] = [];
    const recallStarts: boolean[] = [];
    let shown = 0;
    const retryFailed = scenario === "second failure" || scenario === "second timeout";
    const autoRecall: NonNullable<Deps["autoRecall"]> = async (
      _chat,
      _query,
      _sender,
      _key,
      _shownSince,
      cold,
    ) => {
      recallStarts.push(Boolean(cold));
      return {
        senderInChat: [],
        recent: [],
        deep: [],
        senderInChatLines: [],
        recentLines: [],
        deepLines: [],
        timeScoped: [],
        timeScopedLines: [],
        timeScopeLabel: null,
        skillSuggestions: [],
        embedMs: 0,
        searchMs: 0,
        onShown() {
          shown++;
        },
      };
    };
    const deps = {
      config,
      state,
      crons,
      contacts: { label: () => null, displayName: () => null },
      echoes: { recordSent: () => {} },
      activeSessions: new Set(),
      turnControllers: new Map(),
      chatDb: { query: () => ({ all: () => [], get: () => null }) },
      sms: { history: () => [] },
      autoRecall,
      alert: { notify: async () => {} },
      pipeline: { enqueue: (_: string, m: InboundMessage) => queue.push(m) },
    } as never;
    const calls: string[] = [];
    const run: NonNullable<TurnOpts["run"]> = async (input) => {
      calls.push(input.envelope);
      if (calls.length === 1) {
        writePending(key, second, dataDir);
        return { ok: true, backend: "claude", reply: "Wednesday it is", claudeSessionId: "thread" };
      }
      if (calls.length === 2) {
        if (scenario === "third message") {
          const third = {
            ...second,
            rowId: 3,
            msgGuid: "G3",
            timestampMs: second.timestampMs + 1000,
            text: "after lunch",
          };
          state.writeInboundAck(third.rowId, key, JSON.stringify(third));
          writePending(key, third, dataDir);
        }
        if (scenario === "thrown timeout") throw new Error("network timeout");
        if (scenario === "keep draft")
          return { ok: true, backend: "claude", reply: "KEEP_DRAFT", claudeSessionId: "thread" };
        const error =
          scenario === "rejected"
            ? "validation failed"
            : scenario === "quota"
              ? "quota exhausted"
              : "claude exited without result";
        return { ok: false, backend: "claude", error };
      }
      if (scenario === "second timeout") throw new Error("network timeout");
      if (scenario === "second failure") return { ok: false, backend: "claude", error: "timeout" };
      return { ok: true, backend: "claude", reply: "Revised answer", claudeSessionId: "thread" };
    };
    setSmsDeliverer(async ({ text }) => {
      sent.push(text);
      return { sent: 1, sentChunks: [text], errors: [], silenced: false };
    });
    try {
      for (const m of [first, second]) state.writeInboundAck(m.rowId, key, JSON.stringify(m));
      await handleBatch(key, [first], deps, { run });
      expect(calls).toHaveLength(2);
      expect(recallStarts).toEqual([true]);
      expect(shown).toBe(1);
      if (scenario === "keep draft") {
        expect(sent).toEqual(["Wednesday it is"]);
        expect(queue.map((m) => m.rowId)).toEqual([2]);
        expect(state.listInboundAcks().map((m) => m.rowId)).toEqual([2]);
        return;
      }
      expect(sent).toEqual([]);
      if (scenario === "rejected" || scenario === "quota") {
        expect(queue).toEqual([]);
        expect(state.listInboundAcks()).toHaveLength(2);
        expect(crons.listActive(key)).toHaveLength(scenario === "quota" ? 1 : 0);
        return;
      }
      const expected = scenario === "third message" ? [1, 2, 3] : [1, 2];
      expect(queue.map((m) => m.rowId)).toEqual(expected);
      expect(state.listInboundAcks()).toHaveLength(expected.length);
      expect(state.getSession(key)!.lastOutboundMs).toBeLessThan(second.timestampMs);
      await handleBatch(key, queue.splice(0), deps, { run });
      expect(recallStarts).toEqual([true, false]);
      expect(shown).toBe(retryFailed ? 1 : 2);
      if (scenario === "third message") expect(calls[2]).toContain("after lunch");
      expect(calls[2]).toContain(first.text);
      expect(calls[2]).toContain(followUp);
      expect(calls[2]).toContain("do not repeat");
      expect(queue).toEqual([]);
      if (retryFailed) {
        expect(sent).toEqual([]);
        expect(crons.listActive(key)).toHaveLength(1);
        expect(state.listInboundAcks()).toHaveLength(2);
        return;
      }
      expect(sent).toEqual(["Revised answer"]);
      expect(crons.listActive(key)).toHaveLength(0);
      expect(state.listInboundAcks()).toHaveLength(0);
    } finally {
      setSmsDeliverer(null);
      crons.close();
      state.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
}
