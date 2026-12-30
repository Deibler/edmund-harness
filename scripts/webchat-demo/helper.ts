import { mkdirSync, writeFileSync } from "node:fs";
import { type Doing, agentRecorder } from "../../src/agents/record.ts";
import { taskKey } from "../../src/sessions/key.ts";
import { PlainStore } from "../../src/webchat/plain/store.ts";
import { wordsKeyOf } from "../../src/webchat/plain/tasks.ts";
import { type ChatWorld, PEOPLE, keyOf } from "../../tests/helpers/chat-world.ts";

export type Did = { say: string } | { use: string; on: string };
type Helper = {
  id: string;
  title: string;
  team?: string;
  /** The person's task it was sent off from. */
  task?: string;
  asked: string;
  result: string;
  /** What came of it, in a sentence. */
  outcome?: string;
  /** What it said and did, in order. */
  work: Did[];
};

export const event = (d: Did) => {
  const part =
    "say" in d
      ? { type: "text", text: d.say }
      : { type: "tool_use", name: d.use, input: { description: d.on } };
  return { type: "assistant", message: { content: [part] } };
};

/** An agent as its runner leaves it: a row, a record of what it did, and a report. */
export function helperFiles(world: ChatWorld, h: Helper) {
  const folder = `${world.dir}/agents/${h.id}`;
  mkdirSync(folder, { recursive: true });
  const paths = { resultPath: `${folder}/result.md`, logPath: `${folder}/run.log` };
  writeFileSync(paths.logPath, "");
  const person = keyOf(PEOPLE.operator.handle);
  const parentSessionKey = h.task ? taskKey(person, h.task) : person;
  const agent = world.deps.agents.create(
    { parentSessionKey, title: h.title, teamId: h.team, task: h.asked },
    { id: h.id, sandboxPath: folder, ...paths },
  );
  let at: Doing["at"] | null = null;
  const record = agentRecorder(folder, () => at ?? Date.now());
  return {
    begin: () => world.deps.agents.claimRunning(h.id, process.pid),
    do: (d: Did, atMs?: number) => {
      at = atMs ?? null;
      record.observe(event(d));
    },
    end: () => {
      writeFileSync(paths.resultPath, h.result);
      world.deps.agents.finishIfActive(h.id, "done", 0);
      if (!h.outcome) return;
      const key = wordsKeyOf({ ...agent, status: "done" });
      const plain = new PlainStore(world.deps.store.db);
      plain.keep(person, [{ key, title: h.title, line: h.outcome }]);
    },
  };
}

/** One that ran its course a while ago. */
export function pastHelper(world: ChatWorld, h: Helper, startedMs: number, tookMs: number): void {
  const run = helperFiles(world, h);
  run.begin();
  for (const [i, d] of h.work.entries()) run.do(d, startedMs + (tookMs * i) / h.work.length);
  run.end();
  world.agentTimes(h.id, startedMs, startedMs + tookMs);
}
