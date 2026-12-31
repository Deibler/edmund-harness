import { taskOf } from "../../../src/sessions/key.ts";
import type { ChatParts } from "./parts.ts";
import { fromWebsite } from "./timeline.ts";
import type { ChatMessage, LiveEvent, ServerEvent } from "./types.ts";

/** What an open page is told of the tasks beside the conversation, as it happens in them. */
export class TaskFeed {
  /** Everything up to here is on the page already, or is read when its task is opened. */
  private head: number;
  private readonly running = new Set<string>();

  constructor(
    private readonly parts: ChatParts,
    private readonly sessionKey: string,
    private readonly send: (event: ServerEvent) => void,
  ) {
    this.head = parts.deps.store.headId();
  }

  /** What was said since the last time. False when nothing was. */
  tellNew(): boolean {
    const fresh = this.parts.deps.store.inTasksAfter(this.sessionKey, this.head);
    this.head = fresh.at(-1)?.id ?? this.head;
    const said = new Map<string, ChatMessage[]>();
    for (const m of fresh) {
      const task = taskOf(m.sessionKey);
      if (task) said.set(task, [...(said.get(task) ?? []), fromWebsite(m)]);
    }
    for (const [task, messages] of said) this.send({ type: "messages", task, messages, gone: [] });
    return fresh.length > 0;
  }

  /** Which tasks have a turn running, by what passes through to the page. */
  note(event: LiveEvent): void {
    if (event.type !== "turn" || !event.task) return;
    if (event.turn) this.running.add(event.task);
    else this.running.delete(event.task);
  }

  /** The daemon went away, and every turn with it. */
  allOver(): void {
    for (const task of this.running) this.send({ type: "turn", turn: null, task });
    this.running.clear();
  }
}
