/**
 * A stand-in for the Codex CLI a sub-agent runs, speaking the event lines of
 * `codex exec --json` as captured from CLI 0.179 (2026-12-18).
 * FAKE_CODEX_MODE picks what it does:
 *   finish      — a working note, its work handed in, the final answer, exit 0
 *   note-last   — the final answer, then a working note after it, exit 0
 *   talk        — the final answer and no tool, however often it is asked
 *   model404    — the CLI's own events for a model it cannot use, exit 1
 *   slow-finish — as finish, once the file FAKE_CODEX_GO is there
 *
 * Every start appends its argv and what it was told to FAKE_RECORD_FILE. A
 * start with `exec resume <id>` carries that thread on and answers with what
 * it was told; any other opens the thread FAKE_THREAD_ID.
 */
import { appendFileSync, existsSync } from "node:fs";
import { helperTools } from "../../src/mcp/tools/helper.ts";

const argv = process.argv.slice(2);
if (argv[0] === "--version") {
  // Newer than any real install, so the runner picks this one.
  console.log("codex-cli 999.0.0");
  process.exit(0);
}
const mode = process.env.FAKE_CODEX_MODE ?? "finish";
const told = await Bun.stdin.text();
appendFileSync(process.env.FAKE_RECORD_FILE ?? "/dev/null", `${JSON.stringify({ argv, told })}\n`);
const out = (e: unknown) => process.stdout.write(`${JSON.stringify(e)}\n`);
const say = (text: string, phase: string) =>
  out({ type: "item.completed", item: { id: "item_0", type: "agent_message", text, phase } });
/** Its real tool, as the tool server it is given has it. */
const handIn = async (result: string) => {
  if (mode === "talk") return;
  const tools = helperTools({
    sessionKey: process.env.EDMUND_SESSION_KEY ?? "",
    dataDir: process.env.EDMUND_DATA_DIR ?? "",
    sandboxPath: process.cwd(),
  });
  await tools
    .find((t) => t.name === "finish_work")!
    .handler({ result, files: [], unchecked: "Nothing" });
};
const done = () => out({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 2 } });

const resumed = argv[1] === "resume";
const thread = resumed
  ? argv.at(-2)
  : (process.env.FAKE_THREAD_ID ?? "019b0000-0000-7000-8000-0000000c0de1");
out({ type: "thread.started", thread_id: thread });
out({ type: "turn.started" });

if (resumed) {
  const heard = told.includes("[New in the job's channel]")
    ? "heard the message"
    : told.includes("without calling finish_work")
      ? "asked to hand in"
      : "told I was cut off";
  await handIn(`carried on: ${heard}`);
  say(`carried on: ${heard}`, "final_answer");
  done();
  process.exit(0);
}
if (mode === "model404") {
  const message =
    "The 'gpt-test-9' model is not supported when using Codex with a ChatGPT account.";
  out({ type: "error", message });
  out({ type: "turn.failed", error: { message } });
  process.exit(1);
}
if (mode !== "slow-finish") await handIn("the three sources: a, b, c");
if (mode === "note-last") {
  say("the three sources: a, b, c", "final_answer");
  say("Tidying up my scratch files.", "commentary");
} else {
  say("I'll look for the sources now.", "commentary");
  while (mode === "slow-finish" && !existsSync(process.env.FAKE_CODEX_GO!)) await Bun.sleep(5);
  say("the three sources: a, b, c", "final_answer");
}
done();
