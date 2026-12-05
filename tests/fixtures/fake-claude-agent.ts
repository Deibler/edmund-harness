/**
 * A stand-in for the CLI a sub-agent runs. FAKE_AGENT_MODE picks what it does:
 *   finish    — one assistant message, a result, exit 0
 *   hang      — one assistant message, then silence until killed
 *   wait-file — one assistant message, then exit 1 once FAKE_EXIT_FILE exists
 *   argv      — its own argv as the result, exit 0
 *   model404  — the CLI's own words for a model it cannot use, exit 1
 *   record    — its argv and what it was told, appended to FAKE_RECORD_FILE,
 *               then as finish
 *   resume-missing — as record, but a `--resume` finds no conversation: an
 *               error and exit 1 with nothing said
 *
 * Like the CLI, it names its conversation first (FAKE_SESSION_ID), and
 * FAKE_SAY_AFTER_MS holds its first message back that long after.
 */
import { appendFileSync } from "node:fs";

const mode = process.env.FAKE_AGENT_MODE ?? "finish";
const told = await Bun.stdin.text(); // the task, as the runner writes it
const out = (e: unknown) => process.stdout.write(`${JSON.stringify(e)}\n`);
const argv = process.argv.slice(2);
if (mode === "record" || mode === "resume-missing") {
  appendFileSync(
    process.env.FAKE_RECORD_FILE ?? "/dev/null",
    `${JSON.stringify({ argv, told })}\n`,
  );
  if (mode === "resume-missing" && argv.includes("--resume")) {
    process.stderr.write("No conversation found with session ID\n");
    process.exit(1);
  }
}
out({
  type: "system",
  subtype: "init",
  cwd: process.cwd(),
  session_id: process.env.FAKE_SESSION_ID ?? "0f0f0f0f-1111-2222-3333-444444444444",
});
const say = (text: string) =>
  out({ type: "assistant", message: { content: [{ type: "text", text }] } });

if (mode === "model404") {
  const result =
    "There's an issue with the selected model (claude-test-9). It may not exist or you may not have access to it. Run --model to pick a different model.";
  out({ type: "result", subtype: "success", is_error: true, result });
  process.exit(1);
}
if (mode === "argv") {
  out({ type: "result", subtype: "success", result: JSON.stringify(process.argv.slice(2)) });
  process.exit(0);
}
const sayAfter = Number(process.env.FAKE_SAY_AFTER_MS ?? 0);
if (sayAfter > 0) await Bun.sleep(sayAfter);
say("found three sources so far: a, b, c");
if (mode === "hang") {
  setInterval(() => {}, 60_000);
} else if (mode === "wait-file") {
  const file = process.env.FAKE_EXIT_FILE ?? "";
  setInterval(async () => {
    if (await Bun.file(file).exists()) process.exit(1);
  }, 20);
} else {
  out({ type: "result", subtype: "success", result: "final: a, b, c", total_cost_usd: 0.01 });
  process.exit(0);
}
