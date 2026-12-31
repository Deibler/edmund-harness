// Stands in for src/boot/recall-process.ts: answers over the same pipe, and
// can be told to hold its thread, say nothing, or die. The real one's end of
// the pipe is a copy of this shape, checked in tests/recall-process.test.ts.
import { existsSync } from "node:fs";
import type { ToRecall } from "../../src/memory/recall-asks.ts";

process.on("disconnect", () => process.exit(0));
process.on("message", (asked: ToRecall) => {
  if (asked.what === "warm" || asked.what === "trim" || asked.what === "prepare") return;
  const { id } = asked;
  if (asked.what === "tick") return void process.send?.({ id, ok: true, answer: { messages: 3 } });
  if (asked.text === "die") process.exit(9);
  if (asked.text === "say nothing") return;
  if (asked.text === "fail") return void process.send?.({ id, ok: false, error: "Error: no" });
  const [, go] = /^hold the thread until (.+)$/.exec(asked.text) ?? [];
  while (go && !existsSync(go)) Bun.sleepSync(5);
  const { excludeRefs, profile } = asked.opts;
  process.send?.({
    id,
    ok: true,
    answer: {
      pid: process.pid,
      refs: excludeRefs instanceof Set ? [...excludeRefs] : "not a set",
      profile: profile instanceof Map ? [...profile.keys()] : "not a map",
    },
  });
});
process.send?.({ ready: true });
