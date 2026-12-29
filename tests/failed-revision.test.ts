import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setSmsDeliverer } from "../src/channels/deliver.ts";
import type { Deps } from "../src/channels/deps.ts";
import { writePending } from "../src/channels/session-queue.ts";
import { recordTurnSend } from "../src/channels/turn-sends.ts";
import { type TurnOpts, handleBatch } from "../src/channels/turn.ts";
import { codexEnvelopeForAttempt } from "../src/codex/runner.ts";
import { ConfigSchema } from "../src/config/config.ts";
import { CronStore } from "../src/cron/store.ts";
import type { InboundMessage } from "../src/imessage/types.ts";
import { recordToolSend } from "../src/mcp/tools/message.ts";
import { StateStore } from "../src/sessions/store.ts";
import { asideShown, outsideAsides } from "../src/util/aside.ts";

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
  "fresh revision",
  "tool revision",
  "late send",
  "no send",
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
    const timing = ["tool revision", "late send", "no send"].includes(scenario);
    if (timing) {
      // The last completed turn is 24 minutes old. The new question was
      // asked 136s ago, answered mid-turn, then amended 24s after that.
      second.timestampMs = Date.now() + 24_000;
      first.timestampMs = second.timestampMs - 136_000;
      state.upsertSession({
        sessionKey: key,
        chatGuid: first.chatGuid,
        isGroup: 0,
        claudeSessionId: null,
        lastInboundMs: second.timestampMs - 24 * 60_000,
        lastOutboundMs: second.timestampMs - 23 * 60_000,
      });
    }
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
        recentLines: ["  OURS-recall"],
        deepLines: [],
        timeScoped: [],
        timeScopedLines: [],
        timeScopeLabel: null,
        skillSuggestions: ["OURS-skill"],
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
      // However a turn is put together, a compaction keeps the header and the
      // words of it and nothing the harness added (util/aside.ts).
      const kept = outsideAsides(input.envelope);
      expect(kept).toMatch(/^\[(iMessage|SMS) ·/);
      expect(kept).not.toMatch(/system-reminder|\[SYSTEM —|NOT been sent|Recent thread|OURS/);
      if (calls.length === 1) {
        if (scenario === "fresh revision") input.onNote?.("The hall is booked.");
        if (scenario === "tool revision") {
          recordToolSend({ dataDir, sessionKey: key }, "Use the side entrance.");
        }
        if (scenario === "late send") {
          recordTurnSend(dataDir, key, {
            atMs: second.timestampMs + 10_000,
            text: "Use the side entrance.",
          });
        }
        writePending(key, second, dataDir);
        return { ok: true, backend: "claude", reply: "Wednesday it is", claudeSessionId: "thread" };
      }
      if (calls.length === 2) {
        if (timing) {
          for (const prompt of [
            codexEnvelopeForAttempt(input, "resumed"),
            codexEnvelopeForAttempt(input, null),
          ]) {
            expect(prompt).not.toContain("24m since last");
            expect(prompt).toContain(scenario === "tool revision" ? "just now" : "2m since last");
            expect(
              prompt.match(/Already sent by you: Use the side entrance\./g) ?? [],
            ).toHaveLength(scenario === "no send" ? 0 : 1);
            expect(prompt).toContain("NOT been sent");
            expect(prompt).toContain("Wednesday it is");
            expect(prompt).toContain(followUp);
          }
          return { ok: true, backend: "codex", reply: "Thursday it is", claudeSessionId: "thread" };
        }
        if (scenario === "fresh revision") {
          expect(codexEnvelopeForAttempt(input, "resumed")).toBe(asideShown(input.envelope));
          expect(input.envelope).toContain("Already sent by you: The hall is booked.");
          const fresh = codexEnvelopeForAttempt(input, null);
          expect(fresh).toContain("Use Wednesday");
          expect(fresh).toContain("Already sent by you: The hall is booked.");
          expect(fresh).toContain("Wednesday it is");
          expect(fresh).toContain(followUp);
          return {
            ok: true,
            backend: "codex",
            reply: "Revised answer",
            claudeSessionId: "new-thread",
          };
        }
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
      if (timing) {
        expect(sent).toEqual(["Thursday it is"]);
        expect(state.listInboundAcks()).toHaveLength(0);
        return;
      }
      expect(recallStarts).toEqual([true]);
      expect(shown).toBe(1);
      if (scenario === "fresh revision") {
        expect(sent).toEqual(["The hall is booked.", "Revised answer"]);
        expect(state.listInboundAcks()).toHaveLength(0);
        return;
      }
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
